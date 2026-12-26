import { isDeepStrictEqual } from 'node:util';
import { landUnit, areaQuantity, positiveArea } from '../../common/land-area.js';
import type { Express } from 'express';
import { z } from 'zod';
import { Prisma, UnitStatus } from '@prisma/client';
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
  requireImage,
  requireGalleryImages,
  requireUnitImages,
  imageGrants,
} from '../images/service.js';
import { defaultAccounts } from '../finance/service.js';
import { scopedUnit, unitState } from '../inventory/service.js';
import { unitBody, unitFields } from '../inventory/schema.js';
import { plotTypes, isPlot, plotCapacity, requirePlotCapacity } from '../inventory/capacity.js';
import { emailUser, welcomeUser, webLink } from '../../common/notifications.js';
import { setCustomerProfilePhoto } from '../portal/profile-photo.js';
import { landTotals, projectLandUse, requireProjectLandUse } from './land-use.js';
import { deleteProject } from './delete-project.js';
import { throttle } from '../../integrations/redis.js';
import { generateCustomerPassword, queueCredentials } from '../portal/credentials.js';
import {
  customerDirectoryPage,
  customerGroups,
  withCustomerPortfolio,
  withUnitPortfolio,
} from './portfolio.js';

const projectSeller = z
  .object({
    id: uuid.optional(),
    name: z.string().trim().min(2).max(200).optional(),
    phone: z.string().trim().min(6).max(30).optional(),
  })
  .strict()
  .refine(
    (seller) => (seller.id ? !seller.name && !seller.phone : Boolean(seller.name && seller.phone)),
    'Choose an existing seller (purchase) or enter a new seller (purchase) name and phone number.',
  );
const landArea = positiveArea;
const wastageArea = areaQuantity;

async function configureProjectSeller(
  tx: import('../../database/client.js').Tx,
  ctx: import('../../common/context.js').Context,
  projectId: string,
  seller: z.infer<typeof projectSeller> | null | undefined,
) {
  if (seller === undefined) return;
  let defaultSellerId: string | null = null;
  if (seller) {
    const source = seller.id
      ? found(
          await tx.vendor.findFirst({
            where: {
              id: seller.id,
              category: { in: ['SELLER', 'MULTI_ROLE'] },
              project: { access: { some: { userId: ctx.actor.id } } },
            },
          }),
        )
      : null;
    // Seller ledgers remain project-scoped. Reusing a contact copies contact details only.
    const contact =
      source?.projectId === projectId
        ? source
        : await tx.vendor.create({
            data: {
              projectId,
              category: 'SELLER',
              name: source?.name ?? seller.name!,
              phone: source?.phone ?? seller.phone!,
              email: source?.email,
              address: source?.address ?? '',
            },
          });
    defaultSellerId = contact.id;
  }
  await tx.project.update({ where: { id: projectId }, data: { defaultSellerId } });
}

async function inventoryOverview(projectIds: string[]) {
  const groups = await db.unit.groupBy({
    by: ['projectId', 'status', 'type'],
    where: { projectId: { in: projectIds } },
    _count: true,
  });
  return (project: { id: string; plannedPlotCount: number | null }) => {
    const status: Record<string, number> = {};
    let plots = 0,
      availablePlots = 0,
      total = 0;
    for (const group of groups.filter((g) => g.projectId === project.id)) {
      status[group.status] = (status[group.status] ?? 0) + group._count;
      total += group._count;
      if (plotTypes.some((type) => type === group.type)) {
        plots += group._count;
        if (group.status === 'AVAILABLE') availablePlots += group._count;
      }
    }
    return {
      status,
      plots,
      total,
      availablePlots,
      remaining: project.plannedPlotCount == null ? null : project.plannedPlotCount - plots,
    };
  };
}
const nomineeBody = z
  .object({
    name: z.string().trim().min(2).max(200),
    relationship: z.string().trim().min(1).max(100),
    phone: z.string().trim().max(30).default(''),
    address: z.string().trim().max(500).default(''),
  })
  .strict();
const projectBody = z
  .object({
    name: z.string().trim().min(2).max(200),
    seller: projectSeller.nullable().optional(),
    licenseNumber: z.string().trim().max(160).optional(),
    ntn: z.string().trim().max(160).optional(),
    registrationNumber: z.string().trim().max(160).optional(),
    noticeBank: z.string().trim().max(160).optional(),
    noticeAccountTitle: z.string().trim().max(160).optional(),
    noticeAccount: z.string().trim().max(160).optional(),
    noticeIban: z.string().trim().max(160).optional(),
    printLogo: z.boolean().optional(),
    printProjectName: z.boolean().optional(),
    address: z.string().trim().max(500).default(''),
    phone: z.string().trim().max(30).default(''),
    email: z
      .string()
      .trim()
      .pipe(z.union([z.literal(''), z.email().toLowerCase()]))
      .default(''),
    logoId: uuid.nullable().optional(),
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
    purchasedArea: landArea.nullable().optional(),
    marlaSquareFeet: z
      .string()
      .regex(
        /^(?!0(?:\.0+)?$)(?:0|[1-9]\d{0,5})(?:\.\d{1,4})?$/,
        'Enter positive square feet per marla, up to four decimal places.',
      )
      .nullable()
      .optional(),
    nonPlotAreas: z
      .array(
        z
          .object({
            name: z.string().trim().min(2).max(100),
            area: wastageArea,
            unit: landUnit.optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    plannedPlotArea: landArea.optional(),
    plotAreaUnit: landUnit.optional(),
    ndcValidityDays: z.number().int().min(1).max(365).default(30),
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
      logoId: true,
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
    'delete',
    '/projects/:projectId',
    {
      permission: 'users.manage',
      summary: 'Delete a project and all its properties with the signed-in administrator password',
      body: z
        .object({
          password: z.string().min(1).max(128),
          confirmDeleteProperties: z.literal(true),
          expectedPropertyCount: z.number().int().min(0),
        })
        .strict(),
      response: z.object({
        deleted: z.boolean(),
        projectId: uuid,
        deletedProperties: z.number().int(),
      }),
    },
    async (ctx, body) => {
      requireState(
        await throttle(`project-delete:${ctx.actor.id}`, 5, 900),
        'RATE_LIMITED',
        'Too many deletion attempts. Try again later.',
        429,
      );
      requireState(
        await verifyUserPassword(ctx.actor.id, body.password),
        'INVALID_PASSWORD',
        'Incorrect administrator password.',
        401,
      );
      return deleteProject(ctx, body.expectedPropertyCount);
    },
  );
  endpoint(
    app,
    'get',
    '/project-sellers',
    {
      summary: 'Seller contacts from assigned projects for project setup',
      query: pageQuery,
      response: z.object({
        items: z.array(
          z.object({
            id: uuid,
            name: z.string(),
            phone: z.string(),
            projectId: uuid,
            project: z.object({ name: z.string() }),
          }),
        ),
        pagination: z.object({
          page: z.number(),
          limit: z.number(),
          total: z.number(),
          totalPages: z.number(),
        }),
      }),
    },
    async (ctx, _body, q) => {
      requireState(
        ctx.actor.permissions.has('projects.create') ||
          ctx.actor.permissions.has('projects.update'),
        'FORBIDDEN',
        'You do not have permission to configure project seller (purchase) contacts.',
        403,
      );
      const where = {
        category: { in: ['SELLER', 'MULTI_ROLE'] },
        project: { access: { some: { userId: ctx.actor.id } } },
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
      };
      const [items, total] = await Promise.all([
        db.vendor.findMany({
          where,
          ...pagination(q),
          orderBy: { name: 'asc' },
          select: {
            id: true,
            name: true,
            phone: true,
            projectId: true,
            project: { select: { name: true } },
          },
        }),
        db.vendor.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'get',
    '/projects',
    {
      permission: 'projects.read',
      summary: 'List assigned projects',
      query: pageQuery,
    },
    async (ctx, _b, q) => {
      const where = {
        access: { some: { userId: ctx.actor.id } },
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
      };
      const [items, total] = await Promise.all([
        db.project.findMany({ where, ...pagination(q), orderBy: { createdAt: q.sort } }),
        db.project.count({ where }),
      ]);
      const overview = await inventoryOverview(items.map((p) => p.id));
      return paged(
        items.map((item) => ({
          ...item,
          inventory: overview(item),
          landUse: projectLandUse(item),
        })),
        total,
        q,
      );
    },
  );
  endpoint(
    app,
    'post',
    '/projects',
    {
      permission: 'projects.create',
      summary: 'Create a project with account mappings and creator access',
      body: projectBody,
      status: 201,
    },
    async (ctx, body) =>
      transaction(async (tx) => {
        requireState(
          (body.plannedPlotCount === undefined && body.plannedPlotArea === undefined) ||
            (body.plannedPlotCount !== undefined &&
              body.plannedPlotArea !== undefined &&
              body.plotAreaUnit),
          'PLOT_PLAN_INCOMPLETE',
          'Enter the planned plot count, total area and area unit together.',
          422,
        );
        await requireImage(tx, ctx, body.logoId, 'PROJECT_LOGO');
        requireProjectLandUse({
          purchasedArea: body.purchasedArea ?? null,
          plannedPlotArea: body.plannedPlotArea ?? null,
          plotAreaUnit: body.plotAreaUnit ?? null,
          nonPlotAreas: body.nonPlotAreas ?? [],
          marlaSquareFeet: body.marlaSquareFeet ?? null,
        });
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
        const { seller, ...projectData } = body;
        const project = await tx.project.create({
          data: { ...projectData, ...gallery, code },
        });
        await tx.userProjectAccess.create({
          data: { userId: ctx.actor.id, projectId: project.id },
        });
        await defaultAccounts(tx, project.id);
        await configureProjectSeller(tx, ctx, project.id, seller);
        await audit(tx, { ...ctx, projectId: project.id }, 'project.created', project.id);
        const saved = await tx.project.findUniqueOrThrow({ where: { id: project.id } });
        return { ...saved, landUse: projectLandUse(saved, 0) };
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
        address: projectBody.shape.address.removeDefault().optional(),
        phone: projectBody.shape.phone.removeDefault().optional(),
        email: projectBody.shape.email.removeDefault().optional(),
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
        const plan = {
          purchasedArea:
            body.purchasedArea === undefined ? current.purchasedArea : body.purchasedArea,
          plannedPlotCount: body.plannedPlotCount ?? current.plannedPlotCount,
          plannedPlotArea: body.plannedPlotArea ?? current.plannedPlotArea,
          plotAreaUnit: body.plotAreaUnit ?? current.plotAreaUnit,
          nonPlotAreas: body.nonPlotAreas ?? current.nonPlotAreas,
          marlaSquareFeet:
            body.marlaSquareFeet === undefined ? current.marlaSquareFeet : body.marlaSquareFeet,
        };
        const unitChanged = plan.plotAreaUnit !== current.plotAreaUnit;
        if (unitChanged && current.plotAreaUnit) {
          requireState(
            (current.purchasedArea === null || body.purchasedArea !== undefined) &&
              (current.plannedPlotArea === null || body.plannedPlotArea !== undefined) &&
              (!(Array.isArray(current.nonPlotAreas) && current.nonPlotAreas.length) ||
                (body.nonPlotAreas !== undefined &&
                  body.nonPlotAreas.every((entry) => entry.unit))),
            'LAND_AREA_UNIT_CHANGE',
            'Re-enter the total and planned areas in the new project unit and confirm the unit of every wastage entry.',
            422,
          );
        }
        const landChanged =
          unitChanged ||
          plan.marlaSquareFeet !== current.marlaSquareFeet ||
          (plan.purchasedArea === null
            ? current.purchasedArea !== null
            : !current.purchasedArea?.eq(plan.purchasedArea)) ||
          !isDeepStrictEqual(plan.nonPlotAreas, current.nonPlotAreas);
        const planChanged =
          plan.plannedPlotCount !== current.plannedPlotCount ||
          (plan.plannedPlotArea !== null && !current.plannedPlotArea?.eq(plan.plannedPlotArea));
        if (landChanged) requireProjectLandUse(plan);
        if (landChanged || planChanged) {
          requireState(
            (plan.plannedPlotCount === null && plan.plannedPlotArea === null) ||
              (plan.plannedPlotCount !== null &&
                plan.plannedPlotArea !== null &&
                plan.plotAreaUnit),
            'PLOT_PLAN_INCOMPLETE',
            'Enter the planned plot count, total area and area unit together.',
            422,
          );
          const currentNet = landTotals(current).net;
          const nextNet = landTotals(plan).net;
          const releasesArea =
            !unitChanged &&
            !planChanged &&
            plan.marlaSquareFeet === current.marlaSquareFeet &&
            currentNet &&
            nextNet?.gte(currentNet);
          await requirePlotCapacity(tx, ctx.projectId, [], {
            plan,
            allowUnmatchedPlots:
              !landChanged || plan.purchasedArea === null || Boolean(releasesArea),
          });
        }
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
        await requireImage(tx, ctx, body.logoId, 'PROJECT_LOGO');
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
        const { seller, ...projectData } = body;
        const project = await tx.project.update({
          where: { id: ctx.projectId },
          data: { ...projectData, ...gallery },
        });
        await configureProjectSeller(tx, ctx, project.id, seller);
        await audit(tx, ctx, 'project.updated', project.id, body);
        const saved = await tx.project.findUniqueOrThrow({ where: { id: project.id } });
        return {
          ...saved,
          landUse: (await plotCapacity(tx, ctx.projectId, { plan: saved })).landUse,
        };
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
            defaultSeller: { select: { id: true, name: true, phone: true } },
            _count: { select: { units: true, plans: true } },
          },
        }),
      );
      const availableProperties = await db.unit.count({
        where: { projectId: ctx.projectId, status: 'AVAILABLE', price: { gt: 0 } },
      });
      return {
        ...project,
        inventory: (await inventoryOverview([project.id]))(project),
        availableProperties,
        landUse: (await plotCapacity(db, ctx.projectId, { plan: project })).landUse,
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
      summary: 'Project branding, restricted to assigned staff',
      response: z.object({
        id: uuid,
        name: z.string(),
        logoId: uuid.nullable(),
        printLogo: z.boolean(),
        printProjectName: z.boolean(),
      }),
    },
    async (ctx) => {
      requireState(
        [...imageGrants.PROJECT_LOGO.read, ...imageGrants.PROJECT_LOGO.write].some((permission) =>
          ctx.actor.permissions.has(permission),
        ),
        'FORBIDDEN',
        'You do not have permission to read project branding.',
        403,
      );
      const project = found(
        await db.project.findUnique({
          where: { id: ctx.projectId },
          select: {
            id: true,
            name: true,
            logoId: true,
            printLogo: true,
            printProjectName: true,
          },
        }),
      );
      return {
        id: project.id,
        name: project.name,
        logoId: project.logoId,
        printLogo: project.printLogo,
        printProjectName: project.printProjectName,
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
            projects: {
              some: { project: { access: { some: { userId: ctx.actor.id } } } },
            },
          },
          { id: ctx.actor.id },
          // Staff can be created before their first project assignment.
          ...(ctx.actor.isSuperAdmin ? [{ projects: { none: {} } }] : []),
        ],
        ...(q.search
          ? {
              AND: [
                {
                  OR: [
                    { name: { contains: q.search, mode: 'insensitive' } },
                    { email: { contains: q.search, mode: 'insensitive' } },
                    {
                      roles: {
                        some: { role: { name: { contains: q.search, mode: 'insensitive' } } },
                      },
                    },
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
          projectIds: z.array(uuid).max(100).default([]),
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
    'delete',
    '/users/:id',
    { permission: 'users.manage', summary: 'Delete an unused staff account' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const userId = id(req);
        requireState(
          ctx.actor.permissions.has('roles.manage'),
          'FORBIDDEN',
          'Managing staff access requires roles.manage.',
          403,
        );
        requireState(
          userId !== ctx.actor.id,
          'SELF_DELETION',
          'You cannot delete your own account.',
        );
        await lock(tx, 'User', userId);
        const shared = { project: { access: { some: { userId: ctx.actor.id } } } };
        const user = found(
          await tx.user.findFirst({
            where: {
              id: userId,
              accountType: 'STAFF',
              projects: { every: shared, ...(ctx.actor.isSuperAdmin ? {} : { some: shared }) },
            },
            select: {
              firstLoginAt: true,
              roles: { select: { role: { select: { name: true } } } },
              _count: {
                select: {
                  sessions: true,
                  resets: true,
                  ledgerEntries: true,
                  documents: true,
                  portalCustomers: true,
                },
              },
            },
          }),
        );
        requireState(
          !user.roles.some(({ role }) => role.name === 'Super Admin'),
          'PROTECTED_USER',
          'Super Admin accounts cannot be deleted.',
        );
        requireState(
          !user.firstLoginAt &&
            Object.values(user._count).every((count) => count === 0) &&
            !(await tx.expense.count({ where: { payeeId: userId } })) &&
            !(await tx.lead.count({ where: { assignedTo: userId } })) &&
            !(await tx.recoveryCase.count({ where: { assignedTo: userId } })) &&
            !(await tx.auditLog.count({ where: { actorId: userId } })),
          'USER_IN_USE',
          'This account has a sign-in or linked records. Use Deactivate account to preserve its history.',
        );
        // Keep delivery history and stop any pending welcome email for this account.
        const notices = await tx.notification.findMany({
          where: { userId },
          select: {
            id: true,
            channel: true,
            createdAt: true,
            deliveries: { select: { success: true, attemptedAt: true } },
          },
        });
        if (notices.length) {
          await tx.outbox.updateMany({
            where: {
              kind: 'notification',
              processedAt: null,
              OR: notices.map((n) => ({ payload: { path: ['notificationId'], equals: n.id } })),
            },
            data: { processedAt: new Date() },
          });
          await tx.notificationDelivery.deleteMany({ where: { notification: { userId } } });
          await tx.notification.deleteMany({ where: { userId } });
        }
        await tx.user.delete({ where: { id: userId } });
        await audit(tx, ctx, 'user.deleted', userId, { notices });
        return { deleted: true };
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
      summary: 'Edit role and permissions',
      body: z
        .object({
          name: z.string().trim().min(2).max(100).optional(),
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
        const role = found(await tx.role.findUnique({ where: { id: id(req) } }));
        requireState(
          role.name !== 'Super Admin',
          'PROTECTED_ROLE',
          'The administrator role is protected.',
        );
        if (b.name) await tx.role.update({ where: { id: role.id }, data: { name: b.name } });
        await tx.rolePermission.deleteMany({
          where: {
            roleId: id(req),
            permissionKey: {
              in: permissions.filter(
                (key) => !/^(crm|reservations|dealers|commissions|approvals)\./.test(key),
              ),
            },
          },
        });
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
  endpoint(
    app,
    'delete',
    '/roles/:id',
    { permission: 'roles.manage', summary: 'Delete an unassigned role' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const role = found(
          await tx.role.findUnique({
            where: { id: id(req) },
            include: { _count: { select: { users: true } } },
          }),
        );
        requireState(
          role.name !== 'Super Admin' && !role._count.users,
          'ROLE_IN_USE',
          'Reassign users before removing a role. The administrator role is protected.',
        );
        await tx.role.delete({ where: { id: role.id } });
        await audit(tx, ctx, 'role.deleted', role.id);
        return { revoked: true };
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
        const unit = await tx.unit.create({
          data: { ...b, ...gallery, projectId: ctx.projectId, status: 'AVAILABLE' },
        });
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
            data: { ...u, ...gallery, projectId: ctx.projectId, status: 'AVAILABLE' },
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
      body: z.object({ price: positiveMoney, charges: money.optional() }).strict(),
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
          data: { price: b.price, charges: b.charges ?? unit.charges },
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
          where: { unitId: unit.id, status: { not: 'CANCELLED' }, boughtBackAt: null },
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
            nominees: { orderBy: { name: 'asc' } },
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
      body: nomineeBody,
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        found(await tx.customer.findFirst({ where: { id: id(req), projectId: ctx.projectId } }));
        const saved = await tx.customerNominee.create({ data: { ...b, customerId: id(req) } });
        await audit(tx, ctx, 'nominee.created', saved.id);
        return saved;
      }),
  );
  endpoint(
    app,
    'get',
    root + '/customers/:id/plot-statement',
    {
      permission: 'reports.read',
      summary: 'Buyer property ledger with contract and receipt details',
      response: z.record(z.string(), z.unknown()),
    },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('customers.read'),
          'FORBIDDEN',
          'Customer access required.',
          403,
        );
        const customer = found(
          await tx.customer.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
            select: {
              name: true,
              reference: true,
              phone: true,
              address: true,
              identityLast4: true,
              project: {
                select: { name: true, currency: true, marlaSquareFeet: true, timezone: true },
              },
            },
          }),
        );
        const bookings = await tx.booking.findMany({
          where: {
            unit: { projectId: ctx.projectId },
            customerId: id(req),
            status: 'CONFIRMED',
            boughtBackAt: null,
          },
          select: {
            id: true,
            reference: true,
            invoiceNumber: true,
            brokerName: true,
            createdAt: true,
            total: true,
            downPayment: true,
            status: true,
            unit: {
              select: { number: true, type: true, size: true, measurementUnit: true, block: true },
            },
            payments: {
              where: { status: 'CLEARED' },
              select: {
                id: true,
                method: true,
                amount: true,
                paidAt: true,
                receipt: { select: { reference: true } },
                allocations: {
                  where: { reversedAt: null },
                  select: { installment: { select: { label: true } } },
                },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        });
        return { customer, project: customer.project, bookings };
      }),
  );
  const nomineePath = root + '/customers/:id/nominees/:nomineeId';
  endpoint(
    app,
    'patch',
    nomineePath,
    { permission: 'customers.update', summary: 'Edit customer nominee', body: nomineeBody },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const nominee = found(
          await tx.customerNominee.findFirst({
            where: {
              id: uuid.parse(req.params.nomineeId),
              customerId: id(req),
              customer: { projectId: ctx.projectId },
            },
          }),
        );
        const saved = await tx.customerNominee.update({ where: { id: nominee.id }, data: b });
        await audit(tx, ctx, 'nominee.updated', saved.id);
        return saved;
      }),
  );
  endpoint(
    app,
    'delete',
    nomineePath,
    { permission: 'customers.update', summary: 'Remove customer nominee' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const nominee = found(
          await tx.customerNominee.findFirst({
            where: {
              id: uuid.parse(req.params.nomineeId),
              customerId: id(req),
              customer: { projectId: ctx.projectId },
            },
            include: { _count: { select: { documents: true } } },
          }),
        );
        requireState(
          !nominee._count.documents,
          'NOMINEE_FILES',
          'Remove the private documents linked to this nominee first.',
        );
        await tx.customerNominee.delete({ where: { id: nominee.id } });
        await audit(tx, ctx, 'nominee.deleted', nominee.id);
        return { revoked: true };
      }),
  );
}
