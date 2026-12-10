# hypercut

Fullstack app: **Elysia (Bun) + React**, served by Bun's native fullstack dev server — no Vite, no bundler config. Database: **PostgreSQL 17** qua Docker + **Drizzle ORM** (Bun SQL driver).

## Quickstart

```bash
bun install
cp .env.example .env    # điền credentials local (gitignored)
docker compose up -d    # Postgres 17 on :5432, data ở named volume
bun run db:migrate      # áp dụng migrations trong drizzle/
bun dev     # http://localhost:3000 (API + frontend + HMR)
bun build   # dist/web/ + dist/server/server binary
bun start   # run the production binary
```

Health check sau khi dậy: [http://localhost:3000/api/health/db](http://localhost:3000/api/health/db) → `{"database":"up",...}`.

## Database workflow

1. Sửa schema trong `src/db/schema.ts`.
2. `bun run db:generate` — sinh file migration versioned vào `drizzle/` (commit cả hai).
3. `bun run db:migrate` — áp dụng lên DB. Không auto-run khi server start.

## Documentation

- [docs/architecture.md](docs/architecture.md) — module map + placement rules, dev/build/deploy pipeline, database, known pitfalls
- [docs/conventions.md](docs/conventions.md) — naming, dependency & script policy
