import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { ZodError } from 'zod';
import type { Prisma } from '@prisma/client';

const ids = vi.hoisted(() => ({
  actor: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  shared: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
  outsider: 'cccccccc-cccc-4ccc-cccc-cccccccccccc',
}));
vi.mock('../src/database/client.js', async (original) => ({
  ...(await original<typeof import('../src/database/client.js')>()),
  db: (await import('./embedded-postgres.js')).testDb,
  transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    (await import('./embedded-postgres.js')).testDb.$transaction(work, { timeout: 20000 }),
}));
vi.mock('../src/modules/auth/service.js', async (original) => ({
  ...(await original<typeof import('../src/modules/auth/service.js')>()),
  authenticate: async (token: string) => ({
    id: token === 'outsider' ? ids.outsider : ids.actor,
    sessionId: 'test',
    isSuperAdmin: token === 'admin',
    accountType: token === 'customer' ? 'CUSTOMER' : 'STAFF',
    permissions: new Set(
      token === 'reader'
        ? ['projects.read']
        : token === 'none'
          ? []
          : [
              'projects.read',
              'projects.create',
              'projects.update',
              'users.manage',
              'finance.read',
              'finance.post',
              'inventory.create',
            ],
    ),
  }),
}));
vi.mock('../src/integrations/redis.js', () => ({ throttle: vi.fn(async () => true) }));
vi.mock('../src/integrations/storage.js', () => ({
  signedDownload: vi.fn(async () => 'https://storage.example.invalid/logo'),
}));
import { embedded, testDb as db, closeEmbedded } from './embedded-postgres.js';
import { foundationRoutes } from '../src/modules/foundation/routes.js';
import { financeRoutes } from '../src/modules/finance/routes.js';
import { report } from '../src/modules/reports/service.js';
import { AppError } from '../src/common/errors.js';
import { routeDocs } from '../src/common/http.js';
import { passwordHash } from '../src/modules/auth/service.js';
const app = express();
app.use(express.json(), (_req, res, next) => {
  res.locals.requestId = randomUUID();
  next();
});
foundationRoutes(app);
financeRoutes(app);
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  res
    .status(error instanceof AppError ? error.status : error instanceof ZodError ? 422 : 500)
    .json({ code: error.code, message: error.message });
};
app.use(errors);
const get = (path: string, token = 'editor') =>
  request(app)
    .get('/api/v1' + path)
    .set('Authorization', 'Bearer ' + token);
const patch = (path: string, body: object, token = 'editor') =>
  request(app)
    .patch('/api/v1' + path)
    .set('Authorization', 'Bearer ' + token)
    .send(body);
let project: string, other: string;
beforeAll(async () => {
  for (const folder of (await readdir('prisma/migrations'))
    .filter((name) => /^\d/.test(name))
    .sort())
    await embedded.exec(await readFile(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
  for (const [label, id] of Object.entries(ids))
    await db.user.create({
      data: {
        id,
        name: label,
        email: label + '@test.invalid',
        passwordHash: await passwordHash('ProjectAdmin123!'),
      },
    });
  project = (await db.project.create({ data: { name: 'Assigned project', code: 'ASSIGNED' } })).id;
  other = (await db.project.create({ data: { name: 'Foreign project', code: 'FOREIGN' } })).id;
  await db.userProjectAccess.createMany({
    data: [
      { userId: ids.actor, projectId: project },
      { userId: ids.shared, projectId: project },
      { userId: ids.outsider, projectId: other },
    ],
  });
}, 60000);
afterAll(closeEmbedded);

describe('project-only resource access', () => {
  it('lists only assigned projects and reads project-owned details', async () => {
    const response = await get('/projects').expect(200);
    expect(response.body.data.items.map((row: { id: string }) => row.id)).toEqual([project]);
    const details = (await get('/projects/' + project).expect(200)).body.data;
    expect(details).toMatchObject({ id: project, name: 'Assigned project', logoId: null });
    expect(details).not.toHaveProperty('companyId');
    expect((await get('/projects/' + project + '/branding').expect(200)).body.data).toMatchObject({
      id: project,
      name: 'Assigned project',
      logoId: null,
    });
  });
  it('keeps self/shared-project user visibility without exposing unrelated staff', async () => {
    const response = await get('/users').expect(200);
    expect(response.body.data.items.map((row: { id: string }) => row.id).sort()).toEqual(
      [ids.actor, ids.shared].sort(),
    );
  });
  it('shows unassigned staff to super admins while preserving project and portal boundaries', async () => {
    const management = await db.role.create({ data: { name: 'Management' } });
    const unassigned = await db.user.create({
      data: {
        name: 'New employee',
        email: 'staff@test.invalid',
        passwordHash: 'unused',
        roles: { create: { roleId: management.id } },
      },
    });
    await db.user.create({
      data: {
        name: 'Portal',
        email: 'portal@test.invalid',
        accountType: 'CUSTOMER',
        passwordHash: 'unused',
      },
    });
    const directory = (await get('/users', 'admin').expect(200)).body.data;
    expect(directory.items.map((u: { id: string }) => u.id).sort()).toEqual(
      [ids.actor, ids.shared, unassigned.id].sort(),
    );
    const filtered = (await get('/users?search=management', 'admin').expect(200)).body.data;
    expect(filtered.pagination.total).toBe(1);
    expect(filtered.items[0]).toMatchObject({
      id: unassigned.id,
      projects: [],
      roles: [{ role: { name: 'Management' } }],
    });
    expect((await get('/users?search=management').expect(200)).body.data.items).toEqual([]);
    await db.userProjectAccess.create({ data: { userId: unassigned.id, projectId: project } });
    expect((await get('/users?search=management').expect(200)).body.data.items[0].id).toBe(
      unassigned.id,
    );
  });
  it('denies unassigned administrators, read-only updates, missing permissions and customers', async () => {
    await get('/projects/' + other).expect(404);
    await patch('/projects/' + other, { name: 'Forbidden edit' }).expect(404);
    await patch('/projects/' + project, { name: 'Forbidden edit' }, 'reader').expect(403);
    await get('/projects/' + project, 'none').expect(403);
    await get('/projects/' + project, 'customer').expect(403);
    expect((await db.project.findUniqueOrThrow({ where: { id: other } })).name).toBe(
      'Foreign project',
    );
  });
  it('creates projects independently with creator access and default accounts', async () => {
    const response = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', 'Bearer editor')
      .send({ name: 'Independent project', location: 'Multan' })
      .expect(201);
    const created = response.body.data;
    expect(created).not.toHaveProperty('companyId');
    expect(
      await db.userProjectAccess.findUnique({
        where: { userId_projectId: { userId: ids.actor, projectId: created.id } },
      }),
    ).toBeTruthy();
    expect(await db.account.count({ where: { projectId: created.id } })).toBeGreaterThan(0);
  });
  it('has no company CRUD routes and rejects retired project filter keys', async () => {
    expect(routeDocs.some((route) => route.path.startsWith('/companies'))).toBe(false);
    await get('/companies').expect(404);
    await get('/projects?companyId=' + randomUUID()).expect(422);
  });
});
describe('project details and rules API', () => {
  it('normalizes and clears project contact values without replacing location or other projects', async () => {
    const phone = '+44 (20) 1234 5678 extension 1';
    const response = await patch('/projects/' + project, {
      name: '  Updated project  ',
      address: ' Office 1 ',
      phone,
      email: ' Office@Example.COM ',
    });
    expect(response.status, response.text).toBe(200);
    const saved = response.body.data;
    expect(saved).toMatchObject({
      name: 'Updated project',
      address: 'Office 1',
      phone,
      email: 'office@example.com',
      location: '',
    });
    const unchanged = await patch('/projects/' + project, {
      description: 'Only description',
    }).expect(200);
    expect(unchanged.body.data.email).toBe('office@example.com');
    const cleared = (
      await patch('/projects/' + project, { address: '', phone: '', email: '' }).expect(200)
    ).body.data;
    expect(cleared).toMatchObject({ address: '', phone: '', email: '' });
    expect((await db.project.findUniqueOrThrow({ where: { id: other } })).name).toBe(
      'Foreign project',
    );
    expect(
      await db.auditLog.count({ where: { action: 'project.updated', entityId: project } }),
    ).toBeGreaterThan(0);
  });
  it.each([
    { name: 'x' },
    { address: 'x'.repeat(501) },
    { phone: 'x'.repeat(31) },
    { email: 'invalid' },
    { companyId: ids.actor },
  ])('rejects invalid details %j', async (body) => {
    await patch('/projects/' + project, body).expect(422);
  });
  it('enforces exact rule boundaries and project membership', async () => {
    for (const downPaymentPercent of ['0', '100'])
      await patch('/projects/' + project + '/settings', {
        downPaymentPercent,
        ndcValidityDays: 365,
      }).expect(200);
    for (const [downPaymentPercent, ndcValidityDays] of [
      ['101', 30],
      ['20', 0],
      ['20', 366],
      ['20', 1.5],
    ])
      await patch('/projects/' + project + '/settings', {
        downPaymentPercent,
        ndcValidityDays,
      }).expect(422);
    await patch('/projects/' + other + '/settings', {
      downPaymentPercent: '20',
      ndcValidityDays: 30,
    }).expect(404);
    await patch(
      '/projects/' + project + '/settings',
      { downPaymentPercent: '20', ndcValidityDays: 30 },
      'reader',
    ).expect(403);
  });
});

describe('project sellers, land allocation and protected deletion', () => {
  const create = (body: object) =>
    request(app)
      .post('/api/v1/projects')
      .set('Authorization', 'Bearer editor')
      .send({ name: 'New development', location: 'Multan', ...body });
  it('creates a default seller atomically, reuses only contact details across assigned projects, and clears defaults', async () => {
    const first = (
      await create({ seller: { name: 'Landowner', phone: '03001234567' } }).expect(201)
    ).body.data;
    const source = await db.vendor.findUniqueOrThrow({ where: { id: first.defaultSellerId } });
    expect(source).toMatchObject({ projectId: first.id, category: 'SELLER', name: 'Landowner' });
    await patch('/projects/' + first.id + '/vendors/' + source.id, {
      name: source.name,
      phone: source.phone,
      category: 'SUPPLIER',
    }).expect(422);
    expect(
      (await get('/project-sellers').expect(200)).body.data.items.some(
        (item: { id: string }) => item.id === source.id,
      ),
    ).toBe(true);
    const second = (await create({ seller: { id: source.id } }).expect(201)).body.data;
    expect(second.defaultSellerId).not.toBe(source.id);
    expect(
      await db.vendor.findUniqueOrThrow({ where: { id: second.defaultSellerId } }),
    ).toMatchObject({ name: source.name, phone: source.phone, projectId: second.id });
    expect(
      (
        await patch('/projects/' + second.id, { seller: { id: second.defaultSellerId } }).expect(
          200,
        )
      ).body.data.defaultSellerId,
    ).toBe(second.defaultSellerId);
    expect(
      (await patch('/projects/' + second.id, { seller: null }).expect(200)).body.data
        .defaultSellerId,
    ).toBeNull();
    await get('/project-sellers', 'reader').expect(403);
    await create({ seller: { name: 'Incomplete' } }).expect(422);
    const foreignSeller = await db.vendor.create({
      data: { projectId: other, name: 'Private seller', phone: '03001234567', category: 'SELLER' },
    });
    const before = await db.project.count();
    await create({ seller: { id: foreignSeller.id } }).expect(404);
    expect(await db.project.count()).toBe(before);
  });

  it('tracks purchased land and non-plot allocations without counting parks as plots', async () => {
    const body = {
      purchasedArea: '100',
      plannedPlotCount: 16,
      plannedPlotArea: '80',
      plotAreaUnit: 'marla',
      nonPlotAreas: [
        { name: 'Park', area: '12.25' },
        { name: 'Roads', area: '7.75' },
      ],
    };
    const created = (await create(body).expect(201)).body.data;
    expect((await get('/projects/' + created.id).expect(200)).body.data.landUse).toMatchObject({
      purchasedArea: '100.00',
      nonPlotArea: '20.00',
      netPlotArea: '80.00',
      unallocatedArea: '0.00',
      areaUnit: 'marla',
    });
    expect(
      (await get('/projects/' + created.id + '/plot-capacity').expect(200)).body.data
        .remainingPlotArea,
    ).toBe('80.00');
    await patch('/projects/' + created.id, { nonPlotAreas: [{ name: 'Park', area: '21' }] }).expect(
      200,
    );
    await patch('/projects/' + created.id, { purchasedArea: null }).expect(422);
    await patch('/projects/' + created.id, { plotAreaUnit: 'kanal' }).expect(422);
    await create({ ...body, nonPlotAreas: [{ name: 'Park', area: '-1' }] }).expect(422);
    const zero = await create({ ...body, nonPlotAreas: [{ name: 'Park', area: '0' }] }).expect(201);
    expect(zero.body.data.landUse.netPlotArea).toBe('100.00');
    await create({ ...body, purchasedArea: '10' }).expect(422);
    expect(
      (await db.project.findUniqueOrThrow({ where: { id: created.id } })).nonPlotAreas,
    ).toEqual([{ name: 'Park', area: '21' }]);
  });

  it('normalizes wastage and allocated plots without changing the original area', async () => {
    const created = (
      await create({
        purchasedArea: '100',
        plannedPlotCount: 20,
        plannedPlotArea: '100',
        plotAreaUnit: 'marla',
        nonPlotAreas: [
          { name: 'Roads', area: '20' },
          { name: 'Parks', area: '10' },
        ],
      }).expect(201)
    ).body.data;
    const path = '/projects/' + created.id;
    expect((await get(path).expect(200)).body.data.landUse).toMatchObject({
      purchasedArea: '100.00',
      nonPlotArea: '30.00',
      wastagePercentage: '30.00',
      netPlotArea: '70.00',
      allocatedArea: '0.00',
      remainingAvailableArea: '70.00',
    });
    const wastage = (area: string, unit?: string) =>
      patch(path, {
        nonPlotAreas: [{ name: 'Roads', area, ...(unit ? { unit } : {}) }],
      });
    expect((await wastage('20').expect(200)).body.data.landUse.netPlotArea).toBe('80.00');
    expect(
      (await patch(path, { nonPlotAreas: [] }).expect(200)).body.data.landUse.netPlotArea,
    ).toBe('100.00');
    expect((await wastage('100').expect(200)).body.data.landUse.netPlotArea).toBe('0.00');
    await wastage('110').expect(422);
    await wastage('-10').expect(422);
    await wastage('1', 'unknown').expect(422);
    await wastage('6750', 'sq ft').expect(422);
    expect((await wastage('1.5', 'kanal').expect(200)).body.data.landUse.netPlotArea).toBe('70.00');
    await patch(path, { marlaSquareFeet: '225' }).expect(200);
    expect((await wastage('6750', 'sq ft').expect(200)).body.data.landUse.netPlotArea).toBe(
      '70.00',
    );
    const addPlot = (number: string, size: string, measurementUnit: string) =>
      request(app)
        .post('/api/v1' + path + '/units')
        .set('Authorization', 'Bearer editor')
        .send({ number, type: 'RESIDENTIAL_PLOT', size, measurementUnit, price: '1000' });
    const plot = await addPlot('Land test A', '2', 'kanal').expect(201);
    await db.unit.update({ where: { id: plot.body.data.id }, data: { status: 'SOLD' } });
    await addPlot('Land test B', '2250', 'sq ft').expect(201);
    const capacity = (await get(path + '/plot-capacity').expect(200)).body.data;
    expect(capacity).toMatchObject({
      usedPlotArea: '50.00',
      remainingPlotArea: '20.00',
      unmatchedPlotCount: 0,
    });
    await addPlot('Over limit', '21', 'marla').expect(422);
    await wastage('51').expect(422);
    await patch(path, { purchasedArea: '79.99' }).expect(422);
    expect((await get(path).expect(200)).body.data.landUse).toMatchObject({
      purchasedArea: '100.00',
      nonPlotArea: '30.00',
      remainingAvailableArea: '20.00',
    });
    const inventory = await report(created.id, { kind: 'inventory-report' });
    const fractional = await addPlot('Precise plot', '4.6775', 'marla').expect(201);
    expect(
      (await db.unit.findUniqueOrThrow({ where: { id: fractional.body.data.id } })).size.toString(),
    ).toBe('4.6775');
    expect((await get(path + '/plot-capacity')).body.data.remainingPlotArea).toBe('15.3225');
    await addPlot('Too precise', '4.67755', 'marla').expect(422);
    expect(inventory.summary).toMatchObject({
      netSaleableArea: '70.00 marla',
      allocatedPlotArea: '50.00 marla',
      remainingAvailableArea: '20.00 marla',
    });
  });

  it('converts land without a plan and flags ambiguous historical areas', async () => {
    const created = (
      await create({
        purchasedArea: '5',
        plotAreaUnit: 'kanal',
        nonPlotAreas: [{ name: 'Parks', area: '30', unit: 'marla' }],
      }).expect(201)
    ).body.data;
    const path = '/projects/' + created.id;
    expect(created.landUse.netPlotArea).toBe('3.50');
    await create({ purchasedArea: '0', plotAreaUnit: 'marla' }).expect(422);
    await create({ purchasedArea: '100' }).expect(422);
    for (const [marlaSquareFeet, area] of [
      ['250', '7500'],
      ['272.25', '8167.50'],
    ]) {
      const result = await create({
        purchasedArea: '100',
        plotAreaUnit: 'marla',
        marlaSquareFeet,
        nonPlotAreas: [{ name: 'Roads', area, unit: 'sq ft' }],
      }).expect(201);
      expect(result.body.data.landUse.netPlotArea).toBe('70.00');
    }
    const legacy = [{ name: 'Old area', area: '4' }];
    await db.project.update({
      where: { id: created.id },
      data: { plotAreaUnit: null, nonPlotAreas: legacy },
    });
    expect((await get(path).expect(200)).body.data.landUse).toMatchObject({
      needsReview: true,
      netPlotArea: null,
    });
    await patch(path, { location: 'A separate metadata edit' }).expect(200);
    expect(
      (await db.project.findUniqueOrThrow({ where: { id: created.id } })).nonPlotAreas,
    ).toEqual(legacy);
  });

  it('requires the signed-in administrator password and explicit property count confirmation, then deletes only that project', async () => {
    const created = (await create({ seller: { name: 'Owner', phone: '03001234567' } }).expect(201))
      .body.data;
    for (const number of ['A1', 'A2'])
      await db.unit.create({
        data: {
          projectId: created.id,
          number,
          type: 'RESIDENTIAL_PLOT',
          size: '5',
          measurementUnit: 'marla',
          price: '100',
          features: [],
        },
      });
    const unit = await db.unit.findFirstOrThrow({ where: { projectId: created.id } });
    const draft = await db.propertyPurchase.create({
      data: {
        projectId: created.id,
        unitId: unit.id,
        vendorId: created.defaultSellerId,
        reference: randomUUID(),
        title: 'Draft acquisition',
        location: 'Multan',
        purchaseDate: new Date(),
        price: '100',
        total: '100',
        fileReference: randomUUID(),
        createdBy: ids.actor,
      },
    });
    const remove = (body: object, token = 'editor') =>
      request(app)
        .delete('/api/v1/projects/' + created.id)
        .set('Authorization', 'Bearer ' + token)
        .send(body);
    const valid = {
      password: 'ProjectAdmin123!',
      confirmDeleteProperties: true,
      expectedPropertyCount: 2,
    };
    await remove(valid, 'reader').expect(403);
    await remove({ ...valid, password: 'wrong' }).expect(401);
    await remove({ ...valid, confirmDeleteProperties: false }).expect(422);
    await remove({ ...valid, expectedPropertyCount: 1 }).expect(409);
    expect(await db.unit.count({ where: { projectId: created.id } })).toBe(2);
    expect((await remove(valid).expect(200)).body.data).toMatchObject({
      deleted: true,
      deletedProperties: 2,
    });
    expect(await db.project.findUnique({ where: { id: created.id } })).toBeNull();
    expect(await db.unit.count({ where: { projectId: created.id } })).toBe(0);
    expect(await db.propertyPurchase.findUnique({ where: { id: draft.id } })).toBeNull();
    expect(await db.project.findUnique({ where: { id: other } })).toBeTruthy();
    expect(await db.user.findUnique({ where: { id: ids.actor } })).toBeTruthy();
    expect(
      await db.auditLog.count({ where: { entityId: created.id, action: 'project.deleted' } }),
    ).toBe(1);
  });
  it('deletes project financial history after password confirmation and preserves staff accounts', async () => {
    const created = (await create({}).expect(201)).body.data;
    await db.employeeLedgerEntry.create({
      data: {
        projectId: created.id,
        userId: ids.actor,
        reference: 'PAYROLL',
        description: 'Historical payroll',
        createdBy: ids.actor,
        debit: '10',
      },
    });
    await request(app)
      .delete('/api/v1/projects/' + created.id)
      .set('Authorization', 'Bearer editor')
      .send({
        password: 'ProjectAdmin123!',
        confirmDeleteProperties: true,
        expectedPropertyCount: 0,
      })
      .expect(200);
    expect(await db.project.findUnique({ where: { id: created.id } })).toBeNull();
    expect(await db.employeeLedgerEntry.count({ where: { projectId: created.id } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: ids.actor } })).toBeTruthy();
  });
  it('deletes posted expenses, vouchers, payments and journals only inside the confirmed project', async () => {
    const created = (await create({}).expect(201)).body.data;
    const makeJournal = async (projectId: string) => {
      const account = await db.account.findFirstOrThrow({ where: { projectId } });
      const period = await db.accountingPeriod.create({
        data: { projectId, startDate: new Date('2026-01-01'), endDate: new Date('2026-12-31') },
      });
      const journal = await db.$transaction(async (tx) =>
        tx.journal.create({
          data: {
            projectId,
            periodId: period.id,
            reference: randomUUID(),
            source: 'DELETE_TEST',
            sourceId: randomUUID(),
            description: 'Deletion fixture',
            postedAt: new Date('2026-12-27'),
            createdBy: ids.actor,
            lines: {
              create: [
                { accountId: account.id, debit: '10', credit: '0' },
                { accountId: account.id, debit: '0', credit: '10' },
              ],
            },
          },
        }),
      );
      return { journal, account };
    };
    // A second project has posted records that must remain immutable throughout.
    const preserved = (await create({}).expect(201)).body.data;
    const foreign = await makeJournal(preserved.id);
    const own = await makeJournal(created.id);
    await expect(db.journal.delete({ where: { id: own.journal.id } })).rejects.toThrow();
    await expect(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('pms.deleting_project', ${created.id}, true)`;
        await tx.journal.delete({ where: { id: foreign.journal.id } });
      }),
    ).rejects.toThrow();
    const customer = await db.customer.create({
      data: {
        projectId: created.id,
        reference: randomUUID(),
        name: 'Deletion customer',
        phone: '03001234567',
        identityEncrypted: 'sealed',
        identityHash: randomUUID(),
        identityLast4: '4567',
      },
    });
    const unit = await db.unit.create({
      data: {
        projectId: created.id,
        number: 'DELETE-1',
        type: 'RESIDENTIAL_PLOT',
        size: '4.6775',
        measurementUnit: 'marla',
        price: '100',
        features: [],
        status: 'SOLD',
      },
    });
    const booking = await db.booking.create({
      data: {
        unitId: unit.id,
        customerId: customer.id,
        reference: randomUUID(),
        status: 'CONFIRMED',
        basePrice: '100',
        charges: '0',
        discount: '0',
        total: '100',
        downPayment: '10',
        createdBy: ids.actor,
      },
    });
    const payment = await db.payment.create({
      data: {
        bookingId: booking.id,
        payerId: customer.id,
        amount: '10',
        method: 'CASH',
        paidAt: new Date(),
        receivingAccountId: own.account.id,
        status: 'CLEARED',
        receivedBy: ids.actor,
      },
    });
    await db.receipt.create({ data: { paymentId: payment.id, reference: randomUUID() } });
    const expense = await db.expense.create({
      data: {
        projectId: created.id,
        unitId: unit.id,
        bookingId: booking.id,
        reference: randomUUID(),
        category: 'OTHER',
        kind: 'OPERATING',
        paidTo: 'Test payee',
        payeeType: 'OTHER',
        payeeKey: 'OTHER:test',
        payableAccountId: own.account.id,
        description: 'Posted expense',
        amount: '10',
        incurredAt: new Date(),
        createdBy: ids.actor,
      },
    });
    const voucher = await db.$transaction(async (tx) => {
      const voucher = await tx.paymentVoucher.create({
        data: {
          projectId: created.id,
          paymentAccountId: own.account.id,
          journalId: own.journal.id,
          reference: randomUUID(),
          payeeKey: 'OTHER:test',
          payeeType: 'OTHER',
          payeeName: 'Test payee',
          paidAt: new Date(),
          method: 'CASH',
          remarks: '',
          preparedBy: '',
          approvedBy: '',
          receivedBy: '',
          company: {},
          amount: '10',
          createdBy: ids.actor,
        },
      });
      await tx.expensePaymentAllocation.create({
        data: { voucherId: voucher.id, expenseId: expense.id, amount: '10', priorPaid: '0' },
      });
      await tx.expense.update({
        where: { id: expense.id },
        data: { paidAmount: '10', paymentStatus: 'PAID' },
      });
      return voucher;
    });
    await expect(db.expense.delete({ where: { id: expense.id } })).rejects.toThrow();
    await expect(db.payment.delete({ where: { id: payment.id } })).rejects.toThrow();
    const key = `projects/${created.id}/documents/${randomUUID()}.pdf`;
    await db.document.create({
      data: {
        projectId: created.id,
        customerId: customer.id,
        bookingId: booking.id,
        uploadedBy: ids.actor,
        key,
        name: 'Test.pdf',
        mime: 'application/pdf',
        size: 1,
        sha256: 'test',
      },
    });
    const job = await db.backgroundJob.create({
      data: { projectId: created.id, createdBy: ids.actor, kind: 'REPORT', payload: {} },
    });
    const pending = await db.outbox.create({
      data: { kind: 'export', payload: { jobId: job.id } },
    });
    const image = await db.imageAsset.create({
      data: {
        projectId: created.id,
        purpose: 'PROPERTY',
        uploadedBy: ids.actor,
        key: `images/${randomUUID()}.png`,
        name: 'shared.png',
        mime: 'image/png',
        size: 1,
      },
    });
    await db.project.update({ where: { id: preserved.id }, data: { photoIds: [image.id] } });
    const unshared = await db.imageAsset.create({
      data: {
        projectId: created.id,
        purpose: 'PROPERTY',
        uploadedBy: ids.actor,
        key: `images/${randomUUID()}.png`,
        name: 'owned.png',
        mime: 'image/png',
        size: 1,
      },
    });
    await request(app)
      .delete('/api/v1/projects/' + created.id)
      .set('Authorization', 'Bearer editor')
      .send({
        password: 'ProjectAdmin123!',
        confirmDeleteProperties: true,
        expectedPropertyCount: 1,
      })
      .expect(200);
    expect(await db.project.findUnique({ where: { id: created.id } })).toBeNull();
    expect(await db.expense.count({ where: { projectId: created.id } })).toBe(0);
    expect(await db.paymentVoucher.count({ where: { projectId: created.id } })).toBe(0);
    expect(await db.journal.count({ where: { projectId: created.id } })).toBe(0);
    expect(await db.payment.findUnique({ where: { id: payment.id } })).toBeNull();
    expect(await db.expensePaymentAllocation.count({ where: { voucherId: voucher.id } })).toBe(0);
    expect(await db.outbox.findUnique({ where: { id: pending.id } })).toBeNull();
    expect(await db.imageAsset.findUnique({ where: { id: image.id } })).toBeTruthy();
    expect(await db.imageAsset.findUnique({ where: { id: unshared.id } })).toBeNull();
    const cleanup = await db.outbox.findMany({
      where: {
        kind: 'project-storage-delete',
        payload: { path: ['projectId'], equals: created.id },
      },
    });
    const queuedKeys = cleanup.flatMap((event) => (event.payload as { keys: string[] }).keys);
    expect(queuedKeys).toContain(key);
    expect(queuedKeys).toContain(unshared.key);
    expect(queuedKeys).not.toContain(image.key);
    expect(await db.journal.findUnique({ where: { id: foreign.journal.id } })).toBeTruthy();
    await expect(db.journal.delete({ where: { id: foreign.journal.id } })).rejects.toThrow();
  });
});
