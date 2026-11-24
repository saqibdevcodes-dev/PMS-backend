import type { Express } from 'express';
import { z } from 'zod';
import { CompanyMemberRole, Prisma, UnitStatus } from '@prisma/client';
import { DateTime } from 'luxon';
import { db, transaction, lock } from '../../database/client.js';
import { endpoint, pageQuery, pagination, paged, uuid, password, id } from '../../common/http.js';
import { positiveMoney, money, decimal } from '../../common/money.js';
import { AppError, found, requireState } from '../../common/errors.js';
import { audit, reference } from '../../common/operations.js';
import { permissions } from '../../common/permissions.js';
import { identityHash, encrypt, decrypt } from '../../common/security.js';
import { passwordHash, verifyUserPassword } from '../auth/service.js';
import { deleteBookingInTransaction } from '../sales/service.js';
import {
  requireCompanyLogo,
  requireImage,
  requireGalleryImages,
  requireUnitImages,
} from '../images/service.js';
import { defaultAccounts } from '../finance/service.js';
import { scopedUnit, unitState } from '../inventory/service.js';
import { unitBody, unitFields } from '../inventory/schema.js';
import { isPlot, plotCapacity, requirePlotCapacity } from '../inventory/capacity.js';
import { emailUser, welcomeUser, webLink } from '../../common/notifications.js';
import { setCustomerProfilePhoto } from '../portal/profile-photo.js';
import { generateCustomerPassword, queueCredentials } from '../portal/credentials.js';
import {
  customerDirectoryPage,
  customerGroups,
  withCustomerPortfolio,
  withUnitPortfolio,
} from './portfolio.js';

const projectBody = z
  .object({
    name: z.string().min(2).max(200),
    location: z.string().trim().min(2).max(300),
    description: z.string().max(4000).default(''),
    features: z.array(z.string().min(1).max(100)).max(30).default([]),
    featureImages: z
      .array(z.object({ feature: z.string().min(1).max(100), imageId: uuid }).strict())
      .max(30)
      .default([]),
    photoId: uuid.optional(),
    photoIds: z.array(uuid).max(5).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default('PKR'),
    timezone: z
      .string()
      .refine((v) => DateTime.now().setZone(v).isValid)
      .default('Asia/Karachi'),
    plannedPlotCount: z.number().int().min(1).max(1000000).optional(),
    plannedPlotArea: positiveMoney.optional(),
    plotAreaUnit: z
      .enum(['marla', 'kanal', 'sq ft', 'sq yd', 'sq m', 'acre', 'hectare'])
      .optional(),
    ndcValidityDays: z.number().int().min(1).max(365).default(30),
  })
  .strict();
const companyBody = z
  .object({
    name: z.string().trim().min(2).max(200),
    logoId: uuid.nullable().optional(),
    address: z.string().trim().max(500).default(''),
    phone: z.string().trim().max(30).default(''),
    email: z
      .preprocess(
        (value) => (value === '' ? '' : value),
        z.union([z.literal(''), z.email().toLowerCase()]),
      )
      .default(''),
  })
  .strict();
const phoneNumber = z
  .string()
  .trim()
  .min(6)
  .max(30)
  .refine((value) => value.replace(/\D/g, '').length >= 10, 'Enter a valid phone number.');
export const customerBody = z
  .object({
    name: z.string().min(2).max(200),
    fatherName: z.preprocess(
      (v) => (v === '' ? null : v),
      z.string().max(200).nullable().optional(),
    ),
    phone: phoneNumber,
    secondaryPhone: z.preprocess((v) => (v === '' ? null : v), phoneNumber.nullable().optional()),
    email: z.preprocess(
      (v) => (v === '' ? null : v),
      z.string().trim().email().toLowerCase().nullable().optional(),
    ),
    address: z.preprocess((v) => (v === '' ? null : v), z.string().max(1000).nullable().optional()),
    photoId: z.preprocess((v) => (v === '' ? null : v), uuid.nullable().optional()),
    identity: z
      .string()
      .min(5)
      .max(40)
      .regex(/^[a-zA-Z0-9 -]+$/),
    identityType: z.enum(['CNIC', 'PASSPORT']).default('CNIC'),
    communicationConsent: z.boolean().default(false),
    portalAccessEnabled: z.boolean().default(true),
  })
  .strict();
const customerCreateBody = customerBody.superRefine((v, ctx) => {
  if (v.portalAccessEnabled && !v.email)
    ctx.addIssue({
      code: 'custom',
      path: ['email'],
      message: 'Email is required when customer portal access is enabled.',
    });
  const normalized = v.identity.replace(/[ -]/g, '');
  if (
    v.identityType === 'CNIC'
      ? !/^\d{13}$/.test(normalized)
      : !/^[A-Za-z0-9]{6,20}$/.test(normalized)
  )
    ctx.addIssue({
      code: 'custom',
      path: ['identity'],
      message:
        v.identityType === 'CNIC'
          ? 'Enter a 13-digit CNIC, for example 35202-1234567-1.'
          : 'Enter a passport number with 6–20 letters or digits.',
    });
});
const publicCustomer = {
  id: true,
  projectId: true,
  project: {
    select: {
      name: true,
      company: { select: { name: true, logoId: true } },
    },
  },
  reference: true,
  name: true,
  fatherName: true,
  phone: true,
  secondaryPhone: true,
  email: true,
  address: true,
  photoId: true,
  identityLast4: true,
  identityType: true,
  communicationConsent: true,
  portalAccessEnabled: true,
  createdAt: true,
} satisfies Prisma.CustomerSelect;
export function foundationRoutes(app: Express) {
  endpoint(
    app,
    'get',
    '/companies',
    {
      permission: 'projects.read',
      summary: 'List companies assigned to the current user',
      query: pageQuery,
    },
    async (ctx, _b, q) => {
      const where: Prisma.CompanyWhereInput = {
        active: true,
        members: { some: { userId: ctx.actor.id } },
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
      };
      const [items, total] = await Promise.all([
        db.company.findMany({
          where,
          ...pagination(q),
          include: {
            members: { where: { userId: ctx.actor.id }, select: { role: true } },
            _count: { select: { projects: true, members: true } },
          },
          orderBy: { createdAt: q.sort },
        }),
        db.company.count({ where }),
      ]);
      return paged(
        items.map(({ members, ...company }) => ({
          ...company,
          role: members[0]?.role ?? 'MEMBER',
        })),
        total,
        q,
      );
    },
  );
  endpoint(
    app,
    'post',
    '/companies',
    {
      permission: 'projects.create',
      summary: 'Create a company and make the current user its owner',
      body: companyBody,
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        await requireCompanyLogo(tx, ctx, body.logoId);
        let code: string;
        do {
          code = await reference(tx, 'CMP');
        } while (await tx.company.findUnique({ where: { code } }));
        const company = await tx.company.create({
          data: {
            ...body,
            code,
            members: { create: { userId: ctx.actor.id, role: CompanyMemberRole.OWNER } },
          },
        });
        await audit(tx, ctx, 'company.created', company.id);
        return company;
      }),
  );
  endpoint(
    app,
    'get',
    '/companies/:companyId',
    { permission: 'projects.read', summary: 'Get company settings and counts' },
    async (ctx, _b, _q, req) => {
      const company = found(
        await db.company.findUnique({
          where: { id: String(req.params.companyId) },
          include: {
            members: { where: { userId: ctx.actor.id }, select: { role: true } },
            _count: { select: { projects: true, members: true } },
          },
        }),
      );
      const { members, ...details } = company;
      return { ...details, role: members[0]?.role ?? CompanyMemberRole.MEMBER };
    },
  );
  endpoint(
    app,
    'patch',
    '/companies/:companyId',
    {
      permission: 'projects.update',
      summary: 'Update company details and branding',
      body: companyBody.partial(),
    },
    async (ctx, body, _q, req) =>
      transaction(async (tx) => {
        const membership = found(
          await tx.companyMember.findUnique({
            where: {
              companyId_userId: { companyId: String(req.params.companyId), userId: ctx.actor.id },
            },
          }),
        );
        requireState(
          membership.role !== CompanyMemberRole.MEMBER,
          'FORBIDDEN',
          'Only company owners and administrators can update company settings.',
          403,
        );
        await requireCompanyLogo(tx, ctx, body.logoId, String(req.params.companyId));
        const company = await tx.company.update({
          where: { id: String(req.params.companyId) },
          data: body,
        });
        await audit(tx, ctx, 'company.updated', company.id, body);
        return company;
      }),
  );
  endpoint(
    app,
    'get',
    '/companies/:companyId/members',
    { permission: 'users.manage', summary: 'List company members', query: pageQuery },
    async (_ctx, _b, q, req) => {
      const where: Prisma.CompanyMemberWhereInput = {
        companyId: String(req.params.companyId),
        ...(q.search
          ? {
              user: {
                OR: [
                  { name: { contains: q.search, mode: 'insensitive' } },
                  { email: { contains: q.search, mode: 'insensitive' } },
                ],
              },
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.companyMember.findMany({
          where,
          ...pagination(q),
          include: { user: { select: { id: true, name: true, email: true, active: true } } },
          orderBy: { createdAt: q.sort },
        }),
        db.companyMember.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'post',
    '/companies/:companyId/members',
    {
      permission: 'users.manage',
      summary: 'Add or update a company member',
      body: z.object({ userId: uuid, role: z.enum(CompanyMemberRole) }).strict(),
    },
    async (ctx, body, _q, req) =>
      transaction(async (tx) => {
        const actorMembership = found(
          await tx.companyMember.findUnique({
            where: {
              companyId_userId: { companyId: String(req.params.companyId), userId: ctx.actor.id },
            },
          }),
        );
        requireState(
          actorMembership.role !== CompanyMemberRole.MEMBER,
          'FORBIDDEN',
          'Only company owners and administrators can manage members.',
          403,
        );
        found(await tx.user.findFirst({ where: { id: body.userId, accountType: 'STAFF' } }));
        const member = await tx.companyMember.upsert({
          where: {
            companyId_userId: { companyId: String(req.params.companyId), userId: body.userId },
          },
          create: { companyId: String(req.params.companyId), userId: body.userId, role: body.role },
          update: { role: body.role },
        });
        await audit(tx, ctx, 'company.member_updated', body.userId, {
          companyId: String(req.params.companyId),
          role: body.role,
        });
        return member;
      }),
  );
  endpoint(
    app,
    'get',
    '/projects',
    {
      permission: 'projects.read',
      summary: 'List assigned projects for a company',
      query: pageQuery.extend({ companyId: uuid.optional() }),
    },
    async (ctx, _b, q) => {
      const where = {
        access: { some: { userId: ctx.actor.id } },
        ...(q.companyId ? { companyId: q.companyId } : {}),
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
      };
      const [items, total] = await Promise.all([
        db.project.findMany({ where, ...pagination(q), orderBy: { createdAt: q.sort } }),
        db.project.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'post',
    '/projects',
    {
      permission: 'projects.create',
      summary: 'Create a project inside a company, account mappings and membership',
      body: projectBody.extend({ companyId: uuid.optional() }),
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        let membership = body.companyId
          ? await tx.companyMember.findUnique({
              where: {
                companyId_userId: { companyId: body.companyId, userId: ctx.actor.id },
              },
            })
          : await tx.companyMember.findFirst({
              where: { userId: ctx.actor.id, company: { active: true } },
              orderBy: { createdAt: 'asc' },
            });
        if (!membership && !body.companyId) {
          let companyCode: string;
          do {
            companyCode = await reference(tx, 'CMP');
          } while (await tx.company.findUnique({ where: { code: companyCode } }));
          const company = await tx.company.create({
            data: {
              code: companyCode,
              name: 'Main Company',
              members: { create: { userId: ctx.actor.id, role: CompanyMemberRole.OWNER } },
            },
          });
          membership = await tx.companyMember.findUnique({
            where: { companyId_userId: { companyId: company.id, userId: ctx.actor.id } },
          });
        }
        requireState(
          membership && membership.role !== CompanyMemberRole.MEMBER,
          'COMPANY_REQUIRED',
          'Choose a company where you are an owner or administrator.',
          422,
        );
        const { companyId: _requestedCompanyId, ...projectInput } = body;
        requireState(
          [body.plannedPlotCount, body.plannedPlotArea, body.plotAreaUnit].every(
            (value) => value === undefined,
          ) ||
            [body.plannedPlotCount, body.plannedPlotArea, body.plotAreaUnit].every(
              (value) => value !== undefined,
            ),
          'PLOT_PLAN_INCOMPLETE',
          'Enter the planned plot count, total area and area unit together.',
          422,
        );
        const gallery = await requireGalleryImages(tx, ctx, body, 'PROJECT');
        for (const item of body.featureImages) {
          requireState(
            body.features.includes(item.feature),
            'FEATURE_IMAGE_MISMATCH',
            'Select the feature before adding its photo.',
            422,
          );
          await requireImage(tx, ctx, item.imageId, 'PROJECT');
        }
        // Counter and unique index protect concurrent project creation, including legacy codes.
        let code: string;
        do {
          code = await reference(tx, 'PRJ');
        } while (await tx.project.findUnique({ where: { code } }));
        const project = await tx.project.create({
          data: { ...projectInput, ...gallery, code, companyId: membership.companyId },
        });
        await tx.userProjectAccess.create({
          data: { userId: ctx.actor.id, projectId: project.id },
        });
        await defaultAccounts(tx, project.id);
        await audit(tx, { ...ctx, projectId: project.id }, 'project.created', project.id);
        return project;
      }),
  );
  endpoint(
    app,
    'patch',
    '/projects/:projectId',
    {
      permission: 'projects.update',
      summary: 'Update project business rules',
      body: projectBody.partial().extend({
        photoId: uuid.nullable().optional(),
        description: projectBody.shape.description.removeDefault().optional(),
        features: projectBody.shape.features.removeDefault().optional(),
        featureImages: projectBody.shape.featureImages.removeDefault().optional(),
        currency: projectBody.shape.currency.removeDefault().optional(),
        timezone: projectBody.shape.timezone.removeDefault().optional(),
        ndcValidityDays: projectBody.shape.ndcValidityDays.removeDefault().optional(),
      }),
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        const current = found(await tx.project.findUnique({ where: { id: ctx.projectId } }));
        const plannedPlotCount = body.plannedPlotCount ?? current.plannedPlotCount;
        const plannedPlotArea = body.plannedPlotArea ?? current.plannedPlotArea;
        const plotAreaUnit = body.plotAreaUnit ?? current.plotAreaUnit;
        requireState(
          [plannedPlotCount, plannedPlotArea, plotAreaUnit].every((value) => value === null) ||
            [plannedPlotCount, plannedPlotArea, plotAreaUnit].every((value) => value !== null),
          'PLOT_PLAN_INCOMPLETE',
          'Enter the planned plot count, total area and area unit together.',
          422,
        );
        if (plannedPlotCount !== null && plannedPlotArea !== null && plotAreaUnit !== null)
          await requirePlotCapacity(tx, ctx.projectId, [], {
            plan: { plannedPlotCount, plannedPlotArea, plotAreaUnit },
            // Legacy or mixed-unit plots must be corrected individually. Saving
            // the project must not relabel their areas or prevent that repair.
            allowUnmatchedPlots: true,
          });
        if (body.currency && body.currency !== current.currency) {
          const history = await Promise.all([
            tx.unit.count({ where: { projectId: ctx.projectId } }),
            tx.journal.count({ where: { projectId: ctx.projectId } }),
            tx.propertyPurchase.count({ where: { projectId: ctx.projectId } }),
          ]);
          requireState(
            history.every((count) => count === 0),
            'CURRENCY_LOCKED',
            'Currency cannot change after property prices or financial records have been saved.',
          );
        }
        const gallery = await requireGalleryImages(tx, ctx, body, 'PROJECT', current);
        for (const item of body.featureImages ?? []) {
          requireState(
            (body.features ?? current.features).includes(item.feature),
            'FEATURE_IMAGE_MISMATCH',
            'Select the feature before adding its photo.',
            422,
          );
          await requireImage(tx, ctx, item.imageId, 'PROJECT');
        }
        const project = await tx.project.update({
          where: { id: ctx.projectId },
          data: { ...body, ...gallery },
        });
        await audit(tx, ctx, 'project.updated', project.id, body);
        return project;
      }),
  );
  endpoint(
    app,
    'get',
    '/projects/:projectId',
    { permission: 'projects.read', summary: 'Project overview and setup progress' },
    async (ctx) => {
      const project = found(
        await db.project.findUnique({
          where: { id: ctx.projectId },
          include: {
            company: { select: { id: true, name: true, code: true, logoId: true } },
            _count: { select: { units: true, plans: true } },
          },
        }),
      );
      const availableProperties = await db.unit.count({
        where: { projectId: ctx.projectId, status: 'AVAILABLE', price: { gt: 0 } },
      });
      return {
        ...project,
        logoId: project.company?.logoId ?? project.logoId,
        availableProperties,
      };
    },
  );
  endpoint(
    app,
    'get',
    '/projects/:projectId/plot-capacity',
    { permission: 'projects.read', summary: 'Project plot count and area remaining' },
    async (ctx) => plotCapacity(db, ctx.projectId),
  );
  endpoint(
    app,
    'get',
    '/projects/:projectId/branding',
    {
      summary: 'Company branding for a project, restricted to assigned staff',
      response: z.object({
        id: uuid,
        name: z.string(),
        companyId: uuid.nullable(),
        companyName: z.string(),
        logoId: uuid.nullable(),
      }),
    },
    async (ctx) => {
      const project = found(
        await db.project.findUnique({
          where: { id: ctx.projectId },
          select: {
            id: true,
            name: true,
            logoId: true,
            companyId: true,
            company: { select: { name: true, logoId: true } },
          },
        }),
      );
      return {
        id: project.id,
        name: project.name,
        companyId: project.companyId,
        companyName: project.company?.name ?? project.name,
        logoId: project.company?.logoId ?? project.logoId,
      };
    },
  );
  endpoint(
    app,
    'patch',
    '/projects/:projectId/settings',
    {
      permission: 'projects.update',
      summary: 'Save project payment settings',
      body: z
        .object({
          downPaymentPercent: money.refine((v) => decimal(v).lte(100)),
          ndcValidityDays: z.number().int().min(1).max(365),
        })
        .strict(),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const project = await tx.project.update({ where: { id: ctx.projectId }, data: b });
        await audit(tx, ctx, 'project.settings_updated', project.id, b);
        return project;
      }),
  );
  endpoint(
    app,
    'get',
    '/users',
    { permission: 'users.manage', summary: 'List users without credentials', query: pageQuery },
    async (ctx, _b, q) => {
      const where: Prisma.UserWhereInput = {
        accountType: 'STAFF',
        OR: [
          {
            companies: {
              some: { company: { members: { some: { userId: ctx.actor.id } } } },
            },
          },
          {
            projects: {
              some: { project: { access: { some: { userId: ctx.actor.id } } } },
            },
          },
          { id: ctx.actor.id },
        ],
        ...(q.search
          ? {
              AND: [
                {
                  OR: [
                    { name: { contains: q.search, mode: 'insensitive' } },
                    { email: { contains: q.search, mode: 'insensitive' } },
                  ],
                },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.user.findMany({
          where,
          select: {
            id: true,
            name: true,
            email: true,
            active: true,
            photoId: true,
            roles: { include: { role: true } },
            projects: true,
          },
          ...pagination(q),
          orderBy: { createdAt: q.sort },
        }),
        db.user.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'post',
    '/users',
    {
      permission: 'users.manage',
      summary: 'Create a user and assign roles and projects',
      status: 201,
      body: z
        .object({
          name: z.string().min(2).max(200),
          email: z.email().toLowerCase(),
          password,
          photoId: uuid,
          roleIds: z.array(uuid).max(20),
          projectIds: z.array(uuid).max(100),
        })
        .strict(),
    },
    async (ctx, b) => {
      requireState(
        ctx.actor.permissions.has('roles.manage'),
        'FORBIDDEN',
        'Role assignment requires roles.manage.',
        403,
      );
      const hashed = await passwordHash(b.password);
      return transaction(async (tx) => {
        await requireImage(tx, ctx, b.photoId, 'USER');
        const user = await tx.user.create({
          data: {
            name: b.name,
            email: b.email,
            passwordHash: hashed,
            photoId: b.photoId,
            roles: { create: b.roleIds.map((roleId) => ({ roleId })) },
            projects: { create: b.projectIds.map((projectId) => ({ projectId })) },
          },
          select: { id: true, name: true, email: true, active: true },
        });
        const companyIds = (
          await tx.project.findMany({
            where: { id: { in: b.projectIds }, companyId: { not: null } },
            select: { companyId: true },
            distinct: ['companyId'],
          })
        ).flatMap((project) => (project.companyId ? [project.companyId] : []));
        await tx.companyMember.createMany({
          data: companyIds.map((companyId) => ({ companyId, userId: user.id })),
          skipDuplicates: true,
        });
        await audit(tx, ctx, 'user.created', user.id);
        await welcomeUser(tx, user.id);
        return user;
      });
    },
  );
  endpoint(
    app,
    'get',
    '/users/:id',
    { permission: 'users.manage', summary: 'Get user details by id' },
    async (_ctx, _b, _q, req) => {
      const user = found(
        await db.user.findFirst({
          where: { id: id(req), accountType: 'STAFF' },
          select: {
            id: true,
            name: true,
            email: true,
            active: true,
            photoId: true,
            createdAt: true,
            updatedAt: true,
            firstLoginAt: true,
            credentialsIssuedAt: true,
            roles: { include: { role: { include: { permissions: true } } } },
            projects: { include: { project: { select: { id: true, name: true, code: true } } } },
          },
        }),
      );
      return user;
    },
  );
  endpoint(
    app,
    'patch',
    '/users/:id',
    {
      permission: 'users.manage',
      summary: 'Activate or deactivate a user',
      body: z.object({ active: z.boolean() }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'User', id(req));
        requireState(
          id(req) !== ctx.actor.id,
          'SELF_DEACTIVATION',
          'You cannot deactivate your own account.',
        );
        const previous = found(
          await tx.user.findFirst({ where: { id: id(req), accountType: 'STAFF' } }),
        );
        const user = await tx.user.update({
          where: { id: id(req) },
          data: b,
          select: { id: true, active: true },
        });
        if (!b.active)
          await tx.session.updateMany({
            where: { userId: id(req) },
            data: { revokedAt: new Date() },
          });
        await audit(tx, ctx, 'user.activation', user.id, b);
        if (previous.active !== b.active)
          await emailUser(
            tx,
            user.id,
            b.active ? 'Your account has been enabled' : 'Your account has been disabled',
            b.active
              ? `The property office has enabled your account. Sign in: ${webLink(previous.accountType === 'CUSTOMER' ? '/portal/login' : '/login')}`
              : 'The property office has disabled your account and signed out your sessions. Contact the office if you need assistance.',
          );
        return user;
      }),
  );
  endpoint(
    app,
    'get',
    '/users/:id/sessions',
    { permission: 'users.manage', summary: 'View a user device session inventory' },
    async (_ctx, _b, _q, req) =>
      db.session.findMany({
        where: { userId: id(req), user: { accountType: 'STAFF' } },
        select: {
          id: true,
          platform: true,
          deviceId: true,
          createdAt: true,
          lastActivity: true,
          expiresAt: true,
          revokedAt: true,
        },
      }),
  );
  endpoint(
    app,
    'post',
    '/users/:id/revoke-sessions',
    { permission: 'users.manage', summary: 'Revoke all sessions for a user' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        found(await tx.user.findFirst({ where: { id: id(req), accountType: 'STAFF' } }));
        await tx.session.updateMany({
          where: { userId: id(req) },
          data: { revokedAt: new Date() },
        });
        await audit(tx, ctx, 'user.sessions_revoked', id(req));
        await emailUser(
          tx,
          id(req),
          'Your sessions have been signed out',
          'An administrator signed out all sessions for your account. Contact the property office if you did not expect this action.',
        );
        return { revoked: true };
      }),
  );
  endpoint(
    app,
    'post',
    '/users/:id/reset-password',
    { permission: 'users.manage', summary: 'Send user a password reset email' },
    async (_ctx, _b, _q, req) => {
      const user = found(await db.user.findFirst({ where: { id: id(req), accountType: 'STAFF' } }));
      const { forgotPassword } = await import('../auth/service.js');
      return forgotPassword(user.email);
    },
  );
  endpoint(
    app,
    'post',
    '/users/:id/access',
    {
      permission: 'roles.manage',
      summary: 'Replace user roles and project access',
      body: z
        .object({ roleIds: z.array(uuid).max(20), projectIds: z.array(uuid).max(100) })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'User', id(req));
        found(await tx.user.findFirst({ where: { id: id(req), accountType: 'STAFF' } }));
        await tx.userRole.deleteMany({ where: { userId: id(req) } });
        await tx.userProjectAccess.deleteMany({ where: { userId: id(req) } });
        await tx.userRole.createMany({
          data: b.roleIds.map((roleId) => ({ roleId, userId: id(req) })),
          skipDuplicates: true,
        });
        await tx.userProjectAccess.createMany({
          data: b.projectIds.map((projectId) => ({ projectId, userId: id(req) })),
          skipDuplicates: true,
        });
        const companyIds = (
          await tx.project.findMany({
            where: { id: { in: b.projectIds }, companyId: { not: null } },
            select: { companyId: true },
            distinct: ['companyId'],
          })
        ).flatMap((project) => (project.companyId ? [project.companyId] : []));
        await tx.companyMember.createMany({
          data: companyIds.map((companyId) => ({ companyId, userId: id(req) })),
          skipDuplicates: true,
        });
        await audit(tx, ctx, 'user.access_changed', id(req), b);
        await emailUser(
          tx,
          id(req),
          'Your account access has changed',
          `An administrator updated your roles or project access. Sign in to review your current access: ${webLink()}`,
        );
        return { updated: true };
      }),
  );
  endpoint(
    app,
    'get',
    '/users/:id/ledger',
    {
      permission: 'users.manage',
      summary: 'Get employee account statement and ledger transactions',
      query: z
        .object({
          from: z.string().optional(),
          to: z.string().optional(),
          projectId: uuid.optional(),
        })
        .strict(),
    },
    async (_ctx, _b, q, req) => {
      const user = found(
        await db.user.findFirst({
          where: { id: id(req), accountType: 'STAFF' },
          select: {
            id: true,
            name: true,
            email: true,
            active: true,
            createdAt: true,
            roles: { include: { role: true } },
            projects: { include: { project: { select: { id: true, name: true, code: true } } } },
          },
        }),
      );

      const where: Prisma.EmployeeLedgerEntryWhereInput = {
        userId: user.id,
        ...(q.projectId ? { projectId: q.projectId } : {}),
        ...(q.from || q.to
          ? {
              date: {
                ...(q.from ? { gte: new Date(q.from) } : {}),
                ...(q.to ? { lte: new Date(q.to + 'T23:59:59.999Z') } : {}),
              },
            }
          : {}),
      };

      const rawEntries = await db.employeeLedgerEntry.findMany({
        where,
        include: { project: { select: { id: true, name: true, code: true } } },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      let running = 0;
      let totalDebit = 0;
      let totalCredit = 0;

      const entries = rawEntries.map((e) => {
        const d = Number(e.debit);
        const c = Number(e.credit);
        totalDebit += d;
        totalCredit += c;
        running += c - d;
        return {
          id: e.id,
          date: e.date.toISOString(),
          reference: e.reference,
          type: e.type,
          description: e.description,
          debit: d.toFixed(2),
          credit: c.toFixed(2),
          runningBalance: running.toFixed(2),
          paymentMethod: e.paymentMethod,
          status: e.status,
          projectId: e.projectId,
          projectName: e.project?.name ?? null,
          createdAt: e.createdAt.toISOString(),
        };
      });

      return {
        employee: {
          id: user.id,
          name: user.name,
          email: user.email,
          active: user.active,
          roles: user.roles.map((r) => r.role.name),
          createdAt: user.createdAt.toISOString(),
        },
        metrics: {
          totalDebit: totalDebit.toFixed(2),
          totalCredit: totalCredit.toFixed(2),
          balance: running.toFixed(2),
          entryCount: entries.length,
        },
        entries,
      };
    },
  );
  endpoint(
    app,
    'post',
    '/users/:id/ledger',
    {
      permission: 'users.manage',
      summary: 'Create a new employee ledger voucher / transaction',
      body: z
        .object({
          projectId: uuid.optional(),
          date: z.string().optional(),
          type: z
            .enum([
              'SALARY',
              'COMMISSION',
              'ADVANCE',
              'EXPENSE_REIMBURSEMENT',
              'BONUS',
              'ALLOWANCE',
              'DEDUCTION',
              'PAYMENT',
              'ADJUSTMENT',
            ])
            .default('ADJUSTMENT'),
          reference: z.string().max(80).optional(),
          description: z.string().min(2).max(500),
          debit: z.number().min(0).default(0),
          credit: z.number().min(0).default(0),
          paymentMethod: z
            .enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ADJUSTMENT', 'ONLINE'])
            .optional(),
          status: z.enum(['POSTED', 'PENDING', 'CANCELLED']).default('POSTED'),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const user = found(
          await tx.user.findFirst({ where: { id: id(req), accountType: 'STAFF' } }),
        );
        const ref = b.reference?.trim() || `VCH-${Math.floor(100000 + Math.random() * 900000)}`;
        const entry = await tx.employeeLedgerEntry.create({
          data: {
            userId: user.id,
            projectId: b.projectId,
            date: b.date ? new Date(b.date) : new Date(),
            reference: ref,
            type: b.type,
            description: b.description,
            debit: b.debit,
            credit: b.credit,
            paymentMethod: b.paymentMethod,
            status: b.status,
            createdBy: ctx.actor.id,
          },
        });
        await audit(tx, ctx, 'employee.ledger_created', entry.id, {
          userId: user.id,
          amount: b.debit || b.credit,
          type: b.type,
        });
        return entry;
      }),
  );
  endpoint(
    app,
    'delete',
    '/users/:id/ledger/:entryId',
    { permission: 'users.manage', summary: 'Delete an employee ledger entry' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const entryId = uuid.parse(req.params.entryId);
        const entry = found(
          await tx.employeeLedgerEntry.findFirst({
            where: { id: entryId, userId: id(req) },
          }),
        );
        await tx.employeeLedgerEntry.delete({ where: { id: entry.id } });
        await audit(tx, ctx, 'employee.ledger_deleted', entry.id);
        return { deleted: true };
      }),
  );
  endpoint(
    app,
    'get',
    '/roles',
    { permission: 'roles.manage', summary: 'List roles and available permissions' },
    async () => ({
      roles: (
        await db.role.findMany({
          where: { name: { not: 'Dealer Coordinator' } },
          include: { permissions: true },
        })
      ).map((role) => ({
        ...role,
        permissions: role.permissions.filter(
          (p) => !/^(crm|reservations|dealers|commissions|approvals)\./.test(p.permissionKey),
        ),
      })),
      permissions: permissions.filter(
        (p) => !/^(crm|reservations|dealers|commissions|approvals)\./.test(p),
      ),
    }),
  );
  endpoint(
    app,
    'post',
    '/roles',
    {
      permission: 'roles.manage',
      summary: 'Create an editable permission-based role',
      body: z
        .object({
          name: z.string().min(2).max(100),
          permissions: z
            .array(
              z.enum(
                permissions.filter(
                  (key) => !/^(crm|reservations|dealers|commissions|approvals)\./.test(key),
                ),
              ),
            )
            .max(100),
        })
        .strict(),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const role = await tx.role.create({
          data: {
            name: b.name,
            permissions: {
              create: [...new Set(b.permissions)].map((permissionKey) => ({ permissionKey })),
            },
          },
        });
        await audit(tx, ctx, 'role.created', role.id, b);
        return role;
      }),
  );
  endpoint(
    app,
    'patch',
    '/roles/:id',
    {
      permission: 'roles.manage',
      summary: 'Replace role permissions',
      body: z
        .object({
          permissions: z
            .array(
              z.enum(
                permissions.filter(
                  (key) => !/^(crm|reservations|dealers|commissions|approvals)\./.test(key),
                ),
              ),
            )
            .max(100),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        found(await tx.role.findUnique({ where: { id: id(req) } }));
        await tx.rolePermission.deleteMany({ where: { roleId: id(req) } });
        await tx.rolePermission.createMany({
          data: [...new Set(b.permissions)].map((permissionKey) => ({
            roleId: id(req),
            permissionKey,
          })),
        });
        await audit(tx, ctx, 'role.permissions_changed', id(req), b);
        return { updated: true };
      }),
  );
  const root = '/projects/:projectId';
  endpoint(
    app,
    'post',
    root + '/units',
    {
      permission: 'inventory.create',
      summary: 'Create inventory unit',
      body: unitBody,
      status: 201,
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        await requirePlotCapacity(tx, ctx.projectId, [b]);
        const gallery = await requireUnitImages(tx, ctx, b);
        const unit = await tx.unit.create({ data: { ...b, ...gallery, projectId: ctx.projectId } });
        await unitState(tx, ctx, unit.id, 'AVAILABLE', 'Inventory created');
        return unit;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/units/import',
    {
      permission: 'inventory.create',
      summary: 'Atomically import up to 500 inventory units',
      body: z.object({ units: z.array(unitBody).min(1).max(500) }).strict(),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        const numbers = b.units.map((unit) => unit.number);
        requireState(
          new Set(numbers).size === numbers.length,
          'DUPLICATE_PROPERTY',
          'The import contains duplicate property numbers.',
          422,
        );
        const existing = await tx.unit.findMany({
          where: { projectId: ctx.projectId, number: { in: numbers } },
          select: { number: true },
        });
        requireState(
          !existing.length,
          'PROPERTY_ALREADY_EXISTS',
          `These property numbers already exist: ${existing
            .map((unit) => unit.number)
            .slice(0, 10)
            .join(', ')}. Bulk import only adds new properties.`,
          422,
        );
        await requirePlotCapacity(tx, ctx.projectId, b.units);
        for (const u of b.units) {
          const gallery = await requireUnitImages(tx, ctx, u);
          const unit = await tx.unit.create({
            data: { ...u, ...gallery, projectId: ctx.projectId },
          });
          await unitState(tx, ctx, unit.id, 'AVAILABLE', 'Bulk import');
        }
        return { imported: b.units.length };
      }),
  );
  endpoint(
    app,
    'get',
    root + '/units',
    {
      permission: 'inventory.read',
      summary: 'Search inventory availability',
      query: pageQuery.extend({
        status: z.enum(UnitStatus).optional(),
        phase: z.string().optional(),
        type: z.string().optional(),
      }),
    },
    async (ctx, _b, q) => {
      const where: Prisma.UnitWhereInput = {
        projectId: ctx.projectId,
        status: q.status,
        phase: q.phase,
        type: q.type,
        ...(q.search ? { number: { contains: q.search, mode: 'insensitive' } } : {}),
      };
      const [items, total] = await Promise.all([
        db.unit.findMany({ where, ...pagination(q), orderBy: { number: q.sort } }),
        db.unit.count({ where }),
      ]);
      return paged(await withUnitPortfolio(ctx, items), total, q);
    },
  );
  endpoint(
    app,
    'get',
    root + '/units/:id',
    { permission: 'inventory.read', summary: 'Unit detail with price and status history' },
    async (ctx, _b, _q, req) => {
      const unit = found(
        await db.unit.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          include: { history: { orderBy: { createdAt: 'desc' }, take: 100 } },
        }),
      );
      return (await withUnitPortfolio(ctx, [unit]))[0];
    },
  );
  endpoint(
    app,
    'patch',
    root + '/units/:id',
    {
      permission: 'inventory.update',
      summary:
        'Update property details and up to 20 photos; price changes use the Change price action',
      body: unitFields.omit({ price: true, charges: true }).partial().extend({
        photoId: uuid.nullable().optional(),
        features: unitFields.shape.features.removeDefault().optional(),
        featureImages: unitFields.shape.featureImages.removeDefault().optional(),
      }),
    },
    async (ctx, body, _q, req) =>
      transaction(async (tx) => {
        await lock(tx, 'Project', ctx.projectId);
        const current = await scopedUnit(tx, ctx, id(req));
        requireState(
          ['AVAILABLE', 'BLOCKED'].includes(current.status),
          'UNIT_COMMITTED',
          'Booked or sold property cannot be edited. Resolve the booking before changing property details.',
        );
        requireState(
          (body.type ?? current.type) !== 'OTHER' ||
            Boolean(body.typeDetails ?? current.typeDetails),
          'PROPERTY_TYPE_REQUIRED',
          'Describe the property type.',
          422,
        );
        await requirePlotCapacity(
          tx,
          ctx.projectId,
          [
            {
              type: body.type ?? current.type,
              size: body.size ?? current.size,
              measurementUnit: body.measurementUnit ?? current.measurementUnit,
            },
          ],
          {
            excludeUnitId: current.id,
            // Allow one plot to be corrected even when other plots still need
            // attention. Candidate units and known count/area limits still apply.
            allowUnmatchedPlots: isPlot(current.type),
          },
        );
        const gallery = await requireUnitImages(
          tx,
          ctx,
          {
            ...body,
            features: body.features ?? current.features,
            featureImages:
              body.featureImages ??
              z
                .array(z.object({ feature: z.string(), imageId: uuid }))
                .parse(current.featureImages),
          },
          current,
        );
        const unit = await tx.unit.update({
          where: { id: current.id },
          data: {
            ...body,
            ...gallery,
            ...((body.type ?? current.type) !== 'OTHER' ? { typeDetails: null } : {}),
          },
        });
        await audit(tx, ctx, 'inventory.updated', unit.id, body);
        return unit;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/units/:id/status',
    {
      permission: 'inventory.change_status',
      summary: 'Block or release uncommitted inventory',
      body: z
        .object({ status: z.enum(['AVAILABLE', 'BLOCKED']), reason: z.string().min(3).max(1000) })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const unit = await scopedUnit(tx, ctx, id(req));
        requireState(
          ['AVAILABLE', 'BLOCKED'].includes(unit.status),
          'ILLEGAL_UNIT_TRANSITION',
          'Only available or blocked units can be changed manually.',
        );
        return unitState(tx, ctx, unit.id, b.status, b.reason);
      }),
  );
  endpoint(
    app,
    'post',
    root + '/units/:id/price',
    {
      permission: 'inventory.change_price',
      summary: 'Apply property price with history',
      body: z.object({ price: positiveMoney, charges: money }).strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const unit = await scopedUnit(tx, ctx, id(req));
        requireState(
          ['AVAILABLE', 'BLOCKED'].includes(unit.status),
          'UNIT_COMMITTED',
          'Committed inventory prices cannot be changed.',
        );
        const result = await tx.unit.update({
          where: { id: unit.id },
          data: { price: b.price, charges: b.charges },
        });
        await unitState(tx, ctx, unit.id, unit.status, 'Property price change');
        return result;
      }),
  );
  endpoint(
    app,
    'delete',
    root + '/units/:id',
    {
      permission: 'users.manage',
      summary:
        'Permanently delete an uncommitted property with administrator password confirmation',
      body: z.object({ password: z.string().min(1) }).strict(),
    },
    async (ctx, b, _q, req) => {
      const valid = await verifyUserPassword(ctx.actor.id, b.password);
      if (!valid) {
        throw new AppError(401, 'INVALID_PASSWORD', 'Incorrect administrator password.');
      }
      return transaction(async (tx) => {
        const unit = await scopedUnit(tx, ctx, id(req));
        requireState(
          ['AVAILABLE', 'BLOCKED'].includes(unit.status),
          'UNIT_ALREADY_COMMITTED',
          'Retract the active booking before deleting this property.',
        );
        requireState(
          !(await tx.propertyPurchase.count({ where: { unitId: unit.id } })),
          'PROPERTY_HAS_PURCHASE_HISTORY',
          'This property has acquisition history. Keep it in the inventory for financial reference.',
        );

        const activeBooking = await tx.booking.findFirst({
          where: { unitId: unit.id, status: { not: 'CANCELLED' } },
        });
        requireState(
          !activeBooking,
          'PROPERTY_HAS_ACTIVE_BOOKINGS',
          'Cannot delete property with active bookings. Please unassign or delete the bookings first.',
          422,
        );

        const cancelledBookings = await tx.booking.findMany({
          where: { unitId: unit.id },
          select: { id: true },
        });
        for (const cb of cancelledBookings) {
          await deleteBookingInTransaction(tx, ctx, cb.id);
        }

        await tx.unitHistory.deleteMany({ where: { unitId: unit.id } });
        await tx.reservation.deleteMany({ where: { unitId: unit.id } });
        await tx.dealerAllocation.deleteMany({ where: { unitId: unit.id } });
        await tx.propertyPurchase.updateMany({
          where: { unitId: unit.id },
          data: { unitId: null },
        });

        await tx.unit.delete({ where: { id: unit.id } });
        await audit(tx, ctx, 'inventory.deleted', unit.id, { number: unit.number });

        return { deleted: true, unitId: unit.id, number: unit.number };
      });
    },
  );
  endpoint(
    app,
    'post',
    root + '/customers',
    {
      permission: 'customers.create',
      summary: 'Create a customer with optional portal access',
      body: customerCreateBody,
      status: 201,
    },
    async (ctx, b) => {
      const { identity: rawIdentity, ...fields } = b;
      const identity = rawIdentity.replace(/[ -]/g, '').toUpperCase();
      const portalPassword = fields.portalAccessEnabled ? generateCustomerPassword() : null;
      const email = fields.email?.trim().toLowerCase();
      const nextHash = portalPassword ? await passwordHash(portalPassword) : null;
      const credentialsIssuedAt = new Date();
      return transaction(async (tx) => {
        await requireImage(tx, ctx, fields.photoId, 'CUSTOMER');
        let portalUserId: string | undefined;
        if (nextHash && email) {
          const emailUnavailable = () =>
            new AppError(
              409,
              'EMAIL_UNAVAILABLE',
              'This email already has an account. Use a separate email or invite the customer to link their existing account.',
            );
          if (await tx.user.findUnique({ where: { email: email! } })) throw emailUnavailable();
          try {
            const user = await tx.user.create({
              data: {
                name: fields.name,
                email: email!,
                passwordHash: nextHash,
                accountType: 'CUSTOMER',
                credentialsIssuedAt,
              },
            });
            portalUserId = user.id;
          } catch (error) {
            // A concurrent account creation must never replace or attach to that account.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
              throw emailUnavailable();
            throw error;
          }
        }
        const customer = await tx.customer.create({
          data: {
            ...fields,
            email,
            portalUserId,
            projectId: ctx.projectId,
            reference: await reference(tx, 'CUS'),
            identityEncrypted: encrypt(identity),
            identityHash: identityHash(identity),
            identityLast4: identity.slice(-4),
          },
          select: publicCustomer,
        });
        await audit(tx, ctx, 'customer.created', customer.id);
        if (portalUserId) {
          if (customer.photoId) await setCustomerProfilePhoto(tx, portalUserId, customer.photoId);
          await audit(tx, ctx, 'customer.portal_account_created', customer.id);
          await queueCredentials(tx, customer.id, portalPassword!, credentialsIssuedAt);
        }
        return customer;
      });
    },
  );
  endpoint(
    app,
    'get',
    root + '/customers/check-email',
    {
      permission: 'customers.read',
      summary: 'Check if an email is already registered to an existing member or user account',
      query: z.object({
        email: z.string().trim(),
      }),
    },
    async (ctx, _b, q) => {
      const rawEmail = q.email?.trim().toLowerCase();
      if (!rawEmail || !rawEmail.includes('@') || rawEmail.length < 5) {
        return { available: false, exists: false, reason: 'Invalid email address.' };
      }

      // Check Customer table (case-insensitive)
      const existingCustomer = await db.customer.findFirst({
        where: {
          email: { equals: rawEmail, mode: 'insensitive' },
        },
        select: {
          id: true,
          name: true,
          reference: true,
          projectId: true,
        },
      });

      if (existingCustomer) {
        return {
          available: false,
          exists: true,
          reason: 'This email is already registered to a member.',
          existingMember:
            existingCustomer.projectId === ctx.projectId
              ? {
                  name: existingCustomer.name,
                  reference: existingCustomer.reference,
                  sameProject: true,
                }
              : null,
        };
      }

      // Check User table
      const existingUser = await db.user.findUnique({
        where: { email: rawEmail },
        select: { id: true, name: true, accountType: true },
      });

      if (existingUser) {
        return {
          available: false,
          exists: true,
          reason: 'This email is already associated with an existing user account.',
          existingMember: null,
        };
      }

      return {
        available: true,
        exists: false,
        reason: 'Email is available for registration.',
        existingMember: null,
      };
    },
  );
  endpoint(
    app,
    'get',
    root + '/customers',
    {
      permission: 'customers.read',
      summary: 'Search customers by name, phone or authorized identity',
      query: pageQuery.extend({
        identity: z.string().max(40).optional(),
        group: z.enum(customerGroups).optional(),
      }),
    },
    async (ctx, _b, q) => {
      if (q.identity)
        requireState(
          ctx.actor.permissions.has('customers.view_sensitive'),
          'FORBIDDEN',
          'Sensitive search permission is required.',
          403,
        );
      if (q.group)
        requireState(
          ctx.actor.permissions.has('bookings.read'),
          'FORBIDDEN',
          'Booking access is required to filter customer portfolios.',
          403,
        );
      if (ctx.actor.permissions.has('bookings.read')) {
        const index = await customerDirectoryPage(
          ctx,
          q,
          q.identity ? identityHash(q.identity) : undefined,
        );
        const customers = await db.customer.findMany({
          where: { projectId: ctx.projectId, id: { in: index.ids } },
          select: publicCustomer,
        });
        const byId = new Map(customers.map((c) => [c.id, c]));
        const items = index.ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
        return {
          ...paged(await withCustomerPortfolio(ctx, items), index.total, q),
          groups: index.groups,
        };
      }
      const where: Prisma.CustomerWhereInput = {
        projectId: ctx.projectId,
        ...(q.identity ? { identityHash: identityHash(q.identity) } : {}),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { fatherName: { contains: q.search, mode: 'insensitive' } },
                { phone: { contains: q.search } },
              ],
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        db.customer.findMany({
          where,
          select: publicCustomer,
          ...pagination(q),
          orderBy: { createdAt: q.sort },
        }),
        db.customer.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'get',
    root + '/customers/:id',
    {
      permission: 'customers.read',
      summary: 'Customer profile, nominees and historical property ownership',
    },
    async (ctx, _b, _q, req) => {
      const customer = found(
        await db.customer.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
          select: {
            ...publicCustomer,
            contacts: true,
            nominees: true,
            owners: {
              include: {
                booking: { select: { id: true, reference: true, status: true, total: true } },
              },
            },
          },
        }),
      );
      return (await withCustomerPortfolio(ctx, [customer]))[0];
    },
  );
  endpoint(
    app,
    'get',
    root + '/customers/:id/identity',
    { permission: 'customers.view_sensitive', summary: 'Reveal identity with audited access' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const c = found(
          await tx.customer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        await audit(tx, ctx, 'customer.identity_viewed', c.id);
        return { identity: decrypt(c.identityEncrypted) };
      }),
  );
  endpoint(
    app,
    'patch',
    root + '/customers/:id',
    {
      permission: 'customers.update',
      summary: 'Update customer contact details and portal access',
      body: customerBody.omit({ identity: true }).partial(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const current = found(
          await tx.customer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        const enabled = b.portalAccessEnabled ?? current.portalAccessEnabled;
        const email = b.email === undefined ? current.email : b.email;
        requireState(
          !enabled || Boolean(email?.trim()),
          'CUSTOMER_EMAIL_REQUIRED',
          'Email is required when customer portal access is enabled.',
          422,
        );
        const changedEmail =
          b.email !== undefined &&
          b.email?.trim().toLowerCase() !== current.email?.trim().toLowerCase();
        requireState(
          !changedEmail || !current.portalUserId || !enabled,
          'PORTAL_EMAIL_CHANGE_REQUIRES_DISABLE',
          'Disable portal access before changing the login email, then enable it again.',
          422,
        );
        if (b.portalAccessEnabled === false || (changedEmail && current.portalUserId))
          await tx.customerInvitation.updateMany({
            where: { customerId: current.id, usedAt: null, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        // A portal photo is shared with the account and can originate in another
        // linked project. Keeping that existing photo must not fail contact edits.
        if (b.photoId !== current.photoId) await requireImage(tx, ctx, b.photoId, 'CUSTOMER');
        const result = await tx.customer.update({
          where: { id: id(req) },
          data: { ...b, ...(changedEmail && current.portalUserId ? { portalUserId: null } : {}) },
          select: publicCustomer,
        });
        if (current.portalUserId && (!enabled || changedEmail)) {
          const remaining = await tx.customer.count({
            where: { portalUserId: current.portalUserId, portalAccessEnabled: true },
          });
          if (!remaining)
            await tx.session.updateMany({
              where: { userId: current.portalUserId, revokedAt: null },
              data: { revokedAt: new Date() },
            });
        }
        if (enabled && (!current.portalUserId || changedEmail) && email) {
          const existing = await tx.user.findUnique({ where: { email } });
          requireState(
            !existing || (existing.accountType === 'CUSTOMER' && existing.active),
            'EMAIL_UNAVAILABLE',
            'This email belongs to a staff or disabled account. Use another address.',
            409,
          );
          if (!existing) {
            const portalPassword = generateCustomerPassword();
            const issuedAt = new Date();
            const user = await tx.user.create({
              data: {
                name: result.name,
                email,
                passwordHash: await passwordHash(portalPassword),
                accountType: 'CUSTOMER',
                credentialsIssuedAt: issuedAt,
              },
            });
            await tx.customer.update({ where: { id: result.id }, data: { portalUserId: user.id } });
            if (result.photoId) await setCustomerProfilePhoto(tx, user.id, result.photoId);
            await queueCredentials(tx, result.id, portalPassword, issuedAt);
          }
        }
        if (
          current.portalUserId &&
          enabled &&
          !changedEmail &&
          b.photoId !== undefined &&
          b.photoId !== current.photoId
        )
          await setCustomerProfilePhoto(tx, current.portalUserId, b.photoId);
        await audit(tx, ctx, 'customer.updated', id(req));
        return result;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/customers/:id/nominees',
    {
      permission: 'customers.update',
      summary: 'Add customer nominee',
      body: z
        .object({
          name: z.string().min(2).max(200),
          relationship: z.string().max(100),
          phone: z.string().max(30),
        })
        .strict(),
    },
    async (ctx, b, _q, req) => {
      found(await db.customer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }));
      return db.customerNominee.create({ data: { ...b, customerId: id(req) } });
    },
  );
}
