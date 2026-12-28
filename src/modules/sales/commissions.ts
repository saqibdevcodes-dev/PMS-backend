import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Express } from 'express';
import type { Context } from '../../common/context.js';
import { db, lock, transaction, type Tx } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import { endpoint, id, uuid, paginationQuery, pagination, paged } from '../../common/http.js';
import type { Prisma } from '@prisma/client';
import { money } from '../../common/money.js';
import { audit } from '../../common/operations.js';
import { reverseExpense, saveExpense } from '../finance/expense-service.js';

export async function ensureCommissionExpense(tx: Tx, ctx: Context, bookingId: string) {
  await lock(tx, 'Booking', bookingId);
  const commission = await tx.dealerCommission.findUnique({
    where: { bookingId },
    include: { booking: { include: { unit: { select: { projectId: true } } } }, expense: true },
  });
  if (!commission || commission.expenseId || !commission.amount.gt(0)) return commission;
  requireState(
    commission.booking.unit.projectId === ctx.projectId,
    'FORBIDDEN',
    'Project access required.',
    403,
  );
  if (commission.booking.status !== 'CONFIRMED' || commission.requiresReview) return commission;
  if (
    await tx.expense.count({
      where: {
        projectId: ctx.projectId,
        unitId: commission.booking.unitId,
        payeeType: 'AGENT',
        payeeId: commission.dealerId,
        status: 'POSTED',
        category: { in: ['Agent Commission', 'Dealer Commission'] },
        dealerCommission: null,
      },
    })
  ) {
    return tx.dealerCommission.update({
      where: { id: commission.id },
      data: { requiresReview: true },
      include: { expense: true },
    });
  }
  const project = found(
    await tx.project.findUnique({ where: { id: ctx.projectId }, select: { timezone: true } }),
  );
  const expense = await saveExpense(
    tx,
    ctx,
    {
      kind: 'DEALER_COMMISSION',
      category: 'Dealer Commission',
      title: 'Dealer commission - ' + commission.booking.reference,
      description: 'Company commission for booking ' + commission.booking.reference,
      remarks: '',
      payeeType: 'AGENT',
      payeeId: commission.dealerId,
      unitId: commission.booking.unitId,
      amount: commission.amount.toFixed(2),
      incurredAt: DateTime.now().setZone(project.timezone).toISODate()!,
    },
    false,
    undefined,
    commission.id,
  );
  const result = await tx.dealerCommission.update({
    where: { id: commission.id },
    data: { expenseId: expense.id, status: 'PENDING' },
    include: { expense: true },
  });
  await audit(tx, ctx, 'dealer.commission_expense_created', commission.id, {
    bookingId,
    expenseId: expense.id,
  });
  return result;
}

export async function cancelBookingCommission(tx: Tx, ctx: Context, bookingId: string) {
  const commission = await tx.dealerCommission.findUnique({
    where: { bookingId },
    include: { expense: true },
  });
  if (!commission) return;
  if (
    commission.expense?.paidAmount.gt(0) ||
    commission.requiresReview ||
    (!commission.expense && commission.status === 'COMPLETED')
  ) {
    await tx.dealerCommission.update({
      where: { id: commission.id },
      data: { requiresReview: true, keepOnCancellation: false },
    });
    await audit(tx, ctx, 'dealer.commission_cancellation_review', commission.id);
    return;
  }
  if (commission.expense?.status === 'POSTED')
    await reverseExpense(tx, ctx, commission.expense.id, 'Booking cancelled: ' + bookingId, true);
  await tx.dealerCommission.update({ where: { id: commission.id }, data: { status: 'REJECTED' } });
}

export function commissionRoutes(app: Express) {
  endpoint(
    app,
    'get',
    '/projects/:projectId/dealer-payables',
    {
      permission: 'finance.read',
      summary: 'Find dealers with approved unpaid commission expenses',
      query: paginationQuery.extend({ search: z.string().trim().max(200).default('') }),
    },
    async (ctx, _body, query) => {
      const eligible: Prisma.DealerCommissionWhereInput = {
        requiresReview: false,
        status: { not: 'REJECTED' },
        expense: {
          projectId: ctx.projectId,
          status: 'POSTED',
          paymentStatus: { in: ['PENDING', 'PARTIAL'] },
        },
        OR: [
          { booking: { status: 'CONFIRMED' } },
          { keepOnCancellation: true, booking: { status: 'CANCELLED' } },
        ],
      };
      const where: Prisma.DealerWhereInput = {
        projectId: ctx.projectId,
        commissions: { some: eligible },
        ...(query.search
          ? {
              OR: [
                { name: { contains: query.search, mode: 'insensitive' } },
                { phone: { contains: query.search } },
              ],
            }
          : {}),
      };
      const [dealers, total] = await Promise.all([
        db.dealer.findMany({
          where,
          ...pagination(query),
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            phone: true,
            commissions: {
              where: eligible,
              take: 1,
              orderBy: [{ expense: { incurredAt: 'asc' } }, { id: 'asc' }],
              select: {
                expense: {
                  select: {
                    id: true,
                    reference: true,
                    title: true,
                    payeeKey: true,
                    paidTo: true,
                    incurredAt: true,
                    amount: true,
                    paidAmount: true,
                  },
                },
              },
            },
          },
        }),
        db.dealer.count({ where }),
      ]);
      const balances = dealers.length
        ? await db.expense.groupBy({
            by: ['payeeId'],
            where: {
              projectId: ctx.projectId,
              payeeType: 'AGENT',
              payeeId: { in: dealers.map((dealer) => dealer.id) },
              dealerCommission: eligible,
            },
            _sum: { amount: true, paidAmount: true },
            _count: { _all: true },
          })
        : [];
      return paged(
        dealers.map((dealer) => {
          const balance = balances.find((item) => item.payeeId === dealer.id);
          const expense = dealer.commissions[0]?.expense;
          return {
            id: dealer.id,
            name: dealer.name,
            phone: dealer.phone,
            outstanding:
              balance?._sum.amount?.minus(balance._sum.paidAmount ?? 0).toFixed(2) ?? '0.00',
            expenseCount: balance?._count._all ?? 0,
            expense: expense
              ? { ...expense, outstanding: expense.amount.minus(expense.paidAmount).toFixed(2) }
              : null,
          };
        }),
        total,
        query,
      );
    },
  );
  const root = '/projects/:projectId/bookings/:id/commission';
  endpoint(
    app,
    'get',
    root + '/expense-candidates',
    {
      permission: 'finance.read',
      summary: 'Find existing expenses for commission reconciliation',
      query: z.object({ dealerId: uuid }).strict(),
    },
    async (ctx, _b, q, req) => {
      const booking = found(
        await db.booking.findFirst({ where: { id: id(req), unit: { projectId: ctx.projectId } } }),
      );
      return {
        items: await db.expense.findMany({
          where: {
            projectId: ctx.projectId,
            unitId: booking.unitId,
            payeeType: 'AGENT',
            payeeId: q.dealerId,
            category: { in: ['Agent Commission', 'Dealer Commission'] },
            status: 'POSTED',
            dealerCommission: null,
            OR: [{ bookingId: null }, { bookingId: booking.id }],
          },
          select: { id: true, reference: true, amount: true, paymentStatus: true },
          take: 100,
          orderBy: { incurredAt: 'desc' },
        }),
      };
    },
  );
  endpoint(
    app,
    'get',
    root,
    {
      permission: 'bookings.read',
      summary: 'Booking dealer commission, expense and payment position',
    },
    async (ctx, _b, _q, req) => {
      const booking = found(
        await db.booking.findFirst({
          where: { id: id(req), unit: { projectId: ctx.projectId } },
          select: {
            id: true,
            reference: true,
            status: true,
            dealerId: true,
            brokerName: true,
            brokerageFee: true,
          },
        }),
      );
      const commission = await db.dealerCommission.findUnique({
        where: { bookingId: booking.id },
        include: { dealer: { select: { id: true, name: true, phone: true } }, expense: true },
      });
      return {
        booking,
        commission,
        paid: commission?.expense?.paidAmount.toFixed(2) ?? '0.00',
        remaining:
          commission?.expense?.status === 'POSTED'
            ? commission.expense.amount.minus(commission.expense.paidAmount).toFixed(2)
            : '0.00',
        needsReview:
          commission?.requiresReview || Boolean(!commission && booking.brokerageFee.gt(0)),
      };
    },
  );
  endpoint(
    app,
    'patch',
    root,
    {
      permission: 'commissions.approve',
      summary: 'Set or reconcile a booking dealer commission',
      body: z
        .object({
          dealerId: uuid,
          amount: money,
          expectedAmount: money,
          expectedDealerId: uuid.nullable(),
          expectedExpenseId: uuid.nullable(),
          reason: z.string().trim().min(3).max(1000),
          existingExpenseId: uuid.optional(),
          acknowledgeUnpaid: z.boolean().default(false),
        })
        .strict(),
    },
    async (ctx, input, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('finance.post'),
          'FORBIDDEN',
          'Finance posting access required.',
          403,
        );
        await lock(tx, 'Booking', id(req));
        const booking = found(
          await tx.booking.findFirst({
            where: { id: id(req), unit: { projectId: ctx.projectId } },
          }),
        );
        requireState(
          ['DRAFT', 'CONFIRMED'].includes(booking.status) ||
            (booking.status === 'CANCELLED' && Boolean(input.existingExpenseId)),
          'COMMISSION_BOOKING_STATUS',
          'Adjust commissions only for active bookings.',
          409,
        );
        requireState(
          booking.brokerageFee.eq(input.expectedAmount),
          'COMMISSION_CHANGED',
          'The commission changed. Refresh before saving.',
          409,
        );
        const dealer = found(
          await tx.dealer.findFirst({
            where: { id: input.dealerId, projectId: ctx.projectId, active: true },
          }),
        );
        let commission = await tx.dealerCommission.findUnique({
          where: { bookingId: booking.id },
          include: { expense: true },
        });
        requireState(
          booking.dealerId === input.expectedDealerId &&
            (commission?.expenseId ?? null) === input.expectedExpenseId,
          'COMMISSION_CHANGED',
          'The dealer or expense changed. Refresh before saving.',
          409,
        );
        requireState(
          !commission?.expense?.paidAmount.gt(0),
          'COMMISSION_ALREADY_PAID',
          'Reverse incorrect payment vouchers before changing a paid commission.',
          409,
        );
        const historical =
          commission?.requiresReview || (!commission && booking.brokerageFee.gt(0));
        if (historical) {
          requireState(
            input.existingExpenseId ||
              (input.acknowledgeUnpaid && commission?.status !== 'COMPLETED'),
            'COMMISSION_RECONCILIATION_REQUIRED',
            'Link the existing expense, or confirm that this historical commission has not been paid or recorded as an expense.',
            422,
          );
        }
        if (commission?.expense?.status === 'POSTED') {
          requireState(
            ctx.actor.permissions.has('finance.reverse'),
            'FORBIDDEN',
            'Finance reversal access required to adjust the expense.',
            403,
          );
          await reverseExpense(tx, ctx, commission.expense.id, input.reason, true);
        }
        let linkedExpenseId: string | undefined;
        if (input.existingExpenseId) {
          const expense = found(
            await tx.expense.findFirst({
              where: {
                id: input.existingExpenseId,
                projectId: ctx.projectId,
                status: 'POSTED',
                dealerCommission: null,
              },
            }),
          );
          requireState(
            expense.payeeType === 'AGENT' &&
              expense.payeeId === dealer.id &&
              expense.unitId === booking.unitId &&
              expense.amount.eq(input.amount) &&
              ['Agent Commission', 'Dealer Commission'].includes(expense.category),
            'COMMISSION_EXPENSE_MISMATCH',
            'Choose a commission expense for this dealer and property with the same amount.',
            422,
          );
          requireState(
            !expense.bookingId || expense.bookingId === booking.id,
            'COMMISSION_EXPENSE_MISMATCH',
            'This expense belongs to another booking.',
            422,
          );
          requireState(
            commission?.status !== 'COMPLETED' || expense.paymentStatus === 'PAID',
            'COMMISSION_SETTLEMENT_MISMATCH',
            'A historically settled commission must be linked to its paid expense and voucher.',
            422,
          );
          linkedExpenseId = expense.id;
        }
        if (historical && !linkedExpenseId) {
          requireState(
            !(await tx.expense.count({
              where: {
                projectId: ctx.projectId,
                unitId: booking.unitId,
                payeeId: dealer.id,
                status: 'POSTED',
                category: { in: ['Agent Commission', 'Dealer Commission'] },
              },
            })),
            'COMMISSION_EXISTING_EXPENSE',
            'A commission expense already exists for this dealer and property. Link it instead.',
            409,
          );
        }
        await tx.booking.update({
          where: { id: booking.id },
          data: { dealerId: dealer.id, brokerName: dealer.name, brokerageFee: input.amount },
        });
        const data = {
          dealerId: dealer.id,
          amount: input.amount,
          expenseId: linkedExpenseId ?? null,
          requiresReview: booking.status === 'CANCELLED',
          status: 'PENDING' as const,
          settledAt: null,
          paymentReference: null,
        };
        if (commission) await tx.dealerCommission.update({ where: { id: commission.id }, data });
        else await tx.dealerCommission.create({ data: { ...data, bookingId: booking.id } });
        if (linkedExpenseId) {
          const expense = await tx.expense.findUniqueOrThrow({ where: { id: linkedExpenseId } });
          await tx.dealerCommission.update({
            where: { bookingId: booking.id },
            data: { status: expense.paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING' },
          });
        } else await ensureCommissionExpense(tx, ctx, booking.id);
        commission = await tx.dealerCommission.findUnique({
          where: { bookingId: booking.id },
          include: { expense: true },
        });
        await audit(tx, ctx, 'dealer.commission_adjusted', booking.id, {
          reason: input.reason,
          amount: input.amount,
          dealerId: dealer.id,
          linkedExpenseId,
        });
        return commission;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/keep-after-cancellation',
    {
      permission: 'commissions.approve',
      summary: 'Approve retaining dealer commission after booking cancellation',
      body: z.object({ reason: z.string().trim().min(3).max(1000) }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('finance.post'),
          'FORBIDDEN',
          'Finance posting access required.',
          403,
        );
        await lock(tx, 'Booking', id(req));
        const commission = found(
          await tx.dealerCommission.findFirst({
            where: {
              bookingId: id(req),
              booking: { status: 'CANCELLED', unit: { projectId: ctx.projectId } },
            },
            include: { expense: true },
          }),
        );
        requireState(
          commission.expense?.status === 'POSTED',
          'COMMISSION_RECONCILIATION_REQUIRED',
          'Link an actual commission expense before approving this balance.',
          422,
        );
        const updated = await tx.dealerCommission.update({
          where: { id: commission.id },
          data: { requiresReview: false, keepOnCancellation: true },
        });
        await audit(tx, ctx, 'dealer.cancelled_commission_retained', commission.id, {
          reason: b.reason,
        });
        return updated;
      }),
  );
}
