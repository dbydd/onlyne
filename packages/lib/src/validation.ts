import { fail } from './core.ts';

export function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('invalid_request', `${field} must be a JSON object.`);
  return value as Record<string, unknown>;
}

/** Rejects keys this endpoint does not route on, so a typo cannot silently change meaning. */
export function shape(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  const object = record(value, field);
  for (const name of Object.keys(object)) {
    if (!keys.includes(name)) fail('invalid_request', `${field}.${name} is not a field this endpoint accepts.`);
  }
  return object;
}

export function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) fail('invalid_request', `${field} must be a non-empty string.`);
  return value;
}

export function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return string(value, field);
}

export function list<T>(value: unknown, field: string, item: (entry: unknown, at: string) => T): T[] {
  if (!Array.isArray(value)) fail('invalid_request', `${field} must be an array.`);
  return value.map((entry, index) => item(entry, `${field}[${index}]`));
}
