import { afterAll, describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { routeDocs } from '../src/common/http.js';
import { buildOpenApi } from '../src/docs/openapi.js';
import { db } from '../src/database/client.js';
import { redis } from '../src/integrations/redis.js';
import { storage } from '../src/integrations/storage.js';

const app = createApp();
const spec = buildOpenApi();

afterAll(async () => {
  await db.$disconnect();
  redis.disconnect();
  storage.destroy();
});

describe('generated API contract', () => {
  it('publishes project-only models, auth claims, routes and image purposes', () => {
    const serialized = JSON.stringify(spec);
    for (const retired of [
      'CompanyMemberRole',
      'CompanyMember',
      'Company',
      'companyId',
      'companyName',
      'COMPANY_LOGO',
      '/companies',
    ])
      expect(serialized).not.toContain(retired);
    expect(spec.components.schemas.Project).toMatchObject({
      properties: {
        address: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        logoId: expect.anything(),
      },
    });
  });
  it('exposes the built revision for production deployment verification', async () => {
    const revision = 'a'.repeat(40);
    vi.stubEnv('RELEASE_REVISION', revision);
    try {
      const response = await request(app).get('/health/live').expect(200);
      expect(response.body).toEqual({ status: 'ok', revision });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('preserves model list cardinality and enum choices', () => {
    expect(spec.components.schemas.User).toMatchObject({
      properties: { projects: { type: 'array' }, roles: { type: 'array' } },
    });
    expect(spec.components.schemas.Approval).toMatchObject({
      properties: {
        permissions: { type: 'array', items: { type: 'string' } },
        status: {
          type: 'string',
          enum: expect.arrayContaining(['PENDING', 'APPROVED', 'REJECTED']),
        },
      },
    });
  });
  it('documents every registered operation exactly once', () => {
    const documented = Object.entries(spec.paths).flatMap(([path, methods]) =>
      Object.keys(methods).map((method) => method + ' ' + path),
    );
    expect(documented.length).toBe(routeDocs.length);
    expect(new Set(documented).size).toBe(documented.length);
    expect(spec.paths['/projects/{projectId}/payments/{id}/allocate-advance']).toBeDefined();
    expect(spec.paths['/auth/native/refresh']).toBeDefined();
  });

  it('resolves all schema references in requests and responses', () => {
    const references = [
      ...JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/([^"/]+)"/g),
    ];
    expect(references.length).toBeGreaterThan(100);
    for (const [, name] of references) expect(spec.components.schemas, name).toHaveProperty(name!);
  });

  it('keeps every project operation authenticated and permission scoped', () => {
    const projectRoutes = routeDocs.filter((route) =>
      route.path.startsWith('/projects/:projectId'),
    );
    expect(projectRoutes.length).toBeGreaterThan(70);
    for (const route of projectRoutes) {
      expect(route.public, route.path).not.toBe(true);
      // Approval handlers check the requested operation's permission inside the transaction.
      const operationPermission = [
        '/projects/:projectId/approvals/:id/decide',
        '/projects/:projectId/approvals/:id/resubmit',
        // Non-sensitive branding is available to all assigned staff for their documents.
        '/projects/:projectId/branding',
        // Form permissions depend on the selected letter kind and are checked in the handler.
        '/projects/:projectId/letters',
      ].includes(route.path);
      const handlerPermission =
        (route.method === 'get' && route.path === '/projects/:projectId/search') ||
        (route.method === 'patch' && route.path === '/projects/:projectId/letters/:id');
      expect(
        Boolean(route.permission) || operationPermission || handlerPermission,
        route.path,
      ).toBe(true);
    }
  });

  it('does not publish secret or internal database fields', () => {
    const schemas = JSON.stringify(spec.components.schemas);
    for (const field of [
      'passwordHash',
      'identityEncrypted',
      'identityHash',
      'pushToken',
      'createdTransaction',
    ]) {
      expect(schemas).not.toContain('"' + field + '"');
    }
  });

  it('describes exact money as strings and multipart uploads as binary', () => {
    expect(spec.components.schemas.Money).toMatchObject({ type: 'string' });
    expect(spec.paths['/projects/{projectId}/documents']?.post).toMatchObject({
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: {
              properties: { file: { type: 'string', format: 'binary' } },
              required: expect.arrayContaining(['file']),
            },
          },
        },
      },
    });
  });

  it('requires idempotency keys on collection creation and verification', () => {
    for (const path of [
      '/projects/{projectId}/payments',
      '/projects/{projectId}/payments/{id}/verify',
    ]) {
      expect(spec.paths[path]?.post).toMatchObject({
        parameters: expect.arrayContaining([
          expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
        ]),
      });
    }
  });

  it('documents a customer-only photo upload and no retired workflow routes', () => {
    expect(routeDocs.find((route) => route.path === '/portal/profile/photo')).toMatchObject({
      audience: 'customer',
      multipart: true,
    });
    expect(spec.paths['/portal/profile/photo']?.post).toMatchObject({
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: {
              properties: { file: { type: 'string', format: 'binary' } },
              required: expect.arrayContaining(['file']),
            },
          },
        },
      },
    });
    expect(
      routeDocs.find((route) => route.path === '/projects/:projectId/reservations/:id/release'),
    ).toBeUndefined();
    expect(
      routeDocs.filter((route) =>
        /\/(leads|approvals|approval-policies|reservations)(\/|$)/.test(route.path),
      ),
    ).toHaveLength(0);
    expect(
      routeDocs.find(
        (route) => route.path === '/projects/:projectId/dealers' && route.method === 'post',
      ),
    ).toMatchObject({ permission: 'dealers.manage' });
  });
});
