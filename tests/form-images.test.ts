import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID, randomInt } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { ZodError } from 'zod';
import type { Prisma } from '@prisma/client';
import argon2 from 'argon2';
import ExcelJS from 'exceljs';

vi.mock('../src/database/client.js', async (original) => ({
  ...(await original<typeof import('../src/database/client.js')>()),
  db: (await import('./embedded-postgres.js')).testDb,
  transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    (await import('./embedded-postgres.js')).testDb.$transaction(work, { timeout: 20000 }),
}));
vi.mock('../src/modules/auth/service.js', async (original) => ({
  ...(await original<typeof import('../src/modules/auth/service.js')>()),
  authenticate: async (token: string) => {
    if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in first.');
    return {
      id: token === 'other' ? otherId : staffId,
      isSuperAdmin: token === 'admin',
      sessionId: randomUUID(),
      accountType: token === 'customer' ? 'CUSTOMER' : 'STAFF',
      permissions: new Set(
        token === 'form'
          ? ['transfers.request']
          : token === 'none'
            ? []
            : token === 'viewer'
              ? ['inventory.read']
              : token === 'creator'
                ? ['customers.create', 'customers.update', 'customers.read']
                : token === 'booker'
                  ? ['inventory.read', 'reservations.create', 'bookings.create']
                  : permissions,
      ),
    };
  },
}));
vi.mock('../src/integrations/storage.js', () => ({
  putObject: vi.fn(async () => {}),
  signedDownload: vi.fn(async () => 'https://storage.example.invalid/temporary'),
}));
vi.mock('../src/integrations/redis.js', () => ({ throttle: vi.fn(async () => true) }));
import { embedded, testDb as db, closeEmbedded } from './embedded-postgres.js';
import { AppError } from '../src/common/errors.js';
import { permissions } from '../src/common/permissions.js';
import { imageRoutes } from '../src/modules/images/routes.js';
import { foundationRoutes } from '../src/modules/foundation/routes.js';
import { searchRoutes } from '../src/modules/foundation/search.js';
import { cancelBookingCommission } from '../src/modules/sales/commissions.js';
import { crmRoutes } from '../src/modules/crm/routes.js';
import { documentRoutes } from '../src/modules/documents/routes.js';
import { letterRoutes } from '../src/modules/documents/letters.js';
import { decimal, sum } from '../src/common/money.js';
import { createPayment } from '../src/modules/sales/service.js';
import { salesRoutes } from '../src/modules/sales/routes.js';
import { signedDownload, putObject } from '../src/integrations/storage.js';
import { login, refresh } from '../src/modules/auth/service.js';
import { workflowRoutes } from '../src/modules/workflows/routes.js';
import { postJournal } from '../src/modules/finance/service.js';
import { financeRoutes } from '../src/modules/finance/routes.js';
import { reportRoutes } from '../src/modules/reports/routes.js';
import { transferChecks, possessionChecks, handoverReceipt } from './ownership-fixtures.js';
import { decrypt } from '../src/common/security.js';
import { resendCredentials, deliverCredentials } from '../src/modules/portal/credentials.js';
vi.mock('../src/integrations/notifications.js', async (original) => ({
  ...(await original<typeof import('../src/integrations/notifications.js')>()),
  sendEmail: vi.fn(async () => {}),
}));
import { deliverNotification, sendEmail } from '../src/integrations/notifications.js';
const nationalId = () => '35202' + String(randomInt(10000000, 99999999));

const app = express();
app.use(express.json(), (_req, res, next) => {
  res.locals.requestId = randomUUID();
  next();
});
imageRoutes(app);
foundationRoutes(app);
searchRoutes(app);
crmRoutes(app);
documentRoutes(app);
letterRoutes(app);
salesRoutes(app);
workflowRoutes(app);
financeRoutes(app);
reportRoutes(app);
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res
    .status(
      error instanceof AppError
        ? error.status
        : error instanceof ZodError || error.name === 'MulterError'
          ? 422
          : 500,
    )
    .json({ code: error.code, message: error.message, details: error.issues });
};
app.use(errors);
let staffId: string,
  otherId: string,
  projectId: string,
  otherProject: string,
  bookingId: string,
  accountId: string;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=',
  'base64',
);
const post = (path: string, token = 'staff') =>
  request(app)
    .post('/api/v1' + path)
    .set('Authorization', 'Bearer ' + token);
const get = (path: string, token = 'staff') =>
  request(app)
    .get('/api/v1' + path)
    .set('Authorization', 'Bearer ' + token);
async function upload(purpose: string, project?: string) {
  let req = post('/images').field('purpose', purpose);
  if (project) req = req.field('projectId', project);
  const res = await req.attach('file', png, 'photo.png');
  expect(res.status, res.text).toBe(201);
  return res.body.data.id as string;
}
const context = () => ({
  actor: {
    id: staffId,
    sessionId: randomUUID(),
    accountType: 'STAFF' as const,
    permissions: new Set(permissions),
  },
  projectId,
  requestId: randomUUID(),
});
beforeAll(async () => {
  for (const folder of (await readdir('prisma/migrations')).filter((f) => /^\d/.test(f)).sort())
    await embedded.exec(await readFile(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
  staffId = (
    await db.user.create({
      data: {
        name: 'Image admin',
        email: 'image-admin@example.invalid',
        passwordHash: 'test-only',
      },
    })
  ).id;
  otherId = (
    await db.user.create({
      data: {
        name: 'Other admin',
        email: 'other-admin@example.invalid',
        passwordHash: 'test-only',
      },
    })
  ).id;
  projectId = (await db.project.create({ data: { code: 'IMAGES', name: 'Image project' } })).id;
  otherProject = (await db.project.create({ data: { code: 'OTHER', name: 'Other project' } })).id;
  await db.userProjectAccess.create({ data: { userId: staffId, projectId } });
  accountId = (
    await db.account.create({ data: { projectId, code: 'BANK', name: 'Bank', type: 'ASSET' } })
  ).id;
  const customer = await db.customer.create({
    data: {
      projectId,
      name: 'Buyer',
      phone: '03001234567',
      reference: 'C-1',
      identityEncrypted: 'test',
      identityHash: 'test',
      identityLast4: '1234',
    },
  });
  const unit = await db.unit.create({
    data: {
      projectId,
      number: 'U-1',
      type: 'APARTMENT',
      size: '100',
      measurementUnit: 'sq ft',
      price: '1000',
      features: [],
    },
  });
  const reservation = await db.reservation.create({
    data: {
      reference: 'R-1',
      unitId: unit.id,
      customerId: customer.id,
      createdBy: staffId,
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  const plan = await db.paymentPlan.create({
    data: {
      projectId,
      name: 'Plan',
      versions: { create: { version: 1, schedule: [], createdBy: staffId } },
    },
    include: { versions: true },
  });
  bookingId = (
    await db.booking.create({
      data: {
        reference: 'B-1',
        unitId: unit.id,
        customerId: customer.id,
        reservationId: reservation.id,
        planVersionId: plan.versions[0]!.id,
        status: 'CONFIRMED',
        basePrice: '1000',
        charges: '0',
        discount: '0',
        total: '1000',
        downPayment: '200',
        createdBy: staffId,
      },
    })
  ).id;
}, 60000);
afterAll(closeEmbedded);

describe('dealer commission expenses', () => {
  async function fixture() {
    const project = await post('/projects').send({
      name: 'Commission flow ' + randomUUID().slice(0, 8),
      location: 'Lahore',
    });
    expect(project.status, project.text).toBe(201);
    const pid = project.body.data.id as string,
      base = `/projects/${pid}`;
    const customer = await db.customer.create({
      data: {
        projectId: pid,
        name: 'Commission buyer',
        phone: '03001234567',
        reference: randomUUID(),
        identityEncrypted: 'test',
        identityHash: randomUUID(),
        identityLast4: '1234',
      },
    });
    const unit = await db.unit.create({
      data: {
        projectId: pid,
        number: 'COM-1',
        type: 'RESIDENTIAL_PLOT',
        size: '5',
        measurementUnit: 'marla',
        price: '1000000',
        features: [],
      },
    });
    const dealer = await post(base + '/dealers').send({
      name: 'Commission dealer',
      phone: '03005558888',
      commissionPercent: '2',
    });
    expect(dealer.status, dealer.text).toBe(201);
    const created = await post(base + '/bookings').send({
      customerId: customer.id,
      unitId: unit.id,
      dealerId: dealer.body.data.id,
      brokerageFee: '20000.00',
      paymentType: 'FULL_PAYMENT',
      confirm: false,
    });
    expect(created.status, created.text).toBe(201);
    const booking = created.body.data.booking;
    const setting = await db.projectSetting.findUniqueOrThrow({
      where: { projectId_key: { projectId: pid, key: 'accounting' } },
    });
    const cashId = (setting.value as Record<string, string>).cash!;
    return { pid, base, booking, unit, dealer: dealer.body.data, cashId };
  }
  it('posts one commission on confirmation, pays in parts, reverses and adjusts without double-counting profit', async () => {
    const { pid, base, booking, unit, dealer, cashId } = await fixture();
    expect(await db.expense.count({ where: { bookingId: booking.id } })).toBe(0);
    const confirmed = await post(base + '/bookings/' + booking.id + '/confirm').send({});
    expect(confirmed.status, confirmed.text).toBe(200);
    const commission = await db.dealerCommission.findUniqueOrThrow({
      where: { bookingId: booking.id },
    });
    expect(commission.expenseId).not.toBeNull();
    const expense = await db.expense.findUniqueOrThrow({ where: { id: commission.expenseId! } });
    expect(expense).toMatchObject({
      kind: 'DEALER_COMMISSION',
      category: 'Dealer Commission',
      payeeType: 'AGENT',
      payeeId: dealer.id,
      unitId: unit.id,
      bookingId: booking.id,
      paymentStatus: 'PENDING',
    });
    expect(expense.amount.toFixed(2)).toBe('20000.00');
    const payableDealers = await get(base + '/dealer-payables');
    expect(payableDealers.status, payableDealers.text).toBe(200);
    expect(payableDealers.body.data.items).toEqual([
      expect.objectContaining({
        id: dealer.id,
        outstanding: '20000.00',
        expenseCount: 1,
        expense: expect.objectContaining({ id: expense.id, outstanding: '20000.00' }),
      }),
    ]);
    expect((await get(base + '/dealer-payables?search=not-a-dealer')).body.data.items).toEqual([]);
    expect((await get(base + '/dealer-payables', 'viewer')).status).toBe(403);
    expect(
      (await db.booking.findUniqueOrThrow({ where: { id: booking.id } })).total.toFixed(2),
    ).toBe('1000000.00');
    const pay = (amount: string) =>
      post(base + '/payment-vouchers')
        .set('Idempotency-Key', randomUUID())
        .send({
          paymentAccountId: cashId,
          method: 'CASH',
          paidAt: new Date().toISOString().slice(0, 10),
          allocations: [{ expenseId: expense.id, amount }],
        });
    const first = await pay('8000.00');
    expect(first.status, first.text).toBe(201);
    expect((await get(base + '/dealer-payables')).body.data.items[0].outstanding).toBe('12000.00');
    await db.dealerCommission.update({
      where: { id: commission.id },
      data: { requiresReview: true },
    });
    expect((await get(base + '/dealer-payables')).body.data.items).toEqual([]);
    await db.dealerCommission.update({
      where: { id: commission.id },
      data: { requiresReview: false },
    });
    expect((await get(base + '/bookings/' + booking.id + '/commission')).body.data).toMatchObject({
      paid: '8000.00',
      remaining: '12000.00',
    });
    expect((await get(base + '/dealers/' + dealer.id)).body.data).toMatchObject({
      commissionPaid: '8000.00',
      commissionPending: '12000.00',
    });
    expect((await pay('13000.00')).status).toBe(422);
    const second = await pay('12000.00');
    expect(second.status, second.text).toBe(201);
    expect((await get(base + '/dealer-payables')).body.data.items).toEqual([]);
    expect(
      (await db.dealerCommission.findUniqueOrThrow({ where: { id: commission.id } })).status,
    ).toBe('COMPLETED');
    const adjust = (amount: string, expectedAmount = '20000.00') =>
      request(app)
        .patch('/api/v1' + base + '/bookings/' + booking.id + '/commission')
        .set('Authorization', 'Bearer staff')
        .send({
          dealerId: dealer.id,
          amount,
          expectedAmount,
          expectedDealerId: dealer.id,
          expectedExpenseId: expense.id,
          reason: 'Correct agreed commission',
        });
    expect((await adjust('10000.00')).status).toBe(409);
    for (const voucher of [first, second])
      expect(
        (
          await post(base + '/payment-vouchers/' + voucher.body.data.id + '/reverse').send({
            reason: 'Correct the commission payments',
          })
        ).status,
      ).toBe(200);
    const adjusted = await adjust('10000.00');
    expect(adjusted.status, adjusted.text).toBe(200);
    expect(adjusted.body.data.expenseId).not.toBe(expense.id);
    expect((await db.expense.findUniqueOrThrow({ where: { id: expense.id } })).status).toBe(
      'REVERSED',
    );
    expect(await db.expense.count({ where: { bookingId: booking.id, status: 'POSTED' } })).toBe(1);
    expect((await adjust('11000.00')).status).toBe(409);
    const vendor = await db.vendor.create({
      data: { projectId: pid, name: 'Commission test seller', phone: '03001112222' },
    });
    await db.propertyPurchase.create({
      data: {
        projectId: pid,
        unitId: unit.id,
        vendorId: vendor.id,
        reference: randomUUID(),
        title: 'Commission cost test',
        location: 'Lahore',
        purchaseDate: new Date(),
        price: '500000',
        total: '500000',
        fileReference: randomUUID(),
        createdBy: staffId,
      },
    });
    const report = await get(base + '/deal-profitability');
    expect(report.status, report.text).toBe(200);
    expect(report.body.data.deals[0].totalDealCost).toBe('510000.00');
    await db.$transaction(async (tx) => {
      await cancelBookingCommission(tx, { ...context(), projectId: pid }, booking.id);
      await tx.booking.update({ where: { id: booking.id }, data: { status: 'CANCELLED' } });
    });
    expect(
      (await db.expense.findUniqueOrThrow({ where: { id: adjusted.body.data.expenseId } })).status,
    ).toBe('REVERSED');
    expect(
      (await db.dealerCommission.findUniqueOrThrow({ where: { id: commission.id } })).status,
    ).toBe('REJECTED');
  });
  it('reconciles a historical settlement with an existing paid expense without paying it twice', async () => {
    const { pid, base, booking, unit, dealer, cashId } = await fixture();
    await db.booking.update({ where: { id: booking.id }, data: { status: 'CONFIRMED' } });
    await db.dealerCommission.update({
      where: { bookingId: booking.id },
      data: { status: 'COMPLETED', requiresReview: true },
    });
    const path = `/api/v1${base}/bookings/${booking.id}/commission`;
    const body = {
      dealerId: dealer.id,
      amount: '20000.00',
      expectedAmount: '20000.00',
      expectedDealerId: dealer.id,
      expectedExpenseId: null,
      reason: 'Reconcile historical payment',
    };
    expect(
      (
        await request(app)
          .patch(path)
          .set('Authorization', 'Bearer staff')
          .send({ ...body, acknowledgeUnpaid: true })
      ).status,
    ).toBe(422);
    const existing = await post(base + '/expenses')
      .set('Idempotency-Key', randomUUID())
      .send({
        kind: 'OPERATING',
        category: 'Agent Commission',
        title: 'Historical dealer payment',
        payeeType: 'AGENT',
        payeeId: dealer.id,
        unitId: unit.id,
        amount: '20000.00',
        incurredAt: new Date().toISOString().slice(0, 10),
        initialPayment: {
          paymentAccountId: cashId,
          method: 'CASH',
          paidAt: new Date().toISOString().slice(0, 10),
          amount: '20000.00',
        },
      });
    expect(existing.status, existing.text).toBe(201);
    const linked = await request(app)
      .patch(path)
      .set('Authorization', 'Bearer staff')
      .send({ ...body, existingExpenseId: existing.body.data.expense.id });
    expect(linked.status, linked.text).toBe(200);
    expect(linked.body.data).toMatchObject({
      expenseId: existing.body.data.expense.id,
      requiresReview: false,
      status: 'COMPLETED',
    });
    expect(await db.expense.count({ where: { projectId: pid } })).toBe(1);
    expect((await get(base + '/dealers/' + dealer.id)).body.data).toMatchObject({
      commissionPaid: '20000.00',
      commissionPending: '0.00',
    });
    await db.$transaction(async (tx) => {
      await cancelBookingCommission(tx, { ...context(), projectId: pid }, booking.id);
      await tx.booking.update({ where: { id: booking.id }, data: { status: 'CANCELLED' } });
    });
    expect(
      (await db.dealerCommission.findUniqueOrThrow({ where: { bookingId: booking.id } }))
        .requiresReview,
    ).toBe(true);
    expect(
      (
        await db.expense.findUniqueOrThrow({ where: { id: existing.body.data.expense.id } })
      ).paidAmount.toFixed(2),
    ).toBe('20000.00');
  });
});

describe('saved letter management', () => {
  it('searches encrypted forms, updates one record, rejects stale edits and hides deleted letters', async () => {
    const root = `/projects/${projectId}/letters`;
    const created = await post(root).send({
      kind: 'Allotment',
      values: { customerName: 'Ayesha Lettertest', phone: '0300-555-8123', property: 'Plot Z-921' },
    });
    expect(created.status, created.text).toBe(200);
    const saved = created.body.data;
    const path = `${root}/${saved.id}`;
    expect(
      (await get(root + '?search=Ayesha%20Lettertest')).body.data.items.map(
        (r: { id: string }) => r.id,
      ),
    ).toContain(saved.id);
    expect(
      (await get(root + '?search=03005558123')).body.data.items.map((r: { id: string }) => r.id),
    ).toContain(saved.id);
    expect((await get(root + '?kind=Transfer&search=Lettertest')).body.data.items).toEqual([]);
    expect((await get(path, 'none')).status).toBe(403);
    expect((await get(`/projects/${otherProject}/letters/${saved.id}`, 'other')).status).toBe(404);
    const updated = await request(app)
      .patch('/api/v1' + path)
      .set('Authorization', 'Bearer staff')
      .send({
        revision: 1,
        form: { values: { customerName: 'Bilal Lettertest', phone: '0300-555-8123' } },
      });
    expect(updated.status, updated.text).toBe(200);
    expect(updated.body.data).toMatchObject({ reference: saved.reference, revision: 2 });
    expect(await db.letterRecord.count({ where: { id: saved.id } })).toBe(1);
    const persisted = await db.letterRecord.findUniqueOrThrow({ where: { id: saved.id } });
    expect(JSON.stringify(persisted.content)).not.toContain('Bilal');
    expect((await get(root + '?search=Ayesha%20Lettertest')).body.data.items).toEqual([]);
    expect((await get(root + '?search=Bilal%20Lettertest')).body.data.items[0].id).toBe(saved.id);
    const search = await get(`/projects/${projectId}/search?q=Bilal%20Lettertest`);
    expect(search.status, search.text).toBe(200);
    expect(search.body.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: saved.id, kind: 'letters' })]),
    );
    expect((await get(root + '?search=%3F%3F%3F')).body.data.items).toEqual([]);
    expect(
      (
        await request(app)
          .patch('/api/v1' + path)
          .set('Authorization', 'Bearer staff')
          .send({ revision: 1, form: { values: {} } })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .delete('/api/v1' + path)
          .set('Authorization', 'Bearer staff')
          .send({ revision: 2 })
      ).status,
    ).toBe(200);
    expect((await get(path)).status).toBe(404);
    expect((await get(root + '?search=Lettertest')).body.data.items).toEqual([]);
    expect(
      (await db.letterRecord.findUniqueOrThrow({ where: { id: saved.id } })).deletedAt,
    ).not.toBeNull();
    expect(
      await db.auditLog.count({ where: { entityId: saved.id, action: 'letter.deleted' } }),
    ).toBe(1);
  });
});

describe('project plot capacity', () => {
  it('saves a plan with mixed legacy units and allows plots to be corrected one at a time', async () => {
    const created = await post('/projects').send({
      name: 'Legacy capacity ' + randomUUID().slice(0, 8),
      location: 'Multan',
    });
    expect(created.status, created.text).toBe(201);
    const pid = created.body.data.id as string;
    const base = `/projects/${pid}`;
    const legacy = await db.unit.create({
      data: {
        projectId: pid,
        number: 'Legacy',
        type: 'PLOT',
        size: '1',
        measurementUnit: 'Unit',
        price: '1000',
      },
    });
    const mixed = await db.unit.create({
      data: {
        projectId: pid,
        number: 'Mixed',
        type: 'COMMERCIAL_PLOT',
        size: '1200',
        measurementUnit: 'sq ft',
        price: '1000',
      },
    });
    const property = {
      number: 'Measured',
      type: 'RESIDENTIAL_PLOT',
      size: '4',
      measurementUnit: 'marla',
      price: '1000',
    };
    expect((await post(base + '/units').send(property)).status).toBe(201);
    const apartment = await post(base + '/units').send({
      ...property,
      number: 'Apartment',
      type: 'APARTMENT',
    });
    expect(apartment.status, apartment.text).toBe(201);
    const patch = (path: string, body: object) =>
      request(app)
        .patch('/api/v1' + path)
        .set('Authorization', 'Bearer staff')
        .send(body);
    const configured = await patch(base, {
      plannedPlotCount: 4,
      plannedPlotArea: '20',
      plotAreaUnit: 'marla',
    });
    expect(configured.status, configured.text).toBe(200);
    expect((await patch(base, { name: 'Updated legacy project' })).status).toBe(200);
    const unchanged = await db.unit.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(unchanged.measurementUnit).toBe('Unit');
    expect(unchanged.size.toFixed(2)).toBe('1.00');
    expect((await get(base + '/plot-capacity')).body.data).toMatchObject({
      unmatchedPlotCount: 2,
      usedPlotCount: 3,
      usedPlotArea: null,
      remainingPlotArea: null,
    });
    expect((await patch(base, { plannedPlotCount: 2 })).body.code).toBe('PLOT_COUNT_EXCEEDED');
    expect((await patch(base, { plannedPlotArea: '3' })).body.code).toBe('PLOT_AREA_EXCEEDED');
    expect(
      (await post(base + '/units').send({ ...property, number: 'New', size: '5' })).body.code,
    ).toBe('PLOT_AREA_UNITS_MISMATCH');
    expect(
      (await patch(base + '/units/' + apartment.body.data.id, { type: 'RESIDENTIAL_PLOT' })).body
        .code,
    ).toBe('PLOT_AREA_UNITS_MISMATCH');
    const firstRepair = await patch(base + '/units/' + legacy.id, {
      type: 'RESIDENTIAL_PLOT',
      size: '5',
      measurementUnit: 'marla',
    });
    expect(firstRepair.status, firstRepair.text).toBe(200);
    expect((await get(base + '/plot-capacity')).body.data.unmatchedPlotCount).toBe(1);
    expect(
      (await patch(base + '/units/' + mixed.id, { size: '16', measurementUnit: 'marla' })).body
        .code,
    ).toBe('PLOT_AREA_EXCEEDED');
    const secondRepair = await patch(base + '/units/' + mixed.id, {
      size: '6',
      measurementUnit: 'marla',
    });
    expect(secondRepair.status, secondRepair.text).toBe(200);
    expect((await get(base + '/plot-capacity')).body.data).toMatchObject({
      unmatchedPlotCount: 0,
      usedPlotArea: '15.00',
      remainingPlotArea: '5.00',
    });
    const added = await post(base + '/units').send({ ...property, number: 'New', size: '5' });
    expect(added.status, added.text).toBe(201);
  });

  it('tracks remaining plots and area and enforces both limits during property changes', async () => {
    const created = await post('/projects').send({
      name: 'Capacity ' + randomUUID().slice(0, 8),
      location: 'Lahore',
      plannedPlotCount: 2,
      plannedPlotArea: '10',
      plotAreaUnit: 'marla',
    });
    expect(created.status, created.text).toBe(201);
    const base = `/projects/${created.body.data.id as string}`;
    const property = (number: string, size: string, type = 'RESIDENTIAL_PLOT') => ({
      number,
      type,
      size,
      measurementUnit: 'marla',
      price: '1000',
      features: [],
    });
    const first = await post(base + '/units').send(property('P-1', '5'));
    expect(first.status, first.text).toBe(201);
    const tooLarge = await post(base + '/units').send(property('P-2', '6'));
    expect(tooLarge.status, tooLarge.text).toBe(422);
    expect(tooLarge.body.code).toBe('PLOT_AREA_EXCEEDED');
    const wrongUnit = await post(base + '/units').send({
      ...property('P-2', '4'),
      measurementUnit: 'sq ft',
    });
    expect(wrongUnit.status, wrongUnit.text).toBe(422);
    expect(wrongUnit.body.code).toBe('PLOT_AREA_UNIT_REQUIRED');
    const second = await post(base + '/units').send(property('P-2', '4', 'COMMERCIAL_PLOT'));
    expect(second.status, second.text).toBe(201);
    const capacity = await get(base + '/plot-capacity');
    expect(capacity.status, capacity.text).toBe(200);
    expect(capacity.body.data).toMatchObject({
      configured: true,
      plannedPlotCount: 2,
      plannedPlotArea: '10.00',
      usedPlotCount: 2,
      usedPlotArea: '9.00',
      remainingPlotCount: 0,
      remainingPlotArea: '1.00',
    });
    const third = await post(base + '/units').send(property('P-3', '1'));
    expect(third.status, third.text).toBe(422);
    expect(third.body.code).toBe('PLOT_COUNT_EXCEEDED');
    const resized = await request(app)
      .patch('/api/v1' + base + '/units/' + first.body.data.id)
      .set('Authorization', 'Bearer staff')
      .send({ size: '7' });
    expect(resized.status, resized.text).toBe(422);
    expect(resized.body.code).toBe('PLOT_AREA_EXCEEDED');
    const reducedPlan = await request(app)
      .patch('/api/v1' + base)
      .set('Authorization', 'Bearer staff')
      .send({ plannedPlotCount: 1 });
    expect(reducedPlan.status, reducedPlan.text).toBe(422);
    expect(reducedPlan.body.code).toBe('PLOT_COUNT_EXCEEDED');
    const apartment = await post(base + '/units').send(property('A-1', '100', 'APARTMENT'));
    expect(apartment.status, apartment.text).toBe(201);
    expect((await get(base + '/plot-capacity')).body.data.remainingPlotCount).toBe(0);
  });
});

describe('installment collection and committed inventory', () => {
  async function collectionFixture() {
    const project = await post('/projects').send({
      name: 'Collection ' + randomUUID().slice(0, 8),
      location: 'Karachi',
    });
    expect(project.status, project.text).toBe(201);
    const pid = project.body.data.id as string;
    await db.userProjectAccess.create({ data: { userId: otherId, projectId: pid } });
    const buyer = await db.customer.create({
      data: {
        projectId: pid,
        reference: randomUUID(),
        name: 'Collection buyer',
        phone: '03001234567',
        identityEncrypted: 'test',
        identityHash: randomUUID(),
        identityLast4: '0001',
      },
    });
    const unit = await db.unit.create({
      data: {
        projectId: pid,
        number: 'C-01',
        type: 'APARTMENT',
        size: '100',
        measurementUnit: 'sq ft',
        price: '1000',
        status: 'SOLD',
      },
    });
    const booking = await db.booking.create({
      data: {
        reference: randomUUID(),
        unitId: unit.id,
        customerId: buyer.id,
        basePrice: '1000',
        charges: '0',
        discount: '0',
        total: '1000',
        downPayment: '200',
        createdBy: staffId,
        paymentType: 'INSTALLMENTS',
        status: 'CONFIRMED',
        owners: { create: { customerId: buyer.id, share: '100' } },
      },
    });
    const first = await db.installment.create({
      data: {
        bookingId: booking.id,
        sequence: 0,
        version: 1,
        label: 'Down payment',
        dueDate: new Date('2026-01-01'),
        amount: '200',
      },
    });
    const second = await db.installment.create({
      data: {
        bookingId: booking.id,
        sequence: 1,
        version: 1,
        label: 'First installment',
        dueDate: new Date('2026-02-01'),
        amount: '800',
      },
    });
    const base = '/projects/' + pid;
    const input = { expectedAmount: '200', method: 'CASH', paidAt: new Date().toISOString() };
    const collect = (id: string, body = input, key = randomUUID(), token = 'staff') =>
      post(base + '/installments/' + id + '/payment', token)
        .set('Idempotency-Key', key)
        .send(body);
    return { pid, base, booking, unit, first, second, input, collect };
  }
  it('atomically approves cash once, enforces the next installment and rejects stale amounts', async () => {
    const f = await collectionFixture();
    expect((await f.collect(f.first.id, f.input, randomUUID(), 'booker')).status).toBe(403);
    expect((await f.collect(f.second.id, { ...f.input, expectedAmount: '800' })).body.code).toBe(
      'INSTALLMENT_NOT_NEXT',
    );
    expect((await f.collect(f.first.id, { ...f.input, expectedAmount: '201' })).body.code).toBe(
      'INSTALLMENT_AMOUNT_CHANGED',
    );
    const key = randomUUID();
    const result = await f.collect(f.first.id, f.input, key);
    expect(result.status, result.text).toBe(200);
    expect(result.body.data.status).toBe('CLEARED');
    expect(result.body.data.receipt.reference).toBeTruthy();
    expect((await f.collect(f.first.id, f.input, key)).body.data.id).toBe(result.body.data.id);
    expect(await db.payment.count({ where: { bookingId: f.booking.id } })).toBe(1);
    expect(await db.receipt.count({ where: { paymentId: result.body.data.id } })).toBe(1);
    expect((await f.collect(f.first.id)).body.code).toBe('INSTALLMENT_NOT_NEXT');
    const listing = await get(f.base + '/bookings');
    expect(listing.body.data.items).toContainEqual(
      expect.objectContaining({
        id: f.booking.id,
        paid: '200.00',
        outstanding: '800.00',
        pendingPayments: 0,
        customer: expect.objectContaining({ name: 'Collection buyer' }),
        unit: expect.objectContaining({ size: '100' }),
      }),
    );
    const edited = await request(app)
      .patch('/api/v1' + f.base + '/units/' + f.unit.id)
      .set('Authorization', 'Bearer staff')
      .send({ phase: 'Changed' });
    expect(edited.body.code).toBe('UNIT_COMMITTED');
    expect(
      (await post(f.base + '/units/' + f.unit.id + '/price').send({ price: '1500', charges: '0' }))
        .status,
    ).not.toBe(200);
    expect((await db.unit.findUniqueOrThrow({ where: { id: f.unit.id } })).price.toString()).toBe(
      '1000',
    );
  });
  it('requires cheque numbers, prevents duplicate pending collections and requires an independent verifier', async () => {
    const f = await collectionFixture();
    expect((await f.collect(f.first.id, { ...f.input, method: 'CHEQUE' })).body.code).toBe(
      'PAYMENT_REFERENCE_REQUIRED',
    );
    const body = { ...f.input, method: 'CHEQUE', transactionReference: 'CH-1001' };
    const result = await f.collect(f.first.id, body);
    expect(result.status, result.text).toBe(200);
    expect(result.body.data.status).toBe('PENDING');
    expect((await f.collect(f.first.id, body)).body.code).toBe('PAYMENT_PENDING');
    const verify = (token: string) =>
      post(f.base + '/payments/' + result.body.data.id + '/verify', token)
        .set('Idempotency-Key', randomUUID())
        .send({ decision: 'CLEARED', reason: 'Funds received in bank' });
    expect((await verify('staff')).body.code).toBe('SELF_VERIFICATION_FORBIDDEN');
    const approved = await verify('other');
    expect(approved.status, approved.text).toBe(200);
    expect(approved.body.data.status).toBe('CLEARED');
  });
  it('requires bank proof, transaction ID and receiving account in the same project', async () => {
    const f = await collectionFixture();
    const account = await db.account.findFirstOrThrow({
      where: { projectId: f.pid, type: 'ASSET' },
    });
    const body = { ...f.input, method: 'BANK_TRANSFER', transactionReference: 'TX-1' };
    expect((await f.collect(f.first.id, body)).body.code).toBe('BANK_ACCOUNT_REQUIRED');
    expect(
      (await f.collect(f.first.id, { ...body, receivingAccountId: account.id } as typeof body)).body
        .code,
    ).toBe('PAYMENT_PROOF_REQUIRED');
    const proofImageId = await upload('PAYMENT', f.pid);
    const result = await f.collect(f.first.id, {
      ...body,
      proofImageId,
      receivingAccountId: account.id,
    } as typeof body);
    expect(result.status, result.text).toBe(200);
    expect(result.body.data.status).toBe('PENDING');
    expect(await db.receipt.count({ where: { paymentId: result.body.data.id } })).toBe(0);
  });
});

describe('authority-aware transfer and possession', () => {
  const root = () => `/projects/${projectId}`;
  const patchChecks = (kind: string, id: string, verification: unknown) =>
    request(app)
      .patch('/api/v1' + root() + `/${kind}/${id}/verification`)
      .set('Authorization', 'Bearer staff')
      .send({ verification });
  async function fixture(paid = true) {
    const customer = await db.customer.findFirstOrThrow({ where: { projectId } });
    const buyer = await db.customer.create({
      data: {
        projectId,
        reference: randomUUID(),
        name: 'New owner',
        phone: '03001234567',
        identityEncrypted: 'test',
        identityHash: randomUUID(),
        identityLast4: '5678',
      },
    });
    const unit = await db.unit.create({
      data: {
        projectId,
        number: randomUUID(),
        type: 'APARTMENT',
        size: '100',
        measurementUnit: 'sq ft',
        price: '1000',
        status: 'SOLD',
      },
    });
    const booking = await db.booking.create({
      data: {
        reference: randomUUID(),
        unitId: unit.id,
        customerId: customer.id,
        basePrice: '1000',
        charges: '0',
        discount: '0',
        total: '1000',
        downPayment: '0',
        createdBy: staffId,
        paymentType: 'FULL_PAYMENT',
        status: 'CONFIRMED',
        owners: { create: { customerId: customer.id, share: '100' } },
      },
    });
    const installment = await db.installment.create({
      data: {
        bookingId: booking.id,
        sequence: 1,
        version: 1,
        label: 'Full price',
        dueDate: new Date('2026-01-01'),
        amount: '1000',
      },
    });
    if (paid)
      await db.payment.create({
        data: {
          bookingId: booking.id,
          payerId: customer.id,
          amount: '1000',
          method: 'CASH',
          paidAt: new Date(),
          receivedBy: staffId,
          receivingAccountId: accountId,
          status: 'CLEARED',
          allocations: { create: { installmentId: installment.id, amount: '1000' } },
        },
      });
    return { customer, buyer, unit, booking };
  }
  it('transfers without a separate NDC, retains previous owners and rejects duplicate completion', async () => {
    const f = await fixture();
    const response = await post(root() + '/transfers').send({
      bookingId: f.booking.id,
      buyerId: f.buyer.id,
      charges: '0',
      verification: transferChecks,
    });
    expect(response.status, response.text).toBe(200);
    const transfer = response.body.data.transfer;
    expect(transfer.ndcId).toBeNull();
    expect(transfer.verification).toMatchObject({
      ...transferChecks,
      verifiedBy: staffId,
      checkedOwnerIds: [f.customer.id],
    });
    const complete = await post(root() + `/transfers/${transfer.id}/complete`).send({});
    expect(complete.status, complete.text).toBe(200);
    const owners = await db.bookingOwner.findMany({ where: { bookingId: f.booking.id } });
    expect(owners).toHaveLength(2);
    expect(owners.find((o) => o.customerId === f.customer.id)?.validTo).not.toBeNull();
    expect(owners.find((o) => o.customerId === f.buyer.id)?.validTo).toBeNull();
    expect((await post(root() + `/transfers/${transfer.id}/complete`).send({})).status).toBe(409);
    expect((await patchChecks('transfers', transfer.id, transferChecks)).status).toBe(409);
    expect((await get(`/projects/${otherProject}/transfers/${transfer.id}`)).status).toBe(404);
  });
  it('requires checked documents and clearance evidence and blocks outstanding dues', async () => {
    const f = await fixture(false);
    const body = { bookingId: f.booking.id, buyerId: f.buyer.id, charges: '0' };
    for (const verification of [
      undefined,
      { ...transferChecks, identityVerified: false },
      { ...transferChecks, clearanceReason: '' },
      { ...transferChecks, clearanceStatus: 'VERIFIED' },
      {
        ...transferChecks,
        clearanceStatus: 'VERIFIED',
        clearanceReference: 'NDC-10',
        clearanceValidUntil: '2020-01-01',
      },
    ]) {
      expect((await post(root() + '/transfers').send({ ...body, verification })).status).toBe(422);
    }
    const unpaid = await post(root() + '/transfers').send({
      ...body,
      verification: transferChecks,
    });
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.code).toBe('OUTSTANDING_DUES');
    expect(
      (
        await post(root() + '/possessions').send({
          bookingId: f.booking.id,
          verification: possessionChecks,
        })
      ).body.code,
    ).toBe('OUTSTANDING_DUES');
  });
  it('rechecks clearance expiry, allows a recorded review and preserves transfer fee checks', async () => {
    const f = await fixture();
    const response = await post(root() + '/transfers').send({
      bookingId: f.booking.id,
      buyerId: f.buyer.id,
      charges: '50',
      verification: {
        ...transferChecks,
        clearanceStatus: 'VERIFIED',
        clearanceReference: 'NDC-100',
        clearanceValidUntil: '2099-01-01',
      },
    });
    expect(response.status, response.text).toBe(200);
    const transfer = response.body.data.transfer;
    expect((await post(root() + `/transfers/${transfer.id}/complete`).send({})).body.code).toBe(
      'TRANSFER_FEE_REQUIRED',
    );
    expect(
      (
        await post(root() + `/transfers/${transfer.id}/verify-fee`).send({
          accountId,
          paymentReference: 'BANK-100',
        })
      ).status,
    ).toBe(403);
    // Simulate the passage of time after fee settlement without touching a live ledger.
    await db.transfer.update({
      where: { id: transfer.id },
      data: {
        paidAt: new Date(),
        verification: { ...transfer.verification, clearanceValidUntil: '2020-01-01' },
      },
    });
    expect((await post(root() + `/transfers/${transfer.id}/complete`).send({})).body.code).toBe(
      'VERIFICATION_REQUIRED',
    );
    const reviewed = await patchChecks('transfers', transfer.id, transferChecks);
    expect(reviewed.status, reviewed.text).toBe(200);
    expect(
      await db.auditLog.count({
        where: { entityId: transfer.id, action: 'transfers.documents_reviewed' },
      }),
    ).toBe(1);
    expect(
      (await get(root() + `/transfers/${transfer.id}`)).body.data.verification.clearanceReason,
    ).toBe(transferChecks.clearanceReason);
    expect((await post(root() + `/transfers/${transfer.id}/complete`).send({})).status).toBe(200);
  });
  it('requires inspection, resolved snags and a signed receipt before handover', async () => {
    const f = await fixture();
    const response = await post(root() + '/possessions').send({
      bookingId: f.booking.id,
      verification: possessionChecks,
    });
    expect(response.status, response.text).toBe(200);
    const possession = response.body.data.possession;
    const path = root() + `/possessions/${possession.id}`;
    expect((await post(path + '/handover').send(handoverReceipt)).body.code).toBe(
      'INSPECTION_REQUIRED',
    );
    const inspected = await post(path + '/inspection').send({
      notes: 'Site inspected',
      snags: ['Repair entrance'],
    });
    expect(inspected.status, inspected.text).toBe(200);
    expect((await post(path + '/handover').send(handoverReceipt)).body.code).toBe(
      'UNRESOLVED_SNAGS',
    );
    await post(root() + `/snags/${inspected.body.data.snags[0].id}/resolve`).send({});
    expect((await post(path + '/handover').send({})).status).toBe(422);
    const complete = await post(path + '/handover').send(handoverReceipt);
    expect(complete.status, complete.text).toBe(200);
    expect(complete.body.data).toMatchObject({ ...handoverReceipt, status: 'COMPLETED' });
    expect((await db.unit.findUniqueOrThrow({ where: { id: f.unit.id } })).status).toBe(
      'POSSESSED',
    );
    expect((await post(path + '/handover').send(handoverReceipt)).status).toBe(409);
  });
  it('blocks handover when ownership changed and supports reviewing old requests', async () => {
    const f = await fixture();
    const legacy = await db.possession.create({
      data: { bookingId: f.booking.id, requestedBy: staffId, inspectionAt: new Date() },
    });
    const path = root() + `/possessions/${legacy.id}/handover`;
    expect((await post(path).send(handoverReceipt)).body.code).toBe('VERIFICATION_REQUIRED');
    expect((await patchChecks('possessions', legacy.id, possessionChecks)).status).toBe(200);
    await db.bookingOwner.updateMany({
      where: { bookingId: f.booking.id, validTo: null },
      data: { validTo: new Date() },
    });
    await db.bookingOwner.create({
      data: { bookingId: f.booking.id, customerId: f.buyer.id, share: '100' },
    });
    expect((await post(path).send(handoverReceipt)).body.code).toBe('OWNERS_CHANGED');
    expect((await db.unit.findUniqueOrThrow({ where: { id: f.unit.id } })).status).toBe('SOLD');
    expect((await patchChecks('possessions', legacy.id, possessionChecks)).status).toBe(200);
    expect((await post(path).send(handoverReceipt)).status).toBe(200);
  });
});

describe('customer and property portfolios', () => {
  it('groups the complete directory using cleared payments, current owners and active bookings', async () => {
    const project = await db.project.create({ data: { code: 'PORTFOLIO', name: 'Portfolio' } });
    await db.userProjectAccess.create({ data: { userId: staffId, projectId: project.id } });
    const customers = await Promise.all(
      ['Installment', 'Paid', 'Unassigned', 'Draft', 'Full unpaid', 'Former owner'].map((name) =>
        db.customer.create({
          data: {
            projectId: project.id,
            name,
            phone: '03001234567',
            reference: randomUUID(),
            identityHash: randomUUID(),
            identityEncrypted: 'secret',
            identityLast4: '1234',
          },
        }),
      ),
    );
    async function booking(
      index: number,
      paymentType: string,
      status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED' = 'CONFIRMED',
    ) {
      const unit = await db.unit.create({
        data: {
          projectId: project.id,
          number: randomUUID(),
          type: 'APARTMENT',
          size: '100',
          measurementUnit: 'sq ft',
          price: '1000',
        },
      });
      return db.booking.create({
        data: {
          reference: randomUUID(),
          unitId: unit.id,
          customerId: customers[index]!.id,
          basePrice: '1000',
          charges: '0',
          discount: '0',
          total: '1000',
          downPayment: '0',
          createdBy: staffId,
          paymentType,
          status,
          owners: { create: { customerId: customers[index]!.id, share: '100' } },
        },
      });
    }
    const installment = await booking(0, 'INSTALLMENTS');
    const paid = await booking(1, 'FULL_PAYMENT');
    await booking(2, 'INSTALLMENTS', 'CANCELLED');
    await booking(3, 'INSTALLMENTS', 'DRAFT');
    const full = await booking(4, 'FULL_PAYMENT');
    const transfer = await booking(5, 'INSTALLMENTS');
    await db.bookingOwner.updateMany({
      where: { bookingId: transfer.id },
      data: { validTo: new Date() },
    });
    await db.bookingOwner.create({
      data: { bookingId: transfer.id, customerId: customers[0]!.id, share: '100' },
    });
    const paymentData = {
      amount: '1000',
      method: 'CASH' as const,
      paidAt: new Date(),
      receivedBy: staffId,
      receivingAccountId: (
        await db.account.create({
          data: { projectId: project.id, code: 'CASH', name: 'Cash', type: 'ASSET' },
        })
      ).id,
    };
    await db.payment.create({
      data: { ...paymentData, bookingId: paid.id, payerId: customers[1]!.id, status: 'CLEARED' },
    });
    await db.payment.create({
      data: { ...paymentData, bookingId: full.id, payerId: customers[4]!.id, status: 'PENDING' },
    });
    const base = `/projects/${project.id}`;
    const result = await get(base + '/customers?limit=1');
    expect(result.status, result.text).toBe(200);
    expect(result.body.data.groups).toEqual({
      ALL: 6,
      INSTALLMENTS: 1,
      FULLY_PAID: 1,
      UNASSIGNED: 2,
      PENDING: 2,
    });
    expect(result.body.data.pagination.total).toBe(6);
    expect(result.body.data.items).toHaveLength(1);
    const filtered = await get(base + '/customers?group=INSTALLMENTS');
    expect(filtered.body.data.pagination.total).toBe(1);
    expect(filtered.body.data.items[0]).toMatchObject({
      id: customers[0]!.id,
      paymentStatus: 'INSTALLMENTS',
    });
    expect(filtered.body.data.items[0].bookings).toHaveLength(2);
    expect(filtered.body.data.items[0].identityEncrypted).toBeUndefined();
    expect(
      (await get(base + '/customers?search=Former&group=UNASSIGNED')).body.data.groups.ALL,
    ).toBe(1);
    const unit = await get(base + '/units/' + transfer.unitId);
    expect(unit.body.data.bookings[0].customers).toEqual([
      { id: customers[0]!.id, name: 'Installment' },
    ]);
    expect(unit.body.data.bookings[0].status).toBe('CONFIRMED');
    expect(
      (await get(base + '/units/' + transfer.unitId, 'viewer')).body.data.bookings,
    ).toBeUndefined();
    expect((await get(base + '/customers?group=INSTALLMENTS', 'creator')).status).toBe(403);
    expect((await get(base + '/customers', 'creator')).body.data.groups).toBeUndefined();
    expect((await get(base + '/customers', 'other')).status).toBe(404);
    expect((await get(`/projects/${otherProject}/units/${transfer.unitId}`)).status).toBe(404);
    await db.payment.create({
      data: {
        ...paymentData,
        bookingId: installment.id,
        payerId: customers[0]!.id,
        status: 'CLEARED',
      },
    });
    expect((await get(base + '/customers/' + customers[0]!.id)).body.data.paymentStatus).toBe(
      'INSTALLMENTS',
    );
    const final = await db.payment.create({
      data: {
        ...paymentData,
        bookingId: transfer.id,
        payerId: customers[0]!.id,
        status: 'CLEARED',
      },
    });
    expect((await get(base + '/customers/' + customers[0]!.id)).body.data.paymentStatus).toBe(
      'FULLY_PAID',
    );
    expect((await get(base + '/customers?group=FULLY_PAID')).body.data.pagination.total).toBe(2);
    await db.payment.update({ where: { id: final.id }, data: { status: 'REVERSED' } });
    expect((await get(base + '/customers?group=INSTALLMENTS')).body.data.pagination.total).toBe(1);
  });
});

describe('private record images and guided form contracts', () => {
  it('creates and directly confirms a booking without a hold, rejects duplicates, and keeps permissions', async () => {
    const unit = await post(`/projects/${projectId}/units`).send({
      number: 'HOLD-EDIT',
      type: 'RESIDENTIAL_PLOT',
      size: '5',
      measurementUnit: 'marla',
      price: '1000',
    });
    const customer = await db.customer.create({
      data: {
        projectId,
        name: 'Booking customer',
        phone: '03001234567',
        reference: randomUUID(),
        identityHash: randomUUID(),
        identityEncrypted: 'test',
        identityLast4: '1234',
      },
    });
    const input = {
      unitId: unit.body.data.id,
      customerId: customer.id,
      paymentType: 'FULL_PAYMENT',
      confirm: true,
    };
    expect((await post(`/projects/${projectId}/bookings`, 'booker').send(input)).status).toBe(403);
    const created = await post(`/projects/${projectId}/bookings`).send(input);
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.booking).toMatchObject({
      status: 'CONFIRMED',
      reservationId: null,
      planVersionId: null,
      downPayment: '0',
      paymentType: 'FULL_PAYMENT',
    });
    expect(await db.approval.count({ where: { entityId: created.body.data.booking.id } })).toBe(0);
    expect((await db.unit.findUniqueOrThrow({ where: { id: input.unitId } })).status).toBe('SOLD');
    expect((await post(`/projects/${projectId}/bookings`).send(input)).status).toBe(409);
    expect(
      (
        await post(`/projects/${projectId}/reservations`).send({
          unitId: input.unitId,
          customerId: customer.id,
        })
      ).status,
    ).toBe(404);
  });
  it('requires authentication, staff access, purpose permission and project membership', async () => {
    expect(
      (await request(app).post('/api/v1/images').attach('file', png, 'photo.png')).status,
    ).toBe(401);
    for (const token of ['customer', 'viewer'])
      expect(
        (
          await post('/images', token)
            .field('purpose', 'UNIT')
            .field('projectId', projectId)
            .attach('file', png, 'photo.png')
        ).status,
      ).toBe(403);
    expect(
      (await post('/images').field('purpose', 'UNIT').attach('file', png, 'photo.png')).status,
    ).toBe(422);
    expect(
      (
        await post('/images')
          .field('purpose', 'UNIT')
          .field('projectId', otherProject)
          .attach('file', png, 'photo.png')
      ).status,
    ).toBe(404);
  });
  it('rejects spoofed and oversized images before storage', async () => {
    vi.mocked(putObject).mockClear();
    expect(
      (
        await post('/images')
          .field('purpose', 'PROJECT')
          .attach('file', Buffer.from('not an image'), 'photo.png')
      ).status,
    ).toBe(422);
    expect(
      (await post('/images').field('purpose', 'PROJECT').attach('file', png, 'photo.jpg')).status,
    ).toBe(422);
    expect(
      (
        await post('/images')
          .field('purpose', 'PROJECT')
          .attach('file', Buffer.alloc(5 * 1024 * 1024 + 1), 'large.png')
      ).status,
    ).toBe(422);
    expect(putObject).not.toHaveBeenCalled();
  });
  it('stores project photos and limits signed previews to project members', async () => {
    const photoId = await upload('PROJECT');
    const created = await post('/projects').send({
      name: 'New photographed project',
      location: 'Karachi',
      photoId,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.photoId).toBe(photoId);
    const preview = await get('/images/' + photoId);
    expect(preview.status).toBe(200);
    expect(preview.body.data.expiresIn).toBe(120);
    expect((await get('/images/' + photoId, 'other')).status).toBe(404);
    expect((await get('/images/' + photoId, 'customer')).status).toBe(404);
    const cleared = await request(app)
      .patch('/api/v1/projects/' + created.body.data.id)
      .set('Authorization', 'Bearer staff')
      .send({ photoId: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.data.photoId).toBeNull();
  });
  it('persists Other property details and feature images, and rejects unrelated images', async () => {
    const photoId = await upload('UNIT', projectId),
      featureId = await upload('FEATURE', projectId);
    const body = {
      number: 'OTHER-1',
      type: 'OTHER',
      typeDetails: 'Warehouse',
      size: '1200',
      measurementUnit: 'sq ft',
      price: '10000',
      photoId,
      features: ['Loading bay'],
      featureImages: [{ feature: 'Loading bay', imageId: featureId }],
    };
    const created = await post(`/projects/${projectId}/units`).send(body);
    expect(created.status, created.text).toBe(201);
    expect(created.body.data).toMatchObject({
      typeDetails: 'Warehouse',
      photoId,
      featureImages: body.featureImages,
    });
    expect(
      (
        await post(`/projects/${projectId}/units`).send({
          ...body,
          number: 'OTHER-2',
          typeDetails: undefined,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post(`/projects/${projectId}/units`).send({
          ...body,
          number: 'OTHER-3',
          measurementUnit: 'free text',
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post(`/projects/${projectId}/units`).send({
          ...body,
          number: 'OTHER-4',
          features: [],
        })
      ).body.code,
    ).toBe('FEATURE_IMAGE_MISMATCH');
    const foreign = await db.imageAsset.create({
      data: {
        projectId: otherProject,
        purpose: 'UNIT',
        uploadedBy: staffId,
        name: 'other.png',
        key: randomUUID(),
        mime: 'image/png',
        size: 1,
      },
    });
    expect(
      (
        await post(`/projects/${projectId}/units`).send({
          ...body,
          number: 'OTHER-5',
          photoId: foreign.id,
        })
      ).body.code,
    ).toBe('IMAGE_SCOPE_MISMATCH');
    expect((await get('/images/' + photoId, 'other')).status).toBe(404);
  });
  it('saves five project photos, allows members to retain them, and supports replacing, reordering and clearing', async () => {
    const photoIds = [];
    for (let i = 0; i < 5; i++) photoIds.push(await upload('PROJECT'));
    const created = await post('/projects').send({
      name: 'Gallery project',
      location: 'Lahore',
      currency: 'AED',
      photoIds,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body.data).toMatchObject({ photoIds, photoId: photoIds[0] });
    const galleryProject = created.body.data.id;
    const patch = (body: object, token = 'staff') =>
      request(app)
        .patch('/api/v1/projects/' + galleryProject)
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    expect((await get('/images/' + photoIds[4], 'other')).status).toBe(404);
    expect((await patch({ photoIds }, 'other')).status).toBe(404);
    await db.userProjectAccess.create({ data: { userId: otherId, projectId: galleryProject } });
    expect((await get('/images/' + photoIds[4], 'other')).status).toBe(200);
    expect((await patch({ photoIds }, 'other')).status).toBe(200);
    expect((await patch({ name: 'Renamed gallery' })).body.data).toMatchObject({
      photoIds,
      currency: 'AED',
    });
    const replacement = await upload('PROJECT');
    expect((await patch({ photoIds: [...photoIds, replacement] })).status).toBe(422);
    expect((await patch({ photoIds: [photoIds[0], photoIds[0]] })).body.code).toBe(
      'INVALID_GALLERY',
    );
    expect((await patch({ photoIds, photoId: photoIds[1] })).body.code).toBe('INVALID_GALLERY');
    // An older client can replace just the cover without losing the other four photos.
    const legacy = await patch({ photoId: replacement });
    expect(legacy.body.data.photoIds).toEqual([replacement, ...photoIds.slice(1)]);
    const next = [photoIds[4], replacement, ...photoIds.slice(1, 4)];
    const reordered = await patch({ photoIds: next });
    expect(reordered.body.data).toMatchObject({ photoIds: next, photoId: next[0] });
    const cleared = await patch({ photoIds: [] });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.data).toMatchObject({ photoIds: [], photoId: null });
    expect((await get('/images/' + photoIds[4], 'other')).status).toBe(404);
    const otherUpload = await db.imageAsset.create({
      data: {
        purpose: 'PROJECT',
        uploadedBy: otherId,
        key: randomUUID(),
        name: 'private.png',
        mime: 'image/png',
        size: 1,
      },
    });
    expect((await patch({ photoIds: [otherUpload.id] })).body.code).toBe('IMAGE_SCOPE_MISMATCH');
  });
  it('stores up to 20 property photos within project scope without allowing price or status changes', async () => {
    const photoIds = [];
    for (let i = 0; i < 20; i++) photoIds.push(await upload('UNIT', projectId));
    const overflowPhoto = await upload('UNIT', projectId);
    expect(
      (
        await post(`/projects/${projectId}/units`).send({
          number: 'GALLERY-TOO-MANY',
          type: 'APARTMENT',
          size: '100',
          measurementUnit: 'sq ft',
          price: '1000',
          photoIds: [...photoIds, overflowPhoto],
        })
      ).status,
    ).toBe(422);
    const featureImages = [{ feature: 'Balcony', imageId: await upload('FEATURE', projectId) }];
    const created = await post(`/projects/${projectId}/units`).send({
      number: 'GALLERY-1',
      type: 'APARTMENT',
      size: '100',
      measurementUnit: 'sq ft',
      price: '1000',
      photoIds,
      features: ['Balcony'],
      featureImages,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body.data).toMatchObject({ photoIds, photoId: photoIds[0] });
    const path = `/projects/${projectId}/units/${created.body.data.id}`;
    const patch = (body: object, token = 'staff', url = path) =>
      request(app)
        .patch('/api/v1' + url)
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    expect((await patch({ photoIds }, 'viewer')).status).toBe(403);
    expect((await patch({ photoIds }, 'other')).status).toBe(404);
    expect(
      (
        await patch(
          { photoIds },
          'staff',
          `/projects/${otherProject}/units/${created.body.data.id}`,
        )
      ).status,
    ).toBe(404);
    for (const body of [
      { price: '1' },
      { charges: '1' },
      { status: 'SOLD' },
      { photoIds: [...photoIds, photoIds[0]] },
    ])
      expect((await patch(body)).status).toBe(422);
    expect((await patch({ number: 'GALLERY-UPDATED' })).body.data).toMatchObject({
      photoIds,
      features: ['Balcony'],
      featureImages,
    });
    expect((await patch({ photoIds: [photoIds[0], photoIds[0]] })).body.code).toBe(
      'INVALID_GALLERY',
    );
    const wrongPurpose = await upload('FEATURE', projectId);
    expect((await patch({ photoIds: [wrongPurpose] })).body.code).toBe('IMAGE_SCOPE_MISMATCH');
    const foreign = await db.imageAsset.create({
      data: {
        projectId: otherProject,
        purpose: 'UNIT',
        uploadedBy: staffId,
        key: randomUUID(),
        name: 'foreign.png',
        mime: 'image/png',
        size: 1,
      },
    });
    expect((await patch({ photoIds: [foreign.id] })).body.code).toBe('IMAGE_SCOPE_MISMATCH');
    expect((await patch({ photoIds: [randomUUID()] })).status).toBe(404);
    const replacement = await upload('UNIT', projectId);
    const next = [replacement, ...photoIds.slice(1)];
    const updated = await patch({ photoIds: next });
    expect(updated.status, updated.text).toBe(200);
    expect((await get(path)).body.data).toMatchObject({
      photoIds: next,
      photoId: replacement,
      price: '1000',
    });
    expect((await patch({ photoIds: [] })).body.data).toMatchObject({
      photoIds: [],
      photoId: null,
    });
    const saved = await db.unit.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(saved.price.toString()).toBe('1000');
    expect(saved.status).toBe('AVAILABLE');
    expect(
      await db.auditLog.count({ where: { entityId: saved.id, action: 'inventory.updated' } }),
    ).toBeGreaterThan(0);
  });
  it('supports dealer creation and validates dealer and employee photo purpose', async () => {
    const dealer = { name: 'Dealer', phone: '03001234567', commissionPercent: '2' };
    expect((await post(`/projects/${projectId}/dealers`).send(dealer)).status).toBe(201);
    const photoId = await upload('CUSTOMER', projectId);
    expect(
      (await post(`/projects/${projectId}/dealers`).send({ ...dealer, photoId })).body.code,
    ).toBe('IMAGE_SCOPE_MISMATCH');
    const staff = {
      name: 'New staff',
      email: 'new-photo@example.invalid',
      password: 'Strong-Test-Password-123',
      roleIds: [],
      projectIds: [projectId],
    };
    expect((await post('/users').send(staff)).status).toBe(422);
    expect((await post('/users').send({ ...staff, photoId })).body.code).toBe(
      'IMAGE_SCOPE_MISMATCH',
    );
    const staffPhoto = await upload('USER');
    expect((await post('/users').send({ ...staff, photoId: staffPhoto })).status).toBe(201);
    const createdUser = await db.user.findUniqueOrThrow({ where: { email: staff.email } });
    expect(
      await db.notification.count({
        where: { userId: createdUser.id, channel: 'EMAIL', title: 'Welcome to Etihad Real Estate' },
      }),
    ).toBe(1);
    expect(createdUser.photoId).toBe(staffPhoto);
  });
  it('deletes an unused staff account without any project and protects account history', async () => {
    const remove = (id: string, actor = 'admin') =>
      request(app)
        .delete('/api/v1/users/' + id)
        .set('Authorization', 'Bearer ' + actor);
    const role = await db.role.create({ data: { name: 'Test Management' } });
    const createUser = async (projectIds?: string[]) => {
      const response = await post('/users', 'admin')
        .send({
          name: 'Office manager',
          email: randomUUID() + '@example.invalid',
          password: 'Test-Only-Strong12!',
          roleIds: [role.id],
          projectIds,
          photoId: await upload('USER'),
        })
        .expect(201);
      return response.body.data.id as string;
    };
    const userId = await createUser();
    const welcome = await db.notification.findFirstOrThrow({ where: { userId } });
    await db.notificationDelivery.create({ data: { notificationId: welcome.id, success: true } });
    await remove(userId, 'none').expect(403);
    await remove(userId, 'other').expect(404);
    await remove(staffId).expect(409);
    const removed = await remove(userId);
    expect(removed.status, removed.text).toBe(200);
    expect(await db.user.findUnique({ where: { id: userId } })).toBeNull();
    expect(await db.userRole.count({ where: { userId } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: 'user.deleted', entityId: userId } })).toBe(
      1,
    );
    expect(
      (
        await db.outbox.findFirstOrThrow({
          where: {
            kind: 'notification',
            payload: { path: ['notificationId'], equals: welcome.id },
          },
        })
      ).processedAt,
    ).not.toBeNull();
    expect(
      (await db.auditLog.findFirstOrThrow({ where: { action: 'user.deleted', entityId: userId } }))
        .data,
    ).toMatchObject({ notices: [{ id: welcome.id, deliveries: [{ success: true }] }] });
    const assigned = await createUser([projectId]);
    await remove(assigned).expect(200);
    expect(await db.userProjectAccess.count({ where: { userId: assigned } })).toBe(0);
    const used = await createUser([]);
    await db.user.update({ where: { id: used }, data: { firstLoginAt: new Date() } });
    expect((await remove(used).expect(409)).body.code).toBe('USER_IN_USE');
    expect(await db.user.findUnique({ where: { id: used } })).toBeTruthy();
  });
  it('saves customer photos, returns previews and supports replacing and removing them', async () => {
    const photoId = await upload('CUSTOMER', projectId);
    const path = `/projects/${projectId}/customers`;
    const body = {
      name: 'Photographed customer',
      phone: '03001234567',
      identity: nationalId(),
      email: 'photo-customer@example.invalid',
      photoId,
    };
    const created = await post(path, 'creator').send(body);
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.photoId).toBe(photoId);
    const customerPath = path + '/' + created.body.data.id;
    expect((await get(customerPath)).body.data.photoId).toBe(photoId);
    expect((await get(path)).body.data.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.body.data.id, photoId })]),
    );
    expect((await get('/images/' + photoId, 'creator')).status).toBe(200);
    expect((await get('/images/' + photoId, 'other')).status).toBe(404);
    expect((await get('/images/' + photoId, 'viewer')).status).toBe(403);
    expect((await get('/images/' + photoId, 'customer')).status).toBe(404);
    const replacement = await upload('CUSTOMER', projectId);
    for (const nextPhoto of [replacement, null]) {
      const updated = await request(app)
        .patch('/api/v1' + customerPath)
        .set('Authorization', 'Bearer creator')
        .send({ photoId: nextPhoto });
      expect(updated.status, updated.text).toBe(200);
      expect(updated.body.data.photoId).toBe(nextPhoto);
    }
    const saved = await db.customer.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(saved.portalUserId).not.toBeNull();
  });
  it('rejects customer photos with the wrong purpose or project on creation and editing', async () => {
    const path = `/projects/${projectId}/customers`;
    const body = {
      name: 'Photo scope customer',
      phone: '03001234567',
      identity: nationalId(),
      email: 'photo-scope@example.invalid',
    };
    const created = await post(path).send(body);
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.photoId).toBeNull();
    const wrongPurpose = await upload('UNIT', projectId);
    const foreign = await db.imageAsset.create({
      data: {
        projectId: otherProject,
        purpose: 'CUSTOMER',
        uploadedBy: staffId,
        name: 'other-customer.png',
        key: randomUUID(),
        mime: 'image/png',
        size: 1,
      },
    });
    for (const photoId of [wrongPurpose, foreign.id]) {
      expect((await post(path).send({ ...body, identity: nationalId(), photoId })).body.code).toBe(
        'IMAGE_SCOPE_MISMATCH',
      );
      expect(
        (
          await request(app)
            .patch('/api/v1' + path + '/' + created.body.data.id)
            .set('Authorization', 'Bearer staff')
            .send({ photoId })
        ).body.code,
      ).toBe('IMAGE_SCOPE_MISMATCH');
    }
    expect(
      (await post('/images').field('purpose', 'CUSTOMER').attach('file', png, 'photo.png')).status,
    ).toBe(422);
    expect(
      (
        await post('/images')
          .field('purpose', 'CUSTOMER')
          .field('projectId', otherProject)
          .attach('file', png, 'photo.png')
      ).status,
    ).toBe(404);
  });
  it('creates a usable customer-only portal account with a hashed password and no exposed credentials', async () => {
    const email = 'new-portal@example.invalid';
    const created = await post(`/projects/${projectId}/customers`).send({
      name: 'New portal customer',
      phone: '03001234567',
      identity: nationalId(),
      email: email.toUpperCase(),
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body.data.email).toBe(email);
    expect(created.text).not.toMatch(/password|hash|portalUserId|accessToken|refreshToken/);
    const customer = await db.customer.findUniqueOrThrow({ where: { id: created.body.data.id } });
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    expect(customer.portalUserId).toBe(user.id);
    expect(user.accountType).toBe('CUSTOMER');
    const event = await db.outbox.findFirstOrThrow({
      where: {
        kind: 'customer-credentials',
        payload: { path: ['customerId'], equals: customer.id },
      },
    });
    const payload = event.payload as { encryptedPassword: string; issuedAt: string };
    const pass = decrypt(payload.encryptedPassword);
    expect(pass.length).toBeGreaterThanOrEqual(24);
    expect(JSON.stringify(event)).not.toContain(pass);
    vi.mocked(sendEmail).mockClear();
    await deliverCredentials(customer.id, payload.encryptedPassword, payload.issuedAt, event.id);
    expect(sendEmail).toHaveBeenCalledWith(
      email,
      expect.any(String),
      expect.stringContaining(pass),
      event.id,
    );
    expect(user.passwordHash).not.toBe(pass);
    expect(await argon2.verify(user.passwordHash, pass)).toBe(true);
    expect(await db.userRole.count({ where: { userId: user.id } })).toBe(0);
    expect(await db.userProjectAccess.count({ where: { userId: user.id } })).toBe(0);
    const signedIn = await login({ email, password: pass }, 'web', randomUUID());
    expect((await db.session.findUniqueOrThrow({ where: { id: signedIn.sessionId } })).userId).toBe(
      user.id,
    );
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } })).firstLoginAt,
    ).not.toBeNull();
    await expect(resendCredentials(context(), customer.id)).rejects.toMatchObject({
      code: 'CREDENTIALS_ALREADY_USED',
    });
    vi.mocked(sendEmail).mockClear();
    await deliverCredentials(customer.id, payload.encryptedPassword, payload.issuedAt, event.id);
    expect(sendEmail).not.toHaveBeenCalled();
    const audit = await db.auditLog.findMany({ where: { entityId: customer.id } });
    expect(audit.map((entry) => entry.action)).toContain('customer.portal_account_created');
    expect(JSON.stringify(audit)).not.toMatch(/Customer-Password-123|passwordHash|argon2/);
  });
  it('keeps disabled customers email-optional and blocks old credentials and queued email', async () => {
    const path = `/projects/${projectId}/customers`;
    const created = await post(path).send({
      name: 'Offline customer',
      phone: '03001234567',
      identity: nationalId(),
      portalAccessEnabled: false,
      communicationConsent: true,
    });
    expect(created.status, created.text).toBe(201);
    const customerId = created.body.data.id as string;
    const customerPath = path + '/' + customerId;
    const saved = await db.customer.findUniqueOrThrow({ where: { id: customerId } });
    expect(saved.email).toBeNull();
    expect(saved.portalUserId).toBeNull();
    expect(saved.portalAccessEnabled).toBe(false);
    expect(await db.notification.count({ where: { customerId } })).toBe(0);
    const queued = await db.notification.create({
      data: {
        customerId,
        recipient: 'offline@example.invalid',
        channel: 'EMAIL',
        title: 'Queued update',
        body: 'Should not be sent',
      },
    });
    await deliverNotification(queued.id);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(
      (await db.notificationDelivery.findFirstOrThrow({ where: { notificationId: queued.id } }))
        .success,
    ).toBe(false);
    const patch = (body: object) =>
      request(app)
        .patch('/api/v1' + customerPath)
        .set('Authorization', 'Bearer staff')
        .send(body);
    expect((await patch({ portalAccessEnabled: true })).body.code).toBe('CUSTOMER_EMAIL_REQUIRED');
    const email = `offline-${randomUUID()}@example.invalid`;
    const enabled = await patch({ portalAccessEnabled: true, email });
    expect(enabled.status, enabled.text).toBe(200);
    const linked = await db.customer.findUniqueOrThrow({ where: { id: customerId } });
    expect(linked.portalAccessEnabled).toBe(true);
    expect(linked.portalUserId).not.toBeNull();
    const event = await db.outbox.findFirstOrThrow({
      where: {
        kind: 'customer-credentials',
        payload: { path: ['customerId'], equals: customerId },
      },
    });
    const payload = event.payload as { encryptedPassword: string; issuedAt: string };
    const password = decrypt(payload.encryptedPassword);
    const session = await login({ email, password }, 'web', randomUUID());
    expect((await patch({ email: `changed-${randomUUID()}@example.invalid` })).body.code).toBe(
      'PORTAL_EMAIL_CHANGE_REQUIRES_DISABLE',
    );
    const disabled = await patch({ portalAccessEnabled: false });
    expect(disabled.status, disabled.text).toBe(200);
    expect(
      (await db.session.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt,
    ).not.toBeNull();
    await expect(login({ email, password }, 'web', randomUUID())).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    await expect(refresh(session.refreshToken, false)).rejects.toMatchObject({ status: 401 });
    vi.mocked(sendEmail).mockClear();
    await deliverCredentials(customerId, payload.encryptedPassword, payload.issuedAt, event.id);
    expect(sendEmail).not.toHaveBeenCalled();
    const noEmail = await patch({ portalAccessEnabled: false, email: null });
    expect(noEmail.status, noEmail.text).toBe(200);
    expect((await db.customer.findUniqueOrThrow({ where: { id: customerId } })).email).toBeNull();
  });
  it('retires lead endpoints and still emails recovery assignments', async () => {
    const path = `/projects/${projectId}`;
    expect((await post(path + '/leads').send({ name: 'Legacy lead' })).status).toBe(404);
    const recovery = await post(path + '/recovery-cases').send({ bookingId, assignedTo: staffId });
    expect(recovery.status, recovery.text).toBe(200);
    expect(
      await db.notification.count({
        where: { userId: staffId, title: 'New recovery case assigned to you', channel: 'EMAIL' },
      }),
    ).toBe(1);
  });
  it('requires email and valid CNIC, generates credentials for customer creators, and rejects admin-entered passwords', async () => {
    const path = `/projects/${projectId}/customers`;
    const body = { name: 'Portal validation', phone: '03001234567', identity: nationalId() };
    const password = 'Customer-Password-123';
    expect((await post(path).send({ ...body, password })).status).toBe(422);
    expect(
      (await post(path).send({ ...body, email: 'weak@example.invalid', password: 'weak' })).status,
    ).toBe(422);
    for (const identity of ['123', '35202-123456-1', '35202123456789', 'ABCD123456789'])
      expect(
        (await post(path).send({ ...body, identity, email: 'invalid-cnic@example.invalid' }))
          .status,
      ).toBe(422);
    expect(
      (await post(path, 'viewer').send({ ...body, email: 'forbidden@example.invalid' })).status,
    ).toBe(403);
    const customer = await post(path, 'creator').send({
      ...body,
      email: 'generated@example.invalid',
    });
    expect(customer.status, customer.text).toBe(201);
    expect(
      (
        await request(app)
          .patch('/api/v1' + path + '/' + customer.body.data.id)
          .set('Authorization', 'Bearer staff')
          .send({ password })
      ).status,
    ).toBe(422);
  });
  it('queues encrypted credentials without marketing consent and resends only before first login', async () => {
    const email = 'profile-welcome@example.invalid';
    const response = await post(`/projects/${projectId}/customers`).send({
      name: 'New customer profile',
      phone: '03001234567',
      identity: '35202-1234567-1',
      email,
    });
    expect(response.status, response.text).toBe(201);
    expect(response.body.data.communicationConsent).toBe(false);
    const customerId = response.body.data.id as string;
    const original = await db.outbox.findFirstOrThrow({
      where: {
        kind: 'customer-credentials',
        payload: { path: ['customerId'], equals: customerId },
      },
    });
    const payload = original.payload as { encryptedPassword: string; issuedAt: string };
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    await expect(resendCredentials(context(), customerId)).rejects.toMatchObject({
      code: 'CREDENTIALS_THROTTLED',
    });
    await db.user.update({
      where: { id: user.id },
      data: { credentialsIssuedAt: new Date(Date.now() - 61000) },
    });
    expect(await resendCredentials(context(), customerId)).toEqual({ queued: true, email });
    const refreshed = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await argon2.verify(refreshed.passwordHash, decrypt(payload.encryptedPassword))).toBe(
      false,
    );
    vi.mocked(sendEmail).mockClear();
    await deliverCredentials(customerId, payload.encryptedPassword, payload.issuedAt, original.id);
    expect(sendEmail).not.toHaveBeenCalled();
    const replacement = await db.outbox.findFirstOrThrow({
      where: {
        kind: 'customer-credentials',
        id: { not: original.id },
        payload: { path: ['customerId'], equals: customerId },
      },
    });
    const next = replacement.payload as { encryptedPassword: string; issuedAt: string };
    expect(await argon2.verify(refreshed.passwordHash, decrypt(next.encryptedPassword))).toBe(true);
    await deliverCredentials(customerId, next.encryptedPassword, next.issuedAt, replacement.id);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    await expect(
      resendCredentials({ ...context(), projectId: otherProject }, customerId),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('emails account status, access and administrator session changes to the affected user', async () => {
    const user = await db.user.create({
      data: { name: 'Managed staff', email: 'managed@example.invalid', passwordHash: 'test-only' },
    });
    const patch = (active: boolean) =>
      request(app)
        .patch('/api/v1/users/' + user.id)
        .set('Authorization', 'Bearer staff')
        .send({ active });
    expect((await patch(false)).status).toBe(200);
    expect((await patch(false)).status).toBe(200);
    expect((await patch(true)).status).toBe(200);
    expect(
      (await post('/users/' + user.id + '/access').send({ roleIds: [], projectIds: [projectId] }))
        .status,
    ).toBe(200);
    expect((await post('/users/' + user.id + '/revoke-sessions').send({})).status).toBe(200);
    const notifications = await db.notification.findMany({
      where: { userId: user.id, channel: 'EMAIL' },
    });
    expect(notifications.map((n) => n.title).sort()).toEqual(
      [
        'Your account has been disabled',
        'Your account has been enabled',
        'Your account access has changed',
        'Your sessions have been signed out',
      ].sort(),
    );
  });
  it('never overwrites or links existing accounts, and rolls back portal creation if the customer fails', async () => {
    const path = `/projects/${projectId}/customers`;
    const body = {
      name: 'Existing account',
      phone: '03001234567',
      identity: nationalId(),
      email: 'created-collision@example.invalid',
    };
    const customerAccount = await db.user.create({
      data: {
        name: 'Existing portal customer',
        email: 'existing-portal@example.invalid',
        accountType: 'CUSTOMER',
        passwordHash: 'unchanged-customer-password',
      },
    });
    const staffAccount = await db.user.findUniqueOrThrow({ where: { id: staffId } });
    const disabledAccount = await db.user.create({
      data: {
        name: 'Disabled customer',
        email: 'disabled-portal@example.invalid',
        accountType: 'CUSTOMER',
        passwordHash: 'unchanged',
        active: false,
      },
    });
    for (const account of [customerAccount, staffAccount, disabledAccount]) {
      const attempted = await post(path).send({
        ...body,
        identity: nationalId(),
        email: account.email,
      });
      expect(attempted.status, attempted.text).toBe(409);
      expect(attempted.body.code).toBe('EMAIL_UNAVAILABLE');
      expect((await db.user.findUniqueOrThrow({ where: { id: account.id } })).passwordHash).toBe(
        account.passwordHash,
      );
    }
    expect(await db.customer.count({ where: { name: body.name } })).toBe(0);
    await post(path).send(body).expect(201);
    const email = 'rolled-back-portal@example.invalid';
    const rejected = await post(path).send({ ...body, email });
    expect(rejected.status).not.toBe(201);
    expect(await db.user.findUnique({ where: { email } })).toBeNull();
  });
  it('requires proof for electronic payments, a cheque number and details for Other, preserving retries', async () => {
    const body = {
      bookingId,
      amount: '25.00',
      paidAt: new Date(Date.now() - 1000).toISOString(),
      receivingAccountId: accountId,
    };
    for (const method of ['BANK_TRANSFER', 'PAY_ORDER', 'OTHER'])
      await expect(
        createPayment(context(), { ...body, method }, randomUUID()),
      ).rejects.toMatchObject({ code: 'PAYMENT_PROOF_REQUIRED' });
    await expect(
      createPayment(context(), { ...body, method: 'CHEQUE' }, randomUUID()),
    ).rejects.toMatchObject({ code: 'PAYMENT_REFERENCE_REQUIRED' });
    expect(
      await createPayment(
        context(),
        { ...body, method: 'CHEQUE', transactionReference: 'CH-123' },
        randomUUID(),
      ),
    ).toMatchObject({ status: 'PENDING', proofImageId: null });
    const proofImageId = await upload('PAYMENT', projectId);
    await expect(
      createPayment(context(), { ...body, method: 'OTHER', proofImageId }, randomUUID()),
    ).rejects.toMatchObject({ code: 'PAYMENT_METHOD_DETAILS_REQUIRED' });
    const wrong = await upload('UNIT', projectId);
    await expect(
      createPayment(
        context(),
        { ...body, method: 'BANK_TRANSFER', transactionReference: 'TX-123', proofImageId: wrong },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'IMAGE_SCOPE_MISMATCH' });
    const key = randomUUID(),
      input = { ...body, method: 'OTHER', methodDetails: 'Mobile wallet', proofImageId };
    const payment = await createPayment(context(), input, key);
    expect(payment).toMatchObject({ proofImageId, methodDetails: 'Mobile wallet' });
    expect((await createPayment(context(), input, key)).id).toBe(payment.id);
    expect(await createPayment(context(), { ...body, method: 'CASH' }, randomUUID())).toMatchObject(
      { proofImageId: null },
    );
  });
  it('requires a safe display name and preserves it in private downloads', async () => {
    const path = `/projects/${projectId}/documents`;
    expect((await post(path).attach('file', png, 'original.png')).status).toBe(422);
    expect(
      (await post(path).field('name', '../bad').attach('file', png, 'original.png')).status,
    ).toBe(422);
    const res = await post(path)
      .field('name', 'Booking agreement A-104')
      .attach('file', png, 'original.png');
    expect(res.status, res.text).toBe(201);
    expect(res.body.data.name).toBe('Booking agreement A-104.png');
    await get(path + '/' + res.body.data.id + '/download').expect(200);
    expect(signedDownload).toHaveBeenLastCalledWith(
      expect.any(String),
      'Booking agreement A-104.png',
    );
  });
});

describe('simplified project and payment workflows', () => {
  it('creates a lifecycle property with the same fields as Add property in one purchase transaction', async () => {
    const project = await post('/projects').send({
      name: 'Lifecycle properties',
      location: 'Lahore',
    });
    expect(project.status, project.text).toBe(201);
    const base = '/projects/' + project.body.data.id;
    const seller = await post(base + '/vendors').send({
      name: 'Lifecycle seller',
      phone: '03001234567',
      category: 'SELLER',
    });
    expect(seller.status, seller.text).toBe(200);
    const number = `LC-${randomUUID().slice(0, 8)}`;
    const input = {
      vendorId: seller.body.data.id,
      title: number,
      location: 'Phase 2, Block C',
      purchaseDate: new Date().toISOString().slice(0, 10),
      price: '500000.00',
      fileReference: `AGR-${number}`,
      unit: {
        number,
        type: 'RESIDENTIAL_PLOT',
        phase: 'Phase 2',
        block: 'Block C',
        size: '5',
        measurementUnit: 'marla',
        features: ['Corner plot'],
        price: '650000.00',
      },
    };
    const created = await post(base + '/property-purchases').send(input);
    expect(created.status, created.text).toBe(201);
    const unit = await db.unit.findUniqueOrThrow({ where: { id: created.body.data.unitId } });
    expect(unit).toMatchObject({
      number,
      type: 'RESIDENTIAL_PLOT',
      phase: 'Phase 2',
      block: 'Block C',
      measurementUnit: 'marla',
      features: ['Corner plot'],
      status: 'AVAILABLE',
    });
    expect(unit.size.toFixed(2)).toBe('5.00');
    expect(unit.price.toFixed(2)).toBe('650000.00');
    const direct = await post(base + '/units').send({ ...input.unit, number: number + '-DIRECT' });
    expect(direct.status, direct.text).toBe(201);
    expect(direct.body.data.status).toBe('AVAILABLE');
    const available = await get(base + '/units?status=AVAILABLE');
    expect(available.body.data.items.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining([unit.id, direct.body.data.id]),
    );
    const deals = await get(base + '/deal-profitability');
    expect(deals.status, deals.text).toBe(200);
    expect(
      deals.body.data.deals.find((deal: { id: string }) => deal.id === created.body.data.id),
    ).toMatchObject({ status: 'DRAFT', dealStatus: 'AVAILABLE', unit: { status: 'AVAILABLE' } });
    const duplicate = await post(base + '/property-purchases').send(input);
    expect(duplicate.status).toBe(422);
    expect(await db.unit.count({ where: { projectId: project.body.data.id, number } })).toBe(1);
    const invalidNumber = `${number}-invalid`;
    const invalidSeller = await post(base + '/property-purchases').send({
      ...input,
      vendorId: randomUUID(),
      fileReference: `AGR-${invalidNumber}`,
      unit: { ...input.unit, number: invalidNumber },
    });
    expect(invalidSeller.status).toBe(404);
    expect(
      await db.unit.count({ where: { projectId: project.body.data.id, number: invalidNumber } }),
    ).toBe(0);
    const purchasePath = base + '/property-purchases/' + created.body.data.id;
    const posted = await post(purchasePath + '/post').send({
      expectedTotal: created.body.data.total,
      expectedUpdatedAt: created.body.data.updatedAt,
    });
    expect(posted.status, posted.text).toBe(200);
    await db.unit.update({ where: { id: unit.id }, data: { status: 'BOOKED' } });
    const editBooked = await request(app)
      .patch('/api/v1' + purchasePath + '/expenses')
      .set('Authorization', 'Bearer staff')
      .send({ expenseItems: [], taxes: '25.00' });
    expect(editBooked.status, editBooked.text).toBe(404);
    await db.unit.update({ where: { id: unit.id }, data: { status: 'SOLD' } });
    const editSold = await request(app)
      .patch('/api/v1' + purchasePath + '/expenses')
      .set('Authorization', 'Bearer staff')
      .send({ expenseItems: [], taxes: '30.00' });
    expect(editSold.status, editSold.text).toBe(404);
  });
  it('preserves historical acquisition costs and reverses their original journals', async () => {
    const project = await post('/projects').send({ name: 'Acquisitions', location: 'Lahore' });
    const pid = project.body.data.id;
    const base = '/projects/' + pid;
    const seller = await post(base + '/vendors').send({
      name: 'Land seller',
      phone: '03001234567',
      category: 'SELLER',
      email: 'seller@example.invalid',
    });
    expect(seller.status, seller.text).toBe(200);
    const input = {
      vendorId: seller.body.data.id,
      title: 'Land for development',
      location: 'Lahore',
      purchaseDate: new Date().toISOString().slice(0, 10),
      price: '1000000.10',
      taxes: '10000.20',
      legalFees: '5000.30',
      brokerage: '500.40',
      fileReference: 'DEED-100',
    };
    const rejectedCreate = await post(base + '/property-purchases').send({
      ...input,
      otherCosts: '20.50',
    });
    expect(rejectedCreate.body.code).toBe('EXPENSE_WORKFLOW_MOVED');
    const { taxes, legalFees, brokerage, ...purchaseFields } = input;
    const created = await post(base + '/property-purchases').send(purchaseFields);
    expect(created.status, created.text).toBe(201);
    const purchase = created.body.data;
    expect(decimal(purchase.total).toFixed(2)).toBe('1000000.10');
    expect(purchase.status).toBe('DRAFT');
    expect(await db.journal.count({ where: { projectId: pid } })).toBe(0);
    const url = base + '/property-purchases/' + purchase.id;
    const legacyItem = {
      id: 'legacy-wall',
      name: 'Boundary wall repairs',
      category: 'Renovation & Building',
      amount: '1000.00',
    };
    await db.propertyPurchase.update({
      where: { id: purchase.id },
      data: {
        taxes,
        legalFees,
        brokerage,
        otherCosts: '1020.50',
        total: '1016521.50',
        expenseItems: [legacyItem],
      },
    });
    for (const expenseItems of [[], [{ ...legacyItem, amount: '999.00' }]]) {
      const draftRejected = await request(app)
        .patch('/api/v1' + url)
        .set('Authorization', 'Bearer staff')
        .send({ ...input, expenseItems });
      expect(draftRejected.body.code).toBe('SAVED_EXPENSES_LOCKED');
    }
    const history = await get(base + '/expense-history?source=PURCHASE');
    expect(history.status, history.text).toBe(200);
    expect(history.body.data.items).toEqual([
      expect.objectContaining({
        id: purchase.id,
        amount: '16521.4',
        items: expect.arrayContaining([legacyItem]),
      }),
    ]);

    expect(
      (await get('/projects/' + projectId + '/property-purchases/' + purchase.id)).status,
    ).toBe(404);
    expect(
      (
        await post(url + '/post', 'viewer').send({
          expectedTotal: purchase.total,
          expectedUpdatedAt: purchase.updatedAt,
        })
      ).status,
    ).toBe(403);
    const changed = await request(app)
      .patch('/api/v1' + url)
      .set('Authorization', 'Bearer staff')
      .send({
        ...input,
        title: 'Reviewed acquisition',
      });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body.data.expenseItems).toEqual([legacyItem]);
    expect(decimal(changed.body.data.total).toFixed(2)).toBe('1016521.50');
    expect(
      (
        await post(url + '/post').send({
          expectedTotal: purchase.total,
          expectedUpdatedAt: purchase.updatedAt,
        })
      ).body.code,
    ).toBe('PURCHASE_CHANGED');
    const confirmation = {
      expectedTotal: changed.body.data.total,
      expectedUpdatedAt: changed.body.data.updatedAt,
    };
    const posted = await post(url + '/post').send(confirmation);
    expect(posted.status, posted.text).toBe(200);
    expect(posted.body.data.status).toBe('POSTED');
    const revise = await request(app)
      .patch('/api/v1' + url + '/expenses')
      .set('Authorization', 'Bearer staff')
      .send({ expenseItems: [legacyItem, { name: 'Additional repairs', amount: '1000.00' }] });
    expect(revise.status).toBe(404);
    expect((await post(url + '/post').send(confirmation)).body.data.journalId).toBe(
      posted.body.data.journalId,
    );
    const accounts = await db.account.findMany({
      where: {
        projectId: pid,
        code: { in: ['SYS-ACQUISITION-ACCRUALS', 'SYS-PROPERTY-INVENTORY'] },
      },
    });
    const adjustment = await db.$transaction((tx) =>
      postJournal(
        tx,
        { ...context(), projectId: pid },
        {
          source: 'PROPERTY_PURCHASE_EXPENSE_ADJUSTMENT',
          sourceId: purchase.id,
          description: 'Historical acquisition adjustment',
          lines: [
            {
              accountId: accounts.find(({ code }) => code === 'SYS-PROPERTY-INVENTORY')!.id,
              debit: '1000.00',
              credit: '0',
            },
            {
              accountId: accounts.find(({ code }) => code === 'SYS-ACQUISITION-ACCRUALS')!.id,
              debit: '0',
              credit: '1000.00',
            },
          ],
        },
      ),
    );

    const journal = await db.journal.findUniqueOrThrow({
      where: { id: posted.body.data.journalId },
      include: { lines: { include: { account: true } } },
    });
    expect(sum(journal.lines.map((l) => l.debit)).toFixed(2)).toBe('1016521.50');
    expect(sum(journal.lines.map((l) => l.credit)).toFixed(2)).toBe('1016521.50');
    expect(journal.lines.find((l) => l.vendorId === seller.body.data.id)?.credit.toFixed(2)).toBe(
      '1000000.10',
    );
    expect(
      journal.lines.find((l) => l.account.code === 'SYS-ACQUISITION-ACCRUALS')?.credit.toFixed(2),
    ).toBe('16521.40');
    expect(
      await db.journal.count({ where: { source: 'PROPERTY_PURCHASE', sourceId: purchase.id } }),
    ).toBe(1);
    expect(
      (
        await request(app)
          .patch('/api/v1' + url)
          .set('Authorization', 'Bearer staff')
          .send({ ...input, price: '1' })
      ).body.code,
    ).toBe('PURCHASE_LOCKED');
    expect(
      (await post(base + '/journals/' + journal.id + '/reverse').send({ reason: 'Wrong workflow' }))
        .body.code,
    ).toBe('DOMAIN_REVERSAL_REQUIRED');
    const reversed = await post(url + '/void').send({ reason: 'Purchase agreement cancelled' });
    expect(reversed.status, reversed.text).toBe(200);
    expect(reversed.body.data.status).toBe('VOIDED');
    expect(
      (await post(url + '/void').send({ reason: 'Purchase agreement cancelled' })).body.data
        .reversalId,
    ).toBe(reversed.body.data.reversalId);
    const reversals = await db.journal.findMany({
      where: { reversalOfId: journal.id },
      include: { lines: true },
    });
    expect(reversals).toHaveLength(1);
    expect(await db.journal.count({ where: { reversalOfId: adjustment.id } })).toBe(1);
    expect(
      sum(reversals[0]!.lines.map((l) => l.credit)).eq(sum(journal.lines.map((l) => l.debit))),
    ).toBe(true);
    expect((await post(url + '/post').send(confirmation)).body.code).toBe('PURCHASE_CHANGED');
  });
  it('validates purchase sellers and costs and leaves drafts unchanged when accounting is locked', async () => {
    const project = await post('/projects').send({
      name: 'Purchase validation',
      location: 'Lahore',
    });
    const pid = project.body.data.id,
      base = '/projects/' + pid;
    const supplier = await post(base + '/vendors').send({ name: 'Supplier', phone: '03001234567' });
    const input = {
      vendorId: supplier.body.data.id,
      title: 'Purchase test',
      location: 'Lahore',
      purchaseDate: new Date().toISOString().slice(0, 10),
      price: '200',
      fileReference: 'TEST-200',
    };
    expect((await post(base + '/property-purchases').send(input)).body.code).toBe(
      'SELLER_REQUIRED',
    );
    await request(app)
      .patch('/api/v1' + base + '/vendors/' + supplier.body.data.id)
      .set('Authorization', 'Bearer staff')
      .send({ name: 'Seller', phone: '03001234567', category: 'SELLER' });
    expect((await post('/projects/' + projectId + '/property-purchases').send(input)).status).toBe(
      404,
    );
    expect((await post(base + '/property-purchases').send({ ...input, price: '-1' })).status).toBe(
      422,
    );
    const created = await post(base + '/property-purchases').send(input);
    expect(created.status, created.text).toBe(201);
    expect((await post(base + '/property-purchases').send(input)).status).not.toBe(201);
    const p = created.body.data;
    expect(
      (
        await request(app)
          .patch('/api/v1' + base + '/vendors/' + supplier.body.data.id)
          .set('Authorization', 'Bearer staff')
          .send({ name: 'Supplier', phone: '03001234567', category: 'SUPPLIER' })
      ).body.code,
    ).toBe('SELLER_IN_USE');
    await db.accountingPeriod.updateMany({ where: { projectId: pid }, data: { locked: true } });
    expect(
      (
        await post(base + '/property-purchases/' + p.id + '/post').send({
          expectedTotal: p.total,
          expectedUpdatedAt: p.updatedAt,
        })
      ).body.code,
    ).toBe('ACCOUNTING_PERIOD_CLOSED');
    expect((await db.propertyPurchase.findUniqueOrThrow({ where: { id: p.id } })).status).toBe(
      'DRAFT',
    );
    expect(await db.journal.count({ where: { projectId: pid } })).toBe(0);
    const future = await post(base + '/property-purchases').send({
      ...input,
      purchaseDate: '2099-01-01',
      fileReference: 'FUTURE-200',
    });
    expect(
      (
        await post(base + '/property-purchases/' + future.body.data.id + '/post').send({
          expectedTotal: future.body.data.total,
          expectedUpdatedAt: future.body.data.updatedAt,
        })
      ).body.code,
    ).toBe('FUTURE_PURCHASE');
  });
  it('keeps project logos separate from galleries and restricts reads and reuse to their project', async () => {
    const logoId = await upload('PROJECT_LOGO'),
      photoId = await upload('PROJECT');
    expect((await get('/images/' + logoId, 'other')).status).toBe(404);
    const created = await post('/projects').send({
      name: 'Branded project',
      location: 'Lahore',
      logoId,
      photoIds: [photoId],
    });
    expect(created.status, created.text).toBe(201);
    const pid = created.body.data.id;
    const patchProject = (body: object, token = 'staff') =>
      request(app)
        .patch('/api/v1/projects/' + pid)
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    expect(created.body.data).toMatchObject({ logoId, photoId, photoIds: [photoId] });
    for (const token of ['viewer', 'creator', 'booker', 'form']) {
      expect((await get('/projects/' + pid + '/branding', token)).status).toBe(200);
      expect((await get('/images/' + logoId, token)).status).toBe(200);
    }
    expect((await get('/projects/' + pid + '/branding', 'none')).status).toBe(403);
    expect((await get('/images/' + logoId, 'none')).status).toBe(403);
    expect((await get('/projects/' + pid + '/branding')).body.data).toMatchObject({
      logoId,
      name: 'Branded project',
    });
    expect((await get('/projects/' + pid + '/branding', 'other')).status).toBe(404);
    expect((await get('/images/' + logoId, 'customer')).status).toBe(404);
    await db.customer.create({
      data: {
        projectId: pid,
        reference: randomUUID(),
        name: 'Linked portal',
        phone: '03001234567',
        identityEncrypted: 'test',
        identityHash: randomUUID(),
        identityLast4: '1234',
        portalUserId: staffId,
      },
    });
    expect((await get('/images/' + logoId, 'customer')).status).toBe(200);
    await db.userProjectAccess.create({ data: { userId: otherId, projectId: pid } });
    expect((await get('/images/' + logoId, 'other')).status).toBe(200);
    expect((await patchProject({ logoId }, 'other')).status).toBe(200);
    expect((await patchProject({ logoId: photoId })).body.code).toBe('IMAGE_SCOPE_MISMATCH');
    const foreign = await db.imageAsset.create({
      data: {
        purpose: 'PROJECT_LOGO',
        uploadedBy: otherId,
        key: 'foreign.png',
        name: 'foreign.png',
        mime: 'image/png',
        size: 42,
      },
    });
    expect((await patchProject({ logoId: foreign.id })).body.code).toBe('IMAGE_SCOPE_MISMATCH');
    const shared = await post('/projects').send({
      name: 'Migrated shared artwork',
      location: 'Multan',
      logoId,
    });
    expect(shared.status, shared.text).toBe(201);
    const changed = await upload('PROJECT_LOGO');
    expect((await patchProject({ logoId: changed })).status).toBe(200);
    expect(
      (await db.project.findUniqueOrThrow({ where: { id: shared.body.data.id } })).logoId,
    ).toBe(logoId);
    expect((await patchProject({ logoId: null })).body.data.logoId).toBeNull();
    expect((await patchProject({ logoId }, 'viewer')).status).toBe(403);
    expect(
      (await post('/images').field('purpose', 'COMPANY_LOGO').attach('file', png, 'old.png'))
        .status,
    ).toBe(422);
  });
  it('isolates project and property access between different editors', async () => {
    const alpha = await post('/projects').send({ name: 'Alpha project', location: 'Lahore' });
    const beta = await post('/projects', 'other').send({
      name: 'Beta project',
      location: 'Karachi',
    });
    expect(alpha.status, alpha.text).toBe(201);
    expect(beta.status, beta.text).toBe(201);
    const list = await get('/projects');
    const ids = list.body.data.items.map((item: { id: string }) => item.id);
    expect(ids).toContain(alpha.body.data.id);
    expect(ids).not.toContain(beta.body.data.id);
    expect((await get('/projects/' + beta.body.data.id)).status).toBe(404);
  });
  it('returns ledger names and project branding for vouchers without allowing cross-project reads', async () => {
    const created = await post('/projects').send({ name: 'Voucher project', location: 'Karachi' });
    const pid = created.body.data.id;
    const base = '/projects/' + pid;
    const accounts = await db.account.findMany({
      where: { projectId: pid },
      orderBy: { code: 'asc' },
    });
    const journal = await post(base + '/journals').send({
      description: 'Opening capital voucher',
      postedAt: new Date().toISOString(),
      lines: [
        { accountId: accounts[0]!.id, debit: '100', credit: '0' },
        { accountId: accounts[1]!.id, debit: '0', credit: '100' },
      ],
    });
    expect(journal.status, journal.text).toBe(200);
    const voucher = await get(base + '/journals/' + journal.body.data.id);
    expect(voucher.status, voucher.text).toBe(200);
    expect(voucher.body.data.project).toMatchObject({ id: pid, logoId: null, currency: 'PKR' });
    expect(voucher.body.data.lines).toHaveLength(2);
    expect(voucher.body.data.lines[0].account.name).toBeTruthy();
    expect((await get(base + '/journals/' + journal.body.data.id, 'viewer')).status).toBe(403);
    expect((await get('/projects/' + projectId + '/journals/' + journal.body.data.id)).status).toBe(
      404,
    );
  });
  it('generates unique readable codes, persists amenities, and keeps minimum payments in settings', async () => {
    const featureImage = await upload('PROJECT');
    const body = {
      name: 'Same project name',
      location: 'Lahore',
      description: 'Garden community',
      features: ['Security', 'Water'],
      featureImages: [{ feature: 'Security', imageId: featureImage }],
    };
    const first = await post('/projects').send(body),
      second = await post('/projects').send(body);
    expect(first.status, first.text).toBe(201);
    expect(second.status, second.text).toBe(201);
    expect(first.body.data.code).toMatch(/^PRJ-\d{8}$/);
    expect(first.body.data.code).not.toBe(second.body.data.code);
    const pid = first.body.data.id;
    const patch = (path: string, body: object) =>
      request(app)
        .patch('/api/v1/projects/' + pid + path)
        .set('Authorization', 'Bearer staff')
        .send(body);
    expect((await patch('', { downPaymentPercent: '40' })).status).toBe(422);
    expect(
      (await patch('/settings', { downPaymentPercent: '40', ndcValidityDays: 30 })).status,
    ).toBe(200);
    expect((await patch('', { description: 'Changed description' })).body.data).toMatchObject({
      features: body.features,
      featureImages: body.featureImages,
      downPaymentPercent: '40',
      location: 'Lahore',
    });
    expect((await get('/projects/' + pid)).body.data).toMatchObject({
      location: 'Lahore',
      description: 'Changed description',
      features: body.features,
    });
    await db.userProjectAccess.create({ data: { userId: otherId, projectId: pid } });
    expect((await get('/images/' + featureImage, 'other')).status).toBe(200);
  });
  it('keeps customers out of employee results and blocks assigning staff roles to a customer account', async () => {
    const customer = await db.user.create({
      data: {
        name: 'Portal account',
        email: 'separate@example.invalid',
        passwordHash: 'test',
        accountType: 'CUSTOMER',
      },
    });
    const result = await get('/users');
    expect(result.status).toBe(200);
    expect(result.body.data.items.some((u: { id: string }) => u.id === staffId)).toBe(true);
    expect(result.body.data.items.some((u: { id: string }) => u.id === customer.id)).toBe(false);
    expect(
      (
        await post('/users/' + customer.id + '/access').send({
          roleIds: [],
          projectIds: [projectId],
        })
      ).status,
    ).toBe(404);
    expect((await post('/users/' + customer.id + '/revoke-sessions').send({})).status).toBe(404);
  });
  it('reconciles installment rounding, minimum down payment, cleared receipts, revisions and reversals without approval records', async () => {
    const p = await post('/projects').send({ name: 'Payment test', location: 'Karachi' });
    expect(p.status, p.text).toBe(201);
    const pid = p.body.data.id,
      base = '/projects/' + pid;
    await db.userProjectAccess.create({ data: { userId: otherId, projectId: pid } });
    const c = await post(base + '/customers').send({
      name: 'Installment buyer',
      phone: '03001234567',
      identity: nationalId(),
      email: 'installment-buyer@example.invalid',
    });
    const u = await post(base + '/units').send({
      number: 'I-01',
      type: 'APARTMENT',
      size: '100',
      measurementUnit: 'sq ft',
      price: '1000',
    });
    const body = {
      customerId: c.body.data.id,
      unitId: u.body.data.id,
      paymentType: 'INSTALLMENTS',
      downPayment: '200',
      installmentCount: 3,
      intervalMonths: 1,
      firstInstallmentDate: '2090-01-31',
      confirm: true,
    };
    expect(
      (await post(base + '/bookings').send({ ...body, downPayment: '199.99' })).body.code,
    ).toBe('INVALID_DOWN_PAYMENT');
    expect((await post(base + '/bookings').send({ ...body, discount: '1001' })).body.code).toBe(
      'INVALID_DISCOUNT',
    );
    const booking = await post(base + '/bookings').send(body);
    expect(booking.status, booking.text).toBe(201);
    const bid = booking.body.data.booking.id;
    const rows = await db.installment.findMany({
      where: { bookingId: bid },
      orderBy: { sequence: 'asc' },
    });
    expect(rows.map((r) => r.amount.toFixed(2))).toEqual(['200.00', '266.66', '266.66', '266.68']);
    expect(rows[2]!.dueDate.toISOString().slice(0, 10)).toBe('2090-02-28');
    expect(sum(rows.map((r) => r.amount)).toFixed(2)).toBe('1000.00');
    const revision = {
      reason: 'Customer requested quarterly dates',
      installmentCount: 2,
      intervalMonths: 3,
      firstInstallmentDate: '2091-01-31',
    };
    expect((await post(base + '/bookings/' + bid + '/reschedule').send(revision)).body.code).toBe(
      'DOWN_PAYMENT_REQUIRED',
    );
    const payment = await post(base + '/payments')
      .set('Idempotency-Key', randomUUID())
      .send({ bookingId: bid, amount: '250', method: 'CASH', paidAt: new Date().toISOString() });
    expect(payment.status, payment.text).toBe(201);
    const verify = (token: string) =>
      post(base + '/payments/' + payment.body.data.id + '/verify', token)
        .set('Idempotency-Key', randomUUID())
        .send({ decision: 'CLEARED', reason: 'Cash received' });
    expect((await verify('staff')).body.code).toBe('SELF_VERIFICATION_FORBIDDEN');
    const cleared = await verify('other');
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.data.receipt.reference).toMatch(/^RCT-/);
    const journal = await db.journal.findFirstOrThrow({
      where: { sourceId: payment.body.data.id },
      include: { lines: true },
    });
    expect(sum(journal.lines.map((l) => l.debit)).eq(sum(journal.lines.map((l) => l.credit)))).toBe(
      true,
    );
    const revised = await post(base + '/bookings/' + bid + '/reschedule').send(revision);
    expect(revised.status, revised.text).toBe(200);
    const current = await db.installment.findMany({ where: { bookingId: bid, superseded: false } });
    expect(current.find((r) => r.id === rows[0]!.id)).toBeDefined();
    expect(current.find((r) => r.id === rows[1]!.id)).toBeDefined();
    expect(sum(current.map((r) => r.amount)).eq(decimal('1000'))).toBe(true);
    expect(await db.approval.count({ where: { projectId: pid } })).toBe(0);
    const reversed = await post(base + '/payments/' + payment.body.data.id + '/reverse').send({
      reason: 'Correct duplicate collection',
    });
    expect(reversed.status, reversed.text).toBe(200);
    expect(
      (await db.receipt.findUniqueOrThrow({ where: { paymentId: payment.body.data.id } }))
        .reversedAt,
    ).not.toBeNull();
    expect((await db.booking.findUniqueOrThrow({ where: { id: bid } })).status).toBe('CONFIRMED');
  });
});

describe('retired hold migration with existing records', () => {
  it('releases only unbooked properties and retains booking, payment and hold history', async () => {
    const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId } });
    const unit = await db.unit.create({
      data: {
        projectId,
        number: 'MIGRATION-HOLD',
        type: 'APARTMENT',
        size: '5',
        measurementUnit: 'marla',
        price: '900',
        status: 'RESERVED',
      },
    });
    const hold = await db.reservation.create({
      data: {
        reference: 'MIGRATION-HOLD',
        unitId: unit.id,
        customerId: booking.customerId,
        createdBy: staffId,
        expiresAt: new Date(Date.now() + 3600000),
      },
    });
    await db.unit.update({ where: { id: booking.unitId }, data: { status: 'RESERVED' } });
    const before = {
      bookings: await db.booking.count(),
      payments: await db.payment.count(),
      receipts: await db.receipt.count(),
      journals: await db.journal.count(),
    };
    const sql = await readFile(
      'prisma/migrations/202610140001_simplified_sales/migration.sql',
      'utf8',
    );
    await embedded.exec(
      sql.slice(sql.indexOf('UPDATE "Reservation"'), sql.indexOf('-- Optional legacy links')),
    );
    expect((await db.reservation.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'CANCELLED',
    );
    expect((await db.unit.findUniqueOrThrow({ where: { id: unit.id } })).status).toBe('AVAILABLE');
    expect((await db.unit.findUniqueOrThrow({ where: { id: booking.unitId } })).status).toBe(
      'RESERVED',
    );
    expect(
      await db.unitHistory.count({
        where: { unitId: unit.id, reason: 'Unfinished hold closed when holds were retired' },
      }),
    ).toBe(1);
    expect({
      bookings: await db.booking.count(),
      payments: await db.payment.count(),
      receipts: await db.receipt.count(),
      journals: await db.journal.count(),
    }).toEqual(before);
    expect((await db.booking.findUniqueOrThrow({ where: { id: bookingId } })).reservationId).toBe(
      booking.reservationId,
    );
  });
});

describe('integrated supplier, expense and partner accounting', () => {
  it('edits and deletes partner transactions while keeping cash and capital ledgers balanced', async () => {
    const project = await post('/projects').send({
      name: 'Partner transaction changes',
      location: 'Lahore',
    });
    expect(project.status, project.text).toBe(201);
    const pid = project.body.data.id;
    const base = `/projects/${pid}`;
    const setting = await db.projectSetting.findUniqueOrThrow({
      where: { projectId_key: { projectId: pid, key: 'accounting' } },
    });
    const cashId = (setting.value as Record<string, string>).cash!;
    const partner = (await post(base + '/partners').send({ name: 'Original partner' })).body.data;
    const otherPartner = (await post(base + '/partners').send({ name: 'Correct partner' })).body
      .data;
    const bank = (
      await post(base + '/accounts').send({
        code: 'PARTNER-BANK',
        name: 'Partner bank',
        type: 'ASSET',
      })
    ).body.data;
    const input = {
      partnerId: partner.id,
      cashAccountId: cashId,
      kind: 'CONTRIBUTION',
      amount: '1000.00',
      transactedAt: new Date().toISOString(),
      description: 'Partner contribution',
    };
    const created = await post(base + '/capital-transactions').send(input);
    expect(created.status, created.text).toBe(201);
    const entry = created.body.data;
    const path = `/api/v1${base}/capital-transactions/${entry.id}`;
    const edit = (body: object, token = 'staff') =>
      request(app)
        .patch(path)
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    const changes = {
      ...input,
      partnerId: otherPartner.id,
      cashAccountId: bank.id,
      kind: 'WITHDRAWAL',
      amount: '250.00',
      expectedJournalId: entry.journalId,
      reason: 'Correct the partner and account',
    };
    expect((await edit(changes, 'viewer')).status).toBe(403);
    const invalid = await edit({ ...changes, cashAccountId: randomUUID() });
    expect(invalid.status, invalid.text).toBe(404);
    expect(await db.journal.count({ where: { reversalOfId: entry.journalId } })).toBe(0);
    const edited = await edit(changes);
    expect(edited.status, edited.text).toBe(200);
    expect(edited.body.data).toMatchObject({
      id: entry.id,
      reference: entry.reference,
      amount: '250',
      partnerId: otherPartner.id,
      kind: 'WITHDRAWAL',
    });
    expect(edited.body.data.journalId).not.toBe(entry.journalId);
    expect((await edit(changes)).status).toBe(409);
    const partners = (await get(base + '/partners')).body.data;
    expect(partners.find((p: { id: string }) => p.id === partner.id).balance).toBe('0.00');
    expect(partners.find((p: { id: string }) => p.id === otherPartner.id).balance).toBe('-250.00');
    const ledgerBalance = async (account: string) => {
      const lines = await db.journalLine.findMany({ where: { accountId: account } });
      return sum(lines.map((line) => line.debit.minus(line.credit))).toFixed(2);
    };
    expect(await ledgerBalance(cashId)).toBe('0.00');
    expect(await ledgerBalance(bank.id)).toBe('-250.00');
    const deleted = await request(app).delete(path).set('Authorization', 'Bearer staff').send({
      expectedJournalId: edited.body.data.journalId,
      reason: 'Remove incorrect transaction',
    });
    expect(deleted.status, deleted.text).toBe(200);
    expect((await get(base + '/capital-transactions')).body.data.items).toEqual([]);
    expect((await get(base + '/partners/' + otherPartner.id)).body.data.transactions).toEqual([]);
    expect((await get(base + '/capital-transactions/' + entry.id)).status).toBe(404);
    expect(await ledgerBalance(bank.id)).toBe('0.00');
    expect(await ledgerBalance(otherPartner.capitalAccountId)).toBe('0.00');
    expect(
      (await db.capitalTransaction.findUniqueOrThrow({ where: { id: entry.id } })).status,
    ).toBe('DELETED');
    expect(
      await db.auditLog.count({
        where: {
          entityId: entry.id,
          action: { in: ['capital_transaction.updated', 'capital_transaction.deleted'] },
        },
      }),
    ).toBe(2);
  });
  it('uses the project cash default, category mappings and private expense attachments', async () => {
    const project = await post('/projects').send({
      name: 'Shop expense settings',
      location: 'Lahore',
    });
    const pid = project.body.data.id;
    const base = '/projects/' + pid;
    const settings = await get(base + '/expense-settings');
    expect(settings.status, settings.text).toBe(200);
    const cashId = settings.body.data.cash.id;
    const receipt = await db.document.create({
      data: {
        projectId: pid,
        name: 'Receipt.pdf',
        key: randomUUID(),
        mime: 'application/pdf',
        size: 10,
        sha256: 'fixture',
        uploadedBy: staffId,
      },
    });
    const day = new Date().toISOString().slice(0, 10);
    const input = {
      category: 'Food & Refreshments',
      title: 'Tea for the office',
      incurredAt: day,
      amount: '200.00',
      payeeType: 'OTHER',
      payeeName: 'Tea shop',
      attachmentIds: [receipt.id],
      initialPayment: { paidAt: day, method: 'CASH', paymentAccountId: cashId, amount: '200.00' },
    };
    const send = (body: object) =>
      post(base + '/expenses')
        .set('Idempotency-Key', randomUUID())
        .send(body);
    const posted = await send(input);
    expect(posted.status, posted.text).toBe(201);
    const expense = posted.body.data.expense;
    const detail = await get(base + '/expenses/' + expense.id);
    expect(detail.body.data.attachments).toContainEqual(
      expect.objectContaining({ documentId: receipt.id }),
    );
    expect(posted.body.data.voucher.paymentAccountId).toBe(cashId);
    const accountId = expense.expenseAccountId;
    expect((await db.account.findUniqueOrThrow({ where: { id: accountId } })).code).toBe(
      'SYS-OPERATING-EXPENSE',
    );
    const bankLedger = await post(base + '/accounts').send({
      code: 'BANK',
      name: 'Project bank',
      type: 'ASSET',
    });
    expect(bankLedger.status, bankLedger.text).toBe(200);
    const bank = await post(base + '/bank-accounts').send({
      accountId: bankLedger.body.data.id,
      name: 'Project bank',
      iban: 'PK00BANK1234',
    });
    expect(bank.status, bank.text).toBe(200);
    const category = { name: 'Office supplies', appliesTo: 'GENERAL', accountId };
    const configure = (categories: object[], token = 'staff') =>
      request(app)
        .patch('/api/v1' + base + '/expense-settings')
        .set('Authorization', 'Bearer ' + token)
        .send({ categories });
    expect((await configure([category], 'viewer')).status).toBe(403);
    expect((await configure([category, { ...category, name: 'OFFICE SUPPLIES' }])).status).toBe(
      422,
    );
    const mapped = await configure([category]);
    expect(mapped.status, mapped.text).toBe(200);
    const paidByBank = await send({
      ...input,
      category: category.name,
      initialPayment: {
        ...input.initialPayment,
        paymentAccountId: bankLedger.body.data.id,
        method: 'BANK_TRANSFER',
        transactionReference: 'TEA-01',
      },
    });
    expect(paidByBank.status, paidByBank.text).toBe(201);
    expect(paidByBank.body.data.expense.expenseAccountId).toBe(accountId);
    const list = await get(base + '/expenses?method=BANK_TRANSFER');
    expect(list.body.data.items).toEqual([
      expect.objectContaining({ id: paidByBank.body.data.expense.id, paymentStatus: 'PAID' }),
    ]);
  });
  it('keeps purchase settlement, property costs and partner capital distinct', async () => {
    const projectResponse = await post('/projects').send({
      name: 'Accounting completion ' + randomUUID().slice(0, 8),
      location: 'Lahore',
    });
    expect(projectResponse.status, projectResponse.text).toBe(201);
    const pid = projectResponse.body.data.id as string;
    const base = `/projects/${pid}`;
    const today = new Date().toISOString();
    const date = today.slice(0, 10);
    const setting = await db.projectSetting.findUniqueOrThrow({
      where: { projectId_key: { projectId: pid, key: 'accounting' } },
    });
    const cashId = (setting.value as Record<string, string>).cash!;
    const unit = await db.unit.create({
      data: {
        projectId: pid,
        number: 'PROPERTY-A',
        type: 'HOUSE',
        size: '1',
        measurementUnit: 'unit',
        price: '40000000',
        features: [],
      },
    });
    const vendorResponse = await post(base + '/vendors').send({
      name: 'Hamza ' + randomUUID().slice(0, 8),
      phone: '03001234567',
      category: 'MULTI_ROLE',
    });
    expect(vendorResponse.status, vendorResponse.text).toBe(200);
    const vendorId = vendorResponse.body.data.id as string;
    const purchaseResponse = await post(base + '/property-purchases').send({
      unitId: unit.id,
      vendorId,
      title: 'Property A',
      location: 'Lahore',
      purchaseDate: date,
      price: '30000000.00',
      fileReference: 'HAMZA-' + randomUUID().slice(0, 8),
    });
    expect(purchaseResponse.status, purchaseResponse.text).toBe(201);
    const purchase = purchaseResponse.body.data;
    const postedPurchase = await post(base + `/property-purchases/${purchase.id}/post`).send({
      expectedTotal: purchase.total,
      expectedUpdatedAt: purchase.updatedAt,
    });
    expect(postedPurchase.status, postedPurchase.text).toBe(200);

    const supplierPayment = await post(base + '/supplier-payments').send({
      vendorId,
      purchaseId: purchase.id,
      paymentAccountId: cashId,
      amount: '10000000.00',
      paidAt: today,
      method: 'BANK_TRANSFER',
      transactionReference: 'BANK-' + randomUUID().slice(0, 8),
    });
    expect(supplierPayment.status, supplierPayment.text).toBe(201);
    const supplierStatement = await get(base + `/vendors/${vendorId}/statement`);
    expect(supplierStatement.status, supplierStatement.text).toBe(200);
    expect(supplierStatement.body.data.summary).toMatchObject({
      purchaseAmount: '30000000.00',
      allocatedPayments: '10000000.00',
      outstanding: '20000000.00',
    });

    const workInProgress = await post(base + '/accounts').send({
      code: 'WIP-' + randomUUID().slice(0, 6),
      name: 'Property construction WIP ' + randomUUID().slice(0, 6),
      type: 'ASSET',
      category: 'PURCHASE',
    });
    expect(workInProgress.status, workInProgress.text).toBe(200);
    const officeExpense = await post(base + '/accounts').send({
      code: 'EXP-' + randomUUID().slice(0, 6),
      name: 'Office electricity ' + randomUUID().slice(0, 6),
      type: 'EXPENSE',
      category: 'INDIRECT_EXPENSE',
    });
    expect(officeExpense.status, officeExpense.text).toBe(200);
    const construction = await post(base + '/expenses')
      .set('Idempotency-Key', randomUUID())
      .send({
        kind: 'CAPITALIZED',
        unitId: unit.id,
        payeeType: 'SUPPLIER',
        payeeId: vendorId,
        expenseAccountId: workInProgress.body.data.id,
        category: 'Property Development',
        title: 'Construction work on Property A',
        amount: '500000.00',
        incurredAt: date,
        initialPayment: {
          paymentAccountId: cashId,
          paidAt: date,
          method: 'CASH',
          amount: '500000.00',
        },
      });
    expect(construction.status, construction.text).toBe(201);
    const generalExpense = await post(base + '/expenses')
      .set('Idempotency-Key', randomUUID())
      .send({
        expenseAccountId: officeExpense.body.data.id,
        category: 'Utility Bills',
        title: 'Office electricity bill',
        payeeType: 'OTHER',
        payeeName: 'Electricity provider',
        amount: '15000.00',
        incurredAt: date,
        initialPayment: {
          paymentAccountId: cashId,
          paidAt: date,
          method: 'CASH',
          amount: '15000.00',
        },
      });
    expect(generalExpense.status, generalExpense.text).toBe(201);
    expect(generalExpense.body.data.expense.unitId).toBeNull();
    const common = {
      expenseAccountId: officeExpense.body.data.id,
      incurredAt: date,
      payeeType: 'OTHER',
      payeeName: 'Office vendor',
    };
    const tea = {
      ...common,
      category: 'Food & Refreshments',
      title: 'Staff tea',
      payeeName: 'Tea shop',
      amount: '200.00',
      initialPayment: { paymentAccountId: cashId, paidAt: date, method: 'CASH', amount: '200.00' },
    };
    const key = randomUUID();
    const first = await post(base + '/expenses')
      .set('Idempotency-Key', key)
      .send(tea);
    expect(first.status, first.text).toBe(201);
    expect(
      (
        await post(base + '/expenses')
          .set('Idempotency-Key', key)
          .send(tea)
      ).body.data.expense.id,
    ).toBe(first.body.data.expense.id);
    expect(
      (
        await post(base + '/expenses')
          .set('Idempotency-Key', key)
          .send({ ...tea, amount: '201.00' })
      ).body.code,
    ).toBe('IDEMPOTENCY_CONFLICT');
    const journal = await db.journal.findUniqueOrThrow({
      where: { id: first.body.data.expense.journalId },
      include: { lines: true },
    });
    expect(journal.lines.some(({ accountId }) => accountId === cashId)).toBe(false);
    const voucherJournal = await db.journal.findUniqueOrThrow({
      where: { id: first.body.data.voucher.journalId },
      include: { lines: true },
    });
    expect(
      voucherJournal.lines.find(({ accountId }) => accountId === cashId)?.credit.toFixed(2),
    ).toBe('200.00');
    expect(
      journal.lines
        .find(({ accountId }) => accountId === common.expenseAccountId)
        ?.debit.toFixed(2),
    ).toBe('200.00');
    expect(
      await db.journal.count({
        where: { source: 'EXPENSE', sourceId: first.body.data.expense.id },
      }),
    ).toBe(1);
    for (const item of [
      {
        category: 'Office Expenses',
        title: 'Office rent',
        amount: '3000.00',
      },
      {
        category: 'Labour Expenses',
        title: 'Office labour',
        amount: '400.00',
      },
      {
        unitId: unit.id,
        category: 'Labour Expenses',
        title: 'Property labour',
        amount: '500.00',
      },
      {
        unitId: unit.id,
        category: 'Maintenance & Repairs',
        title: 'Property maintenance',
        amount: '800.00',
      },
    ]) {
      const saved = await post(base + '/expenses')
        .set('Idempotency-Key', randomUUID())
        .send({ ...common, ...item });
      expect(saved.status, saved.text).toBe(201);
    }
    const foreignUnit = await db.unit.findFirstOrThrow({ where: { projectId } });
    for (const [path, data, status] of [
      ['/expenses', tea, 404],
      [base + '/expenses', { ...tea, kind: 'CAPITALIZED' }, 422],
      [base + '/expenses', { ...tea, unitId: foreignUnit.id }, 404],
      [
        base + '/expenses',
        { ...tea, initialPayment: { ...tea.initialPayment, method: 'CHEQUE' } },
        422,
      ],
    ] as const) {
      const result = await post(path).set('Idempotency-Key', randomUUID()).send(data);
      expect(result.status, result.text).toBe(status);
    }
    const forbidden = await post(base + '/expenses', 'other')
      .set('Idempotency-Key', randomUUID())
      .send(tea);
    expect(forbidden.status, forbidden.text).toBe(404);
    const totals = await get(base + '/expenses');
    expect(totals.status, totals.text).toBe(200);
    expect(totals.body.data.summary).toMatchObject({
      total: '519900.00',
      property: '501300.00',
      general: '18600.00',
    });
    const report = await get(
      base +
        '/reports?kind=detailed-expense-report&expenseType=GENERAL&method=CASH&search=Tea%20shop',
    );
    expect(report.body.data.rows).toEqual([
      expect.objectContaining({ amount: '200.00', paidTo: 'Tea shop', expenseType: 'GENERAL' }),
    ]);
    const grants = ['reports.read', 'reports.export', 'finance.read'];
    for (const key of grants)
      await db.permission.upsert({ where: { key }, update: {}, create: { key } });
    await db.role.create({
      data: {
        name: 'Expense export verifier',
        permissions: { create: grants.map((permissionKey) => ({ permissionKey })) },
        users: { create: { userId: staffId } },
      },
    });
    const filters = {
      kind: 'detailed-expense-report',
      expenseType: 'GENERAL',
      method: 'CASH',
      search: 'Tea shop',
    };
    for (const format of ['xlsx', 'pdf']) {
      const job = await post(base + '/reports/exports').send({ report: filters, format });
      expect(job.status, job.text).toBe(202);
      await vi.waitFor(async () => {
        const row = await db.backgroundJob.findUniqueOrThrow({ where: { id: job.body.data.id } });
        expect(row.status).toBe('COMPLETED');
      }, 3000);
      const bytes = vi
        .mocked(putObject)
        .mock.calls.find(([path]) => path.endsWith(job.body.data.id + '.' + format))?.[1];
      expect(bytes).toBeTruthy();
      if (format === 'xlsx') {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(Uint8Array.from(bytes!).buffer);
        const cells = JSON.stringify(workbook.worksheets[0]!.getSheetValues());
        expect(cells).toContain('Staff tea');
        expect(cells).not.toContain('Office rent');
      } else expect(Buffer.from(bytes!).subarray(0, 4).toString()).toBe('%PDF');
    }
    const original = await post(base + '/journals/' + journal.id + '/reverse').send({
      reason: 'Use Expenses',
    });
    expect(original.body.code).toBe('DOMAIN_REVERSAL_REQUIRED');
    const voucherReversal = await post(
      base + '/payment-vouchers/' + first.body.data.voucher.id + '/reverse',
    ).send({ reason: 'Duplicate payment' });
    expect(voucherReversal.status, voucherReversal.text).toBe(200);
    const reverse = await post(base + '/expenses/' + first.body.data.expense.id + '/reverse').send({
      reason: 'Entered twice in the source records',
    });
    expect(reverse.status, reverse.text).toBe(200);
    expect(
      (
        await post(base + '/expenses/' + first.body.data.expense.id + '/reverse').send({
          reason: 'Already reversed',
        })
      ).body.code,
    ).toBe('EXPENSE_NOT_POSTED');
    expect((await get(base + '/expenses?expenseType=GENERAL')).body.data.summary.general).toBe(
      '18400.00',
    );
    const unchangedStatement = await get(base + `/vendors/${vendorId}/statement`);
    expect(unchangedStatement.body.data.summary.outstanding).toBe('20000000.00');

    const partner = await post(base + '/partners').send({ name: 'Partner One' });
    expect(partner.status, partner.text).toBe(201);
    const capital = await post(base + '/capital-transactions').send({
      partnerId: partner.body.data.id,
      cashAccountId: cashId,
      kind: 'CONTRIBUTION',
      amount: '2500000.00',
      transactedAt: today,
      description: 'Initial partner contribution',
    });
    expect(capital.status, capital.text).toBe(201);
    const partners = await get(base + '/partners');
    expect(partners.status, partners.text).toBe(200);
    expect(
      partners.body.data.find((item: { id: string }) => item.id === partner.body.data.id).balance,
    ).toBe('2500000.00');

    const summary = await get(base + `/units/${unit.id}/financial-summary`);
    expect(summary.status, summary.text).toBe(200);
    expect(summary.body.data.purchase).toMatchObject({
      purchasePrice: '30000000.00',
      paidToSupplier: '10000000.00',
      supplierOutstanding: '20000000.00',
    });
    expect(summary.body.data.expenses).toMatchObject({
      operating: '1300.00',
      capitalized: '500000.00',
    });

    const requiredReports = [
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
      'balance-sheet',
      'trial-balance',
      'expense-report',
      'detailed-expense-report',
      'project-expense-report',
      'payee-expense-report',
      'outstanding-payables',
      'property-buyback-report',
      'customer-refund-report',
      'payment-voucher-register',
      'expense-payment-history',
      'inventory-report',
      'inventory-valuation-fifo',
      'day-book',
      'cash-flow',
      'tax-report',
    ];
    expect(requiredReports).toHaveLength(37);
    for (const kind of requiredReports) {
      const report = await get(base + `/reports?kind=${kind}`);
      expect(report.status, `${kind}: ${report.text}`).toBe(200);
      expect(Array.isArray(report.body.data.rows)).toBe(true);
    }
  });
});
