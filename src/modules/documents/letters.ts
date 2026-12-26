import { DateTime } from 'luxon';
import type { Express } from 'express';
import { z } from 'zod';
import { db, transaction, type Tx } from '../../database/client.js';
import { endpoint, uuid, paged, pagination, paginationQuery, id } from '../../common/http.js';
import { letterContent, letterSearchTokens, letterSearchQuery } from './letter-records.js';
import { found, requireState } from '../../common/errors.js';
import { sum, decimal } from '../../common/money.js';
import { audit, reference, json, outbox } from '../../common/operations.js';
import { hash, canonical, encrypt } from '../../common/security.js';
import { installmentAmounts, projectDay } from '../portal/service.js';
import type { Context } from '../../common/context.js';

const root = '/projects/:projectId';
const settings = z
  .object({
    series: z.enum(['CUS', 'BKG', 'INV', 'RCT', 'PUR']),
    displayPrefix: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/),
    digits: z.number().int().min(1).max(12),
    next: z.number().int().positive().max(2147483646),
  })
  .strict();
const kinds = [
  'Reminder',
  'First notice',
  'Second notice',
  'Third notice',
  'Final notice',
  'Cancellation letter',
  'Surcharge waiver',
] as const;
const request = z
  .object({
    bookingId: uuid,
    kind: z.enum(kinds),
    deadline: z.iso.date().optional(),
    agreementDate: z.iso.date().optional(),
    note: z.string().trim().max(1500).default(''),
  })
  .strict();
const response = z.record(z.string(), z.unknown());
const formFields = z
  .object({
    values: z.record(z.string().max(100), z.string().max(5000)),
    hasAttorney: z.boolean().optional(),
  })
  .strict();
const brand = { name: true, logoId: true, printProjectName: true, printLogo: true } as const;
async function prepare(tx: Tx, ctx: Context, input: z.infer<typeof request>) {
  requireState(
    ctx.actor.permissions.has('bookings.read'),
    'FORBIDDEN',
    'Booking access is required.',
    403,
  );
  const { bookingId, kind, deadline, agreementDate, note } = input;
  const booking = found(
    await tx.booking.findFirst({
      where: { id: bookingId, unit: { projectId: ctx.projectId } },
      include: {
        cancellation: { select: { completedAt: true } },
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            address: true,
            phone: true,
            communicationConsent: true,
          },
        },
        unit: {
          include: {
            project: {
              select: {
                ...brand,
                timezone: true,
                currency: true,
                noticeBank: true,
                noticeAccountTitle: true,
                noticeAccount: true,
                noticeIban: true,
                phone: true,
                address: true,
              },
            },
          },
        },
        installments: {
          where: { superseded: false },
          include: { allocations: { where: { reversedAt: null } } },
          orderBy: [{ dueDate: 'asc' }, { sequence: 'asc' }],
        },
      },
    }),
  );
  const project = booking.unit.project,
    customer = booking.customer;
  const date = projectDay(project.timezone).toISOString().slice(0, 10);
  const cancelled = kind === 'Cancellation letter',
    reminder = kind === 'Reminder';
  requireState(
    cancelled
      ? booking.status === 'CANCELLED'
      : booking.status === 'CONFIRMED' && !booking.boughtBackAt,
    'NOTICE_STATUS',
    cancelled ? 'Complete cancellation before issuing this letter.' : 'Select a confirmed booking.',
    422,
  );
  requireState(
    !deadline || deadline >= date,
    'NOTICE_DATE',
    'The payment deadline has passed.',
    422,
  );
  requireState(
    !agreementDate || agreementDate <= date,
    'NOTICE_DATE',
    'The agreement date cannot be in the future.',
    422,
  );
  if (kind === 'Surcharge waiver')
    requireState(note, 'WAIVER_TERMS', 'Enter the approved waiver terms.', 422);
  const cancellationDate = booking.cancellation?.completedAt
    ? DateTime.fromJSDate(booking.cancellation.completedAt).setZone(project.timezone).toISODate()
    : null;
  const cutoff = cancelled && cancellationDate ? cancellationDate : date;
  const unpaid = booking.installments
    .map(installmentAmounts)
    .filter((i) => decimal(i.outstanding).gt(0));
  const next = unpaid.find((i) => i.dueDate.toISOString().slice(0, 10) >= date);
  const rows = unpaid
    .filter(
      (i) =>
        i.dueDate.toISOString().slice(0, 10) < cutoff ||
        (reminder && next && i.dueDate.getTime() === next.dueDate.getTime()),
    )
    .map((i) => ({
      label: i.label || String(i.sequence),
      due: i.dueDate.toISOString().slice(0, 10),
      amount: i.outstanding,
      status: i.dueDate.toISOString().slice(0, 10) < date ? 'Overdue' : 'Due',
    }));
  requireState(
    cancelled || rows.length,
    'NO_DUES',
    reminder ? 'No unpaid installments.' : 'This booking has no overdue installments.',
    422,
  );
  const prior = await tx.letterRecord.findMany({
    where: { projectId: ctx.projectId, bookingId, deletedAt: null, kind: { in: [...kinds] } },
    select: { kind: true, reference: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const total = sum(rows.map((i) => i.amount)).toFixed(2);
  const property = booking.unit.type.replaceAll('_', ' ') + ' #' + booking.unit.number;
  const subject = kind + ' — ' + property + ' · ' + booking.reference;
  const message = cancelled
    ? 'Your agreement' +
      (agreementDate ? ' dated ' + agreementDate : '') +
      ' has been terminated and the above property booking has been cancelled.' +
      (cancellationDate
        ? ' Cancellation was recorded on ' +
          cancellationDate +
          '.' +
          (rows.length
            ? ' Unpaid installments due before cancellation totalled ' +
              project.currency +
              ' ' +
              total +
              '.'
            : '')
        : '')
    : reminder
      ? 'Please pay the installments below by their due dates and clear any overdue amounts.'
      : kind === 'Surcharge waiver'
        ? 'Please review the approved surcharge waiver terms below and pay your outstanding installments' +
          (deadline ? ' by ' + deadline : '') +
          '.'
        : (kind === 'Final notice'
            ? 'This is a final request for payment. '
            : kind === 'Third notice'
              ? 'Please contact the accounts office promptly to resolve this matter. '
              : kind === 'Second notice'
                ? 'We are following up on the unpaid balance. '
                : '') +
          'Our records show overdue installments. Please settle the outstanding balance' +
          (deadline ? ' by ' + deadline : '') +
          '.';
  const bank = cancelled
    ? []
    : [
        ['Bank', project.noticeBank],
        ['Account title', project.noticeAccountTitle],
        ['Account', project.noticeAccount],
        ['IBAN', project.noticeIban],
      ]
        .filter((pair) => pair[1])
        .map((pair) => pair.join(': '));
  const closing = reminder ? 'Customer Relations' : 'Legal Department';
  const text = [
    subject,
    date,
    'Dear ' + customer.name + ',',
    message,
    !cancelled && agreementDate ? 'Agreement dated ' + agreementDate : '',
    ...(!cancelled && rows.length
      ? [
          ...rows.map((i) => [i.due, i.label, project.currency, i.amount, i.status].join(' · ')),
          'Total ' + project.currency + ' ' + total,
        ]
      : []),
    ...bank,
    ...(prior.length
      ? [
          'Previous notices on file',
          ...prior.map((r) =>
            [r.kind, r.reference, r.createdAt.toISOString().slice(0, 10)].join(' · '),
          ),
        ]
      : []),
    note,
    !cancelled
      ? 'Please obtain an official receipt. If you have already paid, please share your receipt for reconciliation.'
      : '',
    closing,
    project.name,
    project.phone,
  ]
    .filter(Boolean)
    .join('\n');
  return {
    date,
    subject,
    booking: booking.reference,
    customer,
    project,
    message,
    rows: cancelled ? [] : rows,
    total,
    bank,
    note,
    closing,
    text,
    agreementDate,
    prior: prior.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
  };
}
export function letterRoutes(app: Express) {
  endpoint(
    app,
    'get',
    '/numbering',
    {
      permission: 'settings.manage',
      summary: 'View reference numbering',
      response: z.array(settings),
    },
    async () => {
      const counters = await db.referenceCounter.findMany();
      return settings.shape.series.options.map((series) => {
        const c = counters.find((r) => r.prefix === series);
        return {
          series,
          displayPrefix: c?.displayPrefix ?? series,
          digits: c?.digits ?? 8,
          next: (c?.value ?? 0) + 1,
        };
      });
    },
  );
  endpoint(
    app,
    'patch',
    '/numbering',
    {
      permission: 'settings.manage',
      summary: 'Configure reference numbering',
      body: settings,
      response: settings,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const { series: prefix, digits, displayPrefix, next } = b;
        const current = await tx.referenceCounter.findUnique({ where: { prefix } });
        requireState(
          next > (current?.value ?? 0),
          'NUMBER_USED',
          'Next number must exceed the last number issued. Refresh and try again.',
          409,
        );
        const data = { value: next - 1, digits, displayPrefix };
        await tx.referenceCounter.upsert({
          where: { prefix },
          create: { prefix, ...data },
          update: data,
        });
        await audit(tx, ctx, 'numbering.updated', undefined, b);
        return b;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/letters',
    {
      summary: 'Save a completed paper form before printing',
      response,
      body: z
        .object({
          kind: z.enum(['Allotment', 'Possession', 'Transfer']),
          values: z.record(z.string().max(100), z.string().max(5000)),
          hasAttorney: z.boolean().optional(),
        })
        .strict(),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const allowed =
          b.kind === 'Transfer' ? ['transfers.request', 'transfers.approve'] : ['bookings.read'];
        requireState(
          ['documents.manage', ...allowed].some((p) => ctx.actor.permissions.has(p)),
          'FORBIDDEN',
          'Form access required.',
          403,
        );
        const project = await tx.project.findUniqueOrThrow({
          where: { id: ctx.projectId },
          select: brand,
        });
        const ref = await reference(tx, 'LTR');
        const content = { ...b, project };
        const saved = await tx.letterRecord.create({
          data: {
            projectId: ctx.projectId,
            createdBy: ctx.actor.id,
            kind: b.kind,
            reference: ref,
            content: json({ sealedForm: encrypt(JSON.stringify(content)) }),
            searchTokens: letterSearchTokens(ref, b.kind, content),
          },
        });
        await audit(tx, ctx, 'letter.saved', saved.id);
        return { id: saved.id, reference: saved.reference, revision: saved.revision };
      }),
  );
  endpoint(
    app,
    'get',
    root + '/letters',
    {
      permission: 'documents.manage',
      summary: 'Review saved letters and notices',
      response,
      query: paginationQuery.extend({
        search: z.string().trim().max(200).default(''),
        kind: z.string().max(40).optional(),
      }),
    },
    async (ctx, _b, q) => {
      const where = {
        projectId: ctx.projectId,
        deletedAt: null,
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.search ? { searchTokens: { hasEvery: letterSearchQuery(q.search) } } : {}),
      };
      const [items, total] = await Promise.all([
        db.letterRecord.findMany({
          where,
          ...pagination(q),
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        db.letterRecord.count({ where }),
      ]);
      return paged(
        items.map((item) => {
          const { searchTokens: _tokens, ...record } = item;
          return { ...record, content: letterContent(item.content) };
        }),
        total,
        q,
      );
    },
  );
  endpoint(
    app,
    'get',
    root + '/letters/:id',
    {
      permission: 'documents.manage',
      summary: 'View a saved letter',
      response,
    },
    async (ctx, _b, _q, req) => {
      const item = found(
        await db.letterRecord.findFirst({
          where: { id: id(req), projectId: ctx.projectId, deletedAt: null },
        }),
      );
      const { searchTokens: _tokens, ...record } = item;
      return { ...record, content: letterContent(item.content) };
    },
  );
  endpoint(
    app,
    'patch',
    root + '/letters/:id',
    {
      summary: 'Update a saved letter without changing booking records',
      response,
      body: z
        .object({
          revision: z.number().int().positive(),
          form: formFields.optional(),
          text: z
            .object({
              subject: z.string().trim().min(1).max(300).optional(),
              message: z.string().trim().min(1).max(5000).optional(),
              note: z.string().trim().max(1500).optional(),
              title: z.string().trim().min(1).max(300).optional(),
              body: z.string().trim().min(1).max(20000).optional(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .refine(
          (b) => Boolean(b.form) !== Boolean(b.text),
          'Provide either form fields or letter text.',
        ),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const item = found(
          await tx.letterRecord.findFirst({
            where: { id: id(req), projectId: ctx.projectId, deletedAt: null },
          }),
        );
        requireState(
          item.revision === b.revision,
          'LETTER_CHANGED',
          'This letter has changed. Reopen it before saving.',
          409,
        );
        const content = letterContent(item.content);
        const isForm = ['Allotment', 'Possession', 'Transfer'].includes(item.kind);
        const formAccess =
          item.kind === 'Transfer' ? ['transfers.request', 'transfers.approve'] : ['bookings.read'];
        requireState(
          ctx.actor.permissions.has('documents.manage') ||
            (isForm &&
              item.createdBy === ctx.actor.id &&
              formAccess.some((p) => ctx.actor.permissions.has(p))),
          'FORBIDDEN',
          'Letter management access required.',
          403,
        );
        requireState(
          isForm === Boolean(b.form),
          'LETTER_FIELDS',
          'Use the correct editor for this letter.',
          422,
        );
        const allowed =
          item.kind === 'Template' ? ['title', 'body'] : ['subject', 'message', 'note'];
        requireState(
          !b.text || Object.keys(b.text).every((key) => allowed.includes(key)),
          'LETTER_FIELDS',
          'Unsupported letter fields.',
          422,
        );
        const updated = { ...content, ...(b.form ?? b.text) };
        const saved = await tx.letterRecord.update({
          where: { id: item.id },
          data: {
            content: json(isForm ? { sealedForm: encrypt(JSON.stringify(updated)) } : updated),
            searchTokens: letterSearchTokens(item.reference, item.kind, updated),
            revision: { increment: 1 },
          },
        });
        await audit(tx, ctx, 'letter.updated', item.id, { revision: saved.revision });
        return {
          id: saved.id,
          reference: saved.reference,
          revision: saved.revision,
          content: updated,
        };
      }),
  );
  endpoint(
    app,
    'delete',
    root + '/letters/:id',
    {
      permission: 'documents.manage',
      summary: 'Remove a letter from history while preserving its audit record',
      response,
      body: z.object({ revision: z.number().int().positive() }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const item = found(
          await tx.letterRecord.findFirst({
            where: { id: id(req), projectId: ctx.projectId, deletedAt: null },
          }),
        );
        requireState(
          item.revision === b.revision,
          'LETTER_CHANGED',
          'This letter has changed. Refresh before deleting.',
          409,
        );
        await tx.letterRecord.update({
          where: { id: item.id },
          data: { deletedAt: new Date(), revision: { increment: 1 } },
        });
        await audit(tx, ctx, 'letter.deleted', item.id, { reference: item.reference });
        return { id: item.id };
      }),
  );
  endpoint(
    app,
    'post',
    root + '/notices/preview',
    {
      permission: 'documents.manage',
      summary: 'Preview a payment or cancellation notice',
      body: request,
      response,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const content = await prepare(tx, ctx, b);
        return { content, version: hash(canonical(content)) };
      }),
  );
  endpoint(
    app,
    'post',
    root + '/notices',
    {
      permission: 'documents.manage',
      summary: 'Save reviewed notice and optionally queue email',
      body: request.extend({
        version: z.string(),
        channel: z.enum(['PRINT', 'EMAIL', 'WHATSAPP']),
      }),
      response,
    },
    async (ctx, { version, channel, ...b }) =>
      transaction(async (tx) => {
        const content = await prepare(tx, ctx, b);
        requireState(
          hash(canonical(content)) === version,
          'NOTICE_CHANGED',
          'Booking or letter history changed. Review the new preview.',
          409,
        );
        const { customer } = content;
        if (channel !== 'PRINT')
          requireState(
            customer.communicationConsent &&
              (channel === 'EMAIL' ? customer.email : customer.phone),
            'NO_CONSENT',
            'Check the contact details and communication consent.',
            422,
          );
        const ref = await reference(tx, 'LTR');
        const saved = await tx.letterRecord.create({
          data: {
            projectId: ctx.projectId,
            bookingId: b.bookingId,
            createdBy: ctx.actor.id,
            kind: b.kind,
            reference: ref,
            content: json({ ...content, channel }),
            searchTokens: letterSearchTokens(ref, b.kind, content),
          },
        });
        const text = 'Ref ' + ref + '\n' + content.text;
        if (channel === 'EMAIL') {
          const notice = await tx.notification.create({
            data: {
              customerId: customer.id,
              channel,
              recipient: customer.email,
              title: content.subject,
              body: text,
            },
          });
          await outbox(tx, 'notification', { notificationId: notice.id });
        }
        await audit(tx, ctx, 'notice.saved', saved.id, { channel, kind: b.kind });
        return { reference: ref, text };
      }),
  );
}
