import type { Express } from 'express';
import { z } from 'zod';
import { db, transaction } from '../../database/client.js';
import { endpoint, uuid, id, paginationQuery, pagination, paged } from '../../common/http.js';
import { money, decimal, sum } from '../../common/money.js';
import type { Prisma } from '@prisma/client';
import { found, requireState } from '../../common/errors.js';
import { audit } from '../../common/operations.js';
import { requireImage } from '../images/service.js';
import { encrypt, decrypt } from '../../common/security.js';
import type { Context } from '../../common/context.js';
import type { Dealer } from '@prisma/client';

const root = '/projects/:projectId';
const contact = {
  email: z.union([z.email().max(200), z.literal('')]).default(''),
  address: z.string().trim().max(500).default(''),
  cnic: z
    .string()
    .trim()
    .max(15)
    .refine(
      (value) => !value || /^\d{5}-?\d{7}-?\d$/.test(value),
      'Enter a 13-digit CNIC, with or without hyphens.',
    )
    .default(''),
};
function dealerView(ctx: Context, dealer: Dealer) {
  const { cnicEncrypted, ...record } = dealer;
  const cnic = cnicEncrypted ? decrypt(cnicEncrypted) : '';
  return {
    ...record,
    cnic: ctx.actor.permissions.has('dealers.manage') ? cnic : undefined,
    cnicLast4: cnic ? cnic.slice(-4) : undefined,
  };
}
const commissionRate = money.refine(
  (value) => decimal(value).lte(100),
  'Commission rate must be between 0 and 100.',
);
function totals(
  commissions: {
    amount: Prisma.Decimal;
    status: string;
    requiresReview: boolean;
    expense: { amount: Prisma.Decimal; paidAmount: Prisma.Decimal; status: string } | null;
  }[],
) {
  const active = commissions.filter((c) => c.status !== 'REJECTED');
  const paid = sum(active.map((c) => c.expense?.paidAmount ?? 0));
  const pending = sum(
    active.map((c) =>
      c.expense?.status === 'POSTED' ? c.expense.amount.minus(c.expense.paidAmount) : 0,
    ),
  );
  return {
    totalCommission: sum(active.map((c) => c.amount)).toFixed(2),
    commissionPaid: paid.toFixed(2),
    commissionPending: pending.toFixed(2),
    commissionNeedsReview: active.filter((c) => c.requiresReview).length,
  };
}

export function dealerRoutes(app: Express) {
  endpoint(
    app,
    'get',
    root + '/dealers',
    {
      permission: 'dealers.read',
      summary: 'List dealers and sales performance for the project',
      query: paginationQuery.extend({
        search: z.string().max(200).optional(),
        active: z.enum(['true', 'false']).optional(),
      }),
    },
    async (ctx, _b, q) => {
      const where = {
        projectId: ctx.projectId,
        ...(q.active !== undefined ? { active: q.active === 'true' } : {}),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' as const } },
                { phone: { contains: q.search } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.dealer.findMany({
          where,
          include: {
            allocations: { select: { unitId: true } },
            bookings: {
              where: { status: 'CONFIRMED' },
              select: { id: true, total: true },
            },
            commissions: {
              select: {
                amount: true,
                status: true,
                requiresReview: true,
                expense: { select: { amount: true, paidAmount: true, status: true } },
              },
            },
          },
          ...pagination(q),
          orderBy: [{ createdAt: q.sort }, { id: q.sort }],
        }),
        db.dealer.count({ where }),
      ]);

      const formatted = items.map((d) => {
        const salesTotal = sum(d.bookings.map((b) => b.total));
        return {
          id: d.id,
          name: d.name,
          phone: d.phone,
          active: d.active,
          commissionPercent: d.commissionPercent.toFixed(2),
          photoId: d.photoId,
          createdAt: d.createdAt.toISOString(),
          assignedProperties: d.allocations.length,
          soldProperties: d.bookings.length,
          totalSalesValue: salesTotal.toFixed(2),
          ...totals(d.commissions),
        };
      });

      return paged(formatted, total, q);
    },
  );

  endpoint(
    app,
    'post',
    root + '/dealers',
    {
      permission: 'dealers.manage',
      summary: 'Register a dealer / agent for property sales and allocations',
      body: z
        .object({
          name: z.string().trim().min(2).max(200),
          ...contact,
          phone: z.string().trim().min(6).max(30),
          commissionPercent: commissionRate.default('0'),
          photoId: uuid.optional(),
        })
        .strict(),
      status: 201,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        if (b.photoId) await requireImage(tx, ctx, b.photoId, 'DEALER');
        const dealer = await tx.dealer.create({
          data: {
            projectId: ctx.projectId,
            name: b.name,
            phone: b.phone,
            email: b.email,
            address: b.address,
            cnicEncrypted: b.cnic ? encrypt(b.cnic.replace(/-/g, '')) : null,
            commissionPercent: b.commissionPercent,
            photoId: b.photoId,
          },
        });
        await audit(tx, ctx, 'dealer.created', dealer.id);
        return dealerView(ctx, dealer);
      }),
  );

  endpoint(
    app,
    'get',
    root + '/dealers/:id',
    {
      permission: 'dealers.read',
      summary: 'Get dealer detail with property allocations and commission history',
    },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const dealer = found(
          await tx.dealer.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
            include: {
              allocations: {
                include: {
                  unit: {
                    select: {
                      id: true,
                      number: true,
                      type: true,
                      size: true,
                      measurementUnit: true,
                      price: true,
                      status: true,
                      phase: true,
                      block: true,
                    },
                  },
                },
              },
              bookings: {
                select: {
                  id: true,
                  reference: true,
                  total: true,
                  status: true,
                  confirmedAt: true,
                  customer: { select: { id: true, name: true, phone: true } },
                  unit: { select: { id: true, number: true, type: true } },
                },
                orderBy: { createdAt: 'desc' },
              },
              commissions: {
                select: {
                  id: true,
                  bookingId: true,
                  amount: true,
                  status: true,
                  settledAt: true,
                  paymentReference: true,
                  requiresReview: true,
                  expenseId: true,
                  expense: {
                    select: {
                      id: true,
                      reference: true,
                      amount: true,
                      paidAmount: true,
                      status: true,
                      paymentStatus: true,
                    },
                  },
                  booking: { select: { reference: true } },
                },
                orderBy: { id: 'desc' },
              },
            },
          }),
        );

        const salesTotal = sum(
          dealer.bookings.filter((b) => b.status === 'CONFIRMED').map((b) => b.total),
        );

        return {
          id: dealer.id,
          name: dealer.name,
          phone: dealer.phone,
          email: dealer.email,
          address: dealer.address,
          cnic: dealerView(ctx, dealer).cnic,
          cnicLast4: dealerView(ctx, dealer).cnicLast4,
          active: dealer.active,
          commissionPercent: dealer.commissionPercent.toFixed(2),
          photoId: dealer.photoId,
          createdAt: dealer.createdAt.toISOString(),
          assignedProperties: dealer.allocations.length,
          soldProperties: dealer.bookings.filter((b) => b.status === 'CONFIRMED').length,
          totalSalesValue: salesTotal.toFixed(2),
          ...totals(dealer.commissions),
          allocations: dealer.allocations.map((a) => ({
            unitId: a.unitId,
            expiresAt: a.expiresAt.toISOString(),
            unitNumber: a.unit.number,
            unitType: a.unit.type,
            unitSize: `${a.unit.size} ${a.unit.measurementUnit}`,
            unitPrice: a.unit.price.toFixed(2),
            unitStatus: a.unit.status,
            phase: a.unit.phase,
            block: a.unit.block,
          })),
          bookings: dealer.bookings.map((b) => ({
            id: b.id,
            reference: b.reference,
            customerName: b.customer.name,
            customerPhone: b.customer.phone,
            unitNumber: b.unit.number,
            unitType: b.unit.type,
            total: b.total.toFixed(2),
            status: b.status,
            confirmedAt: b.confirmedAt?.toISOString() ?? null,
          })),
          commissions: dealer.commissions.map((c) => ({
            id: c.id,
            bookingReference: c.booking.reference,
            amount: c.amount.toFixed(2),
            status: c.status,
            settledAt: c.settledAt?.toISOString() ?? null,
            paymentReference: c.paymentReference,
            bookingId: c.bookingId,
            expenseId: c.expenseId,
            requiresReview: c.requiresReview,
            paid: c.expense?.paidAmount.toFixed(2) ?? '0.00',
            remaining:
              c.expense?.status === 'POSTED'
                ? c.expense.amount.minus(c.expense.paidAmount).toFixed(2)
                : '0.00',
            paymentStatus:
              c.expense?.paymentStatus ?? (c.requiresReview ? 'Needs review' : 'Not yet posted'),
          })),
        };
      }),
  );

  endpoint(
    app,
    'patch',
    root + '/dealers/:id',
    {
      permission: 'dealers.manage',
      summary: 'Update dealer information, commission rate or status',
      body: z
        .object({
          name: z.string().trim().min(2).max(200).optional(),
          phone: z.string().trim().min(6).max(30).optional(),
          email: contact.email.optional(),
          address: contact.address.optional(),
          cnic: contact.cnic.optional(),
          commissionPercent: commissionRate.optional(),
          active: z.boolean().optional(),
          photoId: uuid.nullable().optional(),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        found(await tx.dealer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }));
        if (b.photoId) await requireImage(tx, ctx, b.photoId, 'DEALER');
        const { cnic, ...fields } = b;
        const updated = await tx.dealer.update({
          where: { id: id(req) },
          data: {
            ...fields,
            ...(cnic !== undefined
              ? { cnicEncrypted: cnic ? encrypt(cnic.replace(/-/g, '')) : null }
              : {}),
          },
        });
        await audit(tx, ctx, 'dealer.updated', updated.id);
        return dealerView(ctx, updated);
      }),
  );

  endpoint(
    app,
    'post',
    root + '/dealers/:id/allocations',
    {
      permission: 'dealers.manage',
      summary: 'Assign an available property to a dealer without marking it sold',
      body: z
        .object({
          unitId: uuid,
          expiresAt: z.iso.datetime().optional(),
        })
        .strict(),
      status: 201,
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const dealer = found(
          await tx.dealer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        requireState(
          dealer.active,
          'DEALER_INACTIVE',
          'Cannot assign properties to an inactive dealer.',
          422,
        );

        const unit = found(
          await tx.unit.findFirst({ where: { id: b.unitId, projectId: ctx.projectId } }),
        );
        requireState(
          unit.status === 'AVAILABLE',
          'UNIT_NOT_AVAILABLE',
          'Only available properties can be assigned to a dealer.',
          422,
        );

        // Ensure not already allocated to this dealer
        const existing = await tx.dealerAllocation.findUnique({
          where: { dealerId_unitId: { dealerId: dealer.id, unitId: unit.id } },
        });
        requireState(
          !existing,
          'ALREADY_ALLOCATED',
          'This property is already assigned to this dealer.',
          409,
        );

        const expiresAt = b.expiresAt
          ? new Date(b.expiresAt)
          : new Date(Date.now() + 30 * 86400000); // 30 days default

        const allocation = await tx.dealerAllocation.create({
          data: {
            dealerId: dealer.id,
            unitId: unit.id,
            expiresAt,
          },
          include: {
            unit: { select: { number: true, type: true, price: true } },
          },
        });

        await audit(tx, ctx, 'dealer.property_allocated', dealer.id, {
          unitId: unit.id,
          unitNumber: unit.number,
        });

        return allocation;
      }),
  );

  endpoint(
    app,
    'delete',
    root + '/dealers/:id/allocations/:unitId',
    {
      permission: 'dealers.manage',
      summary: 'Unassign property allocation from dealer',
    },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const dealer = found(
          await tx.dealer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        const unitId = uuid.parse(req.params.unitId);

        found(
          await tx.dealerAllocation.findUnique({
            where: { dealerId_unitId: { dealerId: dealer.id, unitId } },
          }),
        );

        await tx.dealerAllocation.delete({
          where: { dealerId_unitId: { dealerId: dealer.id, unitId } },
        });

        await audit(tx, ctx, 'dealer.allocation_removed', dealer.id, { unitId });
        return { success: true };
      }),
  );

  endpoint(
    app,
    'post',
    root + '/dealers/commissions/:id/settle',
    {
      permission: 'commissions.approve',
      summary: 'Settle a pending dealer commission',
      body: z.object({ paymentReference: z.string().trim().min(3).max(200) }).strict(),
    },
    async () => {
      requireState(
        false,
        'COMMISSION_VOUCHER_REQUIRED',
        'Record the commission payment using the linked expense payment voucher.',
        409,
      );
      return {};
    },
  );
}
