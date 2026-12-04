import { fail } from './errors.js';

export function valueObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(400, 'invalid_request', 'Provide an object for this action.');
  }
  return raw as Record<string, unknown>;
}

export function uuid(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(raw)) {
    fail(400, 'invalid_id', 'The requested record has an invalid ID.');
  }
  return raw;
}

export function identifier(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(raw)) {
    fail(400, 'invalid_id', 'The requested record has an invalid ID.');
  }
  return raw;
}

export function textValue(raw: unknown, min: number, max: number): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const length = [...value].length;
  if (length < min || length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    fail(400, 'invalid_text', `Enter text between ${min} and ${max} characters.`);
  }
  return value;
}

export function booleanValue(raw: unknown): boolean {
  if (typeof raw !== 'boolean') fail(400, 'invalid_choice', 'Choose a valid response.');
  return raw;
}
