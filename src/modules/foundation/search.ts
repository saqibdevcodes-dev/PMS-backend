import type { Express } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { endpoint } from '../../common/http.js';
import type { Context } from '../../common/context.js';
import { db } from '../../database/client.js';
import { letterSearchQuery } from '../documents/letter-records.js';

const suggestion = z.object({
  kind: z.enum(['customers', 'inventory', 'bookings', 'letters']),
  id: z.uuid(),
  title: z.string(),
  detail: z.string(),
  rank: z.number(),
});
const sql = Prisma.sql;

export async function searchProject(ctx: Context, query: string) {
  const term = query.trim().replace(/\s+/gu, ' ').toLowerCase();
  const single = term.length === 1;
  if (single && !/^\d$/.test(term)) return [];
  const escaped = term.replace(/[\\%_]/g, '\\$&');
  const prefix = escaped + '%';
  const partial = (term.length >= 3 ? '%' : '') + escaped.replace(/ /g, '%') + '%';
  const phone = /^[\d\s()+.-]+$/.test(term) && term.replace(/\D/g, '').length >= 4;
  const project = sql`${ctx.projectId}::uuid`;
  const can = (permission: string) => ctx.actor.permissions.has(permission);
  const customers = can('customers.read');
  const properties = can('inventory.read');
  const bookings = can('bookings.read');
  const groups: Prisma.Sql[] = [];

  const phonePrefix = sql`pms_search_phone(${term}) || '%'`;
  const phoneMatches = phone
    ? sql`OR pms_search_phone(c.phone) LIKE ${phonePrefix}
    OR pms_search_phone(c."secondaryPhone") LIKE ${phonePrefix}`
    : Prisma.empty;
  const customerHits = sql`
    SELECT c.id, c.name, c.reference,
      ${
        phone
          ? sql`CASE WHEN pms_search_phone(c."secondaryPhone") LIKE ${phonePrefix}
        THEN c."secondaryPhone" ELSE c.phone END`
          : sql`c.phone`
      } AS phone,
      CASE WHEN lower(c.reference) = ${term} OR lower(c.name) = ${term}
        OR lower(c.email) = ${term}
        ${phone ? sql`OR pms_search_phone(${term}) IN (pms_search_phone(c.phone), pms_search_phone(c."secondaryPhone"))` : Prisma.empty}
        THEN 0 WHEN lower(c.name) LIKE ${prefix} OR lower(c.reference) LIKE ${prefix}
        OR lower(c.email) LIKE ${prefix} ${phoneMatches} THEN 1 ELSE 2 END AS rank
    FROM "Customer" c WHERE c."projectId" = ${project} AND ${!single}
      AND (lower(c.name) LIKE ${partial} OR lower(c."fatherName") LIKE ${partial}
        OR lower(c.email) LIKE ${partial} OR lower(c.reference) LIKE ${prefix} ${phoneMatches})`;

  const location = sql`lower(u.number || ' ' || coalesce(u.block, '') || ' ' || coalesce(u.phase, '')
    || ' ' || coalesce(u.sector, '') || ' ' || coalesce(u.tower, ''))`;
  const locationTokens = term
    .split(' ')
    .map((word) => sql`${location} LIKE ${'%' + word.replace(/[\\%_]/g, '\\$&') + '%'}`);
  const unitHits = sql`
    SELECT u.id, u.number, u.block, u.phase, u.status,
      CASE WHEN lower(u.number) = ${term} THEN 0 WHEN lower(u.number) LIKE ${prefix} THEN 1 ELSE 2 END AS rank
    FROM "Unit" u WHERE u."projectId" = ${project}
      AND (lower(u.number) = ${term} ${!single ? sql`OR lower(u.number) LIKE ${prefix}` : Prisma.empty}
        ${term.length >= 3 ? sql`OR (${Prisma.join(locationTokens, ' AND ')})` : Prisma.empty})`;

  if (customers)
    groups.push(sql`(SELECT 'customers' AS kind, id, name AS title,
    concat_ws(' · ', phone, reference) AS detail, rank FROM customer_hits ORDER BY rank, name, id LIMIT 5)`);
  if (properties)
    groups.push(sql`(SELECT 'inventory' AS kind, id, number AS title,
    concat_ws(' · ', nullif(block,''), nullif(phase,''), status) AS detail, rank
    FROM unit_hits ORDER BY rank, number, id LIMIT 5)`);
  if (bookings)
    groups.push(sql`(SELECT 'bookings' AS kind, b.id, b.reference AS title,
    concat_ws(' · ', c.name, u.number, b."invoiceNumber") AS detail, min(hit.rank) AS rank
    FROM (
      SELECT id, CASE WHEN lower(reference) = ${term} OR lower("invoiceNumber") = ${term} THEN 0 ELSE 1 END AS rank
      FROM "Booking" WHERE lower(reference) LIKE ${single ? escaped : prefix}
        OR lower("invoiceNumber") LIKE ${single ? escaped : prefix}
      UNION ALL SELECT b.id, h.rank + 1 FROM customer_hits h JOIN "Booking" b ON b."customerId" = h.id
      UNION ALL SELECT o."bookingId", h.rank + 1 FROM customer_hits h JOIN "BookingOwner" o
        ON o."customerId" = h.id AND o."validTo" IS NULL
      UNION ALL SELECT b.id, h.rank + 1 FROM unit_hits h JOIN "Booking" b ON b."unitId" = h.id
    ) hit JOIN "Booking" b ON b.id = hit.id
    JOIN "Unit" u ON u.id = b."unitId" AND u."projectId" = ${project}
    JOIN "Customer" c ON c.id = b."customerId" AND c."projectId" = ${project}
    GROUP BY b.id, c.name, u.number ORDER BY rank, b.reference, b.id LIMIT 5)`);
  if (can('documents.manage'))
    groups.push(sql`(SELECT 'letters' AS kind, id, reference AS title,
    kind AS detail, CASE WHEN lower(reference) = ${term} THEN 0 ELSE 1 END AS rank
    FROM "LetterRecord" WHERE "projectId" = ${project} AND "deletedAt" IS NULL
      AND "searchTokens" @> ARRAY[${Prisma.join(letterSearchQuery(term).map((token) => sql`${token}`))}]::text[]
    ORDER BY rank, reference, id LIMIT 5)`);
  if (!groups.length) return [];
  return db.$queryRaw<z.infer<typeof suggestion>[]>(sql`
    WITH customer_hits AS (${customerHits}), unit_hits AS (${unitHits})
    SELECT * FROM (${Prisma.join(groups, ' UNION ALL ')}) AS suggestions
    ORDER BY rank, title, id`);
}

export function searchRoutes(app: Express) {
  endpoint(
    app,
    'get',
    '/projects/:projectId/search',
    {
      summary: 'Search permitted customers, properties, bookings and letters',
      query: z.object({ q: z.string().trim().min(1).max(120) }).strict(),
      response: z.array(suggestion),
    },
    async (ctx, _body, { q }) => searchProject(ctx, q),
  );
}
