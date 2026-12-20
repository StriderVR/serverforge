# AGENTS.md

Rules for `StriderVR/serverforge` (`packages/shared`, `packages/server`, `packages/web`, `packages/e2e`, `catalog/games/*.yaml`). See `docs/REPO_MAP.md` before scanning directories.

## Scope
- Ticket, milestone, branch, and PR rules apply to **code work only**. Q&A, audits, and planning require no ticket.

## Tickets, Milestones & Batching
- **Deduplicate:** Check `gh issue list --state all` and `gh pr list` first; reuse existing issues.
- **Milestones = Releases:** Use semver milestones (`VERSIONING.md`). Bugs -> next patch (`vX.Y.(Z+1)`); features -> next minor (`vX.(Y+1).0`).
- **Batch logically:** Group closely related tickets (same domain/files/tests) into one branch/PR.
- **No changelog/version edits in feature PRs:** Never edit `packages/shared/src/changelog.ts` or run `scripts/bump-version.mjs` outside a release.
- **Ticket format (`gh issue create`):** Title `<type>(<scope>): <imperative summary>`, Milestone + label (`feature`, `bug`, `refactor`, `chore`), Body with `## Problem / Goal`, `## Scope`, `## Out of Scope`, `## Acceptance Criteria` (`- [ ]`), `## Verification`.

## Zero-Human-QA Test Gates
Green CI = shippable. Never weaken, skip, or delete assertions.
- **Backend/API:** Unit + real HTTP integration test (auth, 400 validation, happy path, failure handling).
- **UI/Web:** Playwright E2E in `packages/e2e/tests/` (`server-fixture.ts`), reload persistence, zero `pageerror`/`console.error`, no `waitForTimeout`.
- **DB/Schema:** Update `migrations-upgrade.integration.test.ts` and `restart-durability.integration.test.ts`.
- **Bugs:** Write failing regression test first (Red -> Green).
- **Catalog YAML:** Validate via `catalog.test.ts` and `config-engine.test.ts`.
- **Anti-mocking:** Test real boundaries (temp SQLite, loopback HTTP/sockets).

## Token Efficiency & Autonomous Merge
- **Targeted reads:** Never read files >30 KB in full; search first and read only the relevant 50–100 line range.
- **Local vs CI split:** Locally run ONLY `pnpm typecheck` and targeted tests via `pnpm test:quiet`. Do NOT run the full suite, Docker tests, Playwright E2E, or `pnpm smoke:bundle` locally—let GitHub Actions CI run them.
- **Fire-and-forget PRs:** Branch `<type>/issue-<id>-<slug>`, Conventional Commits (`Refs #<id>`), open ready PR (`Closes #<id>`), run `gh pr merge --auto --squash --delete-branch`, and **STOP immediately**. Never poll `gh pr checks --watch`.
- **Fixing failed CI:** When asked to fix a failed PR, fetch only `gh run view <run-id> --log-failed | tail -n 80`, fix, push, and stop (max 2 attempts).

## Modularity & Security
- Cap new files at **400 lines** (UI **300 lines**). Do not bloat `orchestrator.ts`, `bot.ts`, `discord-handlers.ts`, `native-runtime.ts`, `InstanceDetailPage.tsx`, `DiscordBotTab.tsx`, `DeployPage.tsx`, `instance.ts`, `database.ts`, or `firewall-service.ts`.
- Prefer declarative `catalog/games/*.yaml` (`configFiles`) over per-game code.
- Never interpolate user/log input into shell/RCON commands; validate inputs (`JSON.stringify` for `tellraw`, strict regexes), enforce `file-service.ts` path confinement, and never log secrets/tokens.
