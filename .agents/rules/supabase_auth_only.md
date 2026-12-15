---
trigger: always_on
description: Strictly restrict Supabase to Authentication only; NEVER use Supabase for PostgreSQL, PostgREST, storage, or database migrations.
---

## Strict Architecture Rule: Supabase Is Auth-Only (Self-Hosted AWS PostgreSQL 18 Only)

Supabase MUST be used **exclusively for Authentication / Identity JWTs** (Google Sign-In, Email/Password sign-up & verification, password reset, JWKS/JWT verification, and `auth/v1/admin/users` `app_metadata` staff role claims).

### Strictly Forbidden
1. **NEVER use Supabase as the PostgreSQL database** in `prep404-backend` or any script/migration.
2. **NEVER** point `DATABASE_URL`, connection poolers, `db/migrations/*.sql`, or seed scripts to `*.supabase.co` or `*.pooler.supabase.com`.
3. **NEVER** write PostgREST queries (`supabase.from(...)`, `supabase.rpc(...)`), Supabase Storage, or Supabase RLS-dependent queries in backend services or client portals.
4. **NEVER** use Supabase MCP database tools (`execute_sql`, `apply_migration`, etc.) against Supabase Postgres for Prep404 features.

### Required Architecture
1. **All PostgreSQL data lives in Prep404's self-hosted PostgreSQL 18 cluster on AWS Lightsail** (`db/migrations/*.sql`, schemas: `identity`, `content`, `assessment`, `battle`, `progress`, `ai`, `billing`, `community`).
2. Services only talk to the local/Lightsail PostgreSQL 18 instance via `DATABASE_URL` (`svc_<name>` roles) and Redis 8 via `REDIS_URL`.
3. Supabase is touched ONLY for:
   - JWT verification (`SUPABASE_JWKS_URL` / `SUPABASE_JWT_SECRET`) in `packages/platform/src/http.ts`
   - Auth/Identity proxy calls (`supabaseAnonSignup`, `supabaseRecover`, `supabaseStaffClaim`, `supabaseVerifyEmail`, `/_db_auth/*` Google OAuth) in `services/identity/src/app.ts`.
