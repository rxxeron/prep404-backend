# CLAUDE.md

Read and strictly follow [`AGENTS.md`](AGENTS.md) and [`.agents/rules/supabase_auth_only.md`](.agents/rules/supabase_auth_only.md):
- **Supabase is strictly Auth-only.** Never use Supabase as the PostgreSQL database, PostgREST API, storage, or migration target. All database data lives in Prep404's self-hosted AWS Lightsail PostgreSQL 18 cluster (`db/migrations/*.sql`).
