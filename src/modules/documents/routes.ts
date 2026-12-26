import type { Express, RequestHandler } from 'express';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import { documentMime } from './file-validation.js';
import { z } from 'zod';
import { db, transaction } from '../../database/client.js';
import {
  endpoint,
  uuid,
  id,
  pageQuery,
  paginationQuery,
  paged,
  pagination,
} from '../../common/http.js';
import { authenticate } from '../auth/service.js';
import { found, requireState } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { audit, outbox, json } from '../../common/operations.js';
import { deleteObject, putObject, signedDownload } from '../../integrations/storage.js';
const root = '/projects/:projectId';
export function documentRoutes(app: Express) {
  // Authenticate and authorize before accepting multipart bytes.
  const fileWriteGate: RequestHandler = async (req, _res, next) => {
    const actor = await authenticate(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
    requireState(
      actor.permissions.has('documents.manage'),
      'FORBIDDEN',
      'Document upload permission is required.',
      403,
    );
    const projectId = uuid.parse(req.params.projectId);
    found(
      await db.userProjectAccess.findUnique({
        where: { userId_projectId: { userId: actor.id, projectId } },
      }),
    );
    next();
  };
  const fileUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5, parts: 6 },
  }).single('file');
  app.post('/api/v1' + root + '/documents', fileWriteGate, fileUpload);
  app.post('/api/v1' + root + '/documents/:id/file', fileWriteGate, fileUpload);
  endpoint(
    app,
    'post',
    root + '/documents',
    {
      permission: 'documents.manage',
      summary: 'Upload validated PDF, JPEG or PNG to private storage; 10 MiB maximum',
      multipart: true,
      body: z
        .object({
          name: z
            .string()
            .trim()
            .min(1)
            .max(180)
            // Reject control characters and path separators in download names.
            // eslint-disable-next-line no-control-regex
            .regex(/^[^\\/\x00-\x1f]+$/),
          customerId: uuid.optional(),
          nomineeId: uuid.optional(),
          bookingId: uuid.optional(),
          userId: uuid.optional(),
          audience: z
            .enum(['STAFF_ONLY', 'SELECTED_CUSTOMER', 'ALL_PROJECT_CUSTOMERS'])
            .default('STAFF_ONLY'),
        })
        .strict(),
      status: 201,
    },
    async (ctx, b, _q, req) => {
      const { audience, ...fields } = b;
      if (b.nomineeId) {
        requireState(
          b.customerId &&
            !b.bookingId &&
            audience === 'STAFF_ONLY' &&
            ctx.actor.permissions.has('customers.view_sensitive') &&
            ctx.actor.permissions.has('customers.update'),
          'PRIVATE_NOMINEE',
          'Nominee documents require private customer access.',
          403,
        );
        found(
          await db.customerNominee.findFirst({
            where: {
              id: b.nomineeId,
              customerId: b.customerId,
              customer: { projectId: ctx.projectId },
            },
          }),
        );
      }
      if (b.userId) {
        requireState(
          ctx.actor.permissions.has('users.manage'),
          'FORBIDDEN',
          'Administrator access is required for staff documents.',
          403,
        );
        requireState(
          audience === 'STAFF_ONLY' && !b.customerId && !b.bookingId,
          'PRIVATE_DOCUMENT_OWNER',
          'Staff documents cannot be shared with customers.',
          422,
        );
        found(
          await db.user.findFirst({
            where: {
              id: b.userId,
              accountType: 'STAFF',
              projects: { some: { projectId: ctx.projectId } },
            },
          }),
        );
      }
      requireState(
        audience !== 'ALL_PROJECT_CUSTOMERS' || (!b.customerId && !b.bookingId),
        'PRIVATE_DOCUMENT_OWNER',
        'A document for all project customers cannot be linked to a private customer or booking.',
        422,
      );
      requireState(
        audience !== 'SELECTED_CUSTOMER' || b.customerId || b.bookingId,
        'DOCUMENT_CUSTOMER_REQUIRED',
        'Select a customer or booking for this document.',
        422,
      );
      if (audience === 'SELECTED_CUSTOMER' && b.customerId)
        requireState(
          ctx.actor.permissions.has('customers.view_sensitive'),
          'FORBIDDEN',
          'Sensitive customer document permission is required.',
          403,
        );
      const file = found(req.file);
      const extension = path.extname(file.originalname).toLowerCase();
      const finalMime = await documentMime(file.originalname, file.buffer);
      if (b.customerId)
        found(
          await db.customer.findFirst({ where: { id: b.customerId, projectId: ctx.projectId } }),
        );
      if (b.bookingId) {
        const booking = found(
          await db.booking.findFirst({
            where: { id: b.bookingId, unit: { projectId: ctx.projectId } },
          }),
        );
        if (b.customerId)
          requireState(
            (await db.bookingOwner.count({
              where: { bookingId: booking.id, customerId: b.customerId },
            })) > 0,
            'DOCUMENT_OWNER_MISMATCH',
            'The customer is not an owner of this booking.',
            422,
          );
      }
      if (env.MALWARE_SCAN_URL) {
        const scan = await fetch(env.MALWARE_SCAN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            Authorization: `Bearer ${env.PROVIDER_TOKEN ?? ''}`,
          },
          body: new Uint8Array(file.buffer),
          signal: AbortSignal.timeout(30000),
        });
        requireState(
          scan.ok && ((await scan.json()) as { clean?: boolean }).clean === true,
          'FILE_SCAN_REJECTED',
          'The uploaded file was not cleared by the scanner.',
          422,
        );
      }
      const key = `projects/${ctx.projectId}/documents/${randomUUID()}${extension}`;
      await putObject(key, file.buffer, finalMime);
      return transaction(async (tx) => {
        const document = await tx.document.create({
          data: {
            ...fields,
            allProjectCustomers: audience === 'ALL_PROJECT_CUSTOMERS',
            portalVisible: audience !== 'STAFF_ONLY',
            projectId: ctx.projectId,
            key,
            name: b.name.toLowerCase().endsWith(extension) ? b.name : b.name + extension,
            mime: finalMime,
            size: file.size,
            sha256: createHash('sha256').update(file.buffer).digest('hex'),
            uploadedBy: ctx.actor.id,
          },
        });
        await audit(tx, ctx, 'document.uploaded', document.id);
        return document;
      });
    },
  );
  endpoint(
    app,
    'get',
    root + '/documents',
    {
      permission: 'documents.read',
      summary: 'List private document metadata',
      query: pageQuery.extend({
        customerId: uuid.optional(),
        bookingId: uuid.optional(),
        userId: uuid.optional(),
      }),
    },
    async (ctx, _b, q) => {
      const where = {
        projectId: ctx.projectId,
        ...(q.customerId ? { customerId: q.customerId } : {}),
        ...(q.bookingId ? { bookingId: q.bookingId } : {}),
        ...(q.userId ? { userId: q.userId } : {}),
      };
      const [items, total] = await Promise.all([
        db.document.findMany({ where, ...pagination(q), orderBy: { createdAt: q.sort } }),
        db.document.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'patch',
    root + '/documents/:id',
    {
      permission: 'documents.manage',
      summary: 'Edit a document name',
      body: z
        .object({
          name: z
            .string()
            .trim()
            .min(1)
            .max(180)
            // eslint-disable-next-line no-control-regex
            .regex(/^[^\\/\x00-\x1f]+$/),
        })
        .strict(),
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        const document = found(
          await tx.document.findFirst({
            where: { id: id(req), projectId: ctx.projectId },
          }),
        );
        if (document.userId)
          requireState(
            ctx.actor.permissions.has('users.manage'),
            'FORBIDDEN',
            'Administrator access is required for staff documents.',
            403,
          );
        if (document.customerId)
          requireState(
            ctx.actor.permissions.has('customers.view_sensitive'),
            'FORBIDDEN',
            'Sensitive customer document permission is required.',
            403,
          );
        const extension = path.extname(document.name);
        const name = b.name.toLowerCase().endsWith(extension.toLowerCase())
          ? b.name
          : b.name + extension;
        const updated = await tx.document.update({ where: { id: document.id }, data: { name } });
        await audit(tx, ctx, 'document.updated', document.id, { name });
        return updated;
      }),
  );
  endpoint(
    app,
    'post',
    root + '/documents/:id/file',
    {
      permission: 'documents.manage',
      summary: 'Replace an uploaded document file',
      multipart: true,
      body: z
        .object({
          name: z
            .string()
            .trim()
            .min(1)
            .max(180)
            // eslint-disable-next-line no-control-regex
            .regex(/^[^\\/\x00-\x1f]+$/),
        })
        .strict(),
    },
    async (ctx, b, _q, req) => {
      const document = found(
        await db.document.findFirst({
          where: { id: id(req), projectId: ctx.projectId },
        }),
      );
      requireState(
        !(await db.expenseAttachment.count({
          where: { documentId: document.id, expense: { status: { not: 'DRAFT' } } },
        })),
        'DOCUMENT_ATTACHED_TO_POSTED_EXPENSE',
        'This file is part of a posted expense record. Upload a new version as a separate document.',
        409,
      );
      if (document.userId)
        requireState(
          ctx.actor.permissions.has('users.manage'),
          'FORBIDDEN',
          'Administrator access is required for staff documents.',
          403,
        );
      if (document.customerId)
        requireState(
          ctx.actor.permissions.has('customers.view_sensitive'),
          'FORBIDDEN',
          'Sensitive customer document permission is required.',
          403,
        );
      const file = found(req.file);
      const extension = path.extname(file.originalname).toLowerCase();
      const mime = await documentMime(file.originalname, file.buffer);
      if (env.MALWARE_SCAN_URL) {
        const scan = await fetch(env.MALWARE_SCAN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            Authorization: `Bearer ${env.PROVIDER_TOKEN ?? ''}`,
          },
          body: new Uint8Array(file.buffer),
          signal: AbortSignal.timeout(30000),
        });
        requireState(
          scan.ok && ((await scan.json()) as { clean?: boolean }).clean === true,
          'FILE_SCAN_REJECTED',
          'The uploaded file was not cleared by the scanner.',
          422,
        );
      }
      const oldExtension = path.extname(document.name);
      const label =
        oldExtension && b.name.toLowerCase().endsWith(oldExtension.toLowerCase())
          ? b.name.slice(0, -oldExtension.length)
          : b.name;
      const name = label.toLowerCase().endsWith(extension) ? label : label + extension;
      const key = `projects/${ctx.projectId}/documents/${randomUUID()}${extension}`;
      await putObject(key, file.buffer, mime);
      try {
        return await transaction(async (tx) => {
          requireState(
            !(await tx.expenseAttachment.count({
              where: { documentId: document.id, expense: { status: { not: 'DRAFT' } } },
            })),
            'DOCUMENT_ATTACHED_TO_POSTED_EXPENSE',
            'This file is part of a posted expense record. Upload a new version as a separate document.',
            409,
          );
          const updated = await tx.document.update({
            where: { id: document.id, key: document.key },
            data: {
              name,
              key,
              mime,
              size: file.size,
              sha256: createHash('sha256').update(file.buffer).digest('hex'),
              uploadedBy: ctx.actor.id,
            },
          });
          await audit(tx, ctx, 'document.replaced', document.id);
          await outbox(tx, 'storage-delete', { key: document.key });
          return updated;
        });
      } catch (error) {
        await deleteObject(key).catch(() => undefined);
        throw error;
      }
    },
  );
  endpoint(
    app,
    'delete',
    root + '/documents/:id',
    { permission: 'documents.manage', summary: 'Delete a document' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const document = found(
          await tx.document.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        if (document.userId)
          requireState(
            ctx.actor.permissions.has('users.manage'),
            'FORBIDDEN',
            'Administrator access is required for staff documents.',
            403,
          );
        if (document.customerId)
          requireState(
            ctx.actor.permissions.has('customers.view_sensitive'),
            'FORBIDDEN',
            'Sensitive customer document permission is required.',
            403,
          );
        requireState(
          !(await tx.expenseAttachment.count({ where: { documentId: document.id } })),
          'DOCUMENT_ATTACHED_TO_EXPENSE',
          'Remove this attachment from its draft expense before deleting the file.',
          409,
        );
        await tx.document.delete({ where: { id: document.id } });
        await audit(tx, ctx, 'document.deleted', document.id);
        await outbox(tx, 'storage-delete', { key: document.key });
        return { deleted: true };
      }),
  );
  endpoint(
    app,
    'get',
    '/users/:id/documents',
    { permission: 'users.manage', summary: 'List all documents for an employee' },
    async (_ctx, _b, _q, req) => {
      const documents = await db.document.findMany({
        where: { userId: id(req) },
        include: { project: { select: { id: true, name: true, code: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return documents;
    },
  );
  endpoint(
    app,
    'delete',
    '/users/:id/documents/:documentId',
    { permission: 'users.manage', summary: 'Delete an employee document' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const docId = uuid.parse(req.params.documentId);
        const document = found(
          await tx.document.findFirst({ where: { id: docId, userId: id(req) } }),
        );
        await tx.document.delete({ where: { id: document.id } });
        await audit(tx, ctx, 'document.deleted', document.id);
        await outbox(tx, 'storage-delete', { key: document.key });
        return { deleted: true };
      }),
  );
  endpoint(
    app,
    'get',
    root + '/documents/:id/download',
    { permission: 'documents.read', summary: 'Get audited short-lived private document download' },
    async (ctx, _b, _q, req) =>
      transaction(async (tx) => {
        const document = found(
          await tx.document.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        if (document.customerId)
          requireState(
            ctx.actor.permissions.has('customers.view_sensitive'),
            'FORBIDDEN',
            'Sensitive customer document permission is required.',
            403,
          );
        await audit(tx, ctx, 'document.downloaded', document.id);
        return { url: await signedDownload(document.key, document.name), expiresIn: 120 };
      }),
  );
  endpoint(
    app,
    'post',
    root + '/document-templates',
    {
      permission: 'documents.manage',
      summary: 'Create plain-text PDF template; allowed variables use {{name}} syntax',
      body: z
        .object({ name: z.string().min(2).max(100), body: z.string().min(10).max(20000) })
        .strict(),
    },
    async (ctx, b) =>
      transaction(async (tx) => {
        const latest = await tx.documentTemplate.findFirst({
          where: { projectId: ctx.projectId, name: b.name },
          orderBy: { version: 'desc' },
        });
        return tx.documentTemplate.create({
          data: { ...b, projectId: ctx.projectId, version: (latest?.version ?? 0) + 1 },
        });
      }),
  );
  endpoint(
    app,
    'get',
    root + '/document-templates',
    {
      permission: 'documents.read',
      summary: 'List versioned document templates',
      query: paginationQuery.extend({ search: z.string().max(200).optional() }),
    },
    async (ctx, _b, q) => {
      const where = {
        projectId: ctx.projectId,
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' as const } } : {}),
      };
      const [items, total] = await Promise.all([
        db.documentTemplate.findMany({
          where,
          orderBy: [{ name: q.sort }, { version: 'desc' }],
          ...pagination(q),
        }),
        db.documentTemplate.count({ where }),
      ]);
      return paged(items, total, q);
    },
  );
  endpoint(
    app,
    'post',
    root + '/document-templates/:id/generate',
    {
      permission: 'documents.manage',
      summary: 'Queue a PDF document for an authorized booking',
      body: z.object({ bookingId: uuid }).strict(),
      status: 202,
    },
    async (ctx, b, _q, req) =>
      transaction(async (tx) => {
        requireState(
          ctx.actor.permissions.has('reports.export'),
          'FORBIDDEN',
          'Export access is required to retrieve generated files.',
          403,
        );
        found(
          await tx.documentTemplate.findFirst({ where: { id: id(req), projectId: ctx.projectId } }),
        );
        found(
          await tx.booking.findFirst({
            where: { id: b.bookingId, unit: { projectId: ctx.projectId } },
          }),
        );
        const job = await tx.backgroundJob.create({
          data: {
            projectId: ctx.projectId,
            createdBy: ctx.actor.id,
            kind: 'DOCUMENT',
            payload: json({ templateId: id(req), bookingId: b.bookingId }),
          },
        });
        await outbox(tx, 'document', { jobId: job.id });
        return job;
      }),
  );
}
