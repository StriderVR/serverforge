# Repository Map

Quick domain-to-path index for `StriderVR/serverforge`. Read this before scanning directories.

## Shared (`packages/shared/src/`)
- `index.ts` — barrel exports for schemas, helpers, and changelog
- `schemas/` — Zod contracts: `instance.ts`, `game-template.ts`, `config-file.ts`, `network-diagnostics.ts`, `zomboid-mods.ts`
- `connect-guide.ts` — player connection instructions builder
- `changelog.ts` — release notes (edit during releases only)

## Server API (`packages/server/src/api/`)
- `server.ts`, `context.ts` — Fastify bootstrap and shared route context
- `middleware/` — `auth.ts`, `security.ts`, `error-handler.ts`
- `ws/live-stream.ts` — WebSocket log/metrics streaming
- `routes/` — `auth`, `instances`, `instance-config`, `catalog`, `backups`, `files`, `mods`, `discord`, `network`, `system` (`*.routes.ts`)
- `routes/games/` — game-specific routes: `ark`, `factorio`, `minecraft`, `palworld`, `satisfactory`, `zomboid`

## Server Core, DB & Security (`packages/server/src/`)
- `db/database.ts` — SQLite schema, migrations, and persistence
- `security/` — `host-security.ts`, `http-security.ts`, `tls-service.ts`
- `services/orchestrator.ts` — main instance lifecycle facade; `lease-reaper.ts`, `backup-scheduler.ts`, `file-service.ts`, `firewall-service.ts`, `network-service.ts`, `connectivity-service.ts`, `diagnostics-service.ts`, `pending-ram-service.ts`, `ram-advisor.ts`, `updater-service.ts`, `secret-vault.ts`
- `services/config-engine/` — `config-engine.service.ts` and `adapters/` (`ini`, `unreal-ini`, `json`, `properties`, `toml`, `yaml`)
- `services/*-{settings,saves,mods,workshop}-service.ts` — per-game services (Minecraft, Factorio, Palworld, Satisfactory, ARK, Zomboid, CurseForge, Modrinth)

## Runtimes & Discord (`packages/server/src/`)
- `runtimes/` — `runtime-manager.ts`, `runtime-adapter.ts`, `native-runtime.ts`, `docker-runtime.ts`, `mock-runtime.ts`, `process-metrics.ts`, helpers (`java`, `steamcmd`, `factorio`, `docker-setup`, `wsl-udp-bridge`)
- `discord/` — `bot.ts`, `discord-handlers.ts`, `modpack-resolver.ts`

## Web UI (`packages/web/src/`)
- `App.tsx`, `api.ts`, `styles/index.css` — shell, API client, global styles
- `components/` — top-level pages (`OverviewPage`, `DeployPage`, `InstanceDetailPage`, `TemplatesPage`, `ImportPage`, `SettingsPage`, `AuthView`) and modals/pickers (`CurseForgeBrowser`, `ModrinthBrowser`, `BugReportModal`, `WhatsNewModal`)
- `components/instance/` — detail tabs (`SchemaSettingsTab`, `FilesTab`, `NetworkTab`, `HowToConnectTab`, `ModsPluginsTab`, `PendingRamControls`, plus per-game settings/saves/mods tabs)
- `components/settings/` — `GeneralGuardrailsTab`, `DiscordBotTab`, `NetworkingIntegrationsTab`, `SecurityTab`, `UpdatesMaintenanceTab`, `DiagnosticsActivityTab`

## Game Catalog, E2E & Scripts
- `catalog/games/*.yaml` — declarative game templates (`minecraft*`, `factorio`, `palworld`, `satisfactory`, `ark-survival-ascended`, `project-zomboid`, `rust`, `valheim`, `v-rising`, `windrose`)
- `packages/e2e/tests/` — Playwright specs (`auth-and-security`, `server-lifecycle`, `backups-files-mods`, `game-specific-flows`, `settings-templates-bugreport`, `mobile-responsive`) with `packages/e2e/fixtures/`
- `scripts/` — `bump-version.mjs`, `build-exe-bundle.mjs`, `smoke-test-bundle.mjs`, Windows PS1 installers
