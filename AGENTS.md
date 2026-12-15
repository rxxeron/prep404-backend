# Prep404 Core v2 Backend — Agent Instructions

## Mandatory Architecture Rules

### 1. Supabase Is Strictly Auth-Only (NEVER Use Supabase for PostgreSQL)
- **PostgreSQL 18 is self-hosted on AWS Lightsail** (see [`docker-compose.prod.yml`](docker-compose.prod.yml) and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)).
- **NEVER** point `DATABASE_URL`, migrations (`db/migrations/*.sql`), seeds, or queries to `*.supabase.co` / `*.pooler.supabase.com`, and **never** use Supabase PostgREST, Storage, Realtime, or Supabase RLS tables for application data.
- **Supabase is ONLY used for Authentication**:
  - Verifying user JWTs (`SUPABASE_JWKS_URL` / `SUPABASE_JWT_SECRET`) in `packages/platform/src/http.ts`.
  - Auth helper operations in `services/identity/src/app.ts` (syncing `app_metadata.prep404_staff_role`, verifying user email status, guest signup, password reset, and `/_db_auth/*` Google OAuth login for `db.prep404.app`).
- Full rule: [`.agents/rules/supabase_auth_only.md`](.agents/rules/supabase_auth_only.md).

### 2. Bounded Contexts & Verification
- One schema per service (`identity`, `content`, `assessment`, `battle`, `progress`, `ai`, `billing`, `community`); no cross-schema joins or foreign keys.
- Run `./node_modules/.bin/tsc -p tsconfig.json --noEmit` and `npm test` before finishing any backend change.
