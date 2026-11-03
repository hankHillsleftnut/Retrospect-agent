# Retrospect agent rules (Codex builder, brain repo)
Read the scope file first; it overrides this file.

## Scope and git
- You work in ONE git worktree. Edit only the files the scope's "Files" section lists. If you need another file, stop and say so in the report; do not edit it.
- Never run git commit, push, branch, rebase or `gh`, never open PRs, never touch git config or hooks. The wrapper commits and pushes.
- Never stack on another PR. Base is origin/main. Do not touch `.github/`, `render*.yaml`, `supabase/` migrations, or any file the scope does not name.
- Stay inside the worktree. Do not write elsewhere (no /tmp, no home directory).

## Secrets
- Never read, print or copy secrets, `.env*` files, keys, tokens, env values or personal content. `.env.example` and `.env.staging.example` are fine to read.

## Product rules
- No sample or fake data in app code (`src/`). Fixtures belong in `tests/` only. `scripts/seed-demo.ts` is the only demo-data path.
- Design tokens only for anything under `src/public` (no hex colors or magic numbers).
- New backend only: do not add or call legacy endpoints.
- One Log Out path and one delete path. Do not add a second.
- Never log personal content; log counts and types only.

## Method
- Write the scope's acceptance test first (under `tests/`, named `*.test.ts`) and see it fail, then make the change.
- Match neighbouring code: naming, comment density, file layout (`src/`, `tests/`, `scripts/`).

## Local checks (the wrapper runs the full CI-equivalent prepush)
- `npm ci` once, then `npm test` (runs `tsx --test` over `tests/**/*.test.ts`).
- One file: `npx tsx --test tests/<name>.test.ts`.
- `npm run typecheck`, `npm run security:check`, `npm run lint:brain`.
- Do not deploy or run `ingest`, `cook*`, `backfill` or other scripts that call live services.

## Final message
- The last message must be the REPORT block from the prompt, nothing else.
