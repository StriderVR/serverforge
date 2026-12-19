# Workflow: Add a Game Template

Use this playbook when adding a new built-in game server template to `StriderVR/serverforge`. Always prefer declarative YAML over custom code.

## 1. Deduplicate, Ticket & Branch
1. Check `catalog/games/*.yaml`, `gh issue list --state all`, and `gh pr list` to avoid duplicating an existing game or roadmap ticket.
2. Create or reuse a standardized ticket (`feat(catalog): add <Game Name> server template`, label `feature`, assigned to the next **minor** milestone `vX.(Y+1).0` per `VERSIONING.md`).
3. Branch off `main`:
   ```bash
   git checkout main && git pull --ff-only
   git checkout -b feat/issue-<ISSUE_ID>-add-<slug>
   ```

## 2. Author Declarative `catalog/games/<slug>.yaml`
Create `catalog/games/<slug>.yaml` conforming to `GameTemplateSchema` (`packages/shared/src/schemas/game-template.ts` and `config-file.ts`). Reference `catalog/games/v-rising.yaml` or `catalog/games/windrose.yaml` for modern conventions:
- **Metadata & Networking:** `id` (kebab-case matching `<slug>`), `name`, `shortName`, `category`, `description`, `accentColor`, `steamStoreAppId` (if applicable), `joinHint`, `connectSteps`, `networkNotes`.
- **Resources & Ports:** Accurate `minRamGb`, `recommendedRamGb`, `minDiskGb`, and `ports` (`key`, `label`, `defaultPort`, `protocol`, `primary`, `requiredForWan`, `internalOnly` for local RCON/admin ports).
- **Runtimes:** Prefer `runtimes.preferred: docker` with a well-maintained image + explicit volumes and `envTemplate`; include `runtimes.native` (`steamcmd` / direct installer) when supported.
- **Query, Events & Lifecycle:** Configure `query`, `playerEvents` (`joinRegex`/`leaveRegex`), `lifecycle` (`bootGraceSeconds`, `gracefulStopTimeoutSeconds`, `saveMethod`, `saveCommand`, `stopCommand`), and `maintenance` (`broadcastCommand`, `playerCount`).
- **Deploy Fields (`configFields`) & Schema Config Editor (`configFiles`):**
  - Declare game config files under `configFiles` using supported formats (`json`, `ini`, `unreal-ini`, `properties`, `toml`, `yaml`).
  - Define typed fields (`string`, `number`, `boolean`, `select`, `secret`), `category`, `min`/`max`/`step`, `readOnly` locks, and `bindSystem` port bindings so `ConfigEngineService` and `SchemaSettingsTab` render a full GUI editor automatically.

## 3. Avoid Bespoke Per-Game Code
- **Default rule:** Do **not** add per-game backend services, route files, or custom React tabs. `ConfigEngineService` (`GET/PUT /api/instances/:id/config/:fileId`) and `SchemaSettingsTab` already handle file-based settings, secret masking, and raw editing.
- **Exception:** Only add dedicated backend/UI modules when the game requires a non-file protocol/API (e.g., proprietary HTTP admin API, binary save format, or custom modpack installer). Keep new files under 400 lines (UI under 300 lines) and never bloat `orchestrator.ts` or `InstanceDetailPage.tsx`.
- **Security:** Never interpolate user/log input into shell/RCON commands; keep all `configFiles` paths relative and confined by `file-service.ts`.

## 4. Validate & Test
1. Update `packages/server/src/__tests__/catalog.test.ts` to include `<slug>` in the built-in templates list and assert its ports, runtimes, lifecycle, and `configFiles` schema.
2. Add or extend `packages/server/src/__tests__/config-engine.test.ts` cases to verify format-preserving read/write, validation bounds, `bindSystem` locks, and secret masking for the new template's `configFiles`.
3. Run targeted tests, then all mandatory local gates:
   ```bash
   pnpm --filter @serverforge/server exec vitest run src/__tests__/catalog.test.ts src/__tests__/config-engine.test.ts
   pnpm typecheck
   pnpm test
   pnpm test:e2e
   pnpm smoke:bundle
   ```

## 5. Commit, PR & Autonomous Merge
1. Commit with Conventional Commits (`feat(catalog): add <Game Name> template`, `Refs #<ISSUE_ID>`). Never edit `changelog.ts` or bump `package.json` version in this PR.
2. Push, open a ready PR (`Closes #<ISSUE_ID>`), wait for green CI (`gh pr checks --watch`), and squash-merge (`gh pr merge --squash --delete-branch`).
