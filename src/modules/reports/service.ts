import { plotCapacity } from '../inventory/capacity.js';
import { expenseMethod, expenseType } from '../finance/expense-config.js';
import { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { db, transaction, type Tx } from '../../database/client.js';
import type { Context } from '../../common/context.js';
import { decimal, sum } from '../../common/money.js';
import { found, requireState } from '../../common/errors.js';
import { json, outbox, audit } from '../../common/operations.js';
import { redis } from '../../integrations/redis.js';
import { dealPosition, dealStage } from './profitability.js';
import { customerStatementReport } from './customer-statement.js';
import { expensePaymentFilters } from '../finance/expense-service.js';
import { outgoingReport, outgoingReportKinds } from './expense-reports.js';
export const reportKinds = [
  'sales',
  'inventory',
  'collections',
  'installments',
  'outstanding',
  'ageing',
  'defaulters',
  'dealer-sales',
  'customer-statement',
  'cancellations',
  'refunds',
  'ndcs',
  'transfers',
  'possession',
  'ledger',
  'vendor-ledger',
  'cash-book',
  'bank-book',
  'trial-balance',
  'income-statement',
  'balance-sheet',
  'deal-profitability',
  'sales-payment-report',
  'product-sales-report',
  'sales-by-clients-top-5',
  'sales-by-products-top-5',
  'sale-order-report',
  'invoice-aging-sales',
  'detailed-sales-report',
  'sales-return-report',
  'product-purchase-report',
  'purchase-report',
  'invoice-aging-purchase',
  'purchase-order-report',
  'detailed-purchase-report',
  'purchase-return-report',
  'pnl-cogs-periodic',
  'pnl-stock-change-periodic',
  'pnl-cogs',
  'pnl-opening-closing-stock',
  'productwise-profit-loss',
  'invoicewise-profit-loss',
  'clientwise-profit-loss',
  ...outgoingReportKinds,
  'inventory-report',
  'inventory-valuation-fifo',
  'day-book',
  'cash-flow',
  'tax-report',
] as const;
export const financialReports = new Set([
  'ledger',
  'vendor-ledger',
  'cash-book',
  'bank-book',
  'trial-balance',
  'income-statement',
  'balance-sheet',
  'product-purchase-report',
  'purchase-report',
  'invoice-aging-purchase',
  'purchase-order-report',
  'detailed-purchase-report',
  'purchase-return-report',
  'pnl-cogs-periodic',
  'pnl-stock-change-periodic',
  'pnl-cogs',
  'pnl-opening-closing-stock',
  'productwise-profit-loss',
  'invoicewise-profit-loss',
  'clientwise-profit-loss',
  ...outgoingReportKinds,
  'inventory-valuation-fifo',
  'day-book',
  'cash-flow',
  'tax-report',
]);
export const reportQuery = z
  .object({
    kind: z.enum(reportKinds),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    phase: z.string().max(100).optional(),
    customerId: z.uuid().optional(),
    bookingId: z.uuid().optional(),
    accountId: z.uuid().optional(),
    vendorId: z.uuid().optional(),
    assignedTo: z.uuid().optional(),
    unitId: z.uuid().optional(),
    expenseType: expenseType.optional(),
    category: z.string().max(100).optional(),
    method: expenseMethod.optional(),
    payeeKey: expensePaymentFilters.payeeKey,
    payeeType: expensePaymentFilters.payeeType,
    paymentStatus: expensePaymentFilters.paymentStatus,
    expenseStatus: z.enum(['ALL', 'DRAFT', 'POSTED', 'REVERSED']).optional(),
    search: z.string().max(200).optional(),
    sort: z.enum(['asc', 'desc']).optional(),
    granularity: z.enum(['daily', 'weekly', 'monthly']).optional(),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'Invalid date range');
export type ReportQuery = z.infer<typeof reportQuery>;
export type ReportRow = Record<string, string | number | boolean | null>;
function flat(record: Record<string, unknown>): ReportRow {
  const result: ReportRow = {};
  for (const [k, v] of Object.entries(record)) {
    if (v instanceof Date) result[k] = v.toISOString();
    else if (v instanceof Prisma.Decimal) result[k] = v.toFixed(2);
    else if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      result[k] = v;
  }
  return result;
}
function range(q: ReportQuery, zone: string) {
  return {
    gte: q.from ? DateTime.fromISO(q.from, { zone }).startOf('day').toJSDate() : undefined,
    lt: q.to
      ? DateTime.fromISO(q.to, { zone }).plus({ days: 1 }).startOf('day').toJSDate()
      : undefined,
  };
}
async function queryReport(
  tx: Tx,
  projectId: string,
  q: ReportQuery,
  limit: number,
): Promise<ReportRow[]> {
  const project = found(await tx.project.findUnique({ where: { id: projectId } }));
  const dates = range(q, project.timezone);
  const isOutgoing = (kind: ReportQuery['kind']): kind is (typeof outgoingReportKinds)[number] =>
    (outgoingReportKinds as readonly string[]).includes(kind);
  const kind = q.kind;
  if (isOutgoing(kind)) return outgoingReport(tx, project, dates, q, limit);
  const unit = { projectId, phase: q.phase };
  const bookingWhere: Prisma.BookingWhereInput = {
    unit,
    id: q.bookingId,
    ...(q.customerId ? { owners: { some: { customerId: q.customerId } } } : {}),
    ...(q.assignedTo ? { recovery: { some: { assignedTo: q.assignedTo } } } : {}),
  };
  const take = limit + 1;
  let ledgerAccounts: string[] | undefined;
  if (q.kind === 'cash-book') {
    const mapping = found(
      await tx.projectSetting.findUnique({
        where: { projectId_key: { projectId, key: 'accounting' } },
      }),
    ).value as Record<string, string>;
    ledgerAccounts = [found(mapping.cash)];
  }
  if (q.kind === 'bank-book')
    ledgerAccounts = (
      await tx.bankAccount.findMany({
        where: { projectId, ...(q.accountId ? { accountId: q.accountId } : {}) },
      })
    ).map((b) => b.accountId);
  if (q.kind === 'vendor-ledger') {
    requireState(q.vendorId, 'VENDOR_REQUIRED', 'Vendor ledger requires vendorId.', 422);
    found(await tx.vendor.findFirst({ where: { id: q.vendorId, projectId } }));
  }
  switch (kind) {
    case 'sales-payment-report':
    case 'detailed-sales-report': {
      const bookings = await tx.booking.findMany({
        where: { ...bookingWhere, createdAt: dates, status: 'CONFIRMED' },
        include: {
          customer: { select: { id: true, name: true } },
          unit: { select: { id: true, number: true, type: true } },
          payments: { where: { status: 'CLEARED' }, select: { amount: true, paidAt: true } },
          installments: {
            where: { superseded: false },
            include: { allocations: { where: { reversedAt: null }, select: { amount: true } } },
          },
        },
        take,
        orderBy: { createdAt: 'desc' },
      });
      return bookings.map((booking) => {
        const received = sum(booking.payments.map((payment) => payment.amount));
        const outstanding = sum(
          booking.installments.map((installment) =>
            installment.amount.minus(sum(installment.allocations.map((item) => item.amount))),
          ),
        );
        return {
          bookingId: booking.id,
          reference: booking.reference,
          date: booking.createdAt.toISOString(),
          customerId: booking.customer.id,
          customerName: booking.customer.name,
          propertyId: booking.unit.id,
          propertyNumber: booking.unit.number,
          propertyType: booking.unit.type,
          saleAmount: booking.total.toFixed(2),
          brokerName: booking.brokerName ?? '',
          brokerageFee: booking.brokerageFee.toFixed(2),
          sellingExpensesTotal: booking.sellingExpensesTotal.toFixed(2),
          sellingExpenseDetails: Array.isArray(booking.sellingExpenseItems)
            ? (booking.sellingExpenseItems as Array<{ name: string; amount: string }>)
                .map((item) => `${item.name}: ${item.amount}`)
                .join('; ')
            : '',
          received: received.toFixed(2),
          outstanding: outstanding.toFixed(2),
          paymentStatus: outstanding.lte(0) ? 'PAID' : received.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID',
        };
      });
    }
    case 'product-sales-report':
    case 'sales-by-products-top-5': {
      const bookings = await tx.booking.findMany({
        where: { ...bookingWhere, createdAt: dates, status: 'CONFIRMED' },
        select: { total: true, unit: { select: { type: true } } },
      });
      const grouped = new Map<string, { count: number; total: Prisma.Decimal }>();
      for (const booking of bookings) {
        const current = grouped.get(booking.unit.type) ?? { count: 0, total: decimal(0) };
        current.count += 1;
        current.total = current.total.plus(booking.total);
        grouped.set(booking.unit.type, current);
      }
      const rows = [...grouped.entries()]
        .map(([propertyType, item]) => ({
          propertyType,
          propertiesSold: item.count,
          salesAmount: item.total.toFixed(2),
        }))
        .sort((a, b) => decimal(b.salesAmount).cmp(a.salesAmount));
      return q.kind === 'sales-by-products-top-5' ? rows.slice(0, 5) : rows;
    }
    case 'sales-by-clients-top-5': {
      const bookings = await tx.booking.findMany({
        where: { ...bookingWhere, createdAt: dates, status: 'CONFIRMED' },
        select: { total: true, customer: { select: { id: true, name: true } } },
      });
      const grouped = new Map<string, { name: string; count: number; total: Prisma.Decimal }>();
      for (const booking of bookings) {
        const current = grouped.get(booking.customer.id) ?? {
          name: booking.customer.name,
          count: 0,
          total: decimal(0),
        };
        current.count += 1;
        current.total = current.total.plus(booking.total);
        grouped.set(booking.customer.id, current);
      }
      return [...grouped.entries()]
        .map(([customerId, item]) => ({
          customerId,
          customerName: item.name,
          salesCount: item.count,
          salesAmount: item.total.toFixed(2),
        }))
        .sort((a, b) => decimal(b.salesAmount).cmp(a.salesAmount))
        .slice(0, 5);
    }
    case 'sale-order-report':
      return (
        await tx.booking.findMany({
          where: { ...bookingWhere, createdAt: dates, status: 'DRAFT' },
          include: {
            customer: { select: { name: true } },
            unit: { select: { number: true, type: true } },
          },
          take,
          orderBy: { createdAt: 'desc' },
        })
      ).map((booking) => ({
        reference: booking.reference,
        date: booking.createdAt.toISOString(),
        customerName: booking.customer.name,
        propertyNumber: booking.unit.number,
        propertyType: booking.unit.type,
        orderAmount: booking.total.toFixed(2),
        status: booking.status,
      }));
    case 'sales-return-report':
      return (
        await tx.cancellation.findMany({
          where: { booking: bookingWhere, completedAt: dates },
          include: {
            booking: {
              select: {
                reference: true,
                customer: { select: { name: true } },
                unit: { select: { number: true } },
                payments: { where: { status: 'CLEARED' }, select: { amount: true } },
              },
            },
            refunds: { select: { amount: true, status: true } },
          },
          take,
          orderBy: { completedAt: 'desc' },
        })
      ).map((item) => ({
        reference: item.booking.reference,
        customerName: item.booking.customer.name,
        propertyNumber: item.booking.unit.number,
        cancelledAt: item.completedAt?.toISOString() ?? '',
        collected: sum(item.booking.payments.map((payment) => payment.amount)).toFixed(2),
        deduction: item.deduction.toFixed(2),
        refundable: item.refundable.toFixed(2),
        refunded: sum(
          item.refunds
            .filter((refund) => refund.status === 'COMPLETED')
            .map((refund) => refund.amount),
        ).toFixed(2),
        status: item.status,
      }));
    case 'product-purchase-report':
    case 'purchase-report':
    case 'detailed-purchase-report':
    case 'purchase-order-report':
    case 'purchase-return-report':
    case 'invoice-aging-purchase': {
      const status =
        q.kind === 'purchase-order-report'
          ? 'DRAFT'
          : q.kind === 'purchase-return-report'
            ? 'VOIDED'
            : 'POSTED';
      const purchases = await tx.propertyPurchase.findMany({
        where: {
          projectId,
          status,
          purchaseDate: dates,
          vendorId: q.vendorId,
          ...(q.phase ? { unit: { phase: q.phase } } : {}),
        },
        include: {
          vendor: { select: { id: true, name: true } },
          unit: { select: { id: true, number: true, type: true, status: true } },
          payments: { where: { status: 'POSTED' }, select: { amount: true, paidAt: true } },
          expenses: {
            where: { kind: 'SUPPLIER_PAYMENT', status: 'POSTED' },
            select: { paidAmount: true },
          },
        },
        take,
        orderBy: { purchaseDate: 'desc' },
      });
      if (q.kind === 'product-purchase-report') {
        const grouped = new Map<string, { count: number; amount: Prisma.Decimal }>();
        for (const purchase of purchases) {
          const type = purchase.unit?.type ?? 'Unlisted property';
          const current = grouped.get(type) ?? { count: 0, amount: decimal(0) };
          current.count += 1;
          current.amount = current.amount.plus(purchase.total);
          grouped.set(type, current);
        }
        return [...grouped.entries()].map(([propertyType, item]) => ({
          propertyType,
          propertiesPurchased: item.count,
          acquisitionCost: item.amount.toFixed(2),
        }));
      }
      const today = DateTime.now().setZone(project.timezone).startOf('day');
      return purchases
        .map((purchase) => {
          const paid = sum([
            ...purchase.payments.map((payment) => payment.amount),
            ...purchase.expenses.map((expense) => expense.paidAmount),
          ]);
          const outstanding = purchase.price.minus(paid);
          const ageDays = Math.max(
            0,
            Math.floor(today.diff(DateTime.fromJSDate(purchase.purchaseDate), 'days').days),
          );
          return {
            purchaseId: purchase.id,
            reference: purchase.reference,
            purchaseDate: purchase.purchaseDate.toISOString().slice(0, 10),
            supplierId: purchase.vendor.id,
            supplierName: purchase.vendor.name,
            propertyNumber: purchase.unit?.number ?? '',
            propertyType: purchase.unit?.type ?? purchase.title,
            purchasePrice: purchase.price.toFixed(2),
            directCosts: purchase.total.minus(purchase.price).toFixed(2),
            acquisitionCost: purchase.total.toFixed(2),
            supplierPayments: paid.toFixed(2),
            supplierOutstanding: outstanding.toFixed(2),
            paymentStatus: outstanding.lte(0) ? 'PAID' : paid.gt(0) ? 'PARTIALLY_PAID' : 'UNPAID',
            ageDays,
            ageingBucket:
              ageDays <= 30 ? '0-30' : ageDays <= 60 ? '31-60' : ageDays <= 90 ? '61-90' : '90+',
            status: purchase.status,
          };
        })
        .filter(
          (row) => q.kind !== 'invoice-aging-purchase' || decimal(row.supplierOutstanding).gt(0),
        );
    }
    case 'inventory-report':
    case 'inventory':
      return (await tx.unit.findMany({ where: unit, take, orderBy: { number: 'asc' } })).map(flat);
    case 'inventory-valuation-fifo': {
      const [purchases, buybacks] = await Promise.all([
        tx.propertyPurchase.findMany({
          where: { projectId, status: 'POSTED', unitId: { not: null }, purchaseDate: dates, unit },
          include: { unit: { select: { number: true, type: true, status: true } } },
          take,
          orderBy: [{ purchaseDate: 'asc' }, { id: 'asc' }],
        }),
        tx.expense.findMany({
          where: {
            projectId,
            unit,
            kind: 'BUYBACK',
            status: 'POSTED',
            completedAt: { ...dates, not: null },
          },
          include: { unit: { select: { number: true, type: true, status: true } } },
          take,
          orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
        }),
      ]);
      const acquisitions = [
        ...purchases.map((purchase) => ({
          ...purchase,
          cost: purchase.total,
          acquiredAt: purchase.purchaseDate,
          source: 'Purchase',
        })),
        ...buybacks.map((buyback) => ({
          ...buyback,
          cost: buyback.amount,
          acquiredAt: buyback.completedAt!,
          source: 'Property buyback',
        })),
      ].sort(
        (a, b) =>
          a.acquiredAt.getTime() - b.acquiredAt.getTime() || a.reference.localeCompare(b.reference),
      );
      return acquisitions.slice(0, take).map((acquisition, index) => ({
        fifoSequence: index + 1,
        purchaseReference: acquisition.reference,
        acquisitionType: acquisition.source,
        acquisitionDate: acquisition.acquiredAt.toISOString().slice(0, 10),
        propertyNumber: acquisition.unit?.number ?? '',
        propertyType: acquisition.unit?.type ?? '',
        propertyStatus: acquisition.unit?.status ?? '',
        uniquelyIdentified: true,
        acquisitionCost: acquisition.cost.toFixed(2),
        valuationBasis: 'Cost of each acquisition, ordered by acquisition date',
      }));
    }
    case 'sales':
      return (
        await tx.booking.findMany({
          where: { ...bookingWhere, createdAt: dates },
          take,
          orderBy: { createdAt: 'desc' },
        })
      ).map(flat);
    case 'collections':
      return (
        await tx.payment.findMany({
          where: { booking: bookingWhere, paidAt: dates, status: 'CLEARED' },
          take,
          orderBy: { paidAt: 'desc' },
        })
      ).map(flat);
    case 'deal-profitability': {
      const purchases = await tx.propertyPurchase.findMany({
        where: {
          projectId,
          status: { in: ['POSTED', 'DRAFT'] },
          ...(q.from || q.to ? { purchaseDate: dates } : {}),
        },
        include: {
          vendor: { select: { id: true, name: true, phone: true } },
          unit: {
            select: {
              id: true,
              number: true,
              type: true,
              phase: true,
              size: true,
              measurementUnit: true,
              status: true,
              price: true,
              expenses: {
                where: {
                  status: 'POSTED',
                  kind: { in: ['LEGACY', 'OPERATING', 'CAPITALIZED', 'DEALER_COMMISSION'] },
                  OR: [
                    { dealerCommission: null },
                    { dealerCommission: { booking: { status: 'CANCELLED' } } },
                  ],
                },
                select: { amount: true, treatment: true },
              },
              bookings: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                where: { status: { in: ['CONFIRMED', 'DRAFT'] } },
                select: {
                  id: true,
                  reference: true,
                  total: true,
                  brokerageFee: true,
                  sellingExpenseItems: true,
                  sellingExpensesTotal: true,
                  status: true,
                  createdAt: true,
                  customer: { select: { id: true, name: true, phone: true } },
                  payments: {
                    where: { status: 'CLEARED' },
                    select: { amount: true },
                  },
                },
                take: 1,
              },
            },
          },
          dealer: { select: { id: true, name: true } },
        },
        take,
        orderBy: { purchaseDate: 'desc' },
      });

      return purchases.map((p) => {
        const booking = p.unit?.bookings?.[0];
        const costs = propertyDealCosts(p.total, p.unit?.expenses ?? []);
        const extraExpenses = p.total.minus(p.price);
        const { salePrice, netProfit, projectedProfit } = dealPosition(costs.cost, booking);
        const profitCost = costs.cost
          .plus(booking?.brokerageFee ?? 0)
          .plus(booking?.sellingExpensesTotal ?? 0);
        const profitMargin =
          netProfit && profitCost.gt(0) ? netProfit.div(profitCost).mul(100).toFixed(1) : null;
        const collected = booking
          ? sum(booking.payments.map((pm) => pm.amount)).toFixed(2)
          : '0.00';

        return {
          id: p.id,
          reference: p.reference,
          fileReference: p.fileReference,
          title: p.title,
          location: p.location,
          purchaseDate: p.purchaseDate.toISOString().slice(0, 10),
          purchaseStatus: p.status,
          sellerName: p.vendor?.name ?? '',
          sellerPhone: p.vendor?.phone ?? '',
          buyPrice: p.price.toFixed(2),
          taxes: p.taxes.toFixed(2),
          legalFees: p.legalFees.toFixed(2),
          brokerage: p.brokerage.toFixed(2),
          otherCosts: p.otherCosts.toFixed(2),
          totalExpenses: extraExpenses.toFixed(2),
          totalCost: p.total.toFixed(2),
          propertyCost: costs.propertyCost.toFixed(2),
          capitalizedExpenses: costs.capitalized.toFixed(2),
          operatingExpenses: costs.operating.toFixed(2),
          totalDealCost: profitCost.toFixed(2),
          sellingBrokerage: booking?.brokerageFee.toFixed(2) ?? '0.00',
          sellingExpensesTotal: booking?.sellingExpensesTotal.toFixed(2) ?? '0.00',
          sellingExpenseDetails: Array.isArray(booking?.sellingExpenseItems)
            ? (booking.sellingExpenseItems as Array<{ name: string; amount: string }>)
                .map((item) => `${item.name}: ${item.amount}`)
                .join('; ')
            : '',
          unitNumber: p.unit?.number ?? '',
          unitType: p.unit?.type ?? '',
          unitPhase: p.unit?.phase ?? '',
          unitSize: p.unit?.size ? `${p.unit.size} ${p.unit.measurementUnit ?? ''}`.trim() : '',
          buyerName: booking?.customer?.name ?? '',
          buyerPhone: booking?.customer?.phone ?? '',
          bookingReference: booking?.reference ?? '',
          bookingStatus: booking?.status ?? '',
          salePrice: salePrice ? salePrice.toFixed(2) : '',
          collectedAmount: collected,
          netProfit: netProfit ? netProfit.toFixed(2) : '',
          projectedProfit: projectedProfit?.toFixed(2) ?? '',
          profitMarginPercent: profitMargin ? `${profitMargin}%` : '',
          dealStatus: dealStage(p.status, p.unit?.status, booking?.status),
        };
      });
    }
    case 'customer-statement':
      return (await customerStatementReport(tx, projectId, q, limit)).rows;
    case 'installments':
    case 'outstanding':
    case 'ageing':
    case 'invoice-aging-sales': {
      const rows = await tx.installment.findMany({
        where: {
          booking: { ...bookingWhere, status: { not: 'CANCELLED' } },
          superseded: false,
          dueDate: {
            gte: q.from ? new Date(q.from) : undefined,
            lte: q.to ? new Date(q.to) : undefined,
          },
        },
        include: {
          allocations: { where: { reversedAt: null } },
          booking: {
            select: {
              reference: true,
              customerId: true,
              customer: { select: { name: true, phone: true } },
              unit: { select: { number: true, type: true } },
            },
          },
        },
        take,
        orderBy: { dueDate: 'asc' },
      });
      requireState(
        rows.length <= limit,
        'REPORT_TOO_LARGE',
        'Narrow the filters or use an export to avoid truncated report data.',
        422,
      );
      const today = DateTime.now().setZone(project.timezone).toISODate()!;
      const now = new Date(today).getTime();
      const settings = await tx.projectSetting.findUnique({
        where: { projectId_key: { projectId, key: 'ageingBuckets' } },
      });
      const boundaries = z
        .array(z.number().int().positive())
        .min(1)
        .max(10)
        .parse(settings?.value ?? [30, 60, 90]);
      return rows
        .map((r) => {
          const paid = sum(r.allocations.map((a) => a.amount));
          const due = r.amount.minus(paid);
          const lateDays = Math.max(0, Math.floor((now - r.dueDate.getTime()) / 86400000));
          const bucket =
            lateDays === 0
              ? 'CURRENT'
              : (boundaries.find((b) => lateDays <= b)?.toString() ?? `${boundaries.at(-1)}+`);
          return {
            id: r.id,
            bookingId: r.bookingId,
            reference: r.booking.reference,
            customerId: r.booking.customerId,
            customerName: r.booking.customer?.name ?? '',
            customerPhone: r.booking.customer?.phone ?? '',
            unitNumber: r.booking.unit?.number ?? '',
            unitType: r.booking.unit?.type ?? '',
            label: r.label,
            sequence: r.sequence,
            dueDate: r.dueDate.toISOString().slice(0, 10),
            amount: r.amount.toFixed(2),
            paid: paid.toFixed(2),
            outstanding: due.toFixed(2),
            overdue: lateDays > 0 ? due.toFixed(2) : '0.00',
            lateDays,
            bucket,
          };
        })
        .filter(
          (r) =>
            q.kind === 'installments' ||
            (decimal(r.outstanding).gt(0) &&
              (!['ageing', 'invoice-aging-sales'].includes(q.kind) || r.lateDays > 0)),
        );
    }
    case 'defaulters': {
      const rows = await tx.installment.findMany({
        where: {
          booking: { ...bookingWhere, status: { not: 'CANCELLED' } },
          superseded: false,
        },
        include: {
          allocations: { where: { reversedAt: null } },
          booking: {
            select: {
              reference: true,
              customerId: true,
              customer: { select: { name: true, phone: true } },
              unit: { select: { number: true, type: true } },
              recovery: { select: { status: true }, take: 1 },
            },
          },
        },
        orderBy: { dueDate: 'asc' },
      });
      const today = DateTime.now().setZone(project.timezone).toISODate()!;
      const now = new Date(today).getTime();

      const map = new Map<
        string,
        {
          bookingId: string;
          reference: string;
          customerId: string;
          customerName: string;
          customerPhone: string;
          propertyNumber: string;
          propertyType: string;
          overdueInstallmentsCount: number;
          overdueAmount: Prisma.Decimal;
          totalOutstanding: Prisma.Decimal;
          oldestDueDate: string;
          daysOverdue: number;
          collectionStatus: string;
        }
      >();

      for (const r of rows) {
        const paid = sum(r.allocations.map((a) => a.amount));
        const due = r.amount.minus(paid);
        if (due.lte(0)) continue;
        const lateDays = Math.max(0, Math.floor((now - r.dueDate.getTime()) / 86400000));
        let item = map.get(r.bookingId);
        if (!item) {
          item = {
            bookingId: r.bookingId,
            reference: r.booking.reference,
            customerId: r.booking.customerId,
            customerName: r.booking.customer?.name ?? '',
            customerPhone: r.booking.customer?.phone ?? '',
            propertyNumber: r.booking.unit?.number ?? '',
            propertyType: r.booking.unit?.type ?? '',
            overdueInstallmentsCount: 0,
            overdueAmount: decimal(0),
            totalOutstanding: decimal(0),
            oldestDueDate: '',
            daysOverdue: 0,
            collectionStatus: r.booking.recovery[0]?.status ?? 'OVERDUE',
          };
          map.set(r.bookingId, item);
        }
        item.totalOutstanding = item.totalOutstanding.plus(due);
        if (lateDays > 0) {
          item.overdueInstallmentsCount += 1;
          item.overdueAmount = item.overdueAmount.plus(due);
          if (lateDays > item.daysOverdue) item.daysOverdue = lateDays;
          const dueStr = r.dueDate.toISOString().slice(0, 10);
          if (!item.oldestDueDate || dueStr < item.oldestDueDate) item.oldestDueDate = dueStr;
        }
      }

      return [...map.values()]
        .filter((d) => d.overdueInstallmentsCount > 0 && d.overdueAmount.gt(0))
        .map((d) => ({
          bookingId: d.bookingId,
          reference: d.reference,
          customerId: d.customerId,
          customerName: d.customerName,
          customerPhone: d.customerPhone,
          propertyNumber: d.propertyNumber,
          propertyType: d.propertyType,
          overdueInstallmentsCount: d.overdueInstallmentsCount,
          overdueAmount: d.overdueAmount.toFixed(2),
          totalOutstanding: d.totalOutstanding.toFixed(2),
          oldestDueDate: d.oldestDueDate,
          daysOverdue: d.daysOverdue,
          collectionStatus: d.collectionStatus,
        }));
    }
    case 'dealer-sales': {
      const dealers = await tx.dealer.findMany({
        where: { projectId },
        include: {
          allocations: { select: { unitId: true } },
          bookings: {
            where: { unit: { projectId }, status: 'CONFIRMED' },
            select: { total: true },
          },
          commissions: { select: { amount: true, status: true } },
        },
      });
      return dealers.map((d) => {
        const totalSales = sum(d.bookings.map((b) => b.total));
        const totalCommission = sum(d.commissions.map((c) => c.amount));
        const settledCommission = sum(
          d.commissions.filter((c) => c.status === 'COMPLETED').map((c) => c.amount),
        );
        return {
          dealerId: d.id,
          name: d.name,
          phone: d.phone,
          active: d.active,
          commissionPercent: d.commissionPercent.toFixed(2),
          assignedProperties: d.allocations.length,
          soldProperties: d.bookings.length,
          totalSalesValue: totalSales.toFixed(2),
          totalCommission: totalCommission.toFixed(2),
          commissionPaid: settledCommission.toFixed(2),
          commissionPending: totalCommission.minus(settledCommission).toFixed(2),
        };
      });
    }
    case 'cancellations':
      return (await tx.cancellation.findMany({ where: { booking: bookingWhere }, take })).map(flat);
    case 'refunds':
      return (
        await tx.refund.findMany({
          where: { cancellation: { booking: bookingWhere } },
          include: {
            expenses: {
              where: { status: 'POSTED' },
              select: { paidAmount: true, reference: true },
            },
            cancellation: {
              select: {
                booking: {
                  select: {
                    reference: true,
                    customer: { select: { name: true } },
                    unit: { select: { number: true } },
                  },
                },
              },
            },
          },
          take,
        })
      ).map((r) => ({
        ...flat(r),
        paid: (r.status === 'COMPLETED'
          ? r.amount
          : sum(r.expenses.map((expense) => expense.paidAmount))
        ).toFixed(2),
        outstanding:
          r.status === 'PENDING'
            ? r.amount.minus(sum(r.expenses.map((expense) => expense.paidAmount))).toFixed(2)
            : '0.00',
        expenseReference: r.expenses[0]?.reference ?? '',
        bookingReference: r.cancellation.booking.reference,
        propertyNumber: r.cancellation.booking.unit.number,
        customerName: r.cancellation.booking.customer.name,
      }));
    case 'ndcs':
      return (await tx.ndc.findMany({ where: { booking: bookingWhere }, take })).map(flat);
    case 'transfers':
      return (await tx.transfer.findMany({ where: { booking: bookingWhere }, take })).map(flat);
    case 'possession':
      return (await tx.possession.findMany({ where: { booking: bookingWhere }, take })).map(flat);
    case 'productwise-profit-loss':
    case 'invoicewise-profit-loss':
    case 'clientwise-profit-loss': {
      const purchases = await tx.propertyPurchase.findMany({
        where: { projectId, status: 'POSTED', purchaseDate: dates, unitId: { not: null } },
        include: {
          unit: {
            include: {
              expenses: {
                where: {
                  status: 'POSTED',
                  kind: { in: ['LEGACY', 'OPERATING', 'CAPITALIZED', 'DEALER_COMMISSION'] },
                  OR: [
                    { dealerCommission: null },
                    { dealerCommission: { booking: { status: 'CANCELLED' } } },
                  ],
                },
                select: { amount: true, treatment: true },
              },
              bookings: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                where: { status: 'CONFIRMED' },
                include: {
                  customer: { select: { id: true, name: true } },
                  payments: { where: { status: 'CLEARED' }, select: { amount: true } },
                },
                take: 1,
              },
            },
          },
        },
      });
      const positions = purchases
        .map((purchase) => {
          const booking = purchase.unit?.bookings[0];
          if (!booking) return null;
          const cost = propertyDealCosts(purchase.total, purchase.unit?.expenses ?? [])
            .cost.plus(booking.brokerageFee)
            .plus(booking.sellingExpensesTotal);
          const received = sum(booking.payments.map((payment) => payment.amount));
          return {
            purchaseReference: purchase.reference,
            bookingReference: booking.reference,
            customerId: booking.customer.id,
            customerName: booking.customer.name,
            propertyType: purchase.unit?.type ?? '',
            propertyNumber: purchase.unit?.number ?? '',
            saleAmount: booking.total,
            received,
            cost,
            profit: booking.total.minus(cost),
            realized: received.gte(booking.total),
          };
        })
        .filter((row): row is NonNullable<typeof row> => Boolean(row));
      if (q.kind === 'invoicewise-profit-loss')
        return positions.map((row) => ({
          ...row,
          saleAmount: row.saleAmount.toFixed(2),
          received: row.received.toFixed(2),
          cost: row.cost.toFixed(2),
          profit: row.profit.toFixed(2),
        }));
      const grouped = new Map<
        string,
        { label: string; sales: Prisma.Decimal; cost: Prisma.Decimal; count: number }
      >();
      for (const row of positions) {
        const key = q.kind === 'clientwise-profit-loss' ? row.customerId : row.propertyType;
        const label = q.kind === 'clientwise-profit-loss' ? row.customerName : row.propertyType;
        const current = grouped.get(key) ?? {
          label,
          sales: decimal(0),
          cost: decimal(0),
          count: 0,
        };
        current.sales = current.sales.plus(row.saleAmount);
        current.cost = current.cost.plus(row.cost);
        current.count += 1;
        grouped.set(key, current);
      }
      return [...grouped.entries()].map(([key, row]) => ({
        id: key,
        name: row.label,
        salesCount: row.count,
        salesAmount: row.sales.toFixed(2),
        cost: row.cost.toFixed(2),
        profit: row.sales.minus(row.cost).toFixed(2),
      }));
    }
    case 'pnl-cogs':
    case 'pnl-cogs-periodic':
    case 'pnl-stock-change-periodic': {
      const lines = await tx.journalLine.findMany({
        where: {
          journal: { projectId, postedAt: dates },
          account: {
            type: { in: ['REVENUE', 'EXPENSE', 'ASSET'] },
            ...(q.kind === 'pnl-stock-change-periodic'
              ? { code: 'SYS-PROPERTY-INVENTORY' }
              : { type: { in: ['REVENUE', 'EXPENSE'] } }),
          },
        },
        include: {
          journal: { select: { postedAt: true } },
          account: { select: { type: true, code: true, name: true, category: true } },
        },
        orderBy: { journal: { postedAt: 'asc' } },
      });
      const granularity = q.granularity ?? 'monthly';
      const grouped = new Map<
        string,
        { revenue: Prisma.Decimal; expense: Prisma.Decimal; stockChange: Prisma.Decimal }
      >();
      for (const line of lines) {
        const date = DateTime.fromJSDate(line.journal.postedAt).setZone(project.timezone);
        const key =
          granularity === 'daily'
            ? date.toISODate()!
            : granularity === 'weekly'
              ? date.startOf('week').toISODate()!
              : date.startOf('month').toFormat('yyyy-MM');
        const current = grouped.get(key) ?? {
          revenue: decimal(0),
          expense: decimal(0),
          stockChange: decimal(0),
        };
        if (line.account.type === 'REVENUE')
          current.revenue = current.revenue.plus(line.credit).minus(line.debit);
        else if (line.account.type === 'EXPENSE')
          current.expense = current.expense.plus(line.debit).minus(line.credit);
        if (line.account.code === 'SYS-PROPERTY-INVENTORY')
          current.stockChange = current.stockChange.plus(line.debit).minus(line.credit);
        grouped.set(key, current);
      }
      return [...grouped.entries()].map(([period, row]) => ({
        period,
        granularity,
        revenue: row.revenue.toFixed(2),
        recognizedExpenses: row.expense.toFixed(2),
        inventoryChange: row.stockChange.toFixed(2),
        netProfit:
          q.kind === 'pnl-stock-change-periodic'
            ? row.revenue.minus(row.expense).minus(row.stockChange).toFixed(2)
            : row.revenue.minus(row.expense).toFixed(2),
        basis:
          q.kind === 'pnl-stock-change-periodic'
            ? 'Posted revenue and expenses less posted property-inventory increase'
            : 'Posted revenue and recognized expense ledger accounts',
      }));
    }
    case 'pnl-opening-closing-stock': {
      const inventory = found(
        await tx.account.findFirst({ where: { projectId, code: 'SYS-PROPERTY-INVENTORY' } }),
        'No posted property acquisition inventory account exists yet.',
      );
      const boundaryBalance = async (before?: Date) => {
        const aggregate = await tx.journalLine.aggregate({
          where: {
            accountId: inventory.id,
            journal: { projectId, postedAt: before ? { lt: before } : undefined },
          },
          _sum: { debit: true, credit: true },
        });
        return (aggregate._sum.debit ?? decimal(0)).minus(aggregate._sum.credit ?? 0);
      };
      const opening = await boundaryBalance(dates.gte);
      const closing = await boundaryBalance(dates.lt);
      const income = await tx.journalLine.findMany({
        where: {
          journal: { projectId, postedAt: dates },
          account: { type: { in: ['REVENUE', 'EXPENSE'] } },
        },
        include: { account: { select: { type: true } } },
      });
      const revenue = sum(
        income
          .filter((line) => line.account.type === 'REVENUE')
          .map((line) => line.credit.minus(line.debit)),
      );
      const expenses = sum(
        income
          .filter((line) => line.account.type === 'EXPENSE')
          .map((line) => line.debit.minus(line.credit)),
      );
      return [
        {
          openingPropertyInventory: opening.toFixed(2),
          closingPropertyInventory: closing.toFixed(2),
          inventoryChange: closing.minus(opening).toFixed(2),
          revenue: revenue.toFixed(2),
          recognizedExpenses: expenses.toFixed(2),
          netProfit: revenue.minus(expenses).toFixed(2),
          basis: 'Specific-cost property inventory; no generic pooled stock assumption',
        },
      ];
    }
    case 'day-book':
      return (
        await tx.journal.findMany({
          where: { projectId, postedAt: dates },
          include: { lines: { include: { account: { select: { code: true, name: true } } } } },
          take,
          orderBy: [{ postedAt: 'asc' }, { reference: 'asc' }],
        })
      ).flatMap((journal) =>
        journal.lines.map((line) => ({
          date: journal.postedAt.toISOString(),
          reference: journal.reference,
          source: journal.source,
          description: journal.description,
          accountCode: line.account.code,
          accountName: line.account.name,
          debit: line.debit.toFixed(2),
          credit: line.credit.toFixed(2),
        })),
      );
    case 'cash-flow': {
      const bankIds = (
        await tx.bankAccount.findMany({ where: { projectId }, select: { accountId: true } })
      ).map((account) => account.accountId);
      const setting = await tx.projectSetting.findUnique({
        where: { projectId_key: { projectId, key: 'accounting' } },
      });
      const cashId = (setting?.value as Record<string, string> | null)?.cash;
      const accountIds = [
        ...new Set([cashId, ...bankIds].filter((value): value is string => !!value)),
      ];
      return (
        await tx.journalLine.findMany({
          where: { accountId: { in: accountIds }, journal: { projectId, postedAt: dates } },
          include: {
            journal: {
              select: { reference: true, postedAt: true, source: true, description: true },
            },
            account: { select: { code: true, name: true } },
          },
          take,
          orderBy: { journal: { postedAt: 'asc' } },
        })
      ).map((line) => ({
        date: line.journal.postedAt.toISOString(),
        reference: line.journal.reference,
        source: line.journal.source,
        description: line.journal.description,
        accountCode: line.account.code,
        accountName: line.account.name,
        inflow: line.debit.toFixed(2),
        outflow: line.credit.toFixed(2),
        netCashFlow: line.debit.minus(line.credit).toFixed(2),
      }));
    }
    case 'tax-report':
      return (
        await tx.propertyPurchase.findMany({
          where: { projectId, status: 'POSTED', purchaseDate: dates, taxes: { gt: 0 } },
          include: { vendor: { select: { name: true } }, unit: { select: { number: true } } },
          take,
          orderBy: { purchaseDate: 'asc' },
        })
      ).map((purchase) => ({
        date: purchase.purchaseDate.toISOString().slice(0, 10),
        reference: purchase.reference,
        supplierName: purchase.vendor.name,
        propertyNumber: purchase.unit?.number ?? '',
        taxablePurchaseBase: purchase.price.toFixed(2),
        nonRecoverableAcquisitionTax: purchase.taxes.toFixed(2),
        taxTreatment: 'Capitalized in property purchase cost',
        limitation: 'No configured sales-tax or withholding workflow exists in the current schema',
      }));
    case 'vendor-ledger':
    case 'cash-book':
    case 'bank-book':
    case 'ledger':
      return (
        await tx.journalLine.findMany({
          where: {
            journal: { projectId, postedAt: dates },
            accountId: ledgerAccounts ? { in: ledgerAccounts } : q.accountId,
            vendorId: q.vendorId,
          },
          include: {
            journal: {
              select: { reference: true, postedAt: true, source: true, description: true },
            },
            account: { select: { code: true, name: true } },
          },
          take,
          orderBy: { journal: { postedAt: 'asc' } },
        })
      ).map((r) => ({
        ...flat(r),
        reference: r.journal.reference,
        date: r.journal.postedAt.toISOString(),
        description: r.journal.description,
        accountCode: r.account.code,
        accountName: r.account.name,
      }));
    case 'trial-balance':
    case 'income-statement':
    case 'balance-sheet': {
      const where: Prisma.JournalLineWhereInput = {
        journal: { projectId, postedAt: q.kind === 'balance-sheet' ? { lt: dates.lt } : dates },
      };
      const balances = await tx.journalLine.groupBy({
        by: ['accountId'],
        where,
        _sum: { debit: true, credit: true },
      });
      const accounts = await tx.account.findMany({
        where: { projectId },
        orderBy: { code: 'asc' },
      });
      const rows = accounts
        .filter(
          (a) =>
            q.kind === 'trial-balance' ||
            (q.kind === 'income-statement' ? ['REVENUE', 'EXPENSE'].includes(a.type) : true),
        )
        .map((a) => {
          const balance = balances.find((b) => b.accountId === a.id);
          const debit = balance?._sum.debit ?? decimal(0);
          const credit = balance?._sum.credit ?? decimal(0);
          return {
            accountId: a.id,
            code: a.code,
            name: a.name,
            type: a.type,
            debit: debit.toFixed(2),
            credit: credit.toFixed(2),
            balance: (['ASSET', 'EXPENSE'].includes(a.type)
              ? debit.minus(credit)
              : credit.minus(debit)
            ).toFixed(2),
          };
        });
      if (q.kind === 'balance-sheet') {
        const earnings = sum(rows.filter((r) => r.type === 'REVENUE').map((r) => r.balance)).minus(
          sum(rows.filter((r) => r.type === 'EXPENSE').map((r) => r.balance)),
        );
        return [
          ...rows.filter((r) => ['ASSET', 'LIABILITY', 'EQUITY'].includes(r.type)),
          {
            accountId: '',
            code: 'CURRENT_EARNINGS',
            name: 'Current unclosed earnings',
            type: 'EQUITY',
            debit: Prisma.Decimal.max(earnings.negated(), 0).toFixed(2),
            credit: Prisma.Decimal.max(earnings, 0).toFixed(2),
            balance: earnings.toFixed(2),
          },
        ];
      }
      return rows;
    }
  }
}
export async function report(
  projectId: string,
  q: ReportQuery,
  limit = 1000,
  projectScope?: readonly string[],
) {
  if (q.kind === 'project-expense-report' && projectScope) {
    return transaction(async (tx) => {
      const projects = await tx.project.findMany({
        where: { id: { in: [...projectScope] } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, timezone: true, currency: true },
      });
      const rows: ReportRow[] = [];
      for (const project of projects) {
        const results = await outgoingReport(tx, project, range(q, project.timezone), q, limit);
        rows.push(...results.map((row) => ({ ...row, currency: project.currency })));
        requireState(
          rows.length <= limit,
          'REPORT_TOO_LARGE',
          'Use a background export for this report.',
          422,
        );
      }
      const currencies = new Set(projects.map((project) => project.currency));
      return {
        kind: q.kind,
        rows,
        count: rows.length,
        summary: {},
        statement: undefined,
        currency: currencies.size === 1 ? projects[0]!.currency : '',
      };
    });
  }
  if (q.kind === 'customer-statement')
    return transaction((tx) => customerStatementReport(tx, projectId, q, limit));
  const { rows, land } = await transaction(async (tx) => ({
    rows: await queryReport(tx, projectId, q, limit),
    land: ['inventory', 'inventory-report', 'inventory-valuation-fifo'].includes(q.kind)
      ? (await plotCapacity(tx, projectId)).landUse
      : null,
  }));
  requireState(
    rows.length <= limit,
    'REPORT_TOO_LARGE',
    'Use a background export for this report.',
    422,
  );
  const summary: Record<string, string | boolean> = {};
  if (land?.configured) {
    for (const [key, area] of Object.entries({
      totalProjectArea: land.purchasedArea,
      totalWastageArea: land.nonPlotArea,
      netSaleableArea: land.netPlotArea,
      allocatedPlotArea: land.allocatedArea,
      remainingAvailableArea: land.remainingAvailableArea,
    }))
      if (area !== null) summary[key] = [area, land.areaUnit].filter(Boolean).join(' ');
    if (land.wastagePercentage !== null) summary.wastagePercentage = land.wastagePercentage + '%';
  }
  if (land?.needsReview) summary.landReview = 'Check the project land and property measurements';
  if (q.kind === 'trial-balance') {
    const debit = sum(rows.map((r) => String(r.debit)));
    const credit = sum(rows.map((r) => String(r.credit)));
    Object.assign(summary, {
      debit: debit.toFixed(2),
      credit: credit.toFixed(2),
      balanced: debit.eq(credit),
    });
  }
  if (q.kind === 'income-statement') {
    const revenue = sum(rows.filter((r) => r.type === 'REVENUE').map((r) => String(r.balance)));
    const expense = sum(rows.filter((r) => r.type === 'EXPENSE').map((r) => String(r.balance)));
    Object.assign(summary, {
      revenue: revenue.toFixed(2),
      expense: expense.toFixed(2),
      netIncome: revenue.minus(expense).toFixed(2),
    });
  }
  if (q.kind === 'balance-sheet') {
    const total = (type: string) =>
      sum(rows.filter((r) => r.type === type).map((r) => String(r.balance)));
    const assets = total('ASSET'),
      liabilities = total('LIABILITY'),
      equity = total('EQUITY');
    Object.assign(summary, {
      assets: assets.toFixed(2),
      liabilities: liabilities.toFixed(2),
      equity: equity.toFixed(2),
      balanced: assets.eq(liabilities.plus(equity)),
    });
  }
  if (q.kind === 'deal-profitability') {
    const totalBuy = sum(rows.map((r) => String(r.buyPrice || 0)));
    const totalExp = sum(
      rows.map((r) =>
        decimal(String(r.totalExpenses || 0)).plus(String(r.capitalizedExpenses || 0)),
      ),
    );
    const totalCost = sum(rows.map((r) => String(r.propertyCost || 0)));
    const totalSellingCosts = sum(
      rows.map((r) =>
        decimal(String(r.sellingBrokerage ?? '0')).plus(String(r.sellingExpensesTotal ?? '0')),
      ),
    );
    const soldRows = rows.filter((r) => Boolean(r.salePrice));
    const totalSales = sum(soldRows.map((r) => String(r.salePrice)));
    const soldCost = sum(
      soldRows.filter((r) => r.netProfit !== null).map((r) => String(r.totalDealCost ?? '0')),
    );
    const netProfit = sum(soldRows.map((r) => String(r.netProfit || '0')));
    const avgMargin = soldCost.gt(0) ? netProfit.div(soldCost).mul(100).toFixed(1) : '0.0';

    Object.assign(summary, {
      totalDeals: rows.length,
      soldCount: soldRows.length,
      availableCount: rows.filter((r) => r.dealStatus === 'AVAILABLE').length,
      totalBuyPrice: totalBuy.toFixed(2),
      totalExpenses: totalExp.toFixed(2),
      totalInvestedCost: totalCost.toFixed(2),
      totalSellingCosts: totalSellingCosts.toFixed(2),
      totalSalesRevenue: totalSales.toFixed(2),
      totalNetProfit: netProfit.toFixed(2),
      averageMarginPercent: avgMargin,
    });
  }
  return {
    kind: q.kind,
    summary,
    rows,
    count: rows.length,
    currency: (await db.project.findUniqueOrThrow({ where: { id: projectId } })).currency,
  };
}

function propertyDealCosts(
  acquisitionCost: Prisma.Decimal,
  expenses: { amount: Prisma.Decimal; treatment: string }[],
) {
  const capitalized = sum(
    expenses.filter(({ treatment }) => treatment === 'CAPITALIZED').map(({ amount }) => amount),
  );
  const operating = sum(
    expenses.filter(({ treatment }) => treatment === 'OPERATING').map(({ amount }) => amount),
  );
  const propertyCost = acquisitionCost.plus(capitalized);
  return { capitalized, operating, propertyCost, cost: propertyCost.plus(operating) };
}

export async function dealsProfitability(projectId: string) {
  return transaction(async (tx) => {
    const project = found(await tx.project.findUnique({ where: { id: projectId } }));
    const purchases = await tx.propertyPurchase.findMany({
      where: {
        projectId,
        status: { in: ['POSTED', 'DRAFT'] },
      },
      include: {
        vendor: { select: { id: true, name: true, phone: true } },
        unit: {
          select: {
            id: true,
            number: true,
            type: true,
            phase: true,
            block: true,
            size: true,
            measurementUnit: true,
            status: true,
            price: true,
            expenses: {
              where: {
                status: 'POSTED',
                kind: { in: ['LEGACY', 'OPERATING', 'CAPITALIZED', 'DEALER_COMMISSION'] },
                OR: [
                  { dealerCommission: null },
                  { dealerCommission: { booking: { status: 'CANCELLED' } } },
                ],
              },
              select: { amount: true, treatment: true },
            },
            bookings: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              where: { status: { in: ['CONFIRMED', 'DRAFT'] } },
              select: {
                id: true,
                reference: true,
                total: true,
                brokerageFee: true,
                sellingExpenseItems: true,
                sellingExpensesTotal: true,
                status: true,
                createdAt: true,
                customer: { select: { id: true, name: true, phone: true } },
                payments: {
                  where: { status: 'CLEARED' },
                  select: { amount: true },
                },
              },
              take: 1,
            },
          },
        },
        dealer: { select: { id: true, name: true, phone: true } },
        journal: { select: { id: true, reference: true } },
      },
      orderBy: { purchaseDate: 'desc' },
    });

    const deals = purchases.map((p) => {
      const booking = p.unit?.bookings?.[0];
      const costs = propertyDealCosts(p.total, p.unit?.expenses ?? []);
      const extraExpenses = p.total.minus(p.price);
      const { salePrice, netProfit, projectedProfit } = dealPosition(costs.cost, booking);
      const profitCost = costs.cost
        .plus(booking?.brokerageFee ?? 0)
        .plus(booking?.sellingExpensesTotal ?? 0);
      const profitMarginPercent =
        netProfit && profitCost.gt(0) ? netProfit.div(profitCost).mul(100).toFixed(1) : null;
      const collectedAmount = booking
        ? sum(booking.payments.map((pm) => pm.amount)).toFixed(2)
        : '0.00';

      const items = Array.isArray(p.expenseItems)
        ? (
            p.expenseItems as Array<{
              id?: string;
              name: string;
              category?: string;
              amount: string | number;
            }>
          ).map((i) => ({
            id: i.id ?? '',
            name: i.name,
            category: i.category ?? 'Renovation & Building',
            amount: String(i.amount),
          }))
        : [];

      return {
        id: p.id,
        reference: p.reference,
        fileReference: p.fileReference,
        title: p.title,
        location: p.location,
        purchaseDate: p.purchaseDate.toISOString().slice(0, 10),
        status: p.status,
        notes: p.notes,
        dealerId: p.dealerId,
        seller: {
          id: p.vendor?.id ?? '',
          name: p.vendor?.name ?? '—',
          phone: p.vendor?.phone ?? '',
        },
        buyPrice: p.price.toFixed(2),
        expenses: {
          taxes: p.taxes.toFixed(2),
          legalFees: p.legalFees.toFixed(2),
          brokerage: p.brokerage.toFixed(2),
          otherCosts: p.otherCosts.toFixed(2),
          items,
          total: extraExpenses.toFixed(2),
        },
        totalCost: p.total.toFixed(2),
        propertyCost: costs.propertyCost.toFixed(2),
        capitalizedExpenses: costs.capitalized.toFixed(2),
        operatingExpenses: costs.operating.toFixed(2),
        totalDealCost: profitCost.toFixed(2),
        sellingBrokerage: booking?.brokerageFee.toFixed(2) ?? '0.00',
        sellingExpenses: {
          total: booking?.sellingExpensesTotal.toFixed(2) ?? '0.00',
          items: Array.isArray(booking?.sellingExpenseItems)
            ? (booking.sellingExpenseItems as Array<{
                id?: string;
                name: string;
                amount: string;
              }>)
            : [],
        },
        unit: p.unit
          ? {
              id: p.unit.id,
              number: p.unit.number,
              type: p.unit.type,
              phase: p.unit.phase,
              block: p.unit.block,
              size: `${p.unit.size} ${p.unit.measurementUnit ?? ''}`.trim(),
              status: p.unit.status,
              listedPrice: p.unit.price.toFixed(2),
            }
          : null,
        buyer: booking?.customer
          ? {
              id: booking.customer.id,
              name: booking.customer.name,
              phone: booking.customer.phone ?? '',
              bookingId: booking.id,
              bookingReference: booking.reference,
              bookingStatus: booking.status,
            }
          : null,
        salePrice: salePrice ? salePrice.toFixed(2) : null,
        collected: collectedAmount,
        netProfit: netProfit ? netProfit.toFixed(2) : null,
        projectedProfit: projectedProfit?.toFixed(2) ?? null,
        profitMarginPercent: profitMarginPercent ? `${profitMarginPercent}%` : null,
        dealStatus: dealStage(p.status, p.unit?.status, booking?.status),
      };
    });

    const totalBuy = sum(deals.map((d) => d.buyPrice));
    const totalExp = sum(deals.map((d) => decimal(d.expenses.total).plus(d.capitalizedExpenses)));
    const totalCost = sum(deals.map((d) => d.propertyCost));
    const totalSellingCosts = sum(
      deals.map((d) => decimal(d.sellingBrokerage).plus(d.sellingExpenses.total)),
    );
    const soldDeals = deals.filter((d) => d.salePrice !== null);
    const totalSales = sum(soldDeals.map((d) => d.salePrice!));
    const soldCost = sum(soldDeals.filter((d) => d.netProfit !== null).map((d) => d.totalDealCost));
    const totalProfit = sum(soldDeals.map((d) => d.netProfit ?? '0'));
    const avgMargin = soldCost.gt(0) ? totalProfit.div(soldCost).mul(100).toFixed(1) : '0.0';

    return {
      currency: project.currency,
      summary: {
        totalAcquisitions: deals.length,
        soldCount: soldDeals.length,
        availableCount: deals.filter((d) => d.dealStatus === 'AVAILABLE').length,
        totalBuyPrice: totalBuy.toFixed(2),
        totalExpenses: totalExp.toFixed(2),
        totalInvestedCost: totalCost.toFixed(2),
        totalSellingCosts: totalSellingCosts.toFixed(2),
        totalSalesRevenue: totalSales.toFixed(2),
        totalRealizedProfit: totalProfit.toFixed(2),
        averageMarginPercent: avgMargin,
      },
      deals,
    };
  });
}
export async function dashboard(projectId: string, phase?: string) {
  const cacheKey = `pms:dashboard:${projectId}:${phase ?? ''}`;
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached) as unknown;
  const result = await transaction(async (tx) => {
    const project = found(await tx.project.findUnique({ where: { id: projectId } }));
    const totalProjects = await tx.project.count();
    const unit = { projectId, phase };
    const inventory = await tx.unit.groupBy({ by: ['status'], where: unit, _count: true });
    const sales = await tx.booking.aggregate({
      where: { unit, status: 'CONFIRMED' },
      _sum: { total: true },
      _count: true,
    });
    const collections = await tx.payment.aggregate({
      where: { booking: { unit }, status: 'CLEARED' },
      _sum: { amount: true },
    });
    const dueRows = await queryReport(tx, projectId, { kind: 'installments', phase }, 100000);
    requireState(
      dueRows.length <= 100000,
      'DASHBOARD_TOO_LARGE',
      'This dashboard requires materialized reporting configuration.',
      422,
    );
    const outstanding = sum(dueRows.map((r) => String(r.outstanding)));
    const overdue = sum(dueRows.map((r) => String(r.overdue)));
    const defaulters = new Set(
      dueRows.filter((r) => decimal(String(r.overdue)).gt(0)).map((r) => r.customerId),
    ).size;
    const upcoming = dueRows.filter(
      (r) => r.lateDays === 0 && decimal(String(r.outstanding)).gt(0),
    );
    const upcomingAmount = sum(upcoming.map((r) => String(r.outstanding)));

    const availableCount = inventory.find((i) => i.status === 'AVAILABLE')?._count ?? 0;
    const bookedCount = inventory.find((i) => i.status === 'BOOKED')?._count ?? 0;
    const soldCount = inventory.find((i) => i.status === 'SOLD')?._count ?? 0;

    const dealerCount = await tx.dealer.count({ where: { projectId, active: true } });

    return {
      asOf: new Date().toISOString(),
      currency: project.currency,
      timezone: project.timezone,
      totalProjects,
      inventory: Object.fromEntries(inventory.map((i) => [i.status, i._count])),
      totalInventory: inventory.reduce((s, i) => s + i._count, 0),
      availableProperties: availableCount,
      bookedProperties: bookedCount,
      soldProperties: soldCount,
      confirmedBookings: sales._count,
      netSales: sales._sum.total?.toFixed(2) ?? '0.00',
      totalSalesValue: sales._sum.total?.toFixed(2) ?? '0.00',
      verifiedCollections: collections._sum.amount?.toFixed(2) ?? '0.00',
      totalReceived: collections._sum.amount?.toFixed(2) ?? '0.00',
      outstanding: outstanding.toFixed(2),
      totalOutstanding: outstanding.toFixed(2),
      totalReceivables: outstanding.toFixed(2),
      overdue: overdue.toFixed(2),
      overdueInstallments: dueRows.filter((r) => decimal(String(r.overdue)).gt(0)).length,
      defaulterCount: defaulters,
      upcomingInstallments: upcoming.length,
      upcomingAmount: upcomingAmount.toFixed(2),
      activeDealers: dealerCount,
    };
  });
  await redis.set(cacheKey, JSON.stringify(result), 'EX', 15);
  return result;
}
export async function queueExport(
  ctx: Context,
  input: { report: ReportQuery; format: 'xlsx' | 'pdf' },
) {
  const job = await transaction(async (tx) => {
    const projectScope =
      input.report.kind === 'project-expense-report'
        ? (
            await tx.userProjectAccess.findMany({
              where: { userId: ctx.actor.id },
              select: { projectId: true },
            })
          ).map(({ projectId }) => projectId)
        : undefined;
    const j = await tx.backgroundJob.create({
      data: {
        projectId: ctx.projectId,
        createdBy: ctx.actor.id,
        kind: 'REPORT',
        payload: json({ ...input, projectScope }),
      },
    });
    await outbox(tx, 'export', { jobId: j.id });
    await audit(tx, ctx, 'report.export_requested', j.id, { kind: input.report.kind });
    return j;
  });

  // Ensure artifact is generated immediately so single-process dev and web servers fulfill downloads seamlessly
  import('../../jobs/artifacts.js').then((m) => m.generateArtifact(job.id)).catch(() => {});

  return job;
}
