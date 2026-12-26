import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const forward = '202612050001_projects_only';
let database: PGlite;
afterEach(async () => {
  await database?.close();
});

async function legacy() {
  database = new PGlite({ extensions: { pg_trgm } });
  for (const folder of (await readdir('prisma/migrations'))
    .filter((name) => /^\d/.test(name) && name !== forward)
    .sort())
    await database.exec(await readFile(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
}
async function insert(table: string, values: Record<string, unknown>) {
  const keys = Object.keys(values);
  await database.query(
    `INSERT INTO "${table}" (${keys.map((key) => '"' + key + '"').join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')})`,
    Object.values(values),
  );
}
async function migrate() {
  await database.exec(await readFile(`prisma/migrations/${forward}/migration.sql`, 'utf8'));
}
async function snapshot(table: string) {
  return (
    await database.query<{ value: Record<string, unknown> }>(
      `SELECT to_jsonb(t) AS value FROM "${table}" t ORDER BY to_jsonb(t)::text`,
    )
  ).rows;
}
describe('projects-only forward migration', () => {
  it('preserves contacts, authoritative artwork, business rows and exact project access', async () => {
    await legacy();
    const actor = randomUUID(),
      companyOnly = randomUUID(),
      company = randomUUID();
    for (const [id, email] of [
      [actor, 'assigned@test.invalid'],
      [companyOnly, 'unassigned@test.invalid'],
    ])
      await insert('User', {
        id,
        email,
        name: 'Fixture',
        passwordHash: 'unused',
        updatedAt: new Date(),
      });
    const own = randomUUID(),
      inherited = randomUUID();
    for (const [id, purpose] of [
      [own, 'PROJECT_LOGO'],
      [inherited, 'COMPANY_LOGO'],
    ])
      await insert('ImageAsset', {
        id,
        uploadedBy: actor,
        purpose,
        key: id + '.png',
        name: 'logo.png',
        mime: 'image/png',
        size: 10,
      });
    await insert('Company', {
      id: company,
      code: 'OLD',
      name: 'Retired',
      address: 'Office 8',
      phone: '+44 20 1234 5678',
      email: 'office@test.invalid',
      logoId: inherited,
    });
    const projects = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of projects.entries())
      await insert('Project', {
        id,
        code: 'PROJECT-' + index,
        name: 'Project ' + index,
        location: 'Existing location',
        updatedAt: new Date(),
        companyId: index === 2 ? null : company,
        logoId: index === 0 ? own : null,
      });
    await insert('UserProjectAccess', { userId: actor, projectId: projects[0] });
    await insert('CompanyMember', { companyId: company, userId: companyOnly, role: 'ADMIN' });
    const customer = randomUUID(),
      unit = randomUUID(),
      booking = randomUUID(),
      account = randomUUID(),
      period = randomUUID(),
      journal = randomUUID();
    await insert('Customer', {
      id: customer,
      projectId: projects[0],
      reference: 'C-MIG',
      name: 'Fixture customer',
      phone: '03001234567',
      identityEncrypted: 'synthetic',
      identityHash: 'synthetic',
      identityLast4: '1234',
      updatedAt: new Date(),
    });
    await insert('Unit', {
      id: unit,
      projectId: projects[0],
      number: 'A1',
      type: 'APARTMENT',
      size: 10,
      measurementUnit: 'sq ft',
      price: 1000,
      features: [],
      updatedAt: new Date(),
    });
    await insert('Booking', {
      id: booking,
      reference: 'B-MIG',
      unitId: unit,
      customerId: customer,
      basePrice: 1000,
      charges: 0,
      discount: 0,
      total: 1000,
      downPayment: 1000,
      paymentType: 'FULL_PAYMENT',
      createdBy: actor,
      updatedAt: new Date(),
    });
    await insert('Account', {
      id: account,
      projectId: projects[0],
      code: 'BANK',
      name: 'Bank',
      type: 'ASSET',
      category: 'ASSET',
    });
    await insert('Payment', {
      id: randomUUID(),
      payerId: customer,
      bookingId: booking,
      amount: 100,
      method: 'CASH',
      paidAt: new Date(),
      receivingAccountId: account,
      receivedBy: actor,
    });
    await insert('AccountingPeriod', {
      id: period,
      projectId: projects[0],
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    await database.exec('BEGIN');
    await insert('Journal', {
      id: journal,
      projectId: projects[0],
      periodId: period,
      reference: 'J-MIG',
      source: 'FIXTURE',
      sourceId: booking,
      description: 'Unchanged journal',
      postedAt: '2026-06-01',
      createdBy: actor,
    });
    for (const debit of [true, false])
      await insert('JournalLine', {
        id: randomUUID(),
        journalId: journal,
        accountId: account,
        debit: debit ? 100 : 0,
        credit: debit ? 0 : 100,
      });
    await database.exec('COMMIT');
    await insert('AuditLog', {
      id: randomUUID(),
      actorId: actor,
      projectId: projects[0],
      action: 'company.created',
      entityId: company,
      requestId: 'migration-fixture',
      data: JSON.stringify({ companyId: company }),
    });
    const preserved = [
      'User',
      'UserProjectAccess',
      'Unit',
      'Customer',
      'Booking',
      'Payment',
      'Account',
      'AccountingPeriod',
      'Journal',
      'JournalLine',
      'AuditLog',
    ];
    const before = await Promise.all(preserved.map(snapshot));
    const images = await snapshot('ImageAsset');
    await migrate();
    expect(await Promise.all(preserved.map(snapshot))).toEqual(before);
    const rows = (
      await database.query<{
        id: string;
        logoId: string | null;
        address: string;
        phone: string;
        email: string;
        location: string;
      }>('SELECT * FROM "Project"')
    ).rows;
    for (const [index, id] of projects.entries()) {
      expect(rows.find((row) => row.id === id)).toMatchObject({
        logoId: index === 0 ? own : index === 2 ? null : inherited,
        address: index === 2 ? '' : 'Office 8',
        phone: index === 2 ? '' : '+44 20 1234 5678',
        email: index === 2 ? '' : 'office@test.invalid',
        location: 'Existing location',
      });
    }
    expect(await snapshot('ImageAsset')).toEqual(
      images.map(({ value }) => ({ value: { ...(value as object), purpose: 'PROJECT_LOGO' } })),
    );
    expect(
      (
        await database.query(
          "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('Company','CompanyMember')",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await database.query("SELECT typname FROM pg_type WHERE typname='CompanyMemberRole'")).rows,
    ).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='Project' AND column_name='companyId'",
        )
      ).rows,
    ).toEqual([]);
    await insert('Project', {
      id: randomUUID(),
      code: 'NEW',
      name: 'New project',
      updatedAt: new Date(),
    });
    expect(
      (await database.query('SELECT "address", "phone", "email" FROM "Project" WHERE code=\'NEW\''))
        .rows[0],
    ).toEqual({ address: '', phone: '', email: '' });
  }, 60000);

  it('refuses orphan contacts atomically rather than losing values', async () => {
    await legacy();
    await insert('Company', {
      id: randomUUID(),
      code: 'ORPHAN',
      name: 'Orphan contact',
      phone: '03001234567',
    });
    await expect(migrate()).rejects.toThrow('no project destination');
    await database.exec('ROLLBACK');
    expect((await database.query('SELECT phone FROM "Company"')).rows).toEqual([
      { phone: '03001234567' },
    ]);
    expect(
      (
        await database.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='Project' AND column_name='phone'",
        )
      ).rows,
    ).toEqual([]);
  }, 60000);

  it('removes empty unused company records without creating projects or memberships', async () => {
    await legacy();
    await insert('Company', { id: randomUUID(), code: 'EMPTY', name: 'Empty retired record' });
    await migrate();
    expect(await snapshot('Project')).toEqual([]);
    expect(await snapshot('UserProjectAccess')).toEqual([]);
  }, 60000);
});
