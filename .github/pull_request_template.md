## Summary

<!-- Describe what this PR changes and why. -->

## Linked Issue

<!-- Link an issue with "Closes #123" so GitHub Projects automatically moves it to Done when merged. -->
Closes #

## Changes Made

- 

## Verification

- [ ] `pnpm build` passes
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] Verified in Web UI / mock mode (`pnpm dev:mock`) or Windows `ServerForge.exe`
- [ ] If adding or editing a game template (`catalog/games/*.yaml`): mandatory `maintenance` block (`broadcastCommand` with `{message}` or `unsupported`, and `playerCount`) is declared and passes `pnpm test`
- [ ] Affected rows in [`docs/QA_CHECKLIST.md`](../docs/QA_CHECKLIST.md) reviewed (and signed off on a Pre-Release tag before promoting to Stable)
- [ ] If cutting a release: all issues in the target milestone are completed and verified
