import { randomUUID } from 'node:crypto';
import { Prisma, type Expense } from '@prisma/client';
import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Context } from '../../common/context.js';
import { found, requireState } from '../../common/errors.js';
import { uuid } from '../../common/http.js';
import { decimal, positiveMoney, sum } from '../../common/money.js';
import { audit, reference } from '../../common/operations.js';
import { lock, type Tx } from '../../database/client.js';
import { scopedUnit, unitState } from '../inventory/service.js';
import {
  expenseMethod,
  readExpenseCategories,
  specialCategories,
  voucherCompany,
} from './expense-config.js';
import { mappedAccount, postJournal, reverseJournal } from './service.js';

export const expenseKind = z.enum([
  'DEALER_COMMISSION',
  'OPERATING',
  'CAPITALIZED',
  'BUYBACK',
  'CUSTOMER_REFUND',
  'SUPPLIER_PAYMENT',
]);
export const payeeType = z.enum(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'AGENT', 'OTHER']);
export const paymentState = z.enum(['DRAFT', 'PENDING', 'PARTIAL', 'PAID', 'REVERSED']);
const note = z.string().trim().max(1000).default('');
const paymentFields = z
  .object({
    paymentAccountId: uuid,
    method: expenseMethod,
    paidAt: z.iso.date(),
    transactionReference: z.string().trim().min(1).max(200).optional(),
    remarks: note,
    receivedBy: z.string().trim().max(200).default(''),
  })
  .strict();

export const voucherInput = paymentFields.extend({
  allocations: z
    .array(z.object({ expenseId: uuid, amount: positiveMoney }).strict())
    .min(1)
    .max(50)
    .refine(
      (items) => new Set(items.map((item) => item.expenseId)).size === items.length,
      'Select each expense once.',
    ),
});
export const expenseInput = z
  .object({
    kind: expenseKind.default('OPERATING'),
    category: z.string().trim().min(2).max(100),
    title: z.string().trim().min(2).max(200),
    description: note,
    remarks: note,
    payeeType,
    payeeId: uuid.optional(),
    payeeName: z.string().trim().min(2).max(200).optional(),
    unitId: uuid.optional(),
    bookingId: uuid.optional(),
    purchaseId: uuid.optional(),
    refundPaymentId: uuid.optional(),
    cancellationRefundId: uuid.optional(),
    amount: positiveMoney,
    incurredAt: z.iso.date(),
    expenseAccountId: uuid.optional(),
    attachmentIds: z
      .array(uuid)
      .max(20)
      .transform((ids) => [...new Set(ids)])
      .optional(),
  })
  .strict();
export const expenseSaveInput = expenseInput
  .extend({
    draft: z.boolean().default(false),
    initialPayment: paymentFields.extend({ amount: positiveMoney }).optional(),
  })
  .refine(
    (input) =>
      !input.initialPayment ||
      (!input.draft && decimal(input.initialPayment.amount).lte(input.amount)),
    'The initial payment must be within the expense amount and requires posting.',
  );

type ExpenseInput = z.infer<typeof expenseInput>;

export const draftPayeeSelect = { id: true, name: true } as const;

function permission(ctx: Context, key: string) {
  requireState(
    ctx.actor.permissions.has(key),
    'FORBIDDEN',
    'You do not have permission for this operation.',
    403,
  );
}

export function projectDate(day: string, zone: string) {
  return DateTime.fromISO(day, { zone }).startOf('day').toJSDate();
}

function validateDay(day: string, zone: string) {
  requireState(
    day <= DateTime.now().setZone(zone).toISODate()!,
    'FUTURE_DATE',
    'Choose today or an earlier date.',
    422,
  );
  return projectDate(day, zone);
}

function accountingDay(day: string, zone: string) {
  // Keep the project day and the UTC accounting-period day aligned.
  const start = Date.parse(day + 'T00:00:00.000Z');
  const noon = DateTime.fromISO(day, { zone }).set({ hour: 12 }).toMillis();
  return new Date(Math.max(start, Math.min(noon, start + 86399999)));
}

async function systemAccount(
  tx: Tx,
  ctx: Context,
  code: string,
  name: string,
  type: 'ASSET' | 'LIABILITY' | 'EXPENSE',
  category: string,
) {
  const account = await tx.account.upsert({
    where: { projectId_code: { projectId: ctx.projectId, code } },
    create: { projectId: ctx.projectId, code, name, type, category },
    update: {},
  });
  requireState(
    account.active && account.type === type,
    'INVALID_ACCOUNT',
    name + ' must be an active ' + type.toLowerCase() + ' account.',
    422,
  );
  return account.id;
}

const inventory = (tx: Tx, ctx: Context) =>
  systemAccount(
    tx,
    ctx,
    'SYS-PROPERTY-INVENTORY',
    'Property acquisition inventory',
    'ASSET',
    'PURCHASE',
  );

async function resolvePayee(tx: Tx, ctx: Context, input: ExpenseInput, commission = false) {
  const { payeeId: id, payeeType: type, payeeName, kind } = input;
  const projectId = ctx.projectId;
  requireState(
    !(id && payeeName) && (!!id || !!payeeName) && !(type === 'OTHER' && id),
    'INVALID_PAYEE',
    'Select a payee or enter the payee name.',
    422,
  );
  if (kind === 'BUYBACK' || kind === 'CUSTOMER_REFUND') {
    requireState(
      type === 'CUSTOMER' && id,
      'CUSTOMER_REQUIRED',
      'Select the customer for this transaction.',
      422,
    );
  }
  if (kind === 'SUPPLIER_PAYMENT') {
    requireState(
      type === 'SUPPLIER' && id,
      'SUPPLIER_REQUIRED',
      'Select the supplier for this transaction.',
      422,
    );
  }
  if (!id)
    return {
      payeeKey: type + ':' + payeeName!.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' '),
      paidTo: payeeName!,
      payeeDetails: null,
    };
  let party: { name: string; phone?: string | null; email?: string | null; reference?: string };
  switch (type) {
    case 'CUSTOMER':
      permission(ctx, 'customers.read');
      party = found(
        await tx.customer.findFirst({
          where: { id, projectId },
          select: { name: true, phone: true, email: true, reference: true },
        }),
      );
      break;
    case 'SUPPLIER':
      party = found(
        await tx.vendor.findFirst({
          where: { id, projectId },
          select: { name: true, phone: true, email: true },
        }),
      );
      break;
    case 'EMPLOYEE':
      party = found(
        await tx.user.findFirst({
          where: { id, accountType: 'STAFF', active: true, projects: { some: { projectId } } },
          select: { name: true },
        }),
      );
      break;
    case 'AGENT':
      if (!commission) permission(ctx, 'dealers.read');
      party = found(
        await tx.dealer.findFirst({
          where: { id, projectId },
          select: { name: true, phone: true },
        }),
      );
      break;
    default:
      throw new Error('Unexpected payee type');
  }
  return {
    payeeKey: type + ':' + id,
    paidTo: party.name,
    payeeDetails: [party.reference, party.phone, party.email].filter(Boolean).join(' · ') || null,
  };
}

export const buybackUnitStates = ['SOLD', 'POSSESSED'] as const;
export function eligibleBuybackWhere(
  projectId: string,
  customerId: string,
): Prisma.BookingWhereInput {
  return {
    status: 'CONFIRMED',
    boughtBackAt: null,
    unit: { projectId, status: { in: [...buybackUnitStates] } },
    owners: {
      some: { customerId, share: 100, validTo: null },
      none: { customerId: { not: customerId }, validTo: null },
    },
    outgoingExpenses: { none: { kind: 'BUYBACK', status: 'POSTED' } },
    payments: { none: { status: 'PENDING' } },
    cancellation: { isNot: { status: { in: ['PENDING', 'APPROVED'] } } },
  };
}

export async function saleIsPaid(tx: Tx, booking: { id: string; total: Prisma.Decimal }) {
  const allocated = await tx.paymentAllocation.aggregate({
    where: {
      installment: { bookingId: booking.id, superseded: false },
      reversedAt: null,
      payment: { status: 'CLEARED' },
    },
    _sum: { amount: true },
  });
  return decimal(allocated._sum.amount ?? 0).gte(booking.total);
}

async function buybackSale(
  tx: Tx,
  ctx: Context,
  bookingId: string,
  customerId: string,
  expenseId?: string,
) {
  await lock(tx, 'Booking', bookingId);
  const criteria = eligibleBuybackWhere(ctx.projectId, customerId);
  const booking = found(
    await tx.booking.findFirst({
      where: {
        ...criteria,
        id: bookingId,
        outgoingExpenses: {
          none: {
            kind: 'BUYBACK',
            status: 'POSTED',
            id: expenseId ? { not: expenseId } : undefined,
          },
        },
      },
      include: { unit: true, owners: { where: { validTo: null } } },
    }),
    'Choose a sold property currently owned in full by this customer.',
  );
  await scopedUnit(tx, ctx, booking.unitId);
  requireState(
    await saleIsPaid(tx, booking),
    'SALE_NOT_PAID',
    'The original sale must be fully paid.',
    422,
  );
  return booking;
}

export async function reservedRefundAmount(tx: Tx, paymentId: string) {
  const result = await tx.expense.aggregate({
    where: { refundPaymentId: paymentId, kind: 'CUSTOMER_REFUND', status: 'POSTED' },
    _sum: { amount: true },
  });
  return decimal(result._sum.amount ?? 0);
}

export async function reservedBookingRefunds(tx: Tx, bookingId: string) {
  const result = await tx.expense.aggregate({
    where: { bookingId, refundPaymentId: { not: null }, kind: 'CUSTOMER_REFUND', status: 'POSTED' },
    _sum: { amount: true },
  });
  return decimal(result._sum.amount ?? 0);
}

export async function requireRefundOutsideVouchers(tx: Tx, refundId: string) {
  requireState(
    !(await tx.expense.count({ where: { cancellationRefundId: refundId, status: 'POSTED' } })),
    'REFUND_ASSIGNED_TO_VOUCHERS',
    'This refund is managed in Expenses. Use its vouchers for settlement or reversal.',
    409,
  );
}

async function cancellationRefund(tx: Tx, ctx: Context, refundId: string, customerId: string) {
  const refund = found(
    await tx.refund.findFirst({
      where: {
        id: refundId,
        cancellation: { booking: { customerId, unit: { projectId: ctx.projectId } } },
      },
      include: { cancellation: { include: { booking: { select: { unitId: true } } } } },
    }),
    'Choose a cancellation refund for this customer.',
  );
  await lock(tx, 'Cancellation', refund.cancellationId);
  await lock(tx, 'Refund', refund.id);
  requireState(
    refund.status === 'PENDING' && refund.cancellation.status === 'COMPLETED',
    'REFUND_NOT_PENDING',
    'Choose an unpaid refund from a completed cancellation.',
    422,
  );
  await requireRefundOutsideVouchers(tx, refund.id);
  return refund;
}

export async function supplierExpensePosition(tx: Tx, purchaseId: string) {
  const result = await tx.expense.aggregate({
    where: { purchaseId, kind: 'SUPPLIER_PAYMENT', status: 'POSTED' },
    _sum: { amount: true, paidAmount: true },
  });
  return { reserved: decimal(result._sum.amount ?? 0), paid: decimal(result._sum.paidAmount ?? 0) };
}

export async function saveExpense(
  tx: Tx,
  ctx: Context,
  input: ExpenseInput,
  draft: boolean,
  existingId?: string,
  commissionId?: string,
) {
  const { projectId } = ctx;
  const existing = existingId ? await scopedExpense(tx, ctx, existingId) : null;
  requireState(
    !existing || existing.status === 'DRAFT',
    'EXPENSE_NOT_DRAFT',
    'Only drafts can be edited.',
  );
  const project = found(
    await tx.project.findUnique({ where: { id: projectId }, select: { timezone: true } }),
  );
  const incurredAt = validateDay(input.incurredAt, project.timezone);
  const commission = commissionId
    ? found(
        await tx.dealerCommission.findFirst({
          where: { id: commissionId, dealer: { projectId }, booking: { status: 'CONFIRMED' } },
          include: { booking: true },
        }),
      )
    : null;
  requireState(
    input.kind !== 'DEALER_COMMISSION' ||
      (commission &&
        !draft &&
        input.payeeType === 'AGENT' &&
        input.payeeId === commission.dealerId &&
        decimal(input.amount).eq(commission.amount)),
    'COMMISSION_MANAGED',
    'Create and adjust dealer commission from the booking commission panel.',
    422,
  );
  const setting = await tx.projectSetting.findUnique({
    where: { projectId_key: { projectId, key: 'expenseCategories' } },
  });
  const category = found(
    readExpenseCategories(setting?.value).find(
      ({ name }) => name.toLowerCase() === input.category.toLowerCase(),
    ),
    'Choose an expense category configured for this project.',
  );
  const expectedKind = Object.entries(specialCategories).find(
    ([, name]) => name === category.name,
  )?.[0];
  requireState(
    expectedKind ? input.kind === expectedKind : ['OPERATING', 'CAPITALIZED'].includes(input.kind),
    'INVALID_EXPENSE_KIND',
    'Select the transaction type that matches this category.',
    422,
  );
  const party = await resolvePayee(tx, ctx, input, Boolean(commission));
  if (!commission && category.name === 'Agent Commission' && input.payeeId && input.unitId) {
    requireState(
      !(await tx.dealerCommission.count({
        where: {
          dealerId: input.payeeId,
          booking: { unitId: input.unitId, unit: { projectId } },
          expense: { status: 'POSTED' },
        },
      })),
      'COMMISSION_ALREADY_RECORDED',
      'This booking already has a commission expense. Use its payment voucher or commission adjustment instead.',
      409,
    );
  }
  if (input.attachmentIds?.length || (existing && input.attachmentIds)) {
    permission(ctx, 'documents.read');
    requireState(
      (await tx.document.count({
        where: {
          id: { in: input.attachmentIds ?? [] },
          projectId,
          portalVisible: false,
          allProjectCustomers: false,
          customerId: null,
          bookingId: null,
          userId: null,
        },
      })) === input.attachmentIds!.length,
      'INVALID_EXPENSE_ATTACHMENTS',
      'Choose private documents from this project.',
      422,
    );
  }

  const id = existingId ?? randomUUID();
  const vendorId = input.payeeType === 'SUPPLIER' ? input.payeeId : undefined;
  const amount = decimal(input.amount);
  let unitId = input.unitId;
  let bookingId: string | undefined = commission?.bookingId;
  if (commission) unitId = commission.booking.unitId;
  let purchaseId: string | undefined;
  let refundPaymentId: string | undefined;
  let cancellationRefundId: string | undefined;
  let expenseAccountId: string | undefined;
  let payableAccountId: string | undefined;
  if (input.kind === 'DEALER_COMMISSION') {
    expenseAccountId = await systemAccount(
      tx,
      ctx,
      'SYS-DEALER-COMMISSION',
      'Dealer commission expense',
      'EXPENSE',
      'EXPENSE',
    );
  } else if (input.kind === 'BUYBACK') {
    permission(ctx, 'bookings.read');
    permission(ctx, 'payments.read');
    requireState(input.bookingId, 'SALE_REQUIRED', 'Choose the original sale.', 422);
    const sale = await buybackSale(tx, ctx, input.bookingId!, input.payeeId!);
    requireState(
      !sale.confirmedAt ||
        incurredAt >=
          projectDate(
            DateTime.fromJSDate(sale.confirmedAt).setZone(project.timezone).toISODate()!,
            project.timezone,
          ),
      'BUYBACK_DATE_BEFORE_SALE',
      'The buyback date must be on or after the original sale.',
      422,
    );
    bookingId = sale.id;
    unitId = sale.unitId;
    if (!draft)
      expenseAccountId = await systemAccount(
        tx,
        ctx,
        'SYS-BUYBACK-IN-PROGRESS',
        'Buybacks awaiting ownership transfer',
        'ASSET',
        'PURCHASE',
      );
  } else if (input.kind === 'CUSTOMER_REFUND') {
    permission(ctx, 'refunds.approve');
    permission(ctx, 'payments.read');
    requireState(
      Boolean(input.refundPaymentId) !== Boolean(input.cancellationRefundId),
      'REFUND_SOURCE_REQUIRED',
      'Choose either an unused receipt credit or a pending cancellation refund.',
      422,
    );
    if (input.cancellationRefundId) {
      const refund = await cancellationRefund(tx, ctx, input.cancellationRefundId, input.payeeId!);
      requireState(
        amount.eq(refund.amount),
        'CANCELLATION_REFUND_AMOUNT',
        'Use the approved refund amount and split it across payment vouchers if needed.',
        422,
      );
      requireState(
        !refund.cancellation.completedAt ||
          input.incurredAt >=
            DateTime.fromJSDate(refund.cancellation.completedAt)
              .setZone(project.timezone)
              .toISODate()!,
        'REFUND_BEFORE_CANCELLATION',
        'The refund date must be on or after the cancellation date.',
        422,
      );
      bookingId = refund.cancellation.bookingId;
      unitId = refund.cancellation.booking.unitId;
      cancellationRefundId = refund.id;
    } else {
      const payment = found(
        await tx.payment.findFirst({
          where: {
            id: input.refundPaymentId,
            payerId: input.payeeId,
            status: 'CLEARED',
            booking: { unit: { projectId }, status: 'CONFIRMED', boughtBackAt: null },
          },
          include: { booking: true, allocations: { where: { reversedAt: null } } },
        }),
        'Choose a cleared payment from this customer.',
      );
      await lock(tx, 'Booking', payment.bookingId);
      await lock(tx, 'Payment', payment.id);
      requireState(
        !(await tx.cancellation.count({
          where: {
            bookingId: payment.bookingId,
            status: { in: ['PENDING', 'APPROVED', 'COMPLETED'] },
          },
        })),
        'CANCELLATION_REFUND_EXISTS',
        'Use the booking cancellation workflow for this refund.',
        422,
      );
      requireState(
        input.incurredAt >=
          DateTime.fromJSDate(payment.paidAt).setZone(project.timezone).toISODate()!,
        'REFUND_BEFORE_RECEIPT',
        'The refund date must be on or after the receipt date.',
        422,
      );
      const available = payment.amount
        .minus(sum(payment.allocations.map((item) => item.amount)))
        .minus(await reservedRefundAmount(tx, payment.id));
      requireState(
        amount.lte(available),
        'REFUND_LIMIT',
        'The unused credit on this payment is ' + available.toFixed(2) + '.',
        422,
      );
      bookingId = payment.bookingId;
      refundPaymentId = payment.id;
      unitId = payment.booking.unitId;
    }
    if (!draft) expenseAccountId = await mappedAccount(tx, projectId, 'advances');
  } else if (input.kind === 'SUPPLIER_PAYMENT') {
    requireState(
      input.purchaseId,
      'PURCHASE_REQUIRED',
      'Choose the supplier purchase to settle.',
      422,
    );
    await lock(tx, 'PropertyPurchase', input.purchaseId!);
    const purchase = found(
      await tx.propertyPurchase.findFirst({
        where: { id: input.purchaseId, projectId, vendorId, status: 'POSTED' },
      }),
      'Choose a posted purchase from this supplier.',
    );
    const [legacy, central] = await Promise.all([
      tx.supplierPayment.aggregate({
        where: { purchaseId: purchase.id, status: 'POSTED' },
        _sum: { amount: true },
      }),
      supplierExpensePosition(tx, purchase.id),
    ]);
    const available = purchase.price.minus(legacy._sum.amount ?? 0).minus(central.reserved);
    requireState(
      amount.lte(available),
      'PAYMENT_EXCEEDS_PURCHASE_BALANCE',
      'The unreserved purchase balance is ' + available.toFixed(2) + '.',
      422,
    );
    requireState(
      input.incurredAt >= purchase.purchaseDate.toISOString().slice(0, 10),
      'PAYMENT_BEFORE_PURCHASE',
      'The payable date must be on or after the purchase date.',
      422,
    );
    purchaseId = purchase.id;
    unitId = purchase.unitId ?? undefined;
    if (!draft)
      payableAccountId = await systemAccount(
        tx,
        ctx,
        'SYS-SELLER-PAYABLES',
        'Property seller payables',
        'LIABILITY',
        'SUPPLIER',
      );
  } else {
    if (unitId)
      found(await tx.unit.findFirst({ where: { id: unitId, projectId }, select: { id: true } }));
    if (input.kind === 'CAPITALIZED') {
      requireState(
        unitId,
        'PROPERTY_REQUIRED',
        'Choose the property for this capitalized cost.',
        422,
      );
      if (input.expenseAccountId) {
        const account = found(
          await tx.account.findFirst({
            where: {
              id: input.expenseAccountId,
              projectId,
              type: 'ASSET',
              active: true,
              banks: { none: {} },
            },
            select: { id: true },
          }),
          'Choose an active property asset account.',
        );
        requireState(
          account.id !== (await mappedAccount(tx, projectId, 'cash')),
          'INVALID_PROPERTY_ASSET',
          'Choose a property asset account.',
          422,
        );
        expenseAccountId = account.id;
      } else if (!draft) {
        expenseAccountId = await inventory(tx, ctx);
      }
    } else {
      const requested = category.accountId ?? input.expenseAccountId;
      if (requested) {
        expenseAccountId = found(
          await tx.account.findFirst({
            where: { id: requested, projectId, type: 'EXPENSE', active: true },
            select: { id: true },
          }),
          'Choose an active expense account for this project.',
        ).id;
      } else if (!draft) {
        expenseAccountId = await systemAccount(
          tx,
          ctx,
          'SYS-OPERATING-EXPENSE',
          'Operating expenses',
          'EXPENSE',
          'INDIRECT_EXPENSE',
        );
      }
    }
  }
  let journalId: string | undefined;
  if (!draft && expenseAccountId) {
    payableAccountId = await systemAccount(
      tx,
      ctx,
      'SYS-EXPENSE-PAYABLES',
      'Expenses payable',
      'LIABILITY',
      'LIABILITY',
    );
    journalId = (
      await postJournal(tx, ctx, {
        source:
          input.kind === 'BUYBACK'
            ? 'PROPERTY_BUYBACK'
            : input.kind === 'CUSTOMER_REFUND'
              ? 'CUSTOMER_REFUND_PAYABLE'
              : 'EXPENSE',
        sourceId: id,
        description: input.title,
        postedAt: accountingDay(input.incurredAt, project.timezone),
        lines: [
          { accountId: expenseAccountId, debit: amount, credit: 0, vendorId },
          { accountId: payableAccountId, debit: 0, credit: amount, vendorId },
        ],
      })
    ).id;
  }

  const treatment = {
    DEALER_COMMISSION: 'OPERATING',
    OPERATING: 'OPERATING',
    CAPITALIZED: 'CAPITALIZED',
    BUYBACK: 'CAPITALIZED',
    SUPPLIER_PAYMENT: 'SUPPLIER_SETTLEMENT',
    CUSTOMER_REFUND: 'CUSTOMER_REFUND',
  }[input.kind];
  const data = {
    ...party,
    category: category.name,
    title: input.title,
    description: input.description,
    remarks: input.remarks,
    amount,
    incurredAt,
    kind: input.kind,
    treatment,
    payeeType: input.payeeType,
    payeeId: input.payeeId ?? null,
    vendorId: vendorId ?? null,
    bookingId: bookingId ?? null,
    unitId: unitId ?? null,
    purchaseId: purchaseId ?? null,
    refundPaymentId: refundPaymentId ?? null,
    cancellationRefundId: cancellationRefundId ?? null,
    expenseAccountId: expenseAccountId ?? null,
    payableAccountId: payableAccountId ?? null,
    journalId: journalId ?? null,
    status: draft ? 'DRAFT' : 'POSTED',
    paymentStatus: draft ? 'DRAFT' : 'PENDING',
  };
  const expense = existing
    ? await tx.expense.update({
        where: { id },
        data: {
          ...data,
          attachments: input.attachmentIds
            ? {
                deleteMany: { documentId: { notIn: input.attachmentIds } },
                createMany: {
                  data: input.attachmentIds.map((documentId) => ({ documentId })),
                  skipDuplicates: true,
                },
              }
            : undefined,
        },
      })
    : await tx.expense.create({
        data: {
          ...data,
          id,
          projectId,
          createdBy: ctx.actor.id,
          reference: await reference(tx, 'EXP'),
          attachments: {
            create: (input.attachmentIds ?? []).map((documentId) => ({ documentId })),
          },
        },
      });
  await audit(tx, ctx, draft ? 'expense.draft_saved' : 'expense.posted', id, {
    kind: input.kind,
    amount: input.amount,
    journalId,
  });
  return expense;
}

async function scopedExpense(tx: Tx, ctx: Context, id: string) {
  await lock(tx, 'Expense', id);
  return found(await tx.expense.findFirst({ where: { id, projectId: ctx.projectId } }));
}

export function allocateExpensePayments(
  expenses: Expense[],
  items: z.infer<typeof voucherInput>['allocations'],
) {
  const payee = expenses[0];
  requireState(
    payee?.payeeKey &&
      expenses.length === items.length &&
      expenses.every(
        (expense) =>
          expense.projectId === payee.projectId &&
          expense.payeeKey === payee.payeeKey &&
          expense.status === 'POSTED' &&
          expense.payableAccountId,
      ),
    'INVALID_VOUCHER_EXPENSES',
    'Choose posted expenses for the same payee and project.',
    422,
  );
  return items.map(({ expenseId, amount }) => {
    const expense = found(expenses.find((record) => record.id === expenseId));
    const after = expense.paidAmount.plus(amount);
    requireState(
      after.lte(expense.amount),
      'EXPENSE_OVERPAYMENT',
      expense.reference +
        ' has ' +
        expense.amount.minus(expense.paidAmount).toFixed(2) +
        ' remaining.',
      422,
    );
    return { expense, amount: decimal(amount), after };
  });
}

export const voucherDetails = {
  paymentAccount: { select: { name: true } },
  reversal: { select: { reference: true, description: true, postedAt: true } },
  allocations: {
    orderBy: { expense: { reference: 'asc' } },
    include: {
      expense: {
        select: {
          id: true,
          title: true,
          reference: true,
          amount: true,
          category: true,
          kind: true,
        },
      },
    },
  },
} satisfies Prisma.PaymentVoucherInclude;

export async function postVoucher(tx: Tx, ctx: Context, input: z.infer<typeof voucherInput>) {
  const ids = input.allocations.map((item) => item.expenseId).sort();
  const expenses = [];
  for (const id of ids) expenses.push(await scopedExpense(tx, ctx, id));
  const allocations = allocateExpensePayments(expenses, input.allocations);
  for (const expense of expenses) {
    const commission = await tx.dealerCommission.findUnique({
      where: { expenseId: expense.id },
      include: { booking: { select: { status: true } } },
    });
    if (commission)
      requireState(
        !commission.requiresReview &&
          (commission.booking.status === 'CONFIRMED' || commission.keepOnCancellation),
        'COMMISSION_REVIEW_REQUIRED',
        'Review this dealer commission before making a payment.',
        409,
      );
  }
  const payee = expenses[0]!;
  const project = found(
    await tx.project.findUnique({
      where: { id: ctx.projectId },
      select: {
        name: true,
        address: true,
        phone: true,
        email: true,
        timezone: true,
        currency: true,
      },
    }),
  );
  const companySetting = await tx.projectSetting.findUnique({
    where: { projectId_key: { projectId: ctx.projectId, key: 'voucherCompany' } },
  });
  const company = companySetting ? voucherCompany.parse(companySetting.value) : null;
  const paidAt = validateDay(input.paidAt, project.timezone);
  requireState(
    expenses.every((expense) => paidAt >= expense.incurredAt),
    'PAYMENT_BEFORE_EXPENSE',
    'Use a payment date on or after each expense date.',
    422,
  );
  const cash = await mappedAccount(tx, ctx.projectId, 'cash');
  const bank = await tx.bankAccount.findFirst({
    where: { projectId: ctx.projectId, accountId: input.paymentAccountId },
  });
  requireState(
    input.method === 'CASH'
      ? input.paymentAccountId === cash
      : input.method === 'OTHER'
        ? input.paymentAccountId === cash || bank
        : bank,
    'INVALID_PAYMENT_ACCOUNT',
    'Choose a cash or bank account for this payment method.',
    422,
  );
  if (['BANK_TRANSFER', 'CHEQUE'].includes(input.method)) {
    requireState(
      input.transactionReference,
      'PAYMENT_REFERENCE_REQUIRED',
      'Enter the bank transfer reference or cheque number.',
      422,
    );
    const paymentReference = {
      projectId: ctx.projectId,
      paymentAccountId: input.paymentAccountId,
      method: input.method,
      status: 'POSTED',
      transactionReference: { equals: input.transactionReference, mode: 'insensitive' as const },
    };
    const duplicates = await Promise.all([
      tx.paymentVoucher.count({ where: paymentReference }),
      tx.supplierPayment.count({ where: paymentReference }),
    ]);
    requireState(
      duplicates.every((count) => !count),
      'DUPLICATE_PAYMENT_REFERENCE',
      'This bank reference or cheque number is already on a posted voucher.',
      409,
    );
  }
  const id = randomUUID();
  const amount = sum(allocations.map((entry) => entry.amount));
  requireState(
    amount.lt('10000000000000000'),
    'VOUCHER_AMOUNT_TOO_LARGE',
    'Use multiple vouchers for this payment amount.',
    422,
  );
  const ref = await reference(tx, 'PV');
  const journal = await postJournal(tx, ctx, {
    source: 'EXPENSE_VOUCHER',
    sourceId: id,
    description: ref + ' · ' + payee.paidTo,
    postedAt: accountingDay(input.paidAt, project.timezone),
    lines: [
      ...allocations.map(({ expense, amount }) => ({
        accountId: expense.payableAccountId!,
        vendorId: expense.vendorId,
        debit: amount,
        credit: 0,
      })),
      { accountId: input.paymentAccountId, debit: 0, credit: amount },
    ],
  });
  const actor = found(
    await tx.user.findUnique({ where: { id: ctx.actor.id }, select: { name: true } }),
  );
  const voucher = await tx.paymentVoucher.create({
    data: {
      id,
      projectId: ctx.projectId,
      reference: ref,
      payeeKey: payee.payeeKey!,
      payeeType: payee.payeeType!,
      payeeName: payee.paidTo!,
      payeeDetails: payee.payeeDetails,
      paymentAccountId: input.paymentAccountId,
      method: input.method,
      paidAt,
      transactionReference: input.transactionReference,
      remarks: input.remarks,
      amount,
      createdBy: ctx.actor.id,
      company: {
        name: company?.name || project.name,
        projectName: project.name,
        address: company?.address || project.address,
        phone: company?.phone || project.phone,
        email: company?.email || project.email,
        timezone: project.timezone,
        currency: project.currency,
      },
      preparedBy: actor.name,
      approvedBy: actor.name,
      receivedBy: input.receivedBy,
      journalId: journal.id,
      allocations: {
        create: allocations.map(({ expense, amount }) => ({
          expenseId: expense.id,
          amount,
          priorPaid: expense.paidAmount,
        })),
      },
    },
    include: voucherDetails,
  });
  for (const { expense, after } of allocations)
    await updateExpensePayments(tx, ctx, expense, after, { paidAt, reference: ref });
  await audit(tx, ctx, 'payment_voucher.posted', id, {
    reference: ref,
    journalId: journal.id,
    allocations: input.allocations,
  });
  return voucher;
}

async function updateExpensePayments(
  tx: Tx,
  ctx: Context,
  expense: Expense,
  paidAmount: Prisma.Decimal,
  voucher?: { paidAt: Date; reference: string },
) {
  const fullyPaid = paidAmount.eq(expense.amount);
  await tx.dealerCommission.updateMany({
    where: { expenseId: expense.id },
    data: {
      status: fullyPaid ? 'COMPLETED' : 'PENDING',
      settledAt: fullyPaid ? (voucher?.paidAt ?? new Date()) : null,
      paymentReference: fullyPaid ? (voucher?.reference ?? null) : null,
    },
  });
  if (expense.cancellationRefundId && (fullyPaid || expense.paymentStatus === 'PAID')) {
    await lock(tx, 'Refund', expense.cancellationRefundId);
    await tx.refund.update({
      where: { id: expense.cancellationRefundId },
      data: {
        status: fullyPaid ? 'COMPLETED' : 'PENDING',
        paidAt: fullyPaid ? voucher?.paidAt : null,
        paymentReference: fullyPaid ? voucher?.reference : null,
      },
    });
    await audit(
      tx,
      ctx,
      fullyPaid ? 'refund.paid_by_voucher' : 'refund.reopened_by_reversal',
      expense.cancellationRefundId,
      { expenseId: expense.id },
    );
  }
  await tx.expense.update({
    where: { id: expense.id },
    data: {
      paidAmount,
      paymentStatus: paidAmount.eq(0)
        ? 'PENDING'
        : paidAmount.eq(expense.amount)
          ? 'PAID'
          : 'PARTIAL',
    },
  });
}

export async function reverseVoucher(tx: Tx, ctx: Context, id: string, reason: string) {
  await lock(tx, 'PaymentVoucher', id);
  const voucher = found(
    await tx.paymentVoucher.findFirst({
      where: { id, projectId: ctx.projectId },
      include: { allocations: { orderBy: { expenseId: 'asc' } } },
    }),
  );
  requireState(
    voucher.status === 'POSTED',
    'ALREADY_REVERSED',
    'This voucher has already been reversed.',
  );
  for (const allocation of voucher.allocations) {
    const expense = await scopedExpense(tx, ctx, allocation.expenseId);
    await updateExpensePayments(tx, ctx, expense, expense.paidAmount.minus(allocation.amount));
  }
  const reversal = await reverseJournal(tx, ctx, voucher.journalId, reason);
  await audit(tx, ctx, 'payment_voucher.reversed', id, { reason, reversalId: reversal.id });
  return tx.paymentVoucher.update({
    where: { id },
    data: { status: 'REVERSED', reversalId: reversal.id },
    include: voucherDetails,
  });
}

export async function completeBuyback(tx: Tx, ctx: Context, id: string, reason: string) {
  const expense = await scopedExpense(tx, ctx, id);
  requireState(
    expense.kind === 'BUYBACK' &&
      expense.status === 'POSTED' &&
      !expense.completedAt &&
      expense.bookingId &&
      expense.payeeId &&
      expense.expenseAccountId,
    'BUYBACK_NOT_PENDING',
    'Choose a posted buyback awaiting ownership transfer.',
  );
  const sale = await buybackSale(tx, ctx, expense.bookingId!, expense.payeeId!, id);
  const now = new Date();
  const journal = await postJournal(tx, ctx, {
    source: 'PROPERTY_BUYBACK_TRANSFER',
    sourceId: id,
    description: expense.reference + ' · Ownership returned to the company',
    lines: [
      { accountId: await inventory(tx, ctx), debit: expense.amount, credit: 0 },
      { accountId: expense.expenseAccountId!, debit: 0, credit: expense.amount },
    ],
  });
  await tx.bookingOwner.updateMany({
    where: { bookingId: sale.id, validTo: null },
    data: { validTo: now },
  });
  await tx.booking.update({ where: { id: sale.id }, data: { boughtBackAt: now } });
  await unitState(tx, ctx, sale.unitId, 'AVAILABLE', expense.reference + ': ' + reason);
  await audit(tx, ctx, 'expense.buyback_completed', id, {
    reason,
    bookingId: sale.id,
    unitId: sale.unitId,
    journalId: journal.id,
  });
  return tx.expense.update({
    where: { id },
    data: {
      completedAt: now,
      completedBy: ctx.actor.id,
      priorUnitStatus: sale.unit.status,
      transferJournalId: journal.id,
    },
  });
}

export async function reverseExpense(
  tx: Tx,
  ctx: Context,
  id: string,
  reason: string,
  commissionAdjustment = false,
) {
  const expense = await scopedExpense(tx, ctx, id);
  requireState(
    commissionAdjustment || !(await tx.dealerCommission.count({ where: { expenseId: id } })),
    'COMMISSION_MANAGED',
    'Adjust this expense from the booking commission panel.',
    409,
  );
  requireState(
    expense.status === 'POSTED',
    'EXPENSE_NOT_POSTED',
    'Only posted expenses can be reversed.',
  );
  requireState(
    expense.kind === 'LEGACY' || expense.paidAmount.eq(0),
    'REVERSE_VOUCHERS_FIRST',
    'Reverse the payment vouchers before reversing this expense.',
  );
  let transferReversalId: string | undefined;
  if (expense.completedAt && expense.kind === 'BUYBACK') {
    permission(ctx, 'transfers.approve');
    await lock(tx, 'Booking', expense.bookingId!);
    const unit = await scopedUnit(tx, ctx, expense.unitId!);
    requireState(
      unit.status === 'AVAILABLE' &&
        !(await tx.booking.count({
          where: {
            unitId: unit.id,
            OR: [
              { boughtBackAt: null, status: { in: ['DRAFT', 'CONFIRMED'] } },
              { createdAt: { gte: expense.completedAt }, id: { not: expense.bookingId! } },
            ],
          },
        })) &&
        !(await tx.reservation.count({ where: { unitId: unit.id, status: 'ACTIVE' } })),
      'BUYBACK_ALREADY_RELISTED',
      'The property must still be available and uncommitted to reverse ownership.',
      409,
    );
    transferReversalId = (await reverseJournal(tx, ctx, expense.transferJournalId!, reason)).id;
    await tx.bookingOwner.create({
      data: { bookingId: expense.bookingId!, customerId: expense.payeeId!, share: 100 },
    });
    await tx.booking.update({ where: { id: expense.bookingId! }, data: { boughtBackAt: null } });
    await unitState(tx, ctx, unit.id, expense.priorUnitStatus!, expense.reference + ': ' + reason);
  }
  const reversalId = expense.journalId
    ? (await reverseJournal(tx, ctx, expense.journalId, reason)).id
    : undefined;
  await audit(tx, ctx, 'expense.reversed', id, { reason, reversalId, transferReversalId });
  return tx.expense.update({
    where: { id },
    data: {
      status: 'REVERSED',
      paymentStatus: 'REVERSED',
      paidAmount: 0,
      reversalId,
      transferReversalId,
    },
  });
}

export const expensePaymentFilters = {
  kind: z.enum([...expenseKind.options, 'LEGACY']).optional(),
  payeeType: payeeType.optional(),
  payeeKey: z.string().max(220).optional(),
  paymentStatus: paymentState.optional(),
};

export function expensePaymentWhere(query: {
  kind?: string;
  payeeType?: string;
  payeeKey?: string;
  paymentStatus?: string;
  method?: string;
}): Prisma.ExpenseWhereInput {
  return {
    kind: query.kind,
    payeeType: query.payeeType,
    payeeKey: query.payeeKey,
    paymentStatus: query.paymentStatus,
    ...(query.method
      ? {
          AND: [
            {
              OR: [
                { method: query.method },
                { allocations: { some: { voucher: { method: query.method, status: 'POSTED' } } } },
              ],
            },
          ],
        }
      : {}),
  };
}

export function expenseAmounts(expense: {
  amount: Prisma.Decimal;
  paidAmount: Prisma.Decimal;
  status: string;
}) {
  return {
    paid: expense.paidAmount.toFixed(2),
    outstanding: (expense.status === 'POSTED'
      ? expense.amount.minus(expense.paidAmount)
      : decimal(0)
    ).toFixed(2),
  };
}
