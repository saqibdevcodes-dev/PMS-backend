import { Prisma } from '@prisma/client';
import { decimal, sum } from '../../common/money.js';
import { requireState } from '../../common/errors.js';
import type { Tx } from '../../database/client.js';
import { expenseSearch } from '../finance/expense-config.js';
import { expenseAmounts, expensePaymentWhere } from '../finance/expense-service.js';
import type { ReportQuery, ReportRow } from './service.js';

export const outgoingReportKinds = [
  'expense-report',
  'detailed-expense-report',
  'project-expense-report',
  'payee-expense-report',
  'outstanding-payables',
  'property-buyback-report',
  'customer-refund-report',
  'payment-voucher-register',
  'expense-payment-history',
] as const;

const groupedReports = new Set([
  'expense-report',
  'project-expense-report',
  'payee-expense-report',
]);

export async function outgoingReport(
  tx: Tx,
  project: { id: string; name: string },
  dates: Prisma.DateTimeFilter,
  q: ReportQuery,
  limit: number,
): Promise<ReportRow[]> {
  const take = limit + 1;
  const sort = q.sort ?? 'desc';
  const voucherWhere: Prisma.PaymentVoucherWhereInput = {
    projectId: project.id,
    paidAt: dates,
    payeeKey: q.payeeKey,
    payeeType: q.payeeType,
    method: q.method,
  };
  if (q.kind === 'payment-voucher-register') {
    const vouchers = await tx.paymentVoucher.findMany({
      where: {
        ...voucherWhere,
        ...(q.search
          ? {
              OR: [
                { reference: { contains: q.search, mode: 'insensitive' } },
                { payeeName: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      take,
      orderBy: [{ paidAt: sort }, { reference: sort }],
      include: {
        allocations: {
          select: { expense: { select: { reference: true, amount: true } }, priorPaid: true },
        },
      },
    });
    return vouchers.map((voucher) => {
      const total = sum(voucher.allocations.map((item) => item.expense.amount));
      const prior = sum(voucher.allocations.map((item) => item.priorPaid));
      return {
        reference: voucher.reference,
        date: voucher.paidAt.toISOString(),
        project: project.name,
        paidTo: voucher.payeeName,
        payeeType: voucher.payeeType,
        method: voucher.method,
        status: voucher.status,
        expenseReferences: voucher.allocations
          .map((item) => item.expense.reference)
          .sort()
          .join(', '),
        total: total.toFixed(2),
        priorPaid: prior.toFixed(2),
        amount: voucher.amount.toFixed(2),
        outstanding: total.minus(prior).minus(voucher.amount).toFixed(2),
        transactionReference: voucher.transactionReference,
      };
    });
  }

  const paymentFilters = expensePaymentWhere({
    payeeType: q.payeeType,
    payeeKey: q.payeeKey,
    paymentStatus: q.paymentStatus,
    method: q.method,
  });
  const where: Prisma.ExpenseWhereInput = {
    projectId: project.id,
    status: q.expenseStatus === 'ALL' ? undefined : (q.expenseStatus ?? 'POSTED'),
    expenseAccountId: q.accountId,
    unitId:
      q.unitId ??
      (q.expenseType === 'GENERAL'
        ? null
        : q.expenseType === 'PROPERTY'
          ? { not: null }
          : undefined),
    unit: q.phase ? { phase: q.phase } : undefined,
    vendorId: q.vendorId,
    category: q.category,
    AND: [
      paymentFilters,
      q.expenseType === 'GENERAL' && q.unitId ? { unitId: null } : {},
      ...(q.customerId ? [{ payeeType: 'CUSTOMER', payeeId: q.customerId }] : []),
      expenseSearch(q.search),
    ],
  };
  if (q.kind === 'expense-payment-history') {
    const [allocations, legacy] = await Promise.all([
      tx.expensePaymentAllocation.findMany({
        where: { voucher: voucherWhere, expense: { ...where, status: undefined } },
        orderBy: [{ voucher: { paidAt: sort } }, { voucherId: sort }, { expenseId: sort }],
        take,
        include: {
          voucher: true,
          expense: { select: { reference: true, title: true, amount: true, category: true } },
        },
      }),
      tx.expense.findMany({
        where: {
          ...where,
          kind: 'LEGACY',
          status: q.expenseStatus === 'REVERSED' ? 'REVERSED' : undefined,
          incurredAt: dates,
        },
        take,
        orderBy: [{ incurredAt: sort }, { reference: sort }],
        include: { journal: { select: { reference: true } }, vendor: { select: { name: true } } },
      }),
    ]);
    return [
      ...allocations.map(({ expense, voucher, amount, priorPaid }) => ({
        reference: voucher.reference,
        expenseReference: expense.reference,
        title: expense.title,
        date: voucher.paidAt.toISOString(),
        project: project.name,
        paidTo: voucher.payeeName,
        category: expense.category,
        method: voucher.method,
        total: expense.amount.toFixed(2),
        priorPaid: priorPaid.toFixed(2),
        amount: amount.toFixed(2),
        outstanding: expense.amount.minus(priorPaid).minus(amount).toFixed(2),
        status: voucher.status,
      })),
      ...legacy.map((expense) => ({
        reference: expense.journal?.reference ?? expense.reference,
        expenseReference: expense.reference,
        title: expense.title ?? expense.description,
        date: expense.incurredAt.toISOString(),
        project: project.name,
        paidTo: expense.paidTo ?? expense.vendor?.name ?? '',
        category: expense.category,
        method: expense.method,
        total: expense.amount.toFixed(2),
        priorPaid: '0.00',
        amount: expense.amount.toFixed(2),
        outstanding: '0.00',
        status: expense.status,
      })),
    ]
      .sort((a, b) =>
        sort === 'asc' ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date),
      )
      .slice(0, take);
  }
  const expenses = await tx.expense.findMany({
    where: {
      ...where,
      incurredAt: dates,
      ...(q.kind === 'outstanding-payables'
        ? { status: 'POSTED', paymentStatus: { in: ['PENDING', 'PARTIAL'] } }
        : {}),
      ...(q.kind === 'property-buyback-report' ? { kind: 'BUYBACK' } : {}),
      ...(q.kind === 'customer-refund-report' ? { kind: 'CUSTOMER_REFUND' } : {}),
    },
    include: {
      expenseAccount: { select: { code: true, name: true } },
      paymentAccount: { select: { name: true } },
      unit: { select: { number: true } },
      purchase: { select: { reference: true } },
      booking: { select: { reference: true } },
      refundPayment: { select: { receipt: { select: { reference: true } } } },
      vendor: { select: { name: true } },
      allocations: {
        where: { voucher: { status: 'POSTED' } },
        select: {
          voucher: { select: { method: true, paymentAccount: { select: { name: true } } } },
        },
      },
    },
    take,
    orderBy: [{ incurredAt: sort }, { reference: sort }],
  });
  if (groupedReports.has(q.kind)) {
    requireState(
      expenses.length <= limit,
      'REPORT_TOO_LARGE',
      'Narrow the date range or use a background export.',
      422,
    );
    const grouped = new Map<
      string,
      {
        dimensions: ReportRow;
        total: Prisma.Decimal;
        paid: Prisma.Decimal;
        outstanding: Prisma.Decimal;
      }
    >();
    for (const expense of expenses) {
      const dimensions: ReportRow = {
        project: project.name,
        kind: expense.kind,
        status: expense.status,
      };
      if (q.kind === 'expense-report')
        Object.assign(dimensions, { category: expense.category, treatment: expense.treatment });
      if (q.kind === 'payee-expense-report')
        Object.assign(dimensions, {
          payeeType: expense.payeeType,
          paidTo: expense.paidTo ?? expense.vendor?.name ?? '',
        });
      const key = JSON.stringify(
        q.kind === 'payee-expense-report'
          ? [expense.kind, expense.status, expense.payeeKey ?? dimensions.paidTo]
          : dimensions,
      );
      const entry = grouped.get(key) ?? {
        dimensions,
        total: decimal(0),
        paid: decimal(0),
        outstanding: decimal(0),
      };
      const position = expenseAmounts(expense);
      entry.total = entry.total.plus(expense.amount);
      entry.paid = entry.paid.plus(position.paid);
      entry.outstanding = entry.outstanding.plus(position.outstanding);
      grouped.set(key, entry);
    }
    return [...grouped.values()].map(({ dimensions, total, paid, outstanding }) => ({
      ...dimensions,
      total: total.toFixed(2),
      paid: paid.toFixed(2),
      outstanding: outstanding.toFixed(2),
    }));
  }
  return expenses.map((expense) => ({
    reference: expense.reference,
    date: expense.incurredAt.toISOString(),
    title: expense.title ?? expense.description,
    category: expense.category,
    treatment: expense.treatment,
    kind: expense.kind,
    accountCode: expense.expenseAccount?.code ?? '',
    accountName: expense.expenseAccount?.name ?? '',
    description: expense.description,
    expenseType: expense.unitId ? 'PROPERTY' : 'GENERAL',
    project: project.name,
    paidTo: expense.paidTo ?? expense.vendor?.name ?? '',
    payeeType: expense.payeeType,
    method:
      expense.method ??
      [...new Set(expense.allocations.map(({ voucher }) => voucher.method))].sort().join(', '),
    status: expense.status,
    paymentStatus: expense.paymentStatus,
    propertyNumber: expense.unit?.number ?? '',
    purchaseReference: expense.purchase?.reference ?? '',
    bookingReference: expense.booking?.reference ?? '',
    receiptReference: expense.refundPayment?.receipt?.reference ?? '',
    ...(q.kind === 'property-buyback-report'
      ? { ownershipTransferredOn: expense.completedAt?.toISOString() ?? null }
      : {}),
    supplierName: expense.vendor?.name ?? '',
    paymentAccount:
      expense.paymentAccount?.name ??
      [...new Set(expense.allocations.map(({ voucher }) => voucher.paymentAccount.name))]
        .sort()
        .join(', '),
    amount: expense.amount.toFixed(2),
    ...expenseAmounts(expense),
  }));
}
