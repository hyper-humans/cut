# Conventions

## Naming: kebab-case everywhere

All file and folder names are `kebab-case` (e.g. `user-card.tsx`, `route-tree.gen.ts`). Identifiers inside code follow idiomatic TypeScript (PascalCase components, camelCase functions).

Exemptions (framework-mandated names we must not rename):

- `src/web/routes/__root.tsx` — TanStack Router generator requires this exact name.
- Generated file extension style follows whatever `tsr.config.json` configures; ours is kebab-case (`route-tree.gen.ts`).

## Code organization

Tổ chức code — feature modules, `shared/`, module map, placement rules (route/service boundary, dependency rule, tests tree, web feature folders) — sống ở [architecture.md](architecture.md) (sections **Module map** + **Placement rules**); doc đó là nguồn duy nhất cho mọi rule organization. Conventions này chỉ giữ naming + dependency/script policy bên dưới.

## Dependencies

Keep it minimal: add a dependency only when the app truly needs it. Deliberately deferred (tracked in `.scratch/fullstack-scaffold/map.md`): TanStack Query, auth, testing, CI, formatter/linter, env/config module.

Runtime deps stay narrow: `drizzle-orm` (+ Bun SQL built into Bun) is the only database package the server uses. `drizzle-kit` and `postgres` are devDependencies for the migration tooling only — don't import them in app code.

## Scripts

Five, on purpose:

- `bun dev` — tsr watcher + server with `--watch`, in parallel.
- `bun build` — frontend pre-build + server compile, one command.
- `bun start` — run the production binary.
- `bun run db:generate` — drizzle-kit generate: schema diff → versioned migration in `drizzle/`.
- `bun run db:migrate` — drizzle-kit migrate: apply pending migrations.

Add new scripts only when something genuinely needs a different entry point.
