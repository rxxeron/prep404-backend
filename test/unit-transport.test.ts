// Production refuses unencrypted or unverified connections to Postgres and Redis.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTransport } from '../packages/platform/src/runtime.ts';

test('transport: production needs verified Postgres TLS and Redis TLS; development does not', () => {
  const prod = { NODE_ENV: 'production' };
  assert.throws(() => checkTransport({ ...prod, DATABASE_URL: 'postgres://a@h/d', REDIS_URL: 'rediss://r' }), /sslmode=verify-full/);
  assert.throws(() => checkTransport({ ...prod, DATABASE_URL: 'postgres://a@h/d?sslmode=require', REDIS_URL: 'rediss://r' }), /sslmode=verify-full/, 'require does not check the certificate');
  assert.throws(() => checkTransport({ ...prod, DATABASE_URL: 'postgres://a@h/d?sslmode=verify-full', REDIS_URL: 'redis://r' }), /rediss/);
  assert.doesNotThrow(() => checkTransport({ ...prod, DATABASE_URL: 'postgres://a@h/d?sslmode=verify-full', REDIS_URL: 'rediss://r' }));
  assert.doesNotThrow(() => checkTransport({ ...prod, DATABASE_URL: 'postgres://a@h/d', DATABASE_CA_FILE: '/ca.pem', REDIS_URL: 'rediss://r' }));
  assert.doesNotThrow(() => checkTransport({ DATABASE_URL: 'postgres://a@h/d', REDIS_URL: 'redis://r' }), 'local development');
  assert.throws(() => checkTransport({ TLS_REQUIRED: 'true', DATABASE_URL: 'postgres://a@h/d', REDIS_URL: 'redis://r' }), /verify-full/, 'can be forced on');
});
