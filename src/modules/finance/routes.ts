import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccountType } from '@prisma/client';
import { db, transaction, lock } from '../../database/client.js';
import {
  endpoint,
  uuid,
  id,
  pageQuery,
  paginationQuery,
  paged,
  pagination,
} from '../../common/http.js';
import { money } from '../../common/money.js';
import { found, requireState } from '../../common/errors.js';
import { audit } from '../../common/operations.js';
import { postJournal, reverseJournal } from './service.js';
import { purchaseRoutes } from './purchases.js';
import { accountingCompletionRoutes } from './accounting.js';
const accountCategory = z.enum([
  'SALES',
  'PURCHASE',
  'EXPENSE',
  'INDIRECT_EXPENSE',
  'CAPITAL',
  'SUPPLIER',
  'CUSTOMER',
  'ASSET',
  'LIABILITY',
  'OTHER',
]);
const accountBody = z
  .object({
    code: z.string().trim().min(1).max(20),
    name: z.string().trim().min(2).max(200),
    type: z.enum(AccountType),
    category: accountCategory.default('OTHER'),
    parentId: uuid.nullable().optional(),
    active: z.boolean().default(true),
  })
  .strict();
const categoryTypes: Record<z.infer<typeof accountCategory>, AccountType[]> = {
  SALES: ['REVENUE'],
  PURCHASE: ['ASSET', 'EXPENSE'],
  EXPENSE: ['EXPENSE'],
  INDIRECT_EXPENSE: ['EXPENSE'],
  CAPITAL: ['EQUITY'],
  SUPPLIER: ['LIABILITY'],
  CUSTOMER: ['ASSET', 'LIABILITY'],
  ASSET: ['ASSET'],
  LIABILITY: ['LIABILITY'],
  OTHER: ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'],
};
function requireCategoryType(category: z.infer<typeof accountCategory>, type: AccountType) {
  requireState(
    categoryTypes[category].includes(type),
    'ACCOUNT_CATEGORY_TYPE_MISMATCH',
    `${category.replaceAll('_', ' ')} is not valid for a ${type} account.`,
    422,
  );
}
const vendorBody = z
  .object({
    name: z.string().trim().min(2).max(200),
    phone: z.string().trim().min(6).max(30),
    category: z.enum(['SELLER', 'SUPPLIER', 'CONTRACTOR', 'MULTI_ROLE']).default('SUPPLIER'),
    email: z.email().max(254).nullable().optional(),
    address: z.string().trim().max(1000).default(''),
  })
  .strict();
const root = '/projects/:projectId';
const journalBody = z
  .object({
    description: z.string().min(3).max(1000),
    postedAt: z.iso.datetime(),
    lines: z
      .array(
        z
          .object({ accountId: uuid, debit: money, credit: money, vendorId: uuid.optional() })
          .strict(),
      )
      .min(2)
      .max(100),
  })
  .strict();
export function financeRoutes(app: Express) {
  purchaseRoutes(app);
  accountingCompletionRoutes(app);
  endpoint(
    app,
    'get',
    root + '/accounts',
    {
      permission: 'finance.read',
      summary: 'List chart of accounts',
      query: z
        .object({ type: z.enum(AccountType).optional(), category: accountCategory.optional() })
        .strict(),
    },
    async (ctx, _body, query) =>
      db.account.findMany({
        where: { projectId: ctx.projectId, type: query.type, category: query.category },
        include: { parent: { select: { id: true, code: true, name: true } } },
        orderBy: { code: 'asc' },
      }),
  );
  endpoint(
    app,
    'post',
    root + '/accounts',
    {
      permission: 'finance.post',
      summary: 'Add chart of account entry',
      body: accountBody,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        requireCategoryType(b.category, b.type);
        if (b.parentId)
          found(
            await tx.account.findFirst({
              where: { id: b.parentId, projectId: ctx.projectId, type: b.type },
            }),
            'The parent account must belong to this project and use the same account type.',
          );
        requireState(
          !(await tx.account.findFirst({
            where: {
              projectId: ctx.projectId,
              name: { equals: b.name, mode: 'insensitive' },
            },
          })),
          'DUPLICATE_ACCOUNT',
          'An account with this name already exists.',
          409,
        );
        const account = await tx.account.create({ data: { ...b, projectId: ctx.projectId } });
        await audit(tx, ctx, 'account.created', account.id);
        return account;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/accounts/:id',
    {
      permission: 'finance.post',
      summary: 'Update chart of account classification, hierarchy or active state',
      body: accountBody,
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const current = found(
          await tx.account.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        requireCategoryType(b.category, b.type);
        requireState(
          b.parentId !== current.id,
          'ACCOUNT_SELF_PARENT',
          'An account cannot parent itself.',
        );
        if (b.parentId)
          found(
            await tx.account.findFirst({
              where: { id: b.parentId, projectId: ctx.projectId, type: b.type },
            }),
            'The parent account must belong to this project and use the same account type.',
          );
        let ancestorId = b.parentId ?? null;
        while (ancestorId) {
          requireState(
            ancestorId !== current.id,
            'ACCOUNT_HIERARCHY_CYCLE',
            'This parent would create a cycle in the account hierarchy.',
            422,
          );
          ancestorId =
            (
              await tx.account.findFirst({
                where: { id: ancestorId, projectId: ctx.projectId },
                select: { parentId: true },
              })
            )?.parentId ?? null;
        }
        requireState(
          !(await tx.account.findFirst({
            where: {
              projectId: ctx.projectId,
              id: { not: current.id },
              name: { equals: b.name, mode: 'insensitive' },
            },
          })),
          'DUPLICATE_ACCOUNT',
          'An account with this name already exists.',
          409,
        );
        requireState(
          current.type === b.type ||
            !(await tx.journalLine.count({ where: { accountId: current.id } })),
          'ACCOUNT_TYPE_IN_USE',
          'An account with posted ledger activity cannot change type.',
          422,
        );
        const account = await tx.account.update({ where: { id: current.id }, data: b });
        await audit(tx, ctx, 'account.updated', account.id);
        return account;
      }),
  );
  endpoint(
    app,
    'get',
    root + '/accounting-periods',
    { permission: 'finance.read', summary: 'List accounting periods and locks' },
    async (ctx) =>
      db.accountingPeriod.findMany({
        where: { projectId: ctx.projectId },
        orderBy: { startDate: 'asc' },
      }),
  );
  endpoint(
    app,
    'post',
    root + '/accounting-periods',
    {
      permission: 'finance.post',
      summary: 'Create a non-overlapping accounting period',
      body: z
        .object({ startDate: z.iso.date(), endDate: z.iso.date() })
        .strict()
        .refine((b) => b.startDate <= b.endDate),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        requireState(
          !(await tx.accountingPeriod.findFirst({
            where: {
              projectId: ctx.projectId,
              startDate: { lte: new Date(b.endDate) },
              endDate: { gte: new Date(b.startDate) },
            },
          })),
          'PERIOD_OVERLAP',
          'Accounting periods must not overlap.',
        );
        return tx.accountingPeriod.create({
          data: {
            projectId: ctx.projectId,
            startDate: new Date(b.startDate),
            endDate: new Date(b.endDate),
          },
        });
      }),
  );
  endpoint(
    app,
    'post',
    root + '/accounting-periods/:id/lock',
    { permission: 'finance.post', summary: 'Permanently close an accounting period' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'AccountingPeriod', id(req));
        found(
          await tx.accountingPeriod.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        const result = await tx.accountingPeriod.update({
          where: { id: id(req) },
          data: { locked: true },
        });
        await audit(tx, ctx, 'period.locked', id(req));
        return result;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/journals',
    {
      permission: 'finance.post',
      summary: 'Post manual journal; immutable after posting',
      body: journalBody,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        return postJournal(tx, ctx, {
          source: 'MANUAL',
          sourceId: randomUUID(),
          description: b.description,
          postedAt: new Date(b.postedAt),
          lines: b.lines,
        });
      }),
  );
  endpoint(
    app,
    'get',
    root + '/journals',
    { permission: 'finance.read', summary: 'List immutable journals and lines', query: pageQuery },
    async (ctx, _b, q) => {
      const where = { projectId: ctx.projectId };
      const [items, total] = await Promise.all([
        db.journal.findMany({
          where,
          ...pagination(q),
          include: { lines: true },
          orderBy: { postedAt: q.sort },
        }),
        db.journal.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'get',
    root + '/journals/:id',
    { permission: 'finance.read', summary: 'Get a project journal voucher with ledger details' },
    async (ctx, _b, _q, req) => {
      const journal = found(
        await db.journal.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: {
            project: {
              select: {
                id: true,
                name: true,
                currency: true,
                logoId: true,
              },
            },
            lines: {
              include: {
                account: { select: { code: true, name: true } },
                vendor: { select: { name: true } },
              },
              orderBy: { id: 'asc' },
            },
            reversal: { select: { reference: true } },
            reversalOf: { select: { reference: true } },
          },
        }),
      );
      return {
        ...journal,
        project: {
          id: journal.project.id,
          name: journal.project.name,
          currency: journal.project.currency,
          logoId: journal.project.logoId,
        },
      };
    },
  );
  endpoint(
    app,
    'post',
    root + '/journals/:id/reverse',
    {
      permission: 'finance.reverse',
      summary: 'Reverse a manual journal in the current open period',
      body: z.object({ reason: z.string().min(3).max(1000) }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const journal = found(
          await tx.journal.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        requireState(
          journal.source === 'MANUAL',
          'DOMAIN_REVERSAL_REQUIRED',
          'Operational journals must be reversed through their business workflow.',
        );
        return reverseJournal(tx, ctx, journal.id, b.reason);
      }),
  );
  endpoint(
    app,
    'post',
    root + '/bank-accounts',
    {
      permission: 'finance.post',
      summary: 'Register bank account against an asset ledger',
      body: z
        .object({
          accountId: uuid,
          name: z.string().min(2).max(200),
          iban: z.string().min(8).max(40),
        })
        .strict(),
    },
    async (ctx, b) => {
      found(
        await db.account.findFirst({
          where: { id: b.accountId, projectId: ctx.projectId, type: 'ASSET' },
        }),
      );
      return db.bankAccount.create({ data: { ...b, projectId: ctx.projectId } });
    },
  );
  endpoint(
    app,
    'get',
    root + '/bank-accounts',
    { permission: 'finance.read', summary: 'List registered bank accounts' },
    async (ctx) => db.bankAccount.findMany({ where: { projectId: ctx.projectId } }),
  );
  endpoint(
    app,
    'post',
    root + '/bank-accounts/:id/reconcile',
    {
      permission: 'finance.post',
      summary: 'Match a posted bank ledger line to a statement',
      body: z
        .object({
          journalLineId: uuid,
          statementReference: z.string().min(1).max(200),
          statementDate: z.iso.date(),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const bank = found(
          await tx.bankAccount.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        found(
          await tx.journalLine.findFirst({
            where: {
              id: b.journalLineId,
              accountId: bank.accountId,
              journal: { projectId: ctx.projectId },
            },
          }),
        );
        return tx.bankReconciliation.create({
          data: {
            ...b,
            statementDate: new Date(b.statementDate),
            bankAccountId: bank.id,
            reconciledBy: ctx.actor.id,
          },
        });
      }),
  );
  endpoint(
    app,
    'post',
    root + '/vendors',
    {
      permission: 'finance.post',
      summary: 'Register project vendor',
      body: vendorBody,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const vendor = await tx.vendor.create({ data: { ...b, projectId: ctx.projectId } });
        await audit(tx, ctx, 'vendor.created', vendor.id);
        return vendor;
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/vendors/:id',
    {
      permission: 'finance.post',
      summary: 'Update seller or supplier contact details',
      body: vendorBody,
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        found(await tx.vendor.findFirst({ where: { id: id(req), projectId: ctx.projectId } }));
        requireState(
          ['SELLER', 'MULTI_ROLE'].includes(b.category) ||
            (!(await tx.propertyPurchase.count({
              where: { vendorId: id(req), status: { not: 'VOIDED' } },
            })) &&
              !(await tx.project.count({
                where: { id: ctx.projectId, defaultSellerId: id(req) },
              }))),
          'SELLER_IN_USE',
          'This contact is a project seller (purchase) or has property purchases. Keep Seller (purchase) or Multi-role selected.',
          422,
        );
        const vendor = await tx.vendor.update({ where: { id: id(req) }, data: b });
        await audit(tx, ctx, 'vendor.updated', vendor.id);
        return vendor;
      }),
  );
  endpoint(
    app,
    'delete',
    root + '/vendors/:id',
    { permission: 'finance.post', summary: 'Delete an unused supplier or seller' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'Vendor', id(req));
        const vendor = found(
          await tx.vendor.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
            include: { _count: true },
          }),
        );
        requireState(
          Object.values(vendor._count).every((n) => n === 0),
          'CONTACT_IN_USE',
          'This contact is linked to a project or transaction and cannot be deleted.',
        );
        await tx.vendor.delete({ where: { id: vendor.id } });
        await audit(tx, ctx, 'vendor.deleted', vendor.id);
        return { revoked: true };
      }),
  );
  endpoint(
    app,
    'get',
    root + '/vendors/:id',
    { permission: 'finance.read', summary: 'Get seller or supplier details' },
    async (ctx, _b, _q, req) =>
      found(await db.vendor.findFirst({ where: { id: id(req), projectId: ctx.projectId } })),
  );
  endpoint(
    app,
    'get',
    root + '/vendors',
    {
      permission: 'finance.read',
      summary: 'List project vendors',
      query: paginationQuery.extend({
        search: z.string().max(200).optional(),
        role: z.enum(['SELLER', 'SUPPLIER', 'CONTRACTOR', 'MULTI_ROLE', 'VENDOR']).optional(),
      }),
    },
    async (ctx, _b, q) => {
      const where = {
        projectId: ctx.projectId,
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
        ...(q.role
          ? q.role === 'VENDOR'
            ? { category: { in: ['SELLER', 'MULTI_ROLE', 'CONTRACTOR'] } }
            : q.role === 'MULTI_ROLE'
              ? { category: 'MULTI_ROLE' }
              : { category: { in: [q.role, 'MULTI_ROLE'] } }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.vendor.findMany({
          where,
          ...pagination(q),
          orderBy: [{ name: q.sort }, { id: q.sort }],
        }),
        db.vendor.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'get',
    root + '/audit',
    { permission: 'audit.read', summary: 'Read append-only project audit trail', query: pageQuery },
    async (ctx, _b, q) => {
      const where = { projectId: ctx.projectId };
      const [items, total] = await Promise.all([
        db.auditLog.findMany({ where, ...pagination(q), orderBy: { createdAt: q.sort } }),
        db.auditLog.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
}
