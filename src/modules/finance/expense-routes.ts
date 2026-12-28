import { voucherAmountWords } from './voucher-amount-words.js';
import type { Express } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { db, transaction } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import {
  endpoint,
  id,
  idempotencyKey,
  pageQuery,
  paged,
  pagination,
  uuid,
} from '../../common/http.js';
import { sum } from '../../common/money.js';
import { idempotent } from '../../common/operations.js';
import {
  completeBuyback,
  draftPayeeSelect,
  eligibleBuybackWhere,
  expenseSaveInput,
  payeeType,
  postVoucher,
  reservedRefundAmount,
  reverseExpense,
  reverseVoucher,
  saleIsPaid,
  saveExpense,
  supplierExpensePosition,
  voucherDetails,
  voucherInput,
} from './expense-service.js';
import { expenseMethod } from './expense-config.js';
import { voucherPdf } from './expense-voucher-pdf.js';

const root = '/projects/:projectId';
const reversal = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();

export function centralizedExpenseRoutes(app: Express) {
  const save = (method: 'post' | 'patch') =>
    endpoint(
      app,
      method,
      root + '/expenses' + (method === 'patch' ? '/:id' : ''),
      {
        permission: 'finance.post',
        body: expenseSaveInput,
        summary:
          method === 'post'
            ? 'Create a centralized expense, optionally with its first payment'
            : 'Edit or post a draft expense',
        status: method === 'post' ? 201 : 200,
      },
      async (ctx, { draft, initialPayment, ...input }, _query, req) => {
        const existingId = method === 'patch' ? id(req) : undefined;
        const key = idempotencyKey(req);
        return transaction((tx) =>
          idempotent(
            tx,
            ctx,
            'expense.save',
            key,
            { existingId, draft, initialPayment, input },
            async () => {
              const expense = await saveExpense(tx, ctx, input, draft, existingId);
              const voucher =
                initialPayment &&
                (await postVoucher(tx, ctx, {
                  ...initialPayment,
                  allocations: [{ expenseId: expense.id, amount: initialPayment.amount }],
                }));
              return {
                expense: voucher
                  ? await tx.expense.findUniqueOrThrow({ where: { id: expense.id } })
                  : expense,
                voucher: voucher ?? null,
              };
            },
          ),
        );
      },
    );
  save('post');
  save('patch');

  endpoint(
    app,
    'get',
    root + '/expenses/:id',
    { permission: 'finance.read', summary: 'Expense details, attachments and payment history' },
    async (ctx, _body, _query, req) => {
      const documents = ctx.actor.permissions.has('documents.read');
      const expense = found(
        await db.expense.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: {
            dealerCommission: { select: { bookingId: true, requiresReview: true } },
            unit: { select: { number: true } },
            booking: { select: { reference: true } },
            purchase: { select: { reference: true, title: true } },
            vendor: { select: { name: true } },
            document: documents ? { select: { id: true, name: true } } : false,
            attachments: documents
              ? { include: { document: { select: { id: true, name: true } } } }
              : false,
            allocations: {
              include: {
                voucher: {
                  select: { id: true, reference: true, paidAt: true, method: true, status: true },
                },
              },
              orderBy: { voucher: { paidAt: 'desc' } },
            },
          },
        }),
      );
      return expense;
    },
  );

  endpoint(
    app,
    'post',
    root + '/expenses/:id/reverse',
    { permission: 'finance.reverse', summary: 'Reverse a posted expense', body: reversal },
    async (ctx, body, _query, req) =>
      transaction((tx) => reverseExpense(tx, ctx, id(req), body.reason)),
  );
  endpoint(
    app,
    'post',
    root + '/expenses/:id/complete-buyback',
    {
      permission: 'transfers.approve',
      summary: 'Accept the property back into company inventory',
      body: reversal,
    },
    async (ctx, body, _query, req) =>
      transaction((tx) => completeBuyback(tx, ctx, id(req), body.reason)),
  );

  endpoint(
    app,
    'get',
    root + '/expense-payees',
    {
      permission: 'finance.read',
      summary: 'List payees with expense history',
      query: pageQuery.extend({ type: payeeType.optional() }),
    },
    async (ctx, _body, query) => {
      const where: Prisma.ExpenseWhereInput = {
        projectId: ctx.projectId,
        payeeKey: { not: null },
        payeeType: query.type,
        ...(query.search
          ? {
              OR: [
                { paidTo: { contains: query.search, mode: 'insensitive' } },
                { vendor: { name: { contains: query.search, mode: 'insensitive' } } },
              ],
            }
          : {}),
      };
      // Group by payee identity so older spelling or name changes do not split balances.
      const keys = await db.expense.groupBy({
        by: ['payeeKey'],
        where,
        _max: { paidTo: true, payeeType: true },
        orderBy: [{ _max: { paidTo: 'asc' } }, { payeeKey: 'asc' }],
        skip: pagination(query).skip,
        take: query.limit + 1,
      });
      return {
        items: keys.slice(0, query.limit).map((item) => ({
          id: item.payeeKey,
          name: item._max.paidTo ?? item.payeeKey,
          type: item._max.payeeType,
        })),
        hasMore: keys.length > query.limit,
      };
    },
  );

  endpoint(
    app,
    'get',
    root + '/expense-employees',
    {
      permission: 'finance.post',
      summary: 'List active employees assigned to this project',
      query: pageQuery,
    },
    async (ctx, _body, query) => {
      const where = {
        active: true,
        accountType: 'STAFF' as const,
        projects: { some: { projectId: ctx.projectId } },
      };
      const [items, total] = await Promise.all([
        db.user.findMany({
          where,
          select: draftPayeeSelect,
          ...pagination(query),
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
        db.user.count({ where }),
      ]);
      return paged(items, total, query);
    },
  );

  endpoint(
    app,
    'get',
    root + '/buyback-sales',
    {
      permission: 'finance.post',
      summary: 'Fully paid properties owned by the selected customer',
      query: z.object({ customerId: uuid }).strict(),
    },
    async (ctx, _body, { customerId }) => {
      requireState(
        ctx.actor.permissions.has('customers.read') &&
          ctx.actor.permissions.has('bookings.read') &&
          ctx.actor.permissions.has('payments.read'),
        'FORBIDDEN',
        'Customer, booking and payment access is required.',
        403,
      );
      const sales = await db.booking.findMany({
        where: eligibleBuybackWhere(ctx.projectId, customerId),
        select: {
          id: true,
          reference: true,
          total: true,
          confirmedAt: true,
          unit: { select: { id: true, number: true } },
          payments: {
            orderBy: { paidAt: 'asc' },
            select: {
              id: true,
              status: true,
              amount: true,
              method: true,
              paidAt: true,
              receipt: { select: { reference: true } },
            },
          },
        },
        orderBy: { reference: 'asc' },
      });
      return transaction(async (tx) => {
        const eligible = [];
        for (const sale of sales) if (await saleIsPaid(tx, sale)) eligible.push(sale);
        return eligible;
      });
    },
  );

  endpoint(
    app,
    'get',
    root + '/expense-refund-credits',
    {
      permission: 'refunds.approve',
      summary: 'Cleared receipts with unused credit available for a standalone customer refund',
      query: z.object({ customerId: uuid }).strict(),
    },
    async (ctx, _body, { customerId }) => {
      requireState(
        ctx.actor.permissions.has('customers.read') && ctx.actor.permissions.has('payments.read'),
        'FORBIDDEN',
        'Customer and payment access is required.',
        403,
      );
      return transaction(async (tx) => {
        const payments = await tx.payment.findMany({
          where: {
            payerId: customerId,
            status: 'CLEARED',
            booking: {
              unit: { projectId: ctx.projectId },
              status: 'CONFIRMED',
              boughtBackAt: null,
              cancellation: { isNot: { status: { in: ['PENDING', 'APPROVED', 'COMPLETED'] } } },
            },
          },
          select: {
            id: true,
            amount: true,
            receipt: { select: { reference: true } },
            booking: { select: { reference: true } },
            allocations: { where: { reversedAt: null }, select: { amount: true } },
          },
          orderBy: { paidAt: 'desc' },
        });
        const result = [];
        for (const payment of payments) {
          const available = payment.amount
            .minus(sum(payment.allocations.map((allocation) => allocation.amount)))
            .minus(await reservedRefundAmount(tx, payment.id));
          if (available.gt(0))
            result.push({
              id: payment.id,
              source: 'RECEIPT',
              reference: payment.receipt?.reference ?? payment.booking.reference,
              available: available.toFixed(2),
            });
        }
        const refunds = await tx.refund.findMany({
          where: {
            status: 'PENDING',
            expenses: { none: { status: 'POSTED' } },
            cancellation: {
              status: 'COMPLETED',
              booking: { customerId, unit: { projectId: ctx.projectId } },
            },
          },
          select: {
            id: true,
            amount: true,
            cancellation: { select: { booking: { select: { reference: true } } } },
          },
          orderBy: { id: 'asc' },
        });
        for (const refund of refunds)
          result.push({
            id: refund.id,
            source: 'CANCELLATION',
            reference: refund.cancellation.booking.reference,
            available: refund.amount.toFixed(2),
          });
        return result;
      });
    },
  );

  endpoint(
    app,
    'get',
    root + '/expense-supplier-balances',
    {
      permission: 'finance.read',
      summary: 'Supplier purchases with available balances',
      query: z.object({ vendorId: uuid }).strict(),
    },
    async (ctx, _body, { vendorId }) =>
      transaction(async (tx) => {
        const purchases = await tx.propertyPurchase.findMany({
          where: { projectId: ctx.projectId, vendorId, status: 'POSTED' },
          select: {
            id: true,
            title: true,
            reference: true,
            price: true,
            payments: { where: { status: 'POSTED' }, select: { amount: true } },
          },
          orderBy: { purchaseDate: 'desc' },
        });
        const result = [];
        for (const purchase of purchases) {
          const { reserved } = await supplierExpensePosition(tx, purchase.id);
          const available = purchase.price
            .minus(sum(purchase.payments.map((payment) => payment.amount)))
            .minus(reserved);
          if (available.gt(0))
            result.push({
              id: purchase.id,
              title: purchase.title,
              reference: purchase.reference,
              available: available.toFixed(2),
            });
        }
        return result;
      }),
  );

  endpoint(
    app,
    'get',
    root + '/payment-vouchers',
    {
      permission: 'finance.read',
      summary: 'Central payment voucher register',
      query: pageQuery.extend({
        payeeKey: z.string().max(220).optional(),
        payeeType: payeeType.optional(),
        method: expenseMethod.optional(),
      }),
    },
    async (ctx, _body, query) => {
      const { timezone: zone } = found(
        await db.project.findUnique({ where: { id: ctx.projectId }, select: { timezone: true } }),
      );
      const where: Prisma.PaymentVoucherWhereInput = {
        projectId: ctx.projectId,
        payeeKey: query.payeeKey,
        payeeType: query.payeeType,
        method: query.method,
        status: query.status,
        paidAt: {
          gte: query.from
            ? DateTime.fromISO(query.from, { zone }).startOf('day').toJSDate()
            : undefined,
          lt: query.to
            ? DateTime.fromISO(query.to, { zone }).plus({ days: 1 }).startOf('day').toJSDate()
            : undefined,
        },
        ...(query.search
          ? {
              OR: [
                { reference: { contains: query.search, mode: 'insensitive' } },
                { payeeName: { contains: query.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const [items, total] = await db.$transaction([
        db.paymentVoucher.findMany({
          where,
          ...pagination(query),
          orderBy: [{ paidAt: query.sort }, { reference: query.sort }],
        }),
        db.paymentVoucher.count({ where }),
      ]);
      return paged(items, total, query);
    },
  );
  endpoint(
    app,
    'post',
    root + '/payment-vouchers',
    {
      permission: 'finance.post',
      body: voucherInput,
      summary: 'Post a single or consolidated payment voucher',
      status: 201,
    },
    async (ctx, body, _query, req) => {
      const key = idempotencyKey(req);
      return transaction((tx) =>
        idempotent(tx, ctx, 'expense.voucher', key, body, () => postVoucher(tx, ctx, body)),
      );
    },
  );
  endpoint(
    app,
    'get',
    root + '/payment-vouchers/:id',
    { permission: 'finance.read', summary: 'Read an issued payment voucher' },
    async (ctx, _body, _query, req) => {
      const voucher = found(
        await db.paymentVoucher.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: voucherDetails,
        }),
      );
      const { currency } = voucher.company as { currency: string };
      return { ...voucher, amountInWords: voucherAmountWords(voucher.amount, currency) };
    },
  );
  endpoint(
    app,
    'get',
    root + '/payment-vouchers/:id/pdf',
    { permission: 'finance.read', summary: 'Download or reprint a payment voucher' },
    async (ctx, _body, _query, req, res) => {
      const voucher = found(
        await db.paymentVoucher.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: voucherDetails,
        }),
      );
      const buffer = await voucherPdf(voucher);
      res
        .type('application/pdf')
        .attachment(voucher.reference + '.pdf')
        .send(buffer);
    },
  );
  endpoint(
    app,
    'post',
    root + '/payment-vouchers/:id/reverse',
    {
      permission: 'finance.reverse',
      body: reversal,
      summary: 'Reverse a voucher and reopen its outstanding amounts',
    },
    async (ctx, body, _query, req) =>
      transaction((tx) => reverseVoucher(tx, ctx, id(req), body.reason)),
  );
}
