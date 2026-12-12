// Field encryption for contact details (email, phone). A database dump, backup or archive shows only ciphertext.
//
//   seal(value)  → bytea: [key-id length][key id][12-byte IV][AES-256-GCM ciphertext][16-byte tag]
//                  the column name is bound in (AAD), so a phone ciphertext cannot be swapped into the email column
//   lookup(value)→ HMAC-SHA256 under a separate key: an exact-match search index ("blind index"), used for
//                  uniqueness and the support phone lookup; it can't be reversed without the key
//
// PII_KEYS: comma-separated id:base64 32-byte keys; the first encrypts, all decrypt (rotation keeps old ones).
// PII_LOOKUP_KEY: base64 32-byte key for the lookup hashes (changing it means recomputing them).
// Without keys a fixed development key is used, which is refused when NODE_ENV=production.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, createHash } from 'node:crypto';

export interface Pii {
  seal(value: string | null | undefined, field: string): Buffer | null;
  open(sealed: Buffer | Uint8Array | null | undefined, field: string): string | null;
  lookup(value: string | null | undefined, field: string): Buffer | null;
}

const key32 = (b64: string, what: string) => {
  const k = Buffer.from(b64, 'base64'); if (k.length !== 32) throw new Error(`${what} must be 32 bytes, base64`); return k;
};

export function createPii(keys: { id: string; key: Buffer }[], lookupKey: Buffer): Pii {
  if (!keys.length) throw new Error('at least one PII key is needed');
  if (new Set(keys.map((k) => k.id)).size !== keys.length) throw new Error('PII key ids must be unique');
  const byId = new Map(keys.map((k) => [k.id, k.key]));
  return {
    seal(value, field) {
      if (value == null) return null;
      const { id, key } = keys[0]; const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(field));
      const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
      const idb = Buffer.from(id);
      return Buffer.concat([Buffer.from([idb.length]), idb, iv, ct, c.getAuthTag()]);
    },
    open(sealed, field) {
      if (sealed == null) return null;
      const b = Buffer.from(sealed); const n = b[0]; const id = b.subarray(1, 1 + n).toString();
      const key = byId.get(id); if (!key) throw new Error(`PII key ${id} is not configured`);
      const iv = b.subarray(1 + n, 13 + n);
      const d = createDecipheriv('aes-256-gcm', key, iv); d.setAAD(Buffer.from(field)); d.setAuthTag(b.subarray(b.length - 16));
      return Buffer.concat([d.update(b.subarray(13 + n, b.length - 16)), d.final()]).toString('utf8');
    },
    lookup(value, field) {
      if (value == null) return null;
      return createHmac('sha256', lookupKey).update(`${field}\u0000${value}`).digest();
    },
  };
}

export function piiFromEnv(env: NodeJS.ProcessEnv = process.env): Pii {
  if (env.PII_KEYS && env.PII_LOOKUP_KEY) {
    const keys = env.PII_KEYS.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
      const [id, b64] = x.split(':'); if (!id || id.length > 32) throw new Error('PII key ids are 1-32 characters');
      return { id, key: key32(b64 ?? '', `PII key ${id}`) };
    });
    return createPii(keys, key32(env.PII_LOOKUP_KEY, 'PII_LOOKUP_KEY'));
  }
  if (env.NODE_ENV === 'production') throw new Error('PII_KEYS and PII_LOOKUP_KEY must be set in production');
  const dev = (s: string) => createHash('sha256').update(`prep404-dev-only:${s}`).digest();
  return createPii([{ id: 'dev', key: dev('enc') }], dev('lookup'));
}
