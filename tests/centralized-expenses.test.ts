import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import type { Prisma } from '@prisma/client';
import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { ZodError } from 'zod';

vi.mock('../src/database/client.js', async (original) => ({
  ...(await original<typeof import('../src/database/client.js')>()),
  db: (await import('./embedded-postgres.js')).testDb,
  transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    (await import('./embedded-postgres.js')).testDb.$transaction(work, { timeout: 20000 }),
}));
vi.mock('../src/modules/auth/service.js', async (original) => ({
  ...(await original<typeof import('../src/modules/auth/service.js')>()),
  authenticate: async (token: string) => ({
    id: actorId,
    sessionId: 'test',
    accountType: 'STAFF',
    permissions: new Set(
      token === 'viewer'
        ? ['finance.read']
        : [
            'finance.read',
            'finance.post',
            'finance.reverse',
            'customers.read',
            'payments.read',
            'bookings.read',
            'transfers.approve',
            'refunds.approve',
            'inventory.read',
          ],
    ),
  }),
}));
vi.mock('../src/integrations/redis.js', () => ({}));

import { embedded, testDb as db, closeEmbedded } from './embedded-postgres.js';
import { AppError } from '../src/common/errors.js';
import { purchaseRoutes } from '../src/modules/finance/purchases.js';
import { accountingCompletionRoutes } from '../src/modules/finance/accounting.js';
import { defaultAccounts } from '../src/modules/finance/service.js';
import { report } from '../src/modules/reports/service.js';
import { customerStatementReport } from '../src/modules/reports/customer-statement.js';
import { scopedBooking } from '../src/modules/sales/service.js';
import { payRefund } from '../src/modules/workflows/service.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const day = '2026-01-10';
const app = express();
app.use(express.json(), (_req, res, next) => {
  res.locals.requestId = 'expenses-test';
  next();
});
accountingCompletionRoutes(app);
purchaseRoutes(app);
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res
    .status(error instanceof AppError ? error.status : error instanceof ZodError ? 422 : 500)
    .json({ code: error.code, message: error.message });
};
app.use(errors);

let projectId: string;
let cash: string;
let bank: string;
let buyer: string;
let unitId: string;
let bookingId: string;
let legacyId: string;

function get(path: string, token = 'admin') {
  return request(app)
    .get('/api/v1/projects/' + projectId + path)
    .set('Authorization', 'Bearer ' + token);
}
function post(path: string, key: string, body: object, token = 'admin') {
  return request(app)
    .post('/api/v1/projects/' + projectId + path)
    .set('Authorization', 'Bearer ' + token)
    .set('Idempotency-Key', key)
    .send(body);
}
const values = (title: string, amount: string, payeeName = 'Office staff') => ({
  category: 'Office Expenses',
  title,
  amount,
  payeeName,
  payeeType: 'OTHER',
  incurredAt: day,
});
const pay = (allocations: { expenseId: string; amount: string }[]) => ({
  paidAt: day,
  method: 'CASH',
  paymentAccountId: cash,
  allocations,
});
const ctx = () => ({
  actor: { id: actorId, sessionId: 'test', permissions: new Set(['finance.post']) },
  projectId,
  requestId: 'expenses-test',
});

beforeAll(async () => {
  const migrations = (await readdir('prisma/migrations')).filter((name) => /^\d/.test(name)).sort();
  const latest = migrations.find((name) => name.endsWith('expense_payment_vouchers'))!;
  for (const folder of migrations.filter((folder) => folder < latest)) {
    await embedded.exec(await readFile('prisma/migrations/' + folder + '/migration.sql', 'utf8'));
  }
  const old = await embedded.query<{ id: string }>(
    'INSERT INTO "Project" (id, code, name, "updatedAt") VALUES (gen_random_uuid(), $1, $2, now()) RETURNING id',
    ['EXPTEST', 'Expense project'],
  );
  projectId = old.rows[0]!.id;
  await db.user.create({
    data: {
      id: actorId,
      name: 'Accounts Admin',
      email: 'expenses@example.test',
      passwordHash: 'test',
    },
  });
  await db.userProjectAccess.create({ data: { userId: actorId, projectId } });
  await db.$transaction((tx) => defaultAccounts(tx, projectId));
  cash = (await db.account.findFirstOrThrow({ where: { projectId, code: '1000' } })).id;
  const expense = await db.account.create({
    data: {
      projectId,
      code: '6000',
      name: 'Historical expense',
      type: 'EXPENSE',
      category: 'INDIRECT_EXPENSE',
    },
  });
  const period = await db.accountingPeriod.findFirstOrThrow({
    where: { projectId, startDate: { lte: new Date(day) }, endDate: { gte: new Date(day) } },
  });
  const journal = await db.$transaction((tx) =>
    tx.journal.create({
      data: {
        projectId,
        periodId: period.id,
        reference: 'JV-HISTORICAL',
        createdBy: actorId,
        source: 'EXPENSE',
        sourceId: 'dddddddd-dddd-4ddd-addd-dddddddddddd',
        description: 'Historical expense',
        postedAt: new Date(day),
        lines: {
          create: [
            { accountId: expense.id, debit: '21', credit: '0' },
            { accountId: cash, debit: '0', credit: '21' },
          ],
        },
      },
    }),
  );
  const historical = await embedded.query<{ id: string }>(
    `INSERT INTO "Expense" (id, "projectId", "expenseAccountId", "paymentAccountId", reference, category,
      description, amount, "incurredAt", method, "paidTo", "journalId", "createdBy")
      VALUES (gen_random_uuid(), $1, $2, $3, 'EXP-OLD', 'Office Rent', 'Historical expense', 21, $4, 'CASH', 'Prior Payee', $5, $6) RETURNING id`,
    [projectId, expense.id, cash, day + ' 00:00:00', journal.id, actorId],
  );
  legacyId = historical.rows[0]!.id;
  await embedded.exec(await readFile('prisma/migrations/' + latest + '/migration.sql', 'utf8'));
  for (const folder of migrations.filter((folder) => folder > latest))
    await embedded.exec(await readFile('prisma/migrations/' + folder + '/migration.sql', 'utf8'));
  const bankAccount = await db.account.create({
    data: { projectId, code: '1001', name: 'Test bank', type: 'ASSET', category: 'ASSET' },
  });
  bank = bankAccount.id;
  await db.bankAccount.create({
    data: { projectId, accountId: bank, name: 'Test bank', iban: 'PK00TEST0000000000001234' },
  });
  const customer = await db.customer.create({
    data: {
      projectId,
      name: 'Original buyer',
      reference: 'CUST-EXP',
      phone: '03001234567',
      identityEncrypted: 'encrypted',
      identityHash: 'identity',
      identityLast4: '1234',
    },
  });
  buyer = customer.id;
  const unit = await db.unit.create({
    data: {
      projectId,
      number: 'A-1',
      type: 'Plot',
      size: '5',
      measurementUnit: 'Marla',
      price: '1000',
      status: 'SOLD',
      features: [],
    },
  });
  unitId = unit.id;
  const booking = await db.booking.create({
    data: {
      unitId,
      customerId: buyer,
      reference: 'SALE-EXP',
      status: 'CONFIRMED',
      createdBy: actorId,
      confirmedAt: new Date('2025-12-01'),
      basePrice: '1000',
      total: '1000',
      downPayment: '0',
      charges: '0',
      discount: '0',
      owners: { create: { customerId: buyer, share: '100' } },
    },
  });
  bookingId = booking.id;
  const installment = await db.installment.create({
    data: {
      bookingId,
      sequence: 1,
      label: 'Final payment',
      amount: '1000',
      dueDate: new Date('2026-01-01'),
      version: 1,
    },
  });
  await db.payment.create({
    data: {
      payerId: buyer,
      bookingId,
      amount: '1100',
      paidAt: new Date(day),
      method: 'CASH',
      status: 'CLEARED',
      receivingAccountId: cash,
      receivedBy: actorId,
      receipt: { create: { reference: 'RCT-EXP' } },
      allocations: { create: { installmentId: installment.id, amount: '1000' } },
    },
  });
});
afterAll(closeEmbedded);

describe('centralized expenses and vouchers', () => {
  it('migrates the original paid record without creating another journal', async () => {
    const detail = await get('/expenses/' + legacyId).expect(200);
    expect(detail.body.data).toMatchObject({
      kind: 'LEGACY',
      paidAmount: '21',
      paymentStatus: 'PAID',
    });
    expect(await db.journal.count({ where: { projectId } })).toBe(1);
  });

  it('posts a draft once and pays two expenses through one voucher without duplicating costs', async () => {
    const draft = (
      await post('/expenses', 'draft-001', { ...values('Internet', '100'), draft: true }).expect(
        201,
      )
    ).body.data.expense;
    expect(draft.journalId).toBeNull();
    const path = '/api/v1/projects/' + projectId + '/expenses/' + draft.id;
    const first = (
      await request(app)
        .patch(path)
        .set('Authorization', 'Bearer admin')
        .set('Idempotency-Key', 'post-draft-001')
        .send(values('Internet', '100'))
        .expect(200)
    ).body.data.expense;
    const second = (
      await post('/expenses', 'expense-002', values('Transport', '200', ' office staff ')).expect(
        201,
      )
    ).body.data.expense;
    const body = pay([
      { expenseId: first.id, amount: '50' },
      { expenseId: second.id, amount: '200' },
    ]);
    const voucher = (await post('/payment-vouchers', 'voucher-001', body).expect(201)).body.data;
    expect(voucher.amount).toBe('250');
    expect(voucher.allocations).toHaveLength(2);
    const issued = await get('/payment-vouchers/' + voucher.id).expect(200);
    expect(issued.body.data.amountInWords).toBe('two hundred fifty Pakistani rupees only');
    await expect(
      db.expense.update({ where: { id: first.id }, data: { title: 'Edited after posting' } }),
    ).rejects.toThrow();
    await expect(
      db.expense.update({ where: { id: first.id }, data: { paidAmount: '49' } }),
    ).rejects.toThrow();
    expect((await post('/payment-vouchers', 'voucher-001', body).expect(201)).body.data.id).toBe(
      voucher.id,
    );
    await post(
      '/payment-vouchers',
      'voucher-001',
      pay([{ expenseId: first.id, amount: '1' }]),
    ).expect(409);
    await post(
      '/payment-vouchers',
      'overpay-001',
      pay([{ expenseId: first.id, amount: '51' }]),
    ).expect(422);
    expect(await db.journal.count({ where: { source: 'EXPENSE_VOUCHER' } })).toBe(1);
    expect((await db.expense.findUniqueOrThrow({ where: { id: first.id } })).paymentStatus).toBe(
      'PARTIAL',
    );
    expect((await db.expense.findUniqueOrThrow({ where: { id: second.id } })).paymentStatus).toBe(
      'PAID',
    );
    const pnl = await report(projectId, { kind: 'income-statement' });
    expect(pnl.summary).toMatchObject({ expense: '321.00' });
    await get('/payment-vouchers/' + voucher.id + '/pdf')
      .expect(200)
      .expect('Content-Type', /application\/pdf/);
    await get('/payment-vouchers/' + voucher.id + '/pdf').expect(200);
    expect(await db.journal.count({ where: { source: 'EXPENSE_VOUCHER' } })).toBe(1);
    await post('/expenses/' + first.id + '/reverse', 'early-reverse', {
      reason: 'Correction',
    }).expect(409);
    await post('/payment-vouchers/' + voucher.id + '/reverse', 'reverse-001', {
      reason: 'Incorrect payment',
    }).expect(200);
    await post('/payment-vouchers/' + voucher.id + '/reverse', 'reverse-002', {
      reason: 'Same error',
    }).expect(409);
    const refreshed = await get('/expenses/' + second.id).expect(200);
    expect(refreshed.body.data).toMatchObject({ paidAmount: '0', paymentStatus: 'PENDING' });
    expect(refreshed.body.data.allocations[0].voucher.status).toBe('REVERSED');
    expect(
      await db.journal.count({ where: { source: 'REVERSAL', reversalOfId: voucher.journalId } }),
    ).toBe(1);
    expect(await db.expensePaymentAllocation.count({ where: { voucherId: voucher.id } })).toBe(2);
  });

  it('blocks cross-payee vouchers and duplicate bank references', async () => {
    const a = (
      await post('/expenses', 'bank-exp-01', values('Water', '500', 'Vendor A')).expect(201)
    ).body.data.expense;
    const b = (
      await post('/expenses', 'bank-exp-02', values('Power', '500', 'Vendor B')).expect(201)
    ).body.data.expense;
    await post(
      '/payment-vouchers',
      'cross-001',
      pay([
        { expenseId: a.id, amount: '1' },
        { expenseId: b.id, amount: '1' },
      ]),
    ).expect(422);
    const body = {
      ...pay([{ expenseId: a.id, amount: '80' }]),
      paymentAccountId: bank,
      method: 'CHEQUE',
      transactionReference: 'CHQ-102',
    };
    await post('/payment-vouchers', 'bank-payment-01', body).expect(201);
    await post('/payment-vouchers', 'bank-payment-02', {
      ...body,
      transactionReference: 'chq-102',
      allocations: [{ expenseId: b.id, amount: '80' }],
    }).expect(409);
  });

  it('refunds unused customer credit without changing ownership or charging operating expenses', async () => {
    const position = await get('/expense-refund-credits?customerId=' + buyer).expect(200);
    expect(position.body.data[0].available).toBe('100.00');
    const input = {
      kind: 'CUSTOMER_REFUND',
      category: 'Customer Refund',
      title: 'Return customer advance',
      amount: '60',
      payeeType: 'CUSTOMER',
      payeeId: buyer,
      incurredAt: day,
      refundPaymentId: position.body.data[0].id,
    };
    const refund = (await post('/expenses', 'refund-001', input).expect(201)).body.data.expense;
    await post('/expenses', 'refund-002', { ...input, amount: '41' }).expect(422);
    await post(
      '/payment-vouchers',
      'refund-voucher-001',
      pay([{ expenseId: refund.id, amount: '25' }]),
    ).expect(201);
    expect((await db.unit.findUniqueOrThrow({ where: { id: unitId } })).status).toBe('SOLD');
    const statement = await db.$transaction((tx) =>
      customerStatementReport(
        tx,
        projectId,
        { customerId: buyer, kind: 'customer-statement' },
        100,
      ),
    );
    expect(statement.statement.metrics).toContainEqual({
      label: 'Owed to customer',
      amount: '35.00',
    });
    expect((await report(projectId, { kind: 'customer-refund-report' })).rows).toContainEqual(
      expect.objectContaining({ outstanding: '35.00' }),
    );
  });

  it('uses inventory for buybacks and preserves the original sale when the property is resold', async () => {
    const before = await get('/buyback-sales?customerId=' + buyer).expect(200);
    expect(before.body.data).toContainEqual(
      expect.objectContaining({ id: bookingId, total: '1000' }),
    );
    const input = {
      kind: 'BUYBACK',
      category: 'Property Buyback',
      title: 'Repurchase A-1',
      amount: '700',
      payeeType: 'CUSTOMER',
      payeeId: buyer,
      incurredAt: day,
      bookingId,
      initialPayment: { paidAt: day, method: 'CASH', paymentAccountId: cash, amount: '100' },
    };
    const body = (await post('/expenses', 'buyback-001', input).expect(201)).body.data;
    expect(body.expense).toMatchObject({ paymentStatus: 'PARTIAL', paidAmount: '100' });
    await post('/expenses', 'buyback-002', input).expect(404);
    const path = '/expenses/' + body.expense.id + '/complete-buyback';
    await post(path, 'ownership-001', { reason: 'Transfer documents signed' }, 'viewer').expect(
      403,
    );
    await post(path, 'ownership-002', { reason: 'Transfer documents signed' }).expect(200);
    await post(path, 'ownership-003', { reason: 'Duplicate completion' }).expect(409);
    const original = await db.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { owners: true, payments: true },
    });
    expect(original.status).toBe('CONFIRMED');
    expect(original.boughtBackAt).not.toBeNull();
    expect(original.owners[0]!.validTo).not.toBeNull();
    expect(original.payments[0]!.amount.toFixed(2)).toBe('1100.00');
    expect((await db.unit.findUniqueOrThrow({ where: { id: unitId } })).status).toBe('AVAILABLE');
    await expect(
      db.$transaction((tx) => scopedBooking(tx, ctx(), bookingId)),
    ).rejects.toMatchObject({ code: 'BOOKING_BOUGHT_BACK' });
    const transfer = await db.journal.findFirstOrThrow({
      where: { source: 'PROPERTY_BUYBACK_TRANSFER', sourceId: body.expense.id },
      include: { lines: { include: { account: true } } },
    });
    expect(
      transfer.lines
        .find((line) => line.account.code === 'SYS-PROPERTY-INVENTORY')
        ?.debit.toFixed(2),
    ).toBe('700.00');
    const newSale = await db.booking.create({
      data: {
        unitId,
        customerId: buyer,
        reference: 'RESALE-EXP',
        createdBy: actorId,
        basePrice: '1200',
        total: '1200',
        downPayment: '0',
        charges: '0',
        discount: '0',
      },
    });
    expect(newSale.id).not.toBe(original.id);
    const buybacks = await report(projectId, { kind: 'property-buyback-report' });
    expect(buybacks.rows).toContainEqual(
      expect.objectContaining({
        reference: body.expense.reference,
        outstanding: '600.00',
        bookingReference: 'SALE-EXP',
      }),
    );
  });

  it('settles the same supplier liability through legacy and central vouchers without counting another expense', async () => {
    const vendor = await db.vendor.create({
      data: { name: 'Land seller', projectId, phone: '03001112222', category: 'SELLER' },
    });
    const purchase = (
      await post('/property-purchases', 'purchase-expense-01', {
        vendorId: vendor.id,
        title: 'Supplier property',
        location: 'Main road',
        purchaseDate: day,
        price: '500',
        fileReference: 'SUP-FILE-1',
      }).expect(201)
    ).body.data;
    await post('/property-purchases/' + purchase.id + '/post', 'purchase-expense-02', {
      expectedTotal: '500',
      expectedUpdatedAt: purchase.updatedAt,
    }).expect(200);
    const body = {
      kind: 'SUPPLIER_PAYMENT',
      category: 'Supplier Payment',
      title: 'Vendor instalment',
      amount: '300',
      payeeType: 'SUPPLIER',
      payeeId: vendor.id,
      purchaseId: purchase.id,
      incurredAt: day,
    };
    const expense = (await post('/expenses', 'supplier-reserve-01', body).expect(201)).body.data
      .expense;
    expect(expense.journalId).toBeNull();
    const legacy = {
      vendorId: vendor.id,
      purchaseId: purchase.id,
      paymentAccountId: cash,
      paidAt: day + 'T10:00:00Z',
      method: 'CASH',
    };
    await post('/supplier-payments', 'supplier-legacy-01', { ...legacy, amount: '201' }).expect(
      422,
    );
    await post('/supplier-payments', 'supplier-legacy-02', { ...legacy, amount: '200' }).expect(
      201,
    );
    await post(
      '/payment-vouchers',
      'supplier-voucher-01',
      pay([{ expenseId: expense.id, amount: '100' }]),
    ).expect(201);
    const statement = await get('/vendors/' + vendor.id + '/statement').expect(200);
    expect(statement.body.data.purchases[0]).toMatchObject({
      paid: '300.00',
      outstanding: '200.00',
    });
    expect(statement.body.data.payments).toHaveLength(2);
    const pnl = await report(projectId, { kind: 'income-statement' });
    expect(pnl.summary).toMatchObject({ expense: '1321.00' });
  });

  it('uses vouchers for a cancellation refund and reopens its original balance after reversal', async () => {
    const property = await db.unit.create({
      data: {
        projectId,
        number: 'C-2',
        type: 'Plot',
        size: '5',
        measurementUnit: 'Marla',
        price: '500',
        features: [],
      },
    });
    const booking = await db.booking.create({
      data: {
        unitId: property.id,
        customerId: buyer,
        reference: 'SALE-CANCELLED',
        status: 'CANCELLED',
        createdBy: actorId,
        basePrice: '500',
        total: '500',
        downPayment: '0',
        discount: '0',
        charges: '0',
      },
    });
    const cancellation = await db.cancellation.create({
      data: {
        bookingId: booking.id,
        status: 'COMPLETED',
        completedAt: new Date(day),
        deduction: '0',
        refundable: '400',
        reason: 'Agreement ended',
        requestedBy: actorId,
      },
    });
    const refund = await db.refund.create({
      data: { cancellationId: cancellation.id, amount: '400', requestedBy: actorId },
    });
    const options = await get('/expense-refund-credits?customerId=' + buyer).expect(200);
    expect(options.body.data).toContainEqual(
      expect.objectContaining({ id: refund.id, source: 'CANCELLATION', available: '400.00' }),
    );
    const expense = (
      await post('/expenses', 'cancellation-refund-001', {
        category: 'Customer Refund',
        kind: 'CUSTOMER_REFUND',
        title: 'Refund for cancelled booking',
        amount: '400',
        incurredAt: day,
        payeeType: 'CUSTOMER',
        payeeId: buyer,
        cancellationRefundId: refund.id,
      }).expect(201)
    ).body.data.expense;
    await expect(
      payRefund(ctx(), refund.id, { accountId: cash, paymentReference: 'ALTERNATE' }),
    ).rejects.toMatchObject({ code: 'REFUND_ASSIGNED_TO_VOUCHERS' });
    await post(
      '/payment-vouchers',
      'cancellation-pv-01',
      pay([{ expenseId: expense.id, amount: '100' }]),
    ).expect(201);
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'PENDING',
    );
    const voucher = (
      await post(
        '/payment-vouchers',
        'cancellation-pv-02',
        pay([{ expenseId: expense.id, amount: '300' }]),
      ).expect(201)
    ).body.data;
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'COMPLETED',
    );
    await post('/payment-vouchers/' + voucher.id + '/reverse', 'cancellation-reverse-01', {
      reason: 'Payment returned',
    }).expect(200);
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'PENDING',
    );
    expect(
      (await db.expense.findUniqueOrThrow({ where: { id: expense.id } })).paidAmount.toFixed(2),
    ).toBe('100.00');
    expect((await db.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe(
      'CANCELLED',
    );
  });
});
