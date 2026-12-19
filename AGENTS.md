# AGENTS.md

Autonomous engineering rules for `StriderVR/serverforge` (TypeScript monorepo: `packages/shared`, `packages/server`, `packages/web`, `packages/e2e`, `catalog/games/*.yaml`).

## Scope
- Ticket, milestone, branch, PR, and release rules apply to **code work only**.
- Pure Q&A, brainstorming, or audits require no ticket or branch.

## Tickets, Milestones & Batching
- **Deduplicate first:** Check `gh issue list --state all`, `gh pr list`, and existing code before creating tickets. Reuse/update existing issues instead of duplicating.
- **Ticket required:** Every code change links to a GitHub issue.
- **Milestones = Releases:** Use semver Milestones matching `VERSIONING.md`. Bugs target the next **patch** milestone (`vX.Y.(Z+1)`); features target the next **minor** (`vX.(Y+1).0`). Every code ticket must have a milestone.
- **Batch logically:** Combine closely related tickets (shared domain/files/tests) into one branch/PR. Keep unrelated domains or high-risk changes separate.
- **No changelog/version edits in feature PRs:** Never edit `packages/shared/src/changelog.ts` or run `scripts/bump-version.mjs` in feature/fix PRs—only during `.agents/workflows/cut-release.md`.

## Standardized Ticket Format (Mandatory)
- **Title:** `<type>(<scope>): <imperative summary>`
- **Metadata:** Release Milestone (required) + label (`feature`, `bug`, `refactor`, `chore`)
- **Body:** `## Problem / Goal`, `## Scope`, `## Out of Scope`, `## Acceptance Criteria` (`- [ ]`), `## Verification` (exact commands/tests).

## Zero-Human-QA Test Gates (Mandatory)
Green CI = shippable. Never weaken, skip, or delete assertions to force green.
- **Backend/API:** Unit tests + real HTTP integration test (`api.integration.test.ts` pattern: auth, 400 validation, happy path, failure handling).
- **UI/Web:** Playwright E2E in `packages/e2e/tests/` against `server-fixture.ts`, asserting persistence across reload, zero `pageerror`/`console.error`, and no `waitForTimeout` sleeps.
- **DB/Schema:** Update `migrations-upgrade.integration.test.ts` and `restart-durability.integration.test.ts`.
- **Bugs (Red -> Green):** Write a failing regression test reproducing the reported bug *before* fixing it.
- **Catalog YAML:** Validate via `catalog.test.ts` and `config-engine.test.ts`.
- **Anti-mocking:** Test real boundaries (temp SQLite, loopback HTTP/sockets) rather than mocking the unit under test.

## Autonomous Merge & Release
- Branch off `main`: `<type>/issue-<id>-<slug>`. Atomic Conventional Commits (`Refs #<id>`).
- Run `pnpm typecheck`, targeted tests, then full test + E2E suite locally before pushing.
- Open a ready PR (`gh pr create`) with `Closes #<id>` for every resolved ticket.
- Merge autonomously via squash **only after** GitHub CI is green (`gh pr merge --auto --squash --delete-branch` or `gh pr checks --watch && gh pr merge --squash --delete-branch`). Never bypass CI or force-push `main`.
- If a merge closes the final open issue in an active Milestone, run `.agents/workflows/cut-release.md`.
- **Escape hatch:** If CI fails twice on the same issue, stop, report the exact failure, and do not retry blindly.

## Modularity & Security
- Cap new files at **400 lines** (UI components **300 lines**).
- Do **not** bloat oversized files (`orchestrator.ts`, `bot.ts`, `discord-handlers.ts`, `native-runtime.ts`, `InstanceDetailPage.tsx`, `DiscordBotTab.tsx`, `DeployPage.tsx`, `instance.ts`, `database.ts`, `firewall-service.ts`); create focused modules and wire minimal hooks.
- Prefer declarative `catalog/games/*.yaml` (`configFiles`) over per-game code.
- Never interpolate user/log input into shell/RCON commands; validate inputs (`JSON.stringify` for `tellraw`, strict regexes), enforce `file-service.ts` path confinement, and never log secrets/tokens.
