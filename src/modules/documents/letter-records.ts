import { createHmac } from 'node:crypto';
import { env } from '../../config/env.js';
import { decrypt } from '../../common/security.js';

export function letterContent(content: unknown): Record<string, unknown> {
  const data = content as Record<string, unknown>;
  return typeof data.sealedForm === 'string' ? JSON.parse(decrypt(data.sealedForm)) : data;
}
const valuesOf = (value: unknown) =>
  value && typeof value === 'object' ? Object.values(value) : [];

function words(value: string) {
  return (
    value
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
const token = (value: string) =>
  createHmac('sha256', env.IDENTITY_HASH_KEY)
    .update('letter-search:' + value)
    .digest('hex');

// Index prefixes without exposing the encrypted form's personal details in plaintext.
export function letterSearchTokens(reference: string, kind: string, content: unknown) {
  const data = letterContent(content);
  const values = [
    reference,
    kind,
    data.booking ?? '',
    data.title ?? '',
    ...valuesOf(data.customer),
    ...valuesOf(data.values),
  ].filter((v): v is string => typeof v === 'string');
  const terms = new Set(values.flatMap(words));
  for (const value of values) {
    if (/^[+\d\s().-]+$/.test(value)) terms.add(value.replace(/\D/g, ''));
  }
  const prefixes = new Set<string>();
  for (const word of terms) {
    for (let size = 1; size <= Math.min(word.length, 64); size++)
      prefixes.add(token(word.slice(0, size)));
  }
  return [...prefixes];
}

export function letterSearchQuery(value: string) {
  const normalized = value.trim();
  const terms = /^[+\d\s().-]+$/.test(normalized)
    ? [normalized.replace(/\D/g, '')]
    : words(normalized);
  return terms.length
    ? [...new Set(terms.map((word) => token(word.slice(0, 64))))]
    : [token('unsearchable:' + normalized)];
}
