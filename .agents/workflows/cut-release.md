# Workflow: Cut a Release

Use this playbook only when cutting a semver release (`vX.Y.Z` per `VERSIONING.md`), typically after the final open issue in an active release Milestone is merged.

## 1. Pre-Flight Verification
1. Ensure `main` is clean and up to date:
   ```bash
   git checkout main && git pull --ff-only && git status
   ```
2. Confirm the target milestone (`vX.Y.Z`) has **0 open issues**:
   ```bash
   gh issue list --milestone "vX.Y.Z" --state open
   ```
   Abort if open issues remain in the target milestone.
3. Review merged PRs since the last tag to compile accurate, plain-English release highlights:
   ```bash
   git log "$(git describe --tags --abbrev=0)..HEAD" --oneline
   ```

## 2. Create Release Branch & Update Changelog / Version
1. Branch off `main`:
   ```bash
   git checkout -b chore/release-vX.Y.Z
   ```
2. Prepend a new entry at the top of `RELEASE_NOTES` in `packages/shared/src/changelog.ts` (newest-first) matching `X.Y.Z`, with plain-English `title`, `summary`, and at least one bullet under `added`, `changed`, or `removed`.
3. Bump root `package.json` using `scripts/bump-version.mjs`:
   ```bash
   node scripts/bump-version.mjs <patch|minor|major> --dry-run
   node scripts/bump-version.mjs <patch|minor|major>
   ```
   Confirm the bumped version in `package.json` exactly matches `X.Y.Z`.

## 3. Run Full Release Gates Locally
Rebuild packages and verify every gate — including `changelog.test.ts` (which asserts `RELEASE_NOTES` matches `package.json`):
```bash
pnpm build
pnpm typecheck
pnpm --filter @serverforge/server exec vitest run src/__tests__/changelog.test.ts
pnpm test
pnpm test:e2e
pnpm smoke:bundle
```
Do not proceed if any check fails.

## 4. Merge Release PR via CI
1. Commit and push the release branch:
   ```bash
   git add package.json packages/shared/src/changelog.ts
   git commit -m "chore(release): prepare vX.Y.Z"
   git push -u origin chore/release-vX.Y.Z
   ```
2. Open a ready release PR, wait for green CI, and squash-merge:
   ```bash
   gh pr create --base main --title "chore(release): vX.Y.Z" --body "Prepares release vX.Y.Z (changelog + version bump)."
   gh pr checks --watch
   gh pr merge --squash --delete-branch
   ```
   **Escape hatch:** Stop and report if CI fails twice.

## 5. Tag, Trigger Release Build & Close Milestone
1. Pull the merged commit on `main`, create the lowercase semver tag, and push it to trigger `.github/workflows/build-windows-exe.yml`:
   ```bash
   git checkout main && git pull --ff-only
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
2. Verify the Windows `.exe` build & GitHub Release workflow starts cleanly:
   ```bash
   gh run list --workflow build-windows-exe.yml --limit 5
   ```
3. Close the released GitHub Milestone:
   ```bash
   MILESTONE_NUM=$(gh api repos/StriderVR/serverforge/milestones --jq '.[] | select(.title=="vX.Y.Z") | .number')
   gh api -X PATCH "repos/StriderVR/serverforge/milestones/${MILESTONE_NUM}" -f state=closed
   ```
