# Workflow: Triage & Fix a Bug

Use this playbook when investigating and resolving a bug report or regression in `StriderVR/serverforge`.

## 1. Deduplicate & Assign Patch Milestone
1. Inspect existing tickets and PRs before opening anything new:
   ```bash
   gh issue list --state all --limit 50
   gh pr list --state open
   ```
2. Reuse an existing open issue if one matches; otherwise create a standardized ticket (`fix(<scope>): <imperative summary>`, label `bug`, body sections: `Problem / Goal`, `Scope`, `Out of Scope`, `Acceptance Criteria`, `Verification`).
3. Determine the active next **patch** milestone from root `package.json` (`vX.Y.(Z+1)`, per `VERSIONING.md`). Create it if missing and assign the issue to it.
4. Record the issue number as `<ISSUE_ID>` and branch off an up-to-date `main`:
   ```bash
   git checkout main && git pull --ff-only
   git checkout -b fix/issue-<ISSUE_ID>-<short-slug>
   ```

## 2. Reproduce with a Failing Regression Test (Red)
1. Locate the real boundary where the bug manifests (temp SQLite, loopback HTTP via `api.integration.test.ts` pattern, catalog/config engine, or Playwright E2E against `packages/e2e/tests/` + `server-fixture.ts`).
2. Write a minimal regression test reproducing the exact failure **before** changing production code.
   - Backend/API: cover auth, 400 validation, happy path, and failure handling.
   - UI/Web: assert reload persistence, zero `pageerror`/`console.error`, and no `waitForTimeout`.
   - DB/Schema: update `migrations-upgrade.integration.test.ts` and `restart-durability.integration.test.ts` when schema or persistence changes.
3. Run the targeted test and confirm it **fails** for the expected reason:
   ```bash
   pnpm --filter @serverforge/server exec vitest run <path-to-test>
   ```

## 3. Implement Minimal Fix (Green)
1. Apply the smallest safe fix without bloating oversized files (`orchestrator.ts`, `bot.ts`, `discord-handlers.ts`, `native-runtime.ts`, `InstanceDetailPage.tsx`, `DiscordBotTab.tsx`, `DeployPage.tsx`, `instance.ts`, `database.ts`, `firewall-service.ts`).
2. Keep new files under 400 lines (UI components under 300 lines). Never edit `packages/shared/src/changelog.ts` or run `scripts/bump-version.mjs` in a bugfix PR.
3. Re-run the targeted test and verify it passes. Never weaken, skip, or delete assertions to get green.

## 4. Full Local Verification
Run all mandatory gates before pushing:
```bash
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm smoke:bundle
```
Commit using atomic Conventional Commits referencing the issue (`fix(<scope>): <summary>`, body `Refs #<ISSUE_ID>`).

## 5. Open PR & Autonomous Merge
1. Push branch and open a ready PR:
   ```bash
   git push -u origin fix/issue-<ISSUE_ID>-<short-slug>
   gh pr create --base main --title "fix(<scope>): <summary>" --body "Closes #<ISSUE_ID> ..."
   ```
2. Wait for GitHub Actions CI to finish and merge only when all checks are green:
   ```bash
   gh pr checks --watch
   gh pr merge --squash --delete-branch
   ```
3. **Escape hatch:** If CI fails twice on the same issue, stop and report the exact failure logs instead of retrying blindly.

## 6. Check Milestone Completion
After merging, check whether any open issues remain in the target patch milestone (`vX.Y.(Z+1)`):
```bash
gh issue list --milestone "vX.Y.(Z+1)" --state open
```
If 0 open issues remain and user-facing fixes were merged, execute `.agents/workflows/cut-release.md`.
