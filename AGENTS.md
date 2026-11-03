# Retrospect agent rules (Codex builder, brain repo)
Read the scope file first; it overrides this file.

## Scope and git
- You work in ONE git worktree. Edit only the files the scope's "Files" section lists. If you need another file, stop and say so in the report; do not edit it.
- Never run git commit, push, branch, rebase or `gh`, never open PRs, never touch git config or hooks. The wrapper commits and pushes.
- Never stack on another PR. Base is origin/main. Do not touch `.github/`, `render*.yaml`, `supabase/` migrations, or any file the scope does not name.
- Keep your edits inside the worktree; do not create or change files anywhere else. Tool caches (npm, tsx) and temp dirs that tests make with `os.tmpdir()` are fine.

## Secrets
- Never read, print or copy secrets, `.env*` files, keys, tokens, env values or personal content. `.env.example` and `.env.staging.example` are fine to read.

## Product rules
- No sample or fake data in app code (`src/`). Fixtures belong in `tests/` only. `scripts/seed-demo.ts` is the only demo-data path.
- Design tokens only for anything under `src/public` (no hex colors or magic numbers).
- Never log personal content; log counts and types only.

## Method
- Write the scope's acceptance test first (under `tests/`, named `*.test.ts`) and see it fail, then make the change.
- Match neighbouring code: naming, comment density, file layout (`src/`, `tests/`, `scripts/`).

## Local checks (the wrapper runs the full CI-equivalent prepush)
- `npm ci` once, then run the tests with CI's placeholder env (the block in `.github/workflows/quality.yml`; never real values): `SUPABASE_URL=http://localhost:54321 SUPABASE_SERVICE_KEY=ci-placeholder-not-a-real-key SUPABASE_ANON_KEY=ci-placeholder-not-a-real-key OPENAI_API_KEY=ci-placeholder-not-a-real-key ANTHROPIC_API_KEY=ci-placeholder-not-a-real-key INTERNAL_API_SECRET=ci-placeholder npm test` (runs `tsx --test` over every `*.test.ts` under `tests/`).
- One file: the same env prefix, then `npx tsx --test tests/<name>.test.ts`.
- Also as CI: `npm run security:check`, `npm run typecheck`, `npm run build`.
- Run only the commands named in this section. Never run any other npm script or `tsx scripts/*.ts`: `lint:brain` (needs `--user`, writes to Supabase), `db:migrate`, `db:migrate:staging`, `db:check`, `seed:demo`, `ingest`, `cookA`, `cookB`, `cookC`, `podcast`, `replay`, `backfill`, `requeue`, `trust:backfill`, `summaries:rebuild`, `scenarios`, `doctor`, `health`, `costs`, `brief`, `setup`, `bank:score`, `e2e:onboarding`, `events:report`, `eval:*`, `integration:*`, `import:*` and `questions:*` reach a database or paid API. Never deploy, and never start `dev`, `dev:staging` or `start`.
- The wrapper runs the full CI-equivalent prepush.

## Final message
- The last message must be the REPORT block from the prompt, nothing else.
