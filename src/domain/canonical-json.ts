import { createHash } from 'node:crypto';

function serialize(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError('Canonical JSON does not accept NaN or Infinity');
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : serialize(item))).join(',') + ']';
  }
  if (kind === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + serialize(v)).join(',') + '}';
  }
  throw new TypeError(`Unsupported type in canonical JSON: ${kind}`);
}

export function canonicalJson(value: unknown): string {
  return serialize(value);
}

export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
