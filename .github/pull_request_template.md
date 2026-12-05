## Summary
<!-- Briefly describe what this PR changes and link any related issues (Refs #... or Closes #...) -->

## Verification
- [ ] `pnpm build`, `pnpm typecheck`, and `pnpm test` pass locally
- [ ] CI checks (Unit, Docker, Playwright Desktop & Mobile E2E) pass

## New Game Template Live Boot Gate (Required when adding a new game)
<!-- Skip / mark N/A if this PR does not add a new game template -->
- [ ] SteamCMD / native installer completes cleanly on target OS
- [ ] **Server completes at least one full live boot to ready state** with zero startup crashes
- [ ] Verified via an `-rc` pre-release build before promoting to a Stable release (`docs/QA_CHECKLIST.md`)
