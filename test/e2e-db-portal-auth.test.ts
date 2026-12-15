import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createIdentity } from '../services/identity/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const sign = (sub: string, extra: Record<string, unknown> = {}) => new SignJWT(extra)
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite;
let identityDb: Db;
let identity: ReturnType<typeof createIdentity>;
const superAdminId = randomUUID();
const reviewerId = randomUUID();
const learnerId = randomUUID();

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  identityDb = pgliteDb(lite, 'identity');
  await identityDb.query(`INSERT INTO users (id) VALUES ($1), ($2), ($3)`, [superAdminId, reviewerId, learnerId]);
  await identityDb.query(`INSERT INTO staff_members (user_id, role, is_active) VALUES ($1, 'super_admin', true), ($2, 'reviewer', true)`, [superAdminId, reviewerId]);
  identity = createIdentity({
    db: identityDb,
    verify,
    dbPortal: {
      supabaseUrl: 'https://example.supabase.co',
      domain: 'db.prep404.app',
      viewerUser: 'admin',
      viewerPass: 'viewer-pass-123',
      cookieSecret: 'cookie-secret-abc',
    },
  });
});

test('db portal login enforces Google OAuth and active admin/super_admin role', async () => {
  // Unauthenticated HTML check redirects to Google login
  const unauthHtml = await identity.app.inject({ method: 'GET', url: '/_db_auth/check', headers: { accept: 'text/html' } });
  assert.equal(unauthHtml.statusCode, 302);
  assert.equal(unauthHtml.headers.location, '/_db_auth/login');

  // Unauthenticated JSON check returns 401
  const unauthApi = await identity.app.inject({ method: 'GET', url: '/_db_auth/check', headers: { 'x-forwarded-uri': '/api/info', accept: 'application/json' } });
  assert.equal(unauthApi.statusCode, 401);

  // Login page points directly to Supabase Google OAuth for db.prep404.app
  const loginRes = await identity.app.inject({ method: 'GET', url: '/_db_auth/login' });
  assert.equal(loginRes.statusCode, 200);
  assert.ok(loginRes.body.includes('provider=google'));
  assert.ok(loginRes.body.includes(encodeURIComponent('https://db.prep404.app/_db_auth/callback')));

  // Non-Google password sign-in even by super_admin is rejected (Google-only)
  const emailTok = await sign(superAdminId, { app_metadata: { provider: 'email', providers: ['email', 'google'] }, amr: [{ method: 'password' }] });
  const nonGoogleRes = await identity.app.inject({
    method: 'POST', url: '/_db_auth/session',
    headers: { 'content-type': 'application/json' },
    payload: { accessToken: emailTok },
  });
  assert.equal(nonGoogleRes.statusCode, 403);
  assert.equal(JSON.parse(nonGoogleRes.body).error, 'google_only');

  // Google sign-in by non-admin staff (reviewer) is rejected
  const reviewerTok = await sign(reviewerId, { app_metadata: { provider: 'google', providers: ['google'] }, amr: [{ method: 'oauth' }] });
  const reviewerRes = await identity.app.inject({
    method: 'POST', url: '/_db_auth/session',
    headers: { 'content-type': 'application/json' },
    payload: { accessToken: reviewerTok },
  });
  assert.equal(reviewerRes.statusCode, 403);
  assert.equal(JSON.parse(reviewerRes.body).error, 'admin_required');

  // Google sign-in by ordinary learner is rejected
  const learnerTok = await sign(learnerId, { app_metadata: { provider: 'google' } });
  const learnerRes = await identity.app.inject({
    method: 'POST', url: '/_db_auth/session',
    headers: { 'content-type': 'application/json' },
    payload: { accessToken: learnerTok },
  });
  assert.equal(learnerRes.statusCode, 403);
  assert.equal(JSON.parse(learnerRes.body).error, 'admin_required');

  // Google sign-in by active super_admin succeeds and sets HttpOnly session cookie
  const adminTok = await sign(superAdminId, { app_metadata: { provider: 'google', providers: ['google'] }, amr: [{ method: 'oauth' }] });
  const adminRes = await identity.app.inject({
    method: 'POST', url: '/_db_auth/session',
    headers: { 'content-type': 'application/json' },
    payload: { accessToken: adminTok },
  });
  assert.equal(adminRes.statusCode, 200);
  const setCookie = String(adminRes.headers['set-cookie']);
  assert.ok(setCookie.includes('prep404_db_session='));
  assert.ok(setCookie.includes('HttpOnly'));
  const cookiePair = setCookie.split(';')[0];

  // Forward-auth check authorizes and attaches Basic Auth for pgweb
  const checkRes = await identity.app.inject({ method: 'GET', url: '/_db_auth/check', headers: { cookie: cookiePair } });
  assert.equal(checkRes.statusCode, 200);
  assert.equal(checkRes.headers.authorization, `Basic ${Buffer.from('admin:viewer-pass-123').toString('base64')}`);

  // Revoking admin access blocks immediately even with existing valid cookie
  const secondAdmin = randomUUID();
  await identityDb.query(`INSERT INTO users (id) VALUES ($1)`, [secondAdmin]);
  await identityDb.query(`INSERT INTO staff_members (user_id, role, is_active) VALUES ($1, 'admin', true)`, [secondAdmin]);
  const secondAdminTok = await sign(secondAdmin, { app_metadata: { provider: 'google' } });
  const secondSession = await identity.app.inject({
    method: 'POST', url: '/_db_auth/session',
    headers: { 'content-type': 'application/json' },
    payload: { accessToken: secondAdminTok },
  });
  assert.equal(secondSession.statusCode, 200);
  const secondCookie = String(secondSession.headers['set-cookie']).split(';')[0];
  assert.equal((await identity.app.inject({ method: 'GET', url: '/_db_auth/check', headers: { cookie: secondCookie } })).statusCode, 200);

  await identityDb.query(`UPDATE staff_members SET is_active = false WHERE user_id = $1`, [secondAdmin]);
  const revokedRes = await identity.app.inject({ method: 'GET', url: '/_db_auth/check', headers: { cookie: secondCookie } });
  assert.equal(revokedRes.statusCode, 302);
  assert.equal(revokedRes.headers.location, '/_db_auth/login?error=admin_required');
});
