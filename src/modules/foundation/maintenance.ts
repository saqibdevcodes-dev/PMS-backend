import type { Express } from 'express';
import { z } from 'zod';
import { transaction, lock, type Tx } from '../../database/client.js';
import { found, requireState } from '../../common/errors.js';
import { endpoint, id } from '../../common/http.js';
import { audit } from '../../common/operations.js';

const root = '/projects/:projectId';
const periodBody = z
  .object({ startDate: z.iso.date(), endDate: z.iso.date() })
  .strict()
  .refine((d) => d.startDate <= d.endDate);
async function openPeriod(tx: Tx, projectId: string, periodId: string) {
  await lock(tx, 'Project', projectId);
  await lock(tx, 'AccountingPeriod', periodId);
  const period = found(
    await tx.accountingPeriod.findFirst({
      where: { projectId, id: periodId },
      include: { _count: true },
    }),
  );
  requireState(
    !period.locked && !period._count.journals,
    'PERIOD_IN_USE',
    'Only unused, open periods can be changed.',
  );
}

export function maintenanceRoutes(app: Express) {
  endpoint(
    app,
    'patch',
    root + '/accounting-periods/:id',
    { permission: 'finance.post', summary: 'Edit an unused accounting period', body: periodBody },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const projectId = ctx.projectId;
        await openPeriod(tx, projectId, id(req));
        const data = { startDate: new Date(b.startDate), endDate: new Date(b.endDate) };
        requireState(
          !(await tx.accountingPeriod.count({
            where: {
              projectId,
              id: { not: id(req) },
              startDate: { lte: data.endDate },
              endDate: { gte: data.startDate },
            },
          })),
          'PERIOD_OVERLAP',
          'Accounting periods must not overlap.',
        );
        const period = await tx.accountingPeriod.update({ where: { id: id(req) }, data });
        await audit(tx, ctx, 'period.updated', period.id);
        return period;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/bank-accounts/:id',
    {
      permission: 'finance.post',
      summary: 'Edit bank account details',
      body: z
        .object({ name: z.string().trim().min(2).max(200), iban: z.string().trim().min(8).max(40) })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const bank = found(
          await tx.bankAccount.findFirst({
            where: { projectId: ctx.projectId, id: id(req) },
            include: { _count: true },
          }),
        );
        requireState(
          !bank._count.reconciliations || b.iban === bank.iban,
          'BANK_IN_USE',
          'A reconciled bank account must keep its original IBAN.',
        );
        const saved = await tx.bankAccount.update({ where: { id: bank.id }, data: b });
        await audit(tx, ctx, 'bank.updated', bank.id);
        return saved;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/payment-plans/:id',
    {
      permission: 'plans.manage',
      summary: 'Rename payment plan',
      body: z.object({ name: z.string().trim().min(2).max(200) }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const plan = found(
          await tx.paymentPlan.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        const saved = await tx.paymentPlan.update({ where: { id: plan.id }, data: b });
        await audit(tx, ctx, 'plan.updated', plan.id);
        return saved;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/document-templates/:id',
    {
      permission: 'documents.manage',
      summary: 'Edit template as a new version',
      body: z
        .object({
          name: z.string().trim().min(2).max(100),
          body: z.string().trim().min(10).max(20000),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const projectId = ctx.projectId;
        found(await tx.documentTemplate.findFirst({ where: { id: id(req), projectId } }));
        const latest = await tx.documentTemplate.findFirst({
          where: { projectId, name: b.name },
          orderBy: { version: 'desc' },
        });
        const saved = await tx.documentTemplate.create({
          data: { ...b, projectId, version: (latest?.version ?? 0) + 1 },
        });
        await audit(tx, ctx, 'template.revised', saved.id, { previous: id(req) });
        return saved;
      }),
  );
  const permissions = {
    'bank-accounts': 'finance.post',
    accounts: 'finance.post',
    'accounting-periods': 'finance.post',
    'document-templates': 'documents.manage',
    'payment-plans': 'plans.manage',
    customers: 'users.manage',
  } as const;
  for (const key of Object.keys(permissions) as (keyof typeof permissions)[]) {
    endpoint(
      app,
      'delete',
      root + '/' + key + '/:id',
      { permission: permissions[key], summary: 'Delete an unused record from ' + key },
      async (ctx, _b, _q, req) =>
        transaction(async (tx) => {
          const projectId = ctx.projectId;
          const where = { id: id(req), projectId };
          const unused = (ok: boolean) =>
            requireState(
              ok,
              'RECORD_LINKED',
              'This record is linked to existing activity. Keep it for reference.',
            );
          switch (key) {
            case 'accounts': {
              const account = found(
                await tx.account.findFirst({ where, include: { _count: true } }),
              );
              const settings = await tx.projectSetting.findMany({ where: { projectId } });
              unused(
                !account.code.startsWith('SYS-') &&
                  Object.values(account._count).every((n) => !n) &&
                  !settings.some((s) => JSON.stringify(s.value).includes(account.id)),
              );
              await tx.account.delete({ where });
              break;
            }
            case 'bank-accounts': {
              const bank = found(
                await tx.bankAccount.findFirst({
                  where,
                  include: { _count: true, account: { include: { _count: true } } },
                }),
              );
              unused(!bank._count.reconciliations && !bank.account._count.lines);
              await tx.bankAccount.delete({ where });
              break;
            }
            case 'accounting-periods':
              await openPeriod(tx, projectId, where.id);
              await tx.accountingPeriod.delete({ where });
              break;
            case 'document-templates':
              found(await tx.documentTemplate.findFirst({ where }));
              unused(
                !(await tx.backgroundJob.count({
                  where: { projectId, payload: { path: ['templateId'], equals: where.id } },
                })),
              );
              await tx.documentTemplate.delete({ where });
              break;
            case 'payment-plans':
              found(await tx.paymentPlan.findFirst({ where }));
              unused(!(await tx.booking.count({ where: { planVersion: { planId: where.id } } })));
              await tx.paymentPlanVersion.deleteMany({ where: { planId: where.id } });
              await tx.paymentPlan.delete({ where });
              break;
            case 'customers': {
              requireState(
                ctx.actor.permissions.has('customers.update'),
                'FORBIDDEN',
                'Customer edit access is required.',
                403,
              );
              const customer = found(
                await tx.customer.findFirst({ where, include: { _count: true } }),
              );
              unused(
                !customer.portalUserId &&
                  Object.values(customer._count).every((n) => !n) &&
                  !(await tx.expense.count({ where: { projectId, payeeId: where.id } })),
              );
              await tx.customer.delete({ where });
              break;
            }
          }
          await audit(tx, ctx, key + '.deleted', where.id);
          return { revoked: true };
        }),
    );
  }
}
