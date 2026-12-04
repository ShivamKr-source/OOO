import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Checkpoint } from './evaluator.js';

export function sealCheckpoint(key: Buffer, sessionId: string, checkpoint: Checkpoint) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(sessionId));
  return Buffer.concat([
    nonce, cipher.update(JSON.stringify(checkpoint), 'utf8'), cipher.final(), cipher.getAuthTag(),
  ]);
}

export function openCheckpoint(key: Buffer, sessionId: string, bytes: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(sessionId));
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([
    decipher.update(bytes.subarray(12, -16)), decipher.final(),
  ]).toString('utf8')) as Checkpoint;
}

type Delta = { kind: 'delta'; player: string; revision: number };
type Snapshot = {
  kind: 'snapshot'; player: string; revision: number;
  pilot: string; bbox: number[]; after: string; expires: number;
};

export function signCursor(secret: string, claims: Delta | Snapshot) {
  const data = Buffer.from(JSON.stringify({ v: 1, ...claims })).toString('base64url');
  const signature = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${signature}`;
}

export function readCursor<T extends Delta['kind'] | Snapshot['kind']>(
  secret: string, token: string, kind: T, player: string,
): Extract<Delta | Snapshot, { kind: T }> | undefined {
  if (!/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{43}$/.test(token) || token.length > 2048) return undefined;
  const [data, signature] = token.split('.');
  const expected = createHmac('sha256', secret).update(data).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  const claims = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  if (claims.v !== 1 || claims.kind !== kind || claims.player !== player) return undefined;
  return claims;
}
