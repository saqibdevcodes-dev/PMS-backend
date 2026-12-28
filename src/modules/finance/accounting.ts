import type { Tx } from '../../database/client.js';
import type { Context } from '../../common/context.js';
import { encrypt, decrypt } from '../../common/security.js';
import type { Express } from 'express';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { centralizedExpenseRoutes } from './expense-routes.js';
import {
  expenseAmounts,
  expensePaymentFilters,
  expensePaymentWhere,
  supplierExpensePosition,
} from './expense-service.js';
import { z } from 'zod';
import { DateTime } from 'luxon';
import {
  expenseCategories,
  expenseMethod,
  expenseSearch,
  expenseType,
  readExpenseCategories,
  voucherCompany,
} from './expense-config.js';
import { db, lock, transaction } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import { endpoint, id, pageQuery, paged, pagination, uuid } from '../../common/http.js';
import { decimal, money, sum } from '../../common/money.js';
import { audit, reference } from '../../common/operations.js';
import { postJournal, reverseJournal } from './service.js';

const root = '/projects/:projectId';
const paymentMethods = expenseMethod;
const capitalBody = z
  .object({
    partnerId: uuid,
    cashAccountId: uuid,
    kind: z.enum(['CONTRIBUTION', 'WITHDRAWAL']),
    amount: money.refine((value) => decimal(value).gt(0), 'Amount must be greater than zero.'),
    transactedAt: z.iso.datetime(),
    description: z.string().trim().min(3).max(1000),
  })
  .strict();
const capitalChange = z
  .object({
    expectedJournalId: uuid,
    reason: z.string().trim().min(3).max(1000),
  })
  .strict();

async function capitalPosting(
  tx: Tx,
  ctx: Context,
  body: z.infer<typeof capitalBody>,
  transactionId: string,
  source = 'CAPITAL_TRANSACTION',
) {
  const partner = found(
    await tx.partner.findFirst({
      where: { id: body.partnerId, projectId: ctx.projectId, active: true },
    }),
  );
  const cash = found(
    await tx.account.findFirst({
      where: { id: body.cashAccountId, projectId: ctx.projectId, type: 'ASSET', active: true },
    }),
    'Choose an active cash or bank asset account.',
  );
  const contribution = body.kind === 'CONTRIBUTION';
  const journal = await postJournal(tx, ctx, {
    source,
    sourceId: transactionId,
    description: body.description,
    postedAt: new Date(body.transactedAt),
    lines: contribution
      ? [
          { accountId: cash.id, debit: body.amount, credit: '0' },
          { accountId: partner.capitalAccountId, debit: '0', credit: body.amount },
        ]
      : [
          { accountId: partner.capitalAccountId, debit: body.amount, credit: '0' },
          { accountId: cash.id, debit: '0', credit: body.amount },
        ],
  });
  return { partner, cash, journal };
}

const supplierPaymentBody = z
  .object({
    vendorId: uuid,
    purchaseId: uuid.nullable().optional(),
    paymentAccountId: uuid,
    amount: money.refine((value) => decimal(value).gt(0), 'Amount must be greater than zero.'),
    paidAt: z.iso.datetime(),
    method: paymentMethods,
    transactionReference: z.string().trim().max(200).nullable().optional(),
    notes: z.string().trim().max(1000).default(''),
  })
  .strict();

async function postPayment(tx: Tx, ctx: Context, body: z.infer<typeof supplierPaymentBody>) {
  await lock(tx, 'Vendor', body.vendorId);
  const vendor = found(
    await tx.vendor.findFirst({ where: { id: body.vendorId, projectId: ctx.projectId } }),
  );
  const paymentAccount = found(
    await tx.account.findFirst({
      where: {
        id: body.paymentAccountId,
        projectId: ctx.projectId,
        type: 'ASSET',
        active: true,
      },
    }),
    'Choose an active cash or bank asset account.',
  );
  if (body.transactionReference && ['BANK_TRANSFER', 'CHEQUE'].includes(body.method)) {
    const where = {
      projectId: ctx.projectId,
      paymentAccountId: paymentAccount.id,
      method: body.method,
      status: 'POSTED',
      transactionReference: {
        equals: body.transactionReference,
        mode: 'insensitive' as const,
      },
    };
    const duplicates = await Promise.all([
      tx.paymentVoucher.count({ where }),
      tx.supplierPayment.count({ where }),
    ]);
    requireState(
      duplicates.every((count) => !count),
      'DUPLICATE_PAYMENT_REFERENCE',
      'This bank reference or cheque number is already on a posted voucher.',
      409,
    );
  }
  const purchase = body.purchaseId
    ? found(
        await tx.propertyPurchase.findFirst({
          where: {
            id: body.purchaseId,
            projectId: ctx.projectId,
            vendorId: vendor.id,
            status: 'POSTED',
          },
        }),
        'The selected posted purchase does not belong to this supplier.',
      )
    : null;
  if (purchase) {
    await lock(tx, 'PropertyPurchase', purchase.id);
    const allocated = await tx.supplierPayment.aggregate({
      where: { purchaseId: purchase.id, status: 'POSTED' },
      _sum: { amount: true },
    });
    const reserved = await supplierExpensePosition(tx, purchase.id);
    const outstanding = purchase.price.minus(allocated._sum.amount ?? 0).minus(reserved.reserved);
    requireState(
      decimal(body.amount).lte(outstanding),
      'PAYMENT_EXCEEDS_PURCHASE_BALANCE',
      `The purchase has ${outstanding.toFixed(2)} remaining.`,
      422,
    );
  }
  const payable = found(
    await tx.account.findFirst({
      where: {
        projectId: ctx.projectId,
        code: 'SYS-SELLER-PAYABLES',
        type: 'LIABILITY',
        active: true,
      },
    }),
    'Post the property purchase before recording a supplier payment.',
  );
  const paymentId = randomUUID();
  const journal = await postJournal(tx, ctx, {
    source: 'SUPPLIER_PAYMENT',
    sourceId: paymentId,
    description: purchase
      ? `Payment to ${vendor.name} against ${purchase.reference}`
      : `Payment to supplier ${vendor.name}`,
    postedAt: new Date(body.paidAt),
    lines: [
      { accountId: payable.id, vendorId: vendor.id, debit: body.amount, credit: '0' },
      { accountId: paymentAccount.id, debit: '0', credit: body.amount },
    ],
  });
  const record = await tx.supplierPayment.create({
    data: {
      id: paymentId,
      projectId: ctx.projectId,
      vendorId: vendor.id,
      purchaseId: purchase?.id,
      paymentAccountId: paymentAccount.id,
      reference: await reference(tx, 'SPV'),
      amount: body.amount,
      paidAt: new Date(body.paidAt),
      method: body.method,
      transactionReference: body.transactionReference,
      notes: body.notes,
      journalId: journal.id,
      createdBy: ctx.actor.id,
    },
    include: { vendor: true, purchase: true, paymentAccount: true, journal: true },
  });
  await audit(tx, ctx, 'supplier_payment.posted', record.id, {
    purchaseId: purchase?.id,
    amount: body.amount,
  });
  return record;
}
async function reversePayment(tx: Tx, ctx: Context, paymentId: string, reason: string) {
  await lock(tx, 'SupplierPayment', paymentId);
  const payment = found(
    await tx.supplierPayment.findFirst({
      where: { id: paymentId, projectId: ctx.projectId },
    }),
  );
  requireState(payment.status === 'POSTED', 'ALREADY_REVERSED', 'Payment is already reversed.');
  const reversal = await reverseJournal(tx, ctx, payment.journalId, reason);
  const result = await tx.supplierPayment.update({
    where: { id: payment.id },
    data: { status: 'REVERSED', reversalId: reversal.id },
  });
  await audit(tx, ctx, 'supplier_payment.reversed', payment.id, { reason: reason });
  return result;
}
const partnerBody = z
  .object({
    name: z.string().trim().min(2).max(200),
    phone: z.string().trim().max(30).nullable().optional(),
    email: z.email().max(254).nullable().optional(),
    cnic: z
      .string()
      .trim()
      .regex(/^[0-9]{5}-?[0-9]{7}-?[0-9]$/, 'Enter a 13-digit CNIC')
      .nullable()
      .optional(),
    sharePercent: money
      .refine((v) => decimal(v).lte(100), 'Maximum share is 100%')
      .nullable()
      .optional(),
  })
  .strict();
async function partnerFields(
  tx: Tx,
  ctx: Context,
  body: z.infer<typeof partnerBody>,
  exceptId?: string,
) {
  const { cnic, ...fields } = body;
  await lock(tx, 'Project', ctx.projectId);
  if (body.sharePercent) {
    const totals = await tx.partner.aggregate({
      where: { projectId: ctx.projectId, id: exceptId ? { not: exceptId } : undefined },
      _sum: { sharePercent: true },
    });
    requireState(
      decimal(body.sharePercent)
        .plus(totals._sum.sharePercent ?? 0)
        .lte(100),
      'SHARE_LIMIT',
      'Combined partner shares cannot exceed 100%.',
      422,
    );
  }
  return {
    ...fields,
    cnicEncrypted: cnic === undefined ? undefined : cnic ? encrypt(cnic.replaceAll('-', '')) : null,
  };
}
function partnerView<T extends { cnicEncrypted: string | null }>(
  ctx: Context,
  { cnicEncrypted, ...rest }: T,
) {
  return {
    ...rest,
    cnic:
      cnicEncrypted && ctx.actor.permissions.has('finance.post') ? decrypt(cnicEncrypted) : null,
  };
}
export function accountingCompletionRoutes(app: Express) {
  centralizedExpenseRoutes(app);
  endpoint(
    app,
    'patch',
    root + '/supplier-payments/:id',
    {
      permission: 'finance.reverse',
      summary: 'Edit supplier payment by reversing and replacing it',
      body: supplierPaymentBody.extend({ reason: z.string().trim().min(3).max(1000) }),
    },
    async (ctx, { reason, ...body }, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('finance.post'),
          'FORBIDDEN',
          'Posting permission is required.',
          403,
        );
        const original = await reversePayment(tx, ctx, id(req), reason);
        const replacement = await postPayment(tx, ctx, body);
        await audit(tx, ctx, 'supplier_payment.replaced', original.id, {
          replacementId: replacement.id,
        });
        return replacement;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/partners/:id',
    { permission: 'finance.post', summary: 'Edit partner details and share', body: partnerBody },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const data = await partnerFields(tx, ctx, b, id(req));
        const current = found(
          await tx.partner.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        const partner = await tx.partner.update({ where: { id: current.id }, data });
        await tx.account.update({
          where: { id: current.capitalAccountId },
          data: { name: b.name + ' capital' },
        });
        await audit(tx, ctx, 'partner.updated', current.id);
        return partnerView(ctx, partner);
      }),
  );
  endpoint(
    app,
    'delete',
    root + '/partners/:id',
    { permission: 'finance.post', summary: 'Delete an unused partner' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        const current = found(
          await tx.partner.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
            include: { _count: true, capitalAccount: { include: { _count: true } } },
          }),
        );
        requireState(
          !current._count.transactions &&
            Object.entries(current.capitalAccount._count).every(
              ([key, n]) => key === 'partnerCapital' || n === 0,
            ),
          'PARTNER_IN_USE',
          'Partners with financial history cannot be removed.',
        );
        await tx.partner.delete({ where: { id: current.id } });
        await tx.account.delete({ where: { id: current.capitalAccountId } });
        await audit(tx, ctx, 'partner.deleted', current.id);
        return { revoked: true };
      }),
  );

  endpoint(
    app,
    'get',
    root + '/supplier-payments',
    {
      permission: 'finance.read',
      summary: 'List supplier payment vouchers and purchase allocations',
      query: pageQuery.extend({ vendorId: uuid.optional(), purchaseId: uuid.optional() }),
    },
    async (ctx, _body, query) => {
      const where = {
        projectId: ctx.projectId,
        vendorId: query.vendorId,
        purchaseId: query.purchaseId,
        status: query.status,
        ...(query.from || query.to
          ? {
              paidAt: {
                gte: query.from ? new Date(query.from) : undefined,
                lt: query.to ? new Date(`${query.to}T23:59:59.999Z`) : undefined,
              },
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.supplierPayment.findMany({
          where,
          ...pagination(query),
          include: {
            vendor: { select: { id: true, name: true } },
            purchase: { select: { id: true, reference: true, title: true } },
            paymentAccount: { select: { id: true, code: true, name: true } },
            journal: { select: { id: true, reference: true } },
            reversal: { select: { id: true, reference: true } },
          },
          orderBy: [{ paidAt: query.sort }, { id: query.sort }],
        }),
        db.supplierPayment.count({ where }),
      ]);
      return paged(items, total, query);
    },
  );

  endpoint(
    app,
    'post',
    root + '/supplier-payments',
    {
      permission: 'finance.post',
      summary: 'Post a supplier payment voucher with optional purchase allocation',
      body: supplierPaymentBody,
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        return postPayment(tx, ctx, body);
      }),
  );

  endpoint(
    app,
    'post',
    root + '/supplier-payments/:id/reverse',
    {
      permission: 'finance.reverse',
      summary: 'Reverse a supplier payment voucher without changing its original journal',
      body: z.object({ reason: z.string().trim().min(3).max(1000) }).strict(),
    },
    async (ctx, body, _query, req) =>
      transaction(async (tx) => {
        return reversePayment(tx, ctx, id(req), body.reason);
      }),
  );

  endpoint(
    app,
    'get',
    root + '/expense-settings',
    {
      permission: 'finance.read',
      summary: 'Get project expense categories and cash and bank accounts',
    },
    async (ctx) => {
      const [setting, accounting, banks, recorded, company] = await Promise.all([
        db.projectSetting.findUnique({
          where: { projectId_key: { projectId: ctx.projectId, key: 'expenseCategories' } },
        }),
        db.projectSetting.findUnique({
          where: { projectId_key: { projectId: ctx.projectId, key: 'accounting' } },
        }),
        db.bankAccount.findMany({
          where: { projectId: ctx.projectId, account: { active: true, type: 'ASSET' } },
          select: { accountId: true, name: true },
        }),
        db.expense.findMany({
          where: { projectId: ctx.projectId },
          distinct: ['category'],
          select: { category: true },
          orderBy: { category: 'asc' },
        }),
        db.projectSetting.findUnique({
          where: { projectId_key: { projectId: ctx.projectId, key: 'voucherCompany' } },
        }),
      ]);
      const cashId = (accounting?.value as { cash?: string } | null)?.cash;
      const cash = cashId
        ? await db.account.findFirst({
            where: { id: cashId, projectId: ctx.projectId, active: true, type: 'ASSET' },
            select: { id: true, name: true },
          })
        : null;
      return {
        categories: readExpenseCategories(setting?.value),
        company: company ? voucherCompany.parse(company.value) : null,
        cash,
        banks,
        recordedCategories: recorded.map(({ category }) => category),
      };
    },
  );

  endpoint(
    app,
    'patch',
    root + '/expense-settings',
    {
      permission: 'settings.manage',
      summary: 'Configure project expense categories and optional expense account mappings',
      body: z
        .object({ categories: expenseCategories, company: voucherCompany.optional() })
        .strict(),
    },
    async (ctx, { categories, company }) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        const ids = [
          ...new Set(categories.flatMap(({ accountId }) => (accountId ? [accountId] : []))),
        ];
        requireState(
          (await tx.account.count({
            where: { id: { in: ids }, projectId: ctx.projectId, active: true, type: 'EXPENSE' },
          })) === ids.length,
          'INVALID_EXPENSE_MAPPING',
          'Choose an active expense account from this project.',
          422,
        );
        const projectId = ctx.projectId;
        await tx.projectSetting.upsert({
          where: { projectId_key: { projectId, key: 'expenseCategories' } },
          update: { value: categories },
          create: { projectId, key: 'expenseCategories', value: categories },
        });
        await audit(tx, ctx, 'expense.categories_updated', projectId, { categories });
        if (company) {
          await tx.projectSetting.upsert({
            where: { projectId_key: { projectId, key: 'voucherCompany' } },
            update: { value: company },
            create: { projectId, key: 'voucherCompany', value: company },
          });
          await audit(tx, ctx, 'expense.voucher_company_updated', projectId, { company });
        }
        return { categories: readExpenseCategories(categories) };
      }),
  );

  endpoint(
    app,
    'get',
    root + '/expense-history',
    {
      permission: 'finance.read',
      summary: 'View historical purchase and sale expenses in their original records',
      query: pageQuery.pick({ page: true, limit: true, sort: true }).extend({
        source: z.enum(['PURCHASE', 'SALE']),
        unitId: uuid.optional(),
      }),
    },
    async (ctx, _body, query) => {
      const projectId = ctx.projectId;
      if (query.source === 'PURCHASE') {
        const where = {
          projectId,
          unitId: query.unitId,
          OR: [
            { otherCosts: { gt: 0 } },
            { taxes: { gt: 0 } },
            { legalFees: { gt: 0 } },
            { brokerage: { gt: 0 } },
          ],
        };
        const [items, total] = await db.$transaction([
          db.propertyPurchase.findMany({
            where,
            ...pagination(query),
            orderBy: [{ purchaseDate: query.sort }, { id: query.sort }],
            select: {
              id: true,
              reference: true,
              purchaseDate: true,
              status: true,
              expenseItems: true,
              otherCosts: true,
              taxes: true,
              legalFees: true,
              brokerage: true,
              unit: { select: { number: true } },
            },
          }),
          db.propertyPurchase.count({ where }),
        ]);
        return paged(
          items.map(
            ({
              purchaseDate,
              expenseItems,
              otherCosts,
              taxes,
              legalFees,
              brokerage,
              ...record
            }) => {
              const lines = Array.isArray(expenseItems)
                ? (expenseItems as { name: string; amount: string }[])
                : [];
              const extra = otherCosts.minus(sum(lines.map((item) => item.amount)));
              return {
                ...record,
                date: purchaseDate.toISOString().slice(0, 10),
                items: [
                  ...lines,
                  ...[
                    { name: 'Taxes and stamp duty', amount: taxes },
                    { name: 'Legal and documentation fees', amount: legalFees },
                    { name: 'Dealer commission', amount: brokerage },
                    { name: 'Other historical costs', amount: extra },
                  ]
                    .filter((item) => item.amount.gt(0))
                    .map((item) => ({ name: item.name, amount: item.amount.toFixed(2) })),
                ],
                amount: otherCosts.plus(taxes).plus(legalFees).plus(brokerage),
              };
            },
          ),
          total,
          query,
        );
      }
      const where = { unit: { projectId }, unitId: query.unitId, sellingExpensesTotal: { gt: 0 } };
      const [items, total] = await db.$transaction([
        db.booking.findMany({
          where,
          ...pagination(query),
          orderBy: [{ createdAt: query.sort }, { id: query.sort }],
          select: {
            id: true,
            reference: true,
            createdAt: true,
            status: true,
            sellingExpenseItems: true,
            sellingExpensesTotal: true,
            unit: { select: { number: true } },
          },
        }),
        db.booking.count({ where }),
      ]);
      return paged(
        items.map(({ createdAt, sellingExpenseItems, sellingExpensesTotal, ...record }) => ({
          ...record,
          date: createdAt,
          items: sellingExpenseItems,
          amount: sellingExpensesTotal,
        })),
        total,
        query,
      );
    },
  );

  endpoint(
    app,
    'get',
    root + '/expenses',
    {
      permission: 'finance.read',
      summary: 'List expenses, payables and acquisition transactions',
      query: pageQuery
        .extend({
          ...expensePaymentFilters,
          accountId: uuid.optional(),
          unitId: uuid.optional(),
          purchaseId: uuid.optional(),
          category: z.string().max(100).optional(),
          expenseType: expenseType.optional(),
          treatment: z
            .enum(['OPERATING', 'CAPITALIZED', 'SUPPLIER_SETTLEMENT', 'CUSTOMER_REFUND'])
            .optional(),
          method: paymentMethods.optional(),
        })
        .refine((q) => !q.from || !q.to || q.from <= q.to, 'Invalid date range'),
    },
    async (ctx, _body, query) => {
      const project = found(
        await db.project.findUnique({
          where: { id: ctx.projectId },
          select: { timezone: true },
        }),
      );
      const zone = project.timezone;
      const today = DateTime.now().setZone(zone).startOf('day');
      const where: Prisma.ExpenseWhereInput = {
        projectId: ctx.projectId,
        expenseAccountId: query.accountId,
        unitId:
          query.unitId ??
          (query.expenseType === 'GENERAL'
            ? null
            : query.expenseType === 'PROPERTY'
              ? { not: null }
              : undefined),
        purchaseId: query.purchaseId,
        category: query.category,
        ...expensePaymentWhere(query),
        treatment: query.treatment,
        status: query.status,
        ...(query.expenseType === 'GENERAL' && query.unitId
          ? { unitId: { equals: query.unitId, in: [] } }
          : {}),
        incurredAt: {
          gte: query.from
            ? DateTime.fromISO(query.from, { zone }).startOf('day').toJSDate()
            : undefined,
          lt: query.to
            ? DateTime.fromISO(query.to, { zone }).plus({ days: 1 }).startOf('day').toJSDate()
            : undefined,
        },
        ...expenseSearch(query.search),
      };
      const posted = [where, { status: 'POSTED' }];
      const [items, total, treatments, types, kinds, todays] = await db.$transaction(
        [
          db.expense.findMany({
            where,
            ...pagination(query),
            include: {
              expenseAccount: { select: { id: true, code: true, name: true } },
              paymentAccount: { select: { id: true, code: true, name: true } },
              unit: { select: { id: true, number: true } },
              purchase: { select: { id: true, reference: true, title: true } },
              vendor: { select: { id: true, name: true } },
              journal: { select: { id: true, reference: true } },
              document: ctx.actor.permissions.has('documents.read')
                ? { select: { name: true } }
                : false,
              dealerCommission: { select: { bookingId: true, requiresReview: true } },
            },
            orderBy: [{ incurredAt: query.sort }, { id: query.sort }],
          }),
          db.expense.count({ where }),
          db.expense.groupBy({
            by: ['treatment'],
            orderBy: { treatment: 'asc' },
            where: { AND: posted },
            _sum: { amount: true },
          }),
          db.expense.groupBy({
            by: ['unitId'],
            orderBy: { unitId: 'asc' },
            where: { AND: posted },
            _sum: { amount: true },
          }),
          db.expense.groupBy({
            by: ['kind', 'treatment'],
            orderBy: { kind: 'asc' },
            where: { AND: posted },
            _sum: { amount: true, paidAmount: true },
          }),
          db.expense.aggregate({
            where: {
              AND: [
                ...posted,
                {
                  incurredAt: {
                    gte: today.toJSDate(),
                    lt: today.plus({ days: 1 }).toJSDate(),
                  },
                },
              ],
            },
            _sum: { amount: true },
          }),
        ],
        { isolationLevel: 'RepeatableRead' },
      );
      return {
        ...paged(
          items.map((item) => ({
            ...item,
            ...expenseAmounts(item),
            expenseType: item.unitId ? 'PROPERTY' : 'GENERAL',
          })),
          total,
          query,
        ),
        summary: {
          ...Object.fromEntries(
            treatments.map((entry) => [entry.treatment, entry._sum?.amount?.toFixed(2) ?? '0.00']),
          ),
          total: sum(types.map((entry) => entry._sum?.amount ?? 0)).toFixed(2),
          property: sum(
            types.filter((entry) => entry.unitId).map((entry) => entry._sum?.amount ?? 0),
          ).toFixed(2),
          general: (types.find((entry) => !entry.unitId)?._sum?.amount ?? decimal(0)).toFixed(2),
          paid: sum(kinds.map((entry) => entry._sum?.paidAmount ?? 0)).toFixed(2),
          outstanding: sum(
            kinds.map((entry) =>
              decimal(entry._sum?.amount ?? 0).minus(entry._sum?.paidAmount ?? 0),
            ),
          ).toFixed(2),
          operating: sum(
            kinds
              .filter(
                (entry) =>
                  entry.treatment === 'OPERATING' && ['LEGACY', 'OPERATING'].includes(entry.kind),
              )
              .map((entry) => entry._sum?.amount ?? 0),
          ).toFixed(2),
          buybacks: sum(
            kinds
              .filter((entry) => entry.kind === 'BUYBACK')
              .map((entry) => entry._sum?.amount ?? 0),
          ).toFixed(2),
          refunds: sum(
            kinds
              .filter((entry) => entry.kind === 'CUSTOMER_REFUND')
              .map((entry) => entry._sum?.amount ?? 0),
          ).toFixed(2),
          today: todays._sum.amount?.toFixed(2) ?? '0.00',
        },
      };
    },
  );

  endpoint(
    app,
    'get',
    root + '/partners',
    { permission: 'finance.read', summary: 'List partners and current capital balances' },
    async (ctx) => {
      const partners = await db.partner.findMany({
        where: { projectId: ctx.projectId },
        include: { capitalAccount: true, transactions: { where: { status: 'POSTED' } } },
        orderBy: { name: 'asc' },
      });
      return partners.map(({ transactions, ...partner }) => ({
        ...partnerView(ctx, partner),
        contributions: sum(
          transactions
            .filter((entry) => entry.kind === 'CONTRIBUTION')
            .map((entry) => entry.amount),
        ).toFixed(2),
        withdrawals: sum(
          transactions.filter((entry) => entry.kind === 'WITHDRAWAL').map((entry) => entry.amount),
        ).toFixed(2),
        balance: sum(
          transactions.map((entry) =>
            entry.kind === 'CONTRIBUTION' ? entry.amount : entry.amount.negated(),
          ),
        ).toFixed(2),
      }));
    },
  );

  endpoint(
    app,
    'post',
    root + '/partners',
    {
      permission: 'finance.post',
      summary: 'Create a partner with a dedicated capital account',
      body: partnerBody,
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        requireState(
          !(await tx.partner.findFirst({
            where: { projectId: ctx.projectId, name: { equals: body.name, mode: 'insensitive' } },
          })),
          'DUPLICATE_PARTNER',
          'A partner with this name already exists.',
          409,
        );
        const code = await reference(tx, 'CAP');
        const account = await tx.account.create({
          data: {
            projectId: ctx.projectId,
            code,
            name: `${body.name} capital`,
            type: 'EQUITY',
            category: 'CAPITAL',
          },
        });
        const partner = await tx.partner.create({
          data: {
            ...(await partnerFields(tx, ctx, body)),
            projectId: ctx.projectId,
            capitalAccountId: account.id,
          },
          include: { capitalAccount: true },
        });
        await audit(tx, ctx, 'partner.created', partner.id, { capitalAccountId: account.id });
        return partnerView(ctx, partner);
      }),
  );

  endpoint(
    app,
    'get',
    root + '/partners/:id',
    { permission: 'finance.read', summary: 'Get a partner and capital transaction history' },
    async (ctx, _body, _query, req) =>
      partnerView(
        ctx,
        found(
          await db.partner.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
            include: {
              capitalAccount: true,
              transactions: {
                where: { status: { not: 'DELETED' } },
                include: { cashAccount: true, journal: { select: { reference: true } } },
                orderBy: { transactedAt: 'desc' },
              },
            },
          }),
        ),
      ),
  );

  endpoint(
    app,
    'get',
    root + '/capital-transactions',
    {
      permission: 'finance.read',
      summary: 'List partner capital contribution and withdrawal vouchers',
      query: pageQuery.extend({ partnerId: uuid.optional() }),
    },
    async (ctx, _body, query) => {
      const where = {
        projectId: ctx.projectId,
        partnerId: query.partnerId,
        status: query.status,
        AND: [{ status: { not: 'DELETED' } }],
        ...(query.from || query.to
          ? {
              transactedAt: {
                gte: query.from ? new Date(query.from) : undefined,
                lt: query.to ? new Date(`${query.to}T23:59:59.999Z`) : undefined,
              },
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.capitalTransaction.findMany({
          where,
          ...pagination(query),
          include: {
            partner: { select: { id: true, name: true } },
            cashAccount: { select: { id: true, code: true, name: true } },
            journal: { select: { id: true, reference: true } },
          },
          orderBy: [{ transactedAt: query.sort }, { id: query.sort }],
        }),
        db.capitalTransaction.count({ where }),
      ]);
      return paged(items, total, query);
    },
  );

  endpoint(
    app,
    'post',
    root + '/capital-transactions',
    {
      permission: 'finance.post',
      summary: 'Post a partner capital contribution or withdrawal',
      body: capitalBody,
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        const transactionId = randomUUID();
        const { partner, cash, journal } = await capitalPosting(tx, ctx, body, transactionId);
        const record = await tx.capitalTransaction.create({
          data: {
            id: transactionId,
            projectId: ctx.projectId,
            partnerId: partner.id,
            cashAccountId: cash.id,
            reference: await reference(tx, 'CPV'),
            kind: body.kind,
            amount: body.amount,
            transactedAt: new Date(body.transactedAt),
            description: body.description,
            journalId: journal.id,
            createdBy: ctx.actor.id,
          },
          include: {
            partner: { select: { id: true, name: true } },
            cashAccount: true,
            journal: true,
          },
        });
        await audit(tx, ctx, 'capital_transaction.posted', record.id, {
          kind: record.kind,
          amount: record.amount.toFixed(2),
        });
        return record;
      }),
  );

  endpoint(
    app,
    'get',
    root + '/capital-transactions/:id',
    {
      permission: 'finance.read',
      summary: 'View a partner transaction',
    },
    async (ctx, _b, _q, req) =>
      found(
        await db.capitalTransaction.findFirst({
          where: { id: id(req), projectId: ctx.projectId, status: { not: 'DELETED' } },
          include: {
            partner: { select: { id: true, name: true } },
            cashAccount: true,
            journal: { select: { id: true, reference: true } },
          },
        }),
      ),
  );
  endpoint(
    app,
    'patch',
    root + '/capital-transactions/:id',
    {
      permission: 'finance.reverse',
      summary: 'Edit a partner transaction and update its accounting entries',
      body: capitalBody.extend(capitalChange.shape),
    },
    async (ctx, { expectedJournalId, reason, ...body }, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('finance.post'),
          'FORBIDDEN',
          'Posting permission is required.',
          403,
        );
        await lock(tx, 'CapitalTransaction', id(req));
        const entry = found(
          await tx.capitalTransaction.findFirst({
            where: { id: id(req), projectId: ctx.projectId, status: { not: 'DELETED' } },
          }),
        );
        requireState(
          entry.status === 'POSTED',
          'TRANSACTION_NOT_POSTED',
          'Only posted transactions can be edited.',
          409,
        );
        requireState(
          entry.journalId === expectedJournalId,
          'TRANSACTION_CHANGED',
          'This transaction has changed. Refresh and review it before saving.',
          409,
        );
        const reversal = await reverseJournal(tx, ctx, entry.journalId, reason);
        const { journal } = await capitalPosting(
          tx,
          ctx,
          body,
          entry.journalId,
          'CAPITAL_TRANSACTION_EDIT',
        );
        const result = await tx.capitalTransaction.update({
          where: { id: entry.id },
          data: {
            ...body,
            transactedAt: new Date(body.transactedAt),
            journalId: journal.id,
          },
          include: {
            partner: { select: { id: true, name: true } },
            cashAccount: true,
            journal: true,
          },
        });
        await audit(tx, ctx, 'capital_transaction.updated', entry.id, {
          reason,
          previousJournalId: entry.journalId,
          reversalId: reversal.id,
          journalId: journal.id,
          before: {
            partnerId: entry.partnerId,
            cashAccountId: entry.cashAccountId,
            kind: entry.kind,
            amount: entry.amount.toFixed(2),
            transactedAt: entry.transactedAt,
            description: entry.description,
          },
          after: body,
        });
        return result;
      }),
  );
  endpoint(
    app,
    'delete',
    root + '/capital-transactions/:id',
    {
      permission: 'finance.reverse',
      summary: 'Delete a partner transaction and undo its accounting effect',
      body: capitalChange,
    },
    async (ctx, { expectedJournalId, reason }, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'CapitalTransaction', id(req));
        const entry = found(
          await tx.capitalTransaction.findFirst({
            where: { id: id(req), projectId: ctx.projectId, status: { not: 'DELETED' } },
          }),
        );
        requireState(
          entry.journalId === expectedJournalId,
          'TRANSACTION_CHANGED',
          'This transaction has changed. Refresh and review it before deleting.',
          409,
        );
        requireState(
          ['POSTED', 'REVERSED'].includes(entry.status),
          'TRANSACTION_STATUS',
          'This transaction cannot be deleted.',
          409,
        );
        const reversal =
          entry.status === 'POSTED' ? await reverseJournal(tx, ctx, entry.journalId, reason) : null;
        await tx.capitalTransaction.update({
          where: { id: entry.id },
          data: {
            status: 'DELETED',
            reversalId: reversal?.id ?? entry.reversalId,
          },
        });
        await audit(tx, ctx, 'capital_transaction.deleted', entry.id, {
          reason,
          reference: entry.reference,
          journalId: entry.journalId,
          reversalId: reversal?.id ?? entry.reversalId,
        });
        return { id: entry.id, deleted: true };
      }),
  );
  endpoint(
    app,
    'post',
    root + '/capital-transactions/:id/reverse',
    {
      permission: 'finance.reverse',
      summary: 'Reverse a partner capital transaction',
      body: z.object({ reason: z.string().trim().min(3).max(1000) }).strict(),
    },
    async (ctx, body, _query, req) =>
      transaction(async (tx) => {
        await lock(tx, 'CapitalTransaction', id(req));
        const entry = found(
          await tx.capitalTransaction.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
          }),
        );
        requireState(
          entry.status === 'POSTED',
          'ALREADY_REVERSED',
          'Transaction is already reversed.',
        );
        const reversal = await reverseJournal(tx, ctx, entry.journalId, body.reason);
        const result = await tx.capitalTransaction.update({
          where: { id: entry.id },
          data: { status: 'REVERSED', reversalId: reversal.id },
        });
        await audit(tx, ctx, 'capital_transaction.reversed', entry.id, { reason: body.reason });
        return result;
      }),
  );

  endpoint(
    app,
    'get',
    root + '/vendors/:id/statement',
    {
      permission: 'finance.read',
      summary: 'Get supplier purchases, payment history and outstanding balances',
    },
    async (ctx, _body, _query, req) => {
      const vendor = found(
        await db.vendor.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: {
            purchases: {
              where: { status: 'POSTED' },
              include: {
                unit: {
                  select: {
                    id: true,
                    number: true,
                    block: true,
                    size: true,
                    measurementUnit: true,
                    type: true,
                  },
                },
                payments: { where: { status: 'POSTED' }, orderBy: { paidAt: 'asc' } },
              },
              orderBy: { purchaseDate: 'asc' },
            },
            expenses: {
              where: { status: 'POSTED', kind: { not: 'LEGACY' } },
              include: {
                purchase: { select: { reference: true } },
                allocations: {
                  include: {
                    voucher: {
                      select: {
                        id: true,
                        reference: true,
                        paidAt: true,
                        method: true,
                        status: true,
                        paymentAccount: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
            supplierPayments: {
              where: { status: 'POSTED' },
              include: {
                purchase: { select: { reference: true } },
                paymentAccount: { select: { code: true, name: true } },
              },
              orderBy: { paidAt: 'asc' },
            },
          },
        }),
      );
      const purchases = vendor.purchases.map((purchase) => {
        const paid = sum([
          ...purchase.payments.map((payment) => payment.amount),
          ...vendor.expenses
            .filter((expense) => expense.purchaseId === purchase.id)
            .map((expense) => expense.paidAmount),
        ]);
        return {
          id: purchase.id,
          reference: purchase.reference,
          purchaseDate: purchase.purchaseDate.toISOString().slice(0, 10),
          title: purchase.title,
          propertyId: purchase.unit?.id ?? null,
          propertyNumber: purchase.unit?.number ?? null,
          unit: purchase.unit,
          fileReference: purchase.fileReference,
          purchaseAmount: purchase.price.toFixed(2),
          acquisitionCost: purchase.total.toFixed(2),
          paid: paid.toFixed(2),
          outstanding: purchase.price.minus(paid).toFixed(2),
        };
      });
      const purchaseAmount = sum(purchases.map((purchase) => purchase.purchaseAmount));
      const allocatedPayments = sum(purchases.map((purchase) => purchase.paid));
      const unallocatedPayments = sum(
        vendor.supplierPayments
          .filter((payment) => !payment.purchaseId)
          .map((payment) => payment.amount),
      );
      const allPayments = allocatedPayments.plus(unallocatedPayments);
      const supplierExpenses = vendor.expenses.filter(
        (expense) => expense.kind !== 'SUPPLIER_PAYMENT',
      );
      const expenseOutstanding = sum(
        supplierExpenses.map((expense) => expense.amount.minus(expense.paidAmount)),
      );
      return {
        project: await db.project.findUnique({
          where: { id: ctx.projectId },
          select: { name: true, marlaSquareFeet: true, currency: true, timezone: true },
        }),
        supplier: {
          id: vendor.id,
          name: vendor.name,
          category: vendor.category,
          phone: vendor.phone,
          email: vendor.email,
          address: vendor.address,
        },
        summary: {
          purchaseAmount: purchaseAmount.toFixed(2),
          allocatedPayments: allocatedPayments.toFixed(2),
          outstanding: purchaseAmount.minus(allocatedPayments).toFixed(2),
          unallocatedPayments: unallocatedPayments.toFixed(2),
          supplierLedgerBalance: purchaseAmount.minus(allPayments).toFixed(2),
          ...(supplierExpenses.length
            ? {
                expenseOutstanding: expenseOutstanding.toFixed(2),
                totalPayable: purchaseAmount.minus(allPayments).plus(expenseOutstanding).toFixed(2),
              }
            : {}),
        },
        purchases,
        payments: [
          ...vendor.supplierPayments,
          ...vendor.expenses.flatMap((expense) =>
            expense.allocations.map(({ voucher, amount }) => ({
              ...voucher,
              id: voucher.id + ':' + expense.id,
              amount,
              purchase: expense.purchase,
              expenseReference: expense.reference,
            })),
          ),
        ].sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime()),
        expenses: supplierExpenses.map((expense) => ({
          id: expense.id,
          reference: expense.reference,
          incurredAt: expense.incurredAt,
          category: expense.category,
          amount: expense.amount,
          paid: expense.paidAmount,
          outstanding: expense.amount.minus(expense.paidAmount),
        })),
      };
    },
  );

  endpoint(
    app,
    'get',
    root + '/units/:id/financial-summary',
    {
      permission: 'finance.read',
      summary: 'Get property purchase, supplier payment, expense, sale and receipt position',
    },
    async (ctx, _body, _query, req) => {
      const unit = found(
        await db.unit.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: {
            purchases: {
              where: { status: 'POSTED' },
              include: {
                vendor: { select: { id: true, name: true } },
                payments: { where: { status: 'POSTED' }, orderBy: { paidAt: 'asc' } },
              },
            },
            expenses: {
              where: { status: 'POSTED' },
              include: { expenseAccount: { select: { code: true, name: true } } },
              orderBy: { incurredAt: 'asc' },
            },
            bookings: {
              where: { status: { in: ['DRAFT', 'CONFIRMED'] }, boughtBackAt: null },
              include: {
                customer: { select: { id: true, name: true } },
                payments: { where: { status: 'CLEARED' }, orderBy: { paidAt: 'asc' } },
                installments: {
                  where: { superseded: false },
                  include: { allocations: { where: { reversedAt: null } } },
                },
              },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        }),
      );
      const purchase = unit.purchases[0];
      const paidToSupplier = sum([
        ...(purchase?.payments.map((payment) => payment.amount) ?? []),
        ...unit.expenses
          .filter(
            (expense) => expense.kind === 'SUPPLIER_PAYMENT' && expense.purchaseId === purchase?.id,
          )
          .map((expense) => expense.paidAmount),
      ]);
      const buybacks = unit.expenses
        .filter((expense) => expense.kind === 'BUYBACK')
        .sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));
      const currentBuyback = buybacks.find((expense) => expense.completedAt);
      const dealExpenses = unit.expenses.filter(
        (expense) =>
          ['LEGACY', 'OPERATING', 'CAPITALIZED'].includes(expense.kind) &&
          (!currentBuyback?.completedAt || expense.incurredAt >= currentBuyback.completedAt),
      );
      const booking = unit.bookings[0];
      const received = sum(booking?.payments.map((payment) => payment.amount) ?? []);
      const receivable = sum(
        booking?.installments.map((installment) =>
          installment.amount.minus(
            sum(installment.allocations.map((allocation) => allocation.amount)),
          ),
        ) ?? [],
      );
      const operatingExpenses = sum(
        dealExpenses
          .filter((expense) => expense.treatment === 'OPERATING')
          .map((expense) => expense.amount),
      );
      const capitalizedCosts = sum(
        dealExpenses
          .filter((expense) => expense.treatment === 'CAPITALIZED')
          .map((expense) => expense.amount),
      );
      const acquisitionCost = currentBuyback?.amount ?? purchase?.total ?? decimal(0);
      const propertyCost = acquisitionCost.plus(capitalizedCosts);
      const sellingCosts = (booking?.brokerageFee ?? decimal(0)).plus(
        booking?.sellingExpensesTotal ?? 0,
      );
      const totalDealCost = propertyCost.plus(sellingCosts).plus(operatingExpenses);
      return {
        property: {
          id: unit.id,
          number: unit.number,
          type: unit.type,
          status: unit.status,
        },
        purchase: purchase
          ? {
              id: purchase.id,
              reference: purchase.reference,
              supplier: purchase.vendor,
              purchasePrice: purchase.price.toFixed(2),
              acquisitionCost: purchase.total.toFixed(2),
              paidToSupplier: paidToSupplier.toFixed(2),
              supplierOutstanding: purchase.price.minus(paidToSupplier).toFixed(2),
              payments: purchase.payments,
            }
          : null,
        buybacks,
        expenses: {
          operating: operatingExpenses.toFixed(2),
          capitalized: capitalizedCosts.toFixed(2),
          records: unit.expenses,
        },
        sale: booking
          ? {
              id: booking.id,
              reference: booking.reference,
              customer: booking.customer,
              saleAmount: booking.total.toFixed(2),
              brokerName: booking.brokerName,
              brokerageFee: booking.brokerageFee.toFixed(2),
              sellingExpenseItems: booking.sellingExpenseItems,
              sellingExpensesTotal: booking.sellingExpensesTotal.toFixed(2),
              received: received.toFixed(2),
              outstanding: receivable.toFixed(2),
              payments: booking.payments,
            }
          : null,
        profitability: {
          propertyCost: propertyCost.toFixed(2),
          sellingCosts: sellingCosts.toFixed(2),
          totalDealCost: totalDealCost.toFixed(2),
          projectedProfit: booking ? booking.total.minus(totalDealCost).toFixed(2) : null,
          realizedProfit:
            booking?.status === 'CONFIRMED' && received.gte(booking.total)
              ? booking.total.minus(totalDealCost).toFixed(2)
              : null,
          operatingExpenses: operatingExpenses.toFixed(2),
        },
      };
    },
  );
}
