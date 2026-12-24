export interface ReleaseNoteEntry {
  version: string;
  title: string;
  summary: string;
  added?: string[];
  changed?: string[];
  removed?: string[];
}

/**
 * Curated, high-level, plain-English release highlights displayed in the
 * "What's New" splash popup after each ServerForge update.
 * Ordered newest-first.
 */
export const RELEASE_NOTES: ReleaseNoteEntry[] = [
  {
    version: '1.14.0',
    title: 'Massive Game Catalog Expansion (19 New Games), RimWorld Together, Vintage Story & SteamCMD Workshop Mods',
    summary:
      'Expands ServerForge from 13 to 32 built-in game server templates across 28 deploy tiles — adding RimWorld Together with Steam Workshop mod enforcement, Vintage Story with ModDB mod management, generic native SteamCMD Workshop mod downloads, and all Game Catalog Wave 1 & Wave 2 titles.',
    added: [
      'RimWorld Together Dedicated Server & Workshop Mod Enforcement (#283, #284): Added Docker and native download support for RimWorld Together with a dedicated Mods tab, Steam Workshop mod enforcement via ModConfig.json, and 8 schema-driven Game Settings configs.',
      'Vintage Story Dedicated Server & ModDB Mod Manager (#215, #285): Added Docker and native download support for Vintage Story alongside a built-in ModDB browser, mod upload/toggle controls, and serverconfig.json Game Settings.',
      "Generic Native SteamCMD Workshop Mod Support (#20, #286): Added reusable SteamCMD Workshop downloading and syncing on launch and update for native SteamCMD templates (tModLoader, Don't Starve Together, Barotrauma, ARK: Survival Evolved, Starbound).",
      'Game Catalog Wave 1 (#132–#135, #137–#139, #286): Added 8 built-in templates — The Forest, Sons Of The Forest, Enshrouded, RuneScape: Dragonwilds, Core Keeper, grouped Terraria (Vanilla + tModLoader Modded), and Eco — with native/Docker config writers and schema-driven Game Settings.',
      "Game Catalog Wave 2 (#140–#143, #145–#149, #287): Added 9 built-in templates — Astro Colony, Don't Starve Together, Barotrauma, Icarus, ARK: Survival Evolved, Space Engineers, Colony Survival, ASTRONEER, and Starbound — with XML/INI/JSON config generation and schema-driven Game Settings.",
    ],
    changed: [
      'Instance Game Settings Tab Switching (#286): Keyed SchemaSettingsTab by instance ID so switching directly between servers resets active config file state cleanly.',
    ],
  },
  {
    version: '1.13.5',
    title: 'Biome Linting, Formatting CI Gate & Token-Efficiency Tooling',
    summary:
      'Introduces repository-wide Biome linting and formatting enforced in pull request CI, alongside optimized engineering guidelines and token-efficiency tooling.',
    added: [
      'Root Biome Linter, Formatter & CI Gate (#257, #270): Added root biome.json and lint/format scripts covering shared, server, web, and E2E packages, applied baseline formatting, resolved lint findings, and wired pnpm lint and pnpm format:check into GitHub Actions CI.',
    ],
    changed: [
      'Repository Guidelines & Token-Efficiency Tooling (#269): Optimized AGENTS.md and added token-efficiency scripts and ignore rules for faster local verification.',
    ],
  },
  {
    version: '1.13.4',
    title: 'CI Release Gates, Bundle Smoke Tests & Autonomous Workflows',
    summary:
      'Strengthens release quality by adding automated bundle smoke testing and Playwright end-to-end verification to pull request CI, alongside repository engineering rules and standardized workflows.',
    added: [
      'Automated Bundle Smoke Test & CI Release Gates (#265): Added a standalone bundle smoke test (pnpm smoke:bundle) and wired Playwright E2E and bundle smoke verification directly into GitHub Actions CI so every pull request is validated end to end before merge.',
      'Repository Engineering Guidelines & Playbooks (#265): Added AGENTS.md and structured workflow playbooks for cutting releases, adding game templates, and triaging bugs.',
    ],
  },
  {
    version: '1.13.3',
    title: 'Queued RAM Changes ("Apply on Next Restart")',
    summary:
      'Lets admins stage a new memory limit for a running server without interrupting active players — automatically applying the updated RAM cap on the next scheduled maintenance reboot, idle sleep wake-up, or manual restart.',
    added: [
      'Apply-on-Next-Restart RAM Queue (#263): Added persistent pendingMemoryMb support with template-floor and host-RAM-ceiling validation, plus PUT/DELETE /api/instances/:id/pending-ram endpoints.',
      'Automatic Pre-Boot Application & Activity Logging: ServerForge now consumes and applies queued RAM changes right before booting the container or JVM across manual restarts, idle wake-ups, and scheduled maintenance resumes, logging the transition to console, activity logs, and audit logs.',
      'Running-Server RAM Controls & Pending Banner: Admins can now adjust RAM on running servers with "Queue for Next Restart" vs "Apply & Restart Now" options (including from Smart RAM Advisor prompts), alongside a compact pending banner with Cancel and Apply Now (Restart) buttons.',
    ],
  },
  {
    version: '1.13.2',
    title: 'Schema-Driven Game Configuration Editor',
    summary:
      'Adds a declarative, format-preserving game configuration system so templates under catalog/games/*.yaml automatically get a full GUI settings editor without writing per-game backend services or React tabs.',
    added: [
      'Declarative Template configFiles Schema (#261): Game templates can now define configFiles (json, ini, unreal-ini, properties, toml, yaml) with typed fields (string, number, boolean, select, secret), categories, min/max/step bounds, readOnly locks, and bindSystem port bindings.',
      'Format-Preserving Config Engine & Generic API: Added modular format adapters (preserving comments, whitespace, and unknown keys), strict sandboxed path confinement, secret masking/reveal, and GET/PUT /api/instances/:id/config/:fileId endpoints.',
      'Generic Game Settings UI Tab: Added SchemaSettingsTab with category grouping, typed controls, secret reveal toggles, system-managed lock badges, restart-required banners, multi-file switching, and a Raw File editor toggle — enabled out of the box for V Rising and Windrose.',
    ],
  },
  {
    version: '1.13.1',
    title: 'Modular Backend API Architecture',
    summary:
      'Modularizes the ServerForge backend HTTP and WebSocket API into dedicated context, middleware, live-stream, and domain/game route modules with zero breaking changes to endpoints or behavior.',
    changed: [
      'Backend API Modularization (#248): split the 5,222-line packages/server/src/api/server.ts into 21 focused modules (typed ApiContext, auth/security/error-handler middleware, /ws live-stream handler, domain routes, and per-game route modules) while preserving all 191 endpoints, response formats, and security guardrails.',
    ],
  },
  {
    version: '1.13.0',
    title: 'Discord Bot Settings UI Overhaul & Locked-Down Splash Screen Role Gating',
    summary:
      'Overhauls the Settings -> Discord Bot tab into a compact, 4-section workspace with a live Splash Screen role tester, locks down all Discord Splash Screen buttons and /server commands by default unless a user holds a configured role (or Discord Administrator), and hardens Discord member role detection.',
    added: [
      'Compact Collapsible Connection & Setup Bar (Settings -> Discord Bot): replaces the always-open 3-step setup wizard and token panel with a sleek status strip showing bot state, live panel badges, guild selector, Sync Commands, and an expandable Setup & Token drawer.',
      '4-Tab Discord Workspace (Roles & Access, Channels & Panels, Creation Guardrails, Approvals & Commands): eliminates vertical clutter, gives the Role-to-Permissions Matrix full width with a 1-click Lock Down @everyone banner when public permissions are enabled, and adds a permission-filterable Slash Commands table.',
      'Live Discord Splash Screen Tester (Settings -> Discord Bot -> Roles & Access): impersonate @everyone, any configured role, or Discord Admin and click simulated Hub buttons or /server list to preview live Allowed vs ephemeral Permission Denied replies directly from your matrix.',
    ],
    changed: [
      'Locked-Down-by-Default Discord Buttons & Commands: @everyone now defaults to all permissions OFF; clicking Launch Server, Create New Server, Refresh, pagination, Server Cards, or running /server list, status, guide, or autocomplete without an authorized role immediately returns an ephemeral Permission Denied reply citing required roles.',
      'Hardened Role Detection & Standard Player Role Defaults: extractActor now unions raw Discord gateway member._roles with cached roles (excluding the @everyone guild ID), legacy migration keeps @everyone locked down, and newly added roles in the Web UI start with Launch, Extend, and Flag enabled.',
    ],
  },
  {
    version: '1.12.8',
    title: 'Clean Minecraft In-Game Broadcasts (No [Rcon] Tag)',
    summary:
      'Switches Minecraft in-game update warnings, scheduled reboot notices, and Discord /server say broadcasts from the built-in say command to tellraw @a so players see clean [ServerForge] and [Discord] messages without Minecraft prepending [Rcon].',
    changed: [
      'Clean Minecraft Update & Maintenance Warnings: all built-in Minecraft templates (Standard, CurseForge, Modrinth, Custom) now broadcast via JSON-escaped tellraw @a instead of say, removing the redundant [Rcon] prefix from in-game chat while automatically migrating existing on-disk Minecraft catalog YAMLs on upgrade.',
      'Clean Discord /server say Announcements on Minecraft: /server say now delivers JSON-escaped tellraw @a messages to Minecraft servers so players see [Discord/Username] directly without [Rcon] in front of it.',
    ],
  },
  {
    version: '1.12.7',
    title: 'Discord Role-Based Permissions Matrix & Read-Only Status Channel',
    summary:
      'Adds a web-configurable Discord Role-to-Permissions Matrix in Settings -> Discord Bot so general members can view active servers and launch/join existing ones while restricting server creation (such as Create New Server and /server create) to designated Discord roles like @Server Forger, alongside an optional buttonless Read-Only Status Channel.',
    added: [
      'Web-Configurable Discord Role-to-Permissions Matrix (Settings -> Discord Bot): configure pinned @everyone defaults (Launch, Extend, Flag enabled; Create, Stop, Admin disabled by default) and add guild roles from live Discord role discovery (or raw Role ID fallback) with 6 additive permissions (Launch, Extend, Create, Stop, Flag, Admin). Discord Server Administrators always retain full Admin access.',
      'Hard-Gated Server Creation (Create New Server & /server create): verifies Create permission upfront before opening the creation wizard or queueing Approval requests, replying to unauthorized members with a clean ephemeral Permission Denied message citing authorized roles. Non-admin roles granted Create still follow existing self-service guardrails and Admin Approval triggers.',
      'Optional Read-Only Status Channel (POST /api/discord/readonly-panel & /server status-panel): configure a dedicated public status channel that posts and automatically refreshes a strictly buttonless live server status and join-address embed for view-only members.',
    ],
    changed: [
      'Granular Discord Button & Command Enforcement with Seamless Upgrade Migration: Server Card controls (Extend, Stop, Flag) and slash commands (/server start, extend, stop, flag) enforce per-action role permissions while Hub viewing, Refresh, Server Cards, and How to Connect remain open to all channel members. Legacy discordAllowedRoleIds and discordAdminRoleIds settings migrate automatically into the role matrix on startup with bidirectional sync preserved.',
    ],
  },
  {
    version: '1.12.6',
    title: 'Accurate Docker RAM Monitoring, Dynamic Minecraft JVM Heap & Smart RAM Advisor',
    summary:
      'Fixes Docker Minecraft servers reporting 100% RAM usage at all times by excluding reclaimable Linux file page cache from container memory stats, switching Docker Minecraft containers to dynamic initial/max JVM heap sizing with off-heap headroom, surfacing page-cache & JVM heap breakdowns in the Web UI, aligning Discord Admin Hub alerts, and adding Safe-to-Lower RAM suggestions.',
    added: [
      'Web UI Page-Cache & JVM Heap Breakdown: Instance Detail, Overview, and Deploy & Config forms now display active working-set RAM alongside excluded Linux page cache and the computed Docker Minecraft INIT_MEMORY / MAX_MEMORY heap range with off-heap headroom.',
      'Safe-to-Lower RAM Advisor & 1-Click Lower Action: when a server has ample headroom above its workload baseline and observed peak RAM, ServerForge surfaces a non-intrusive "Lower RAM" suggestion (plus a 💡 RAM Tip in Discord Admin Inspector) so you can reclaim unused host RAM.',
    ],
    changed: [
      'Accurate Docker Container RAM Usage: subtracts reclaimable Linux page cache (total_inactive_file or cache on cgroup v1, inactive_file on cgroup v2) to match docker stats working-set memory instead of counting cached world files as active RAM.',
      'Dynamic Docker Minecraft JVM Heap & OOM Headroom: replaces static MEMORY=100% (which pinned -Xms == -Xmx and pre-touched the full RAM cap at startup) with dynamic INIT_MEMORY (1–2 GB) and headroom-adjusted MAX_MEMORY (~12% / 512 MB–2 GB reserved inside the container cap for JVM Metaspace, Netty buffers, and OS overhead), matching the native runtime and allowing Java 17/21/25 G1GC to shrink unused heap when idle.',
      'Smarter Minecraft RAM Advisor & Discord Consistency: stops triggering false +2 GB escalations on healthy Minecraft servers without OOM or overload warnings, aligns Discord #admin-logs High RAM flagging for Minecraft to 95% (matching Web UI), and shows excluded Linux page cache in the Admin Server Inspector CPU / RAM field.',
    ],
  },
  {
    version: '1.12.5',
    title: 'Docker CPU Core Caps, Scheduler Priority, Live Tuning & Host OS Reserve Guardrails',
    summary:
      'Gives you direct control over how much CPU your Docker game servers can consume, lets you tune both hard core caps and relative priority live without restarting running containers, protects Windows/Linux host responsiveness with configurable OS reserve guardrails, and accounts for WSL2/Docker Engine vCPU limits.',
    added: [
      'Per-Server Docker CPU Core Caps & Scheduler Priority: limit any Docker game server from 0.25 to 128 vCPUs (or leave Unlimited) using Linux CFS quotas (CpuPeriod + CpuQuota) and assign Low (512), Normal (1024), or High (2048) CPU contention priority shares across Deploy, Config, and Settings.',
      'Restart-Free Live CPU Tuning (PATCH /api/instances/:id/cpu): click "Tune CPU Live" directly in the Server Detail telemetry strip or edit Docker CPU Allocation in the Config tab to change core caps or clear limits back to Unlimited live while players stay connected.',
      'Segmented Host CPU Allocation Bar & Contention Preview: Overview, Instance Detail, Deploy, and Settings show a live CpuBudgetBar breaking down committed container vCPUs, available headroom, and Host OS reserve, plus a scheduler share split preview whenever multiple Docker servers run together.',
      'Host OS CPU Reserve & Default Guardrails (Settings -> General & Guardrails): configure Host OS CPU Reserve (default 1 core), default CPU cap/priority for newly deployed Docker servers, and toggle soft warning vs hard blocking (enforceCpuReserveGuardrail), with automatic Docker Engine NCPU detection for WSL2 .wslconfig limits.',
    ],
    changed: [
      'Live Usage Bars & Discord CPU Visibility: Server CPU tiles on Overview and Instance Detail render cores used vs. cap with near-cap throttling indicators, while Discord /server status embeds, persistent status panels, control cards, and the Admin Server Inspector surface Docker CPU usage, caps, and priority weights.',
    ],
  },
  {
    version: '1.12.4',
    title: 'Unified Discord Admin Control Hub, 4-Tab Server Inspector & Post-Reset Splash Re-Anchoring',
    summary:
      'Redesigns the Discord Admin Channel (#admin-logs) into a clean, unified Admin Control Hub matching the Player Boot Splash (#game-servers) with 1-click color-coded server buttons, visual issue/flag/RAM highlighting, a private 4-tab Admin Server Inspector, standalone urgent alert pings, and automatic post-reset splash screen re-anchoring.',
    added: [
      'Unified Discord Admin Control Hub (#admin-logs): replaces cluttered per-server cards with a single compact Admin Hub showing a Host Health strip (CPU, RAM, Free Disk, version), priority issue sorting, visual flag/crash/RAM badges, all-server visibility (including Admin-Only and Web-Only servers), 1-click color-coded server buttons (15/page with pagination), a Pending Approvals drawer, /server admin-panel, and Settings controls (Post / Refresh Admin Hub + Repost New).',
      'Private 4-Tab Ephemeral Admin Server Inspector: click any server button on the Admin Hub (or Inspect Server on an alert) to inspect Overview (live stats, active flags with 1-click resolve, crash diagnostics, RAM advisor), Activity Logs (category filters and pagination), Live Console Tail (secret-redacted preview plus downloadable .txt log export), and Admin Controls (Start/Restart/Stop, Backup, Restrict/Unrestrict, Clean Crash Files, Broadcast, Whitelist, Make Permanent, and Unflag — including Web-Only servers).',
      'Standalone Urgent Alert Cards: new Server Flags, Crash-Loop Halts, and Pending Creation Approvals post compact pingable alert cards so admins get notified immediately while the Admin Hub automatically re-anchors right below them.',
    ],
    changed: [
      'Post-Reset & Self-Update Splash Re-Anchoring: warning, applying-update, and rebooting status notices remain visible at the bottom during resets; once startup and server auto-resume finish, ServerForge posts a green "ServerForge Updated & Back Online" / "Server PC Back Online" confirmation and ensures both the #game-servers Player Splash and #admin-logs Admin Control Hub sit as the final message in their channels (editing in place if already last, or reposting fresh at the bottom).',
      'Automatic Legacy Log Card Cleanup: older per-server discord_admin_log_cards messages are automatically removed from #admin-logs on first Admin Hub sync.',
    ],
  },
  {
    version: '1.12.3',
    title: 'Minecraft World & Dimension Regeneration',
    summary:
      'Adds an easy World & Dimension Regeneration tool inside the Minecraft Server Properties tab so you can wipe and regenerate the Full World, Nether only, or The End only with optional new-seed control while keeping mods, plugins, configs, whitelists, ops, and datapacks intact.',
    added: [
      'World & Dimension Regeneration UI: new card and confirmation modal inside the Minecraft Server Properties tab displaying detected world name, dimension folder sizes, current seed, scope selection (Full World, Nether Only, The End Only), optional new/cleared World Seed input, and auto-restart toggle.',
      'Vanilla, Modded & Paper/Spigot Layout Support: safely inspects and wipes both Vanilla/NeoForge/Fabric/Forge (world/DIM-1, world/DIM1) and Paper/Spigot/Purpur (world_nether, world_the_end) layouts using sandboxed level-name resolution while preserving non-empty world/datapacks/ on full resets.',
      'Safe Lifecycle & Lease Preservation: new GET /api/instances/:id/minecraft/world and POST /api/instances/:id/minecraft/world/regenerate endpoints stop running servers cleanly before wiping, preserve active temporary Discord/UI leases on restart, and log actions in both the console and audit log.',
    ],
  },
  {
    version: '1.12.2',
    title: 'Windows Docker Firewall Popup Silence, ActiveStore Auditing & Hop 2 Actionability',
    summary:
      'Eliminates greyed-out Windows Security Alert popups for Docker Desktop across all firewall profiles without opening Public/Domain ports, expands Docker/WSL Inbound Block-rule cleanup and ActiveStore policy diagnostics, verifies post-apply firewall state, and adds Hop 2 inline feedback and automatic re-checking.',
    added: [
      'All-Profile Popup Silencing (Default-Block Preserved): sets NotifyOnListen False across Domain, Private, and Public profiles during firewall setup, elevated boot, and Windows installer scripts while keeping Windows Defender Firewall 100% ON and opening zero Public/Domain inbound ports.',
      'ActiveStore Policy & Adapter Auditing: inspects Windows Firewall ActiveStore (falling back to PersistentStore), flags hard blockers (AllowLocalFirewallRules=False and Private "Block all incoming connections" ShieldsUp mode) plus secondary Public network adapters, and exposes them in Hop 2 and Section 2.',
      'Hop 1 Listening Process Visibility: resolves the Windows owning process for listening game ports via Get-Process and warns if a Windows Docker game port is owned by a non-Docker/WSL binary.',
    ],
    changed: [
      'Expanded Docker & WSL2 Block-Rule Cleanup: detects and removes stale Inbound Block rules for com.docker.backend.exe, vpnkit.exe, wslrelay.exe, Docker Desktop.exe, and com.docker.proxy.exe across both Program filters and DisplayNames (including Public/Any rules), while exposing a 1-click "Remove Block Rules & Open Ports" action directly in Hop 2.',
      'Post-Apply Firewall Verification & Hop 2 Inline UX: applyInstanceRules now re-inspects ActiveStore after direct or elevated UAC execution so blockers or unpersisted rules report ok: false with clear diagnostics; Network & Firewall Hop 2 buttons show loading spinners, Admin UAC indicators, inline feedback inside Hop 2, and automatically re-run the 5-hop check on success.',
    ],
  },
  {
    version: '1.12.1',
    title: 'Windows Docker LAN/WAN Port Forwarding Fix & Fast Firewall Inspection',
    summary:
      'Fixes Docker Desktop port forwarding on Windows 11 when WSL2 mirrored networking is present in .wslconfig, eliminates Windows Firewall WMI probe timeouts that caused Profile: Unknown / skipped rules, and adds Docker Desktop backend Block-rule cleanup.',
    added: [
      '1-Click Windows Docker Networking Repair: automatically detects conflicting WSL2 networkingMode=mirrored in .wslconfig on Windows, disables it when starting/installing Docker Desktop, and surfaces a 1-click "Fix Docker Networking & Restart Docker" action across ServerForge and Hop 1 diagnostics that cleanly stops and restarts running Docker servers.',
      'Factorio Docker LAN Tip: documents that bridged Docker containers require Multiplayer -> Connect to address (LAN IP + Port) instead of Browse LAN games broadcast discovery.',
    ],
    changed: [
      'Fast Windows Firewall Inspection & Docker Backend Auditing: rewrote the Windows Firewall PowerShell probe using bulk Get-NetFirewallPortFilter matching so inspection completes rapidly without 15s WMI timeouts, scopes Allow checks to matching programs (preventing old Native rules from masking missing Docker rules), audits and cleans stale Inbound Block rules on com.docker.backend.exe / vpnkit.exe, and uses the valid -Profiles Private parameter on Hyper-V firewall rules.',
    ],
  },
  {
    version: '1.12.0',
    title: 'Docker-First Deployment, Automatic Docker/WSL2 Setup & WAN Security Hardening',
    summary:
      'Makes isolated Docker containers the default runtime across all 12 Docker-supported games, adds automatic Docker Desktop/Engine startup and 1-click WSL2 + Docker Desktop installation, hardens external WAN connectivity and RCON/REST firewall/loopback lockdowns across all 13 server templates, and ships multiple live-verified runtime fixes.',
    added: [
      'Docker-First Default Deployment (Settings -> General & Guardrails): all 12 Docker-supported games now default to isolated Docker containers (Windrose stays Native), with per-server Docker/Native switching, legacy .env auto-migration (RUNTIME_MODE=auto), and full custom modpack ZIP support in Docker.',
      'Automatic Docker Startup & 1-Click WSL2 / Docker Setup: ServerForge automatically starts Docker Desktop / Docker Engine on launch and before booting containers when already installed, and surfaces a 1-click "Install & Set Up Docker" + reboot-and-resume card across Overview, Deploy, Server Detail, and Settings when Docker or WSL2 is missing.',
      'Full 13-Game WAN & Security Hardening: enforces contiguous UDP port blocks (Valheim +1/+2, Ark: ASA +1), live Windrose Invite & Valheim Crossplay code streaming (with password redaction), 5-hop WAN + CGNAT/Double-NAT diagnostics, Private + Hyper-V Windows Firewall rules for Docker/WSL2, and explicit inbound BLOCK rules on all internal RCON/REST ports.',
    ],
    changed: [
      'Live-Verified Server Fixes: migrated PaperMC downloads from the sunset v2 API to PaperMC Fill v3, fixed Factorio Docker rconpw & non-root PUID/PGID ownership, upgraded POSIX server stop teardown to full process groups (-pgid) so wrapper scripts leave zero orphan processes, fixed Rust Linux Steamworks library loading while disabling Rust+/web RCON, cleared loopback server-ip in Minecraft, disabled Project Zomboid internal UPnP, and updated Valheim/V Rising A2S query notes.',
    ],
  },
  {
    version: '1.11.4',
    title: 'No-Browser Launch Mode & Quiet Windows Startup',
    summary:
      'Adds a Settings toggle, --no-browser CLI flag, and SERVERFORGE_NO_BROWSER=1 environment variable so ServerForge.exe can start quietly in the Windows system tray without launching Edge or Chrome, and defaults Windows autostart tasks to no-browser mode to save RAM on dedicated server PCs.',
    added: [
      'Windows Launch Behavior Toggle (Settings -> General & Guardrails): toggle "Auto-open dashboard in browser on launch" off so ServerForge.exe starts quietly in the Windows system tray without launching Edge/Chrome on startup.',
      '--no-browser CLI Flag & SERVERFORGE_NO_BROWSER=1 Env Var: launch ServerForge.exe --no-browser (or set SERVERFORGE_NO_BROWSER=1 in .env) to skip auto-opening a browser while keeping the Windows system tray icon active.',
    ],
    changed: [
      'Quiet Windows Autostart Task: scripts/register-autostart-exe.ps1 now passes --no-browser by default (opt back in with -OpenBrowserOnLaunch) so unattended reboots do not leave a browser open on the server PC, and clicking Open Dashboard in the system tray always opens the browser on demand.',
    ],
  },
  {
    version: '1.11.3',
    title: 'Auto-Sync & 1-Click Post for Per-Server Discord Admin Log Splash Cards',
    summary:
      'Automatically posts and refreshes per-server Admin Log Splash Cards in your Discord Admin Channel on bot startup for all existing servers, and adds a 1-click "Post / Refresh Log Cards" button in Settings -> Discord Bot.',
    added: [
      '1-Click "Post / Refresh Log Cards" Button: added right beside the Admin Channel selector in Settings -> Discord Bot so you can immediately post or refresh every deployed server\'s live Admin Log Splash Card (and see clear permission errors if the channel is missing bot access).',
    ],
    changed: [
      'Auto-Sync Admin Log Splash Cards on Bot Startup: whenever the Discord bot connects with an Admin Channel configured, ServerForge now automatically posts/updates the per-server Splash Cards for all existing servers without waiting for a new server event.',
    ],
  },
  {
    version: '1.11.2',
    title: 'Per-Server Admin Log Splash Cards, Extend Idle Grace Modal, Crash Cleanup & Anti-Spam Guardrails',
    summary:
      'Replaces #admin-logs event stream spam with clean per-server live Splash Cards and a private View Full Logs viewer, upgrades Discord idle-grace extension to a whole-number m/h modal with clear confirmation, adds automatic & 1-click crash/temp file cleanup in the Web UI, enforces boot-gated creation cooldowns & 3-request timeouts, and adds a direct GitHub PAT creation link in Settings.',
    added: [
      'Per-Server #admin-logs Splash Cards & Private Full Logs Viewer (#239): each server now maintains a single live-updating Splash Card in #admin-logs showing its latest log entry and a "View Full Logs" button with category filters and pagination (while Approval & Flagged cards still post directly).',
      'Auto + 1-Click Crash & Temp File Cleanup (#237): automatically cleans stale session.lock and partial downloads before boot, and adds a 1-click "Clean Up Temp Files" button on stopped/errored servers in the Web UI while preserving worlds, configs, and mods.',
      'Direct GitHub PAT Helper Link (#240): added a "Create token on GitHub" link right beside the Optional GitHub Personal Access Token field in Settings -> Diagnostics & Activity.',
    ],
    changed: [
      'Extend Idle Grace Modal (m / h) (#238): replaced the fixed +30m button with an "Extend Idle Grace" modal accepting whole numbers with m (minutes) or h (hours), clamped to the 24h cap, with an unmistakable confirmation banner showing the added time and new total.',
      'Boot-Gated Creation Cooldown & Anti-Spam Guardrails (#235, #236): non-admins wait while their newly created server completes its first boot before creating another, can submit up to 3 approval requests before a configurable timeout (default 5 min, Admins bypass), and older open private Create windows are automatically invalidated to prevent spam creation.',
    ],
  },
  {
    version: '1.11.1',
    title: 'Smart Active Capacity, Discord Server Flagging, CurseForge NeoForge Fix & Guardrails',
    summary:
      'Adds RAM-aware Smart Active Capacity, introduces Discord Server Flagging with Admin Channel resolution and Web App Unflag controls, fixes native CurseForge NeoForge/Forge modpack booting (including ATM11), blocks Minecraft port collisions and RAM overcommits, restricts Discord Save & Stop to Admins, and fixes long server name overflow in the Web UI.',
    added: [
      'RAM-Aware Smart Active Capacity (#231): the Active Capacity dashboard card now calculates how many servers actually fit in your usable host RAM based on configured server RAM caps (bounded by Max Concurrent Servers) and displays allocated RAM and bottleneck status.',
      'Discord Server Flagging & Admin Resolution (#232): added a "Flag" button to Discord Server Controls (online or offline) opening a reason modal, locking re-flagging until an Admin unflags it, alerting the Discord Admin Channel with quick actions (Restart, Save & Stop, Restrict, Unflag), and displaying a Flagged badge + 1-click Unflag button in the Web App.',
    ],
    changed: [
      'CurseForge Native NeoForge/Forge Modpack Boot Fix (#229): proactively downloads and runs the official NeoForge/Forge server installer with ServerForge\'s managed Java runtime whenever libraries/.../win_args.txt or unix_args.txt is missing (fixing ATM11 boot crashes) and launches directly via managed Java.',
      'Strict RAM & Committed RAM Boot Guardrails (#227): booting now checks both live free RAM and total committed RAM across active servers against the server\'s configured RAM limit to prevent OOM disconnects.',
      'Minecraft Port Conflict Prevention (#226): blocks booting when any port collides with another active server or external host process, validates duplicate ports on config updates, and syncs query.port in server.properties.',
      'Admin-Only Discord Save & Stop (#228): restricted Discord "Save & Stop" to Discord Admins only so regular players cannot abuse it to stop live servers.',
      'Web App Long Server Name Wrapping (#230): fixed long unbroken server names overflowing across status badges and card boundaries.',
    ],
  },
  {
    version: '1.11.0',
    title: 'Discord App UX Redesign, Configurable RAM Dropdown & Restricted Servers',
    summary:
      'Redesigns the Discord Splash Screen around two unmistakable buttons (Launch Server & Create New Server), fixes regular-member boot access, adds a configurable RAM dropdown (2–32 GB) with strict validation, auto-boots instantly deployed servers, and introduces a Restricted Servers admin lock list.',
    added: [
      'Two-Button Discord Splash Screen & Searchable 2-Step Create Wizard (#224): replaces the public dropdown with "Launch Server" and "Create New Server" buttons that open private ephemeral pickers, adds a Search Game modal + pagination for large game catalogs, and detects existing same-game servers in Step 2 with a 1-click "Open Existing Server" shortcut.',
      'Configurable Discord RAM Dropdown (2–32 GB) (#222): replaces free-text RAM input with a clean dropdown pre-selecting each game\'s Recommended RAM as default, configurable Min/Max RAM limits in Settings -> Discord Bot, and strict validation (eliminating silent 100 GB -> 64 GB clamping).',
      'Restricted Servers List & Self-Service Policy Toggles (#221, #223): check any deployed server in Settings -> Discord Bot to lock it to Discord Admins only, and toggle self-service instant deploy, duplicate-game approval, and the online server approval threshold directly from the Web UI.',
    ],
    changed: [
      'Fixed Regular-Member Server Boot Access (#221): leaving Allowed Roles empty now lets anyone with Player App Channel access start non-restricted existing servers (while selecting Allowed Roles restricts access to those roles + Admins).',
      'Auto-Boot on Instant Deploy (#223): instantly deployed servers from Discord now automatically start first-time install & boot right away with live status updates.',
    ],
  },
  {
    version: '1.10.9',
    title: 'Complete Default Discord Bot Permissions & Private Admin Channel Access',
    summary:
      'Upgrades the Discord bot invite link with all required permissions out of the box, adds a 1-click Private Admin Channel (Administrator) re-invite option, and flags exact missing channel permissions directly in Discord Bot settings.',
    changed: [
      'Upgraded Default Discord Bot Invite Permissions: the 1-click invite URL now requests View Channel, Send Messages, Manage Messages, Embed Links, Attach Files, Read Message History, Use External Emojis, Use Application Commands, and Send Messages in Threads.',
      '1-Click Private Admin Channel Access & Re-Invite Controls: added an always-accessible "Update Bot Permissions" helper (including an optional "Grant Private Channel Access (Admin)" invite link) so private Admin Log channels where @everyone is denied work without hunting through Discord channel overrides.',
      'Actionable Per-Channel Permission Diagnostics: channels missing View Channel, Send Messages, Embed Links, or Read Message History now display the exact missing permission names right in Settings -> Discord Bot.',
    ],
  },
  {
    version: '1.10.8',
    title: 'Custom / Private Minecraft Modpacks, Multi-GB ZIP Uploads & Bulk Mod Manager',
    summary:
      'Adds first-class support for hosting private or unpublished Minecraft modpacks not listed on CurseForge or Modrinth, with streamed multi-GB ZIP uploads, automatic Forge/NeoForge/Fabric setup, safe world-preserving updates, and bulk .jar mod uploads.',
    added: [
      'Minecraft Custom / Private Modpack Edition: a new 4th edition under Minecraft in One-Click Deploy with drag-and-drop ZIP uploads, live progress bars, and smart layout detection (Full Server Packs, mods/ + config/ + kubejs/ bundles, or flat .jar mod archives).',
      'Automatic Modloader & Java Setup for Content Bundles: when a custom ZIP only includes mods/ & config/ (or flat .jar files), ServerForge automatically organizes the mods and installs the selected Forge, NeoForge, or Fabric server plus matching Java 8/17/21/25 runtime.',
      'Safe Custom Modpack Updates & Bulk .jar Upload in Manage → Mods: upload updated private modpack ZIPs in Replace (keep worlds, server.properties, whitelist, ops & JVM args) or Merge mode, and bulk-upload multiple .jar mods/plugins at once.',
      'Configurable Max Custom Modpack Upload Size (Settings → General & Guardrails): defaults to 2 GB (covering ATM-sized packs) and can be raised up to 16 GB with 1-click presets, streamed directly to disk with Zip-Slip & unsafe-executable protection.',
    ],
  },
  {
    version: '1.10.7',
    title: 'Project Zomboid Vanilla vs Steam Workshop (Modded) in One-Click Deploy',
    summary:
      'Brings Minecraft-style Server Edition cards (Vanilla vs Steam Workshop Modded) directly to Project Zomboid in One-Click Deploy, with an inline Steam Workshop Collection & Mod Importer and a quick-link shortcut from existing servers\' Configuration tab.',
    added: [
      'One-Click Deploy Server Edition Switcher for Project Zomboid: choose between Vanilla and Steam Workshop (Modded) right on the Deploy screen (with a 2 Editions badge matching Minecraft) — paste a Steam Workshop Collection or Mod URL/ID before deploying with zero API key required.',
      'Pre-Deploy Collection Importer & INI Preview: resolves Steam Collections inline during deploy with Build 42 (\\ModID) / Legacy Build 41 formatting, sub-mod checkboxes, load ordering, custom Map= folders, and non-blocking missing Mod ID support.',
    ],
    changed: [
      'Cleaner Project Zomboid Config Forms: replaces raw semicolon Steam Workshop Item IDs & Mod IDs textboxes on One-Click Deploy and Instance Configuration with the dedicated Steam Workshop Collection Importer and a one-click shortcut to Manage → Steam Workshop Mods.',
    ],
  },
  {
    version: '1.10.6',
    title: 'Universal Player Tracking Across All 12 Games (RCON, Steam A2S & Console Logs)',
    summary:
      'Fixes live player count & username tracking for Project Zomboid, Rust, Valheim, V Rising, and Windrose so Dashboard status, Discord player alerts, scheduled maintenance restarts, and manual update countdowns work across every built-in game.',
    added: [
      'Steam Source A2S_INFO UDP Query Protocol: adds zero-dependency A2S_INFO (with S2C_CHALLENGE handshake) so Valheim and V Rising report live connected player counts automatically.',
      'Console-Log Player Tracking Preservation: preserves live console join/leave player counts across periodic stats polls for log-tracked (Windrose) and count-only A2S (Valheim, V Rising) servers.',
    ],
    changed: [
      'Project Zomboid & Rust RCON Player Polling Fix: fixes QueryService to fall back to rconPortKey when portKey is unset, adds explicit portKey: rcon, Rust status parsing, and console playerEvents, and enables maintenance.playerCount across all 5 new games.',
      'Automatic Upgrade Backfill: existing Windows installations automatically receive the updated player-tracking & maintenance metadata on startup without overwriting custom YAML edits.',
    ],
  },
  {
    version: '1.10.5',
    title: 'Project Zomboid Steam Workshop Mod & Collection Support',
    summary:
      'Adds a dedicated Steam Workshop Mods tab for Project Zomboid servers with zero-API-key Steam Collection & Item snapshot imports, automatic Build 42 backslash Mod ID formatting, on-disk mod.info scanning, optional SteamCMD pre-fetch, and custom Map= support.',
    added: [
      'Steam Workshop Collection & Mod Importer: paste any public Steam Workshop Collection URL/ID or individual Mod URL/ID (no Steam API key required) to populate WorkshopItems=, Mods=, and Map= automatically.',
      'Build 42 & Legacy Build 41 INI Support: automatically prefixes active Mod IDs with \\ for Build 42 (with a Legacy Build 41 toggle), supports per-sub-mod checkboxes, drag/arrow load ordering, custom Map= folders (always keeping Muldraugh, KY last), and live INI preview with Save & Restart.',
      'Hybrid Mod ID Discovery: combines instant Steam description parsing with authoritative on-disk mod.info scanning plus a one-click "Fetch Missing via SteamCMD" button for mods whose descriptions omit their Mod ID.',
    ],
  },
  {
    version: '1.10.4',
    title: 'Project Zomboid Automatic Firewall & Build 42 Networking Fix',
    summary:
      'Fixes Windows Defender Firewall rule targeting for bundled JVM game servers (preventing global JAVA_HOME from hijacking Project Zomboid firewall rules) and passes full Build 42 native library paths and explicit UDP port flags on launch.',
    changed: [
      'Windows Firewall Bundled JVM Fix: explicit absolute java.exe binaries (such as Project Zomboid\'s bundled jre64/bin/java.exe) are now always preserved for pre-launch Windows Firewall -Program rules instead of being overridden by a global JAVA_HOME, and firewall auto-block inspection now detects blocks on Zomboid\'s java.exe.',
      'Project Zomboid Build 42 Launch Flags: adds natives/win64 to -Djava.library.path and passes explicit -port and -udpport CLI flags matching ServerForge\'s Firewall and UPnP port allocations.',
    ],
  },
  {
    version: '1.10.3',
    title: 'Project Zomboid & Windrose Boot Fixes, Live SteamCMD Progress & Clickable Fleet Cards',
    summary:
      'Fixes native startup crashes for Project Zomboid (#209) and Windrose (#211), streams live SteamCMD download progress and an elapsed timer during installs, and makes Server Fleet cards clickable to Manage with a safeguarded 2-click Delete option.',
    added: [
      'Live SteamCMD Download Progress & Elapsed Timer: streams real-time download percentage, GB transferred, and MB/s speed every 4 seconds during SteamCMD installs alongside a live ticking elapsed timer in the activity banner.',
      'Clickable Server Fleet Cards & Safeguarded Delete: click anywhere on a Server Fleet card to open Manage; the old Manage button is now a 2-click armed Delete button ("Delete" → "Confirm Delete?" → Confirmation Modal) that stays disabled while a server is running.',
    ],
    changed: [
      'Project Zomboid Native Launch Fix (#209): uses a dynamic java/* wildcard classpath so Build 41 and Build 42+ jars (including projectzomboid.jar) always resolve zombie.network.GameServer.',
      'Windrose Config Sync & Auto-Heal (#211): automatically removes broken pre-v1.10.3 ServerDescription.json files so Windrose generates its valid Version: 1 / ServerDescription_Persistent schema on first boot, then safely merges settings on subsequent starts.',
    ],
  },
  {
    version: '1.10.2',
    title: 'Dynamic Steam Store Genres & Multi-Genre Catalog Filters',
    summary:
      'Replaces static single-category pills with live multi-genre filtering pulled dynamically from Valve\'s Steam Store API (with a 24-hour disk cache and automatic offline/non-Steam fallbacks).',
    added: [
      'Dynamic Steam Store Genres & Artwork Sync: automatically fetches live game genres and header artwork from Steam\'s public Store API in the background with a 24-hour disk cache, so genre or artwork updates on Steam flow into ServerForge automatically.',
      'Multi-Genre Filter Pills with Live Counts: games now match all of their genres (e.g. Action, Adventure, RPG, Simulation, Strategy, Sandbox) with live counts on every filter pill across One-Click Deploy and Game Templates.',
    ],
  },
  {
    version: '1.10.1',
    title: 'Online Box Art Backfill for Upgraded Installs & Minecraft Key Art',
    summary:
      'Fixes missing game box art on upgraded installations for Ark: Survival Ascended, Factorio, Palworld, Satisfactory, and Minecraft without overwriting custom YAML edits.',
    changed: [
      'Automatic Box Art Backfill: upgraded hosts with pre-v1.10.0 on-disk catalog YAMLs now automatically receive default Steam CDN artwork for Ark: Survival Ascended, Factorio, Palworld, and Satisfactory.',
      'Minecraft Key Art: added official Mojang landscape key art to Minecraft Standard, CurseForge Modpack, and Modrinth Modpack templates.',
    ],
  },
  {
    version: '1.10.0',
    title: '5 Priority Game Templates & Split Master-Detail Catalog UI with Online Box Art',
    summary:
      'Expands the built-in catalog to 12 templates (10 games) with Rust, Windrose, Valheim, V Rising, and Project Zomboid, and upgrades the One-Click Deploy, Templates, and Overview pages with a scalable Split Master-Detail layout and online game box art.',
    added: [
      '5 New Built-In Game Server Templates: Rust, Windrose (Invite Code & Direct IP modes), Valheim (with crossplay & world presets), V Rising (PvE/PvP & loopback RCON), and Project Zomboid (loopback RCON & optional Steam Workshop IDs) — all with native SteamCMD config generation, direct launch plans, firewall rules, and realistic ~5-player RAM guardrails.',
      'Online Game Box Art (ON by default): loads official Steam 460×215 header artwork directly in the browser with zero local disk storage and an accent-tinted monogram fallback for non-Steam or offline titles, plus a persistent Art toggle on the Deploy rail.',
      'Search & Category Filters: quickly filter the growing catalog by name, description, or category on both One-Click Deploy and Game Templates.',
    ],
    changed: [
      'Split Master-Detail Deploy UI: replaces the flat card grid above the form with a sticky searchable game rail on the left and a full configuration hero panel on the right, collapsing cleanly on mobile viewports.',
      'Server Fleet & Templates Polish: displays optional compact game box art thumbnails on Overview server cards and Templates rows, and updates the custom template starter YAML to Enshrouded.',
    ],
  },
  {
    version: '1.9.5',
    title: 'Manual Update Player Warning Countdowns & Modpack Update Detection',
    summary:
      'Manual ServerForge and game server updates now warn online players before resetting using your Scheduled Reboot warning intervals, and modded Minecraft pack updates are now accurately detected and prominently surfaced across both the Server Fleet and Server Detail views.',
    added: [
      'Manual Update Warning Countdowns: triggering a manual ServerForge update or a manual game server update while servers are running now schedules a player-warning countdown using your Scheduled Daily Reboot warning intervals (default 15m, 5m, 1m), broadcasting warnings in-game, logging to the console, and posting notices to the Discord Admin Channel & Splash Screen banner.',
      'Live Top-Bar Countdown Banner with Skip Wait & Cancel: active manual update countdowns display a live ticking MM:SS banner at the top of the Web Dashboard with 1-click "Update Now (Skip Wait)" and "Cancel Update" controls (cancelling broadcasts a cancellation notice to players in-game).',
      'Prominent Modpack Update Badges & Banner: Server Fleet cards now automatically check modded Minecraft servers and show a clickable "Pack Update" badge when a newer version is out, and the Server Detail page shows a clear "Modpack Update Available" banner with the new version name and a 1-click "Review & Update" button.',
    ],
    changed: [
      'Reliable CurseForge Modpack Update Detection: uses exact CurseForge slug= API lookup (fixing hyphenated slugs like all-the-mods-10), saves installed pack metadata (.serverforge-modpack.json) on initial native install so updates are tracked even when deployed with "Latest", and filters native pack checks to releases that include a Server Pack.',
    ],
  },
  {
    version: '1.9.4',
    title: 'Smart RAM Advisor & 1-Click Increase RAM + Restart',
    summary:
      'Estimates how much RAM each server actually needs based on installed Minecraft mod count, world size on disk, active/peak players, and live memory or overload pressure — and adds a 1-click button to raise the RAM limit and restart safely.',
    added: [
      'Smart RAM Advisor Engine: automatically estimates recommended RAM in clean 2 GB steps using installed mod count (e.g. 300+ modpacks), world size on disk, active & peak player counts, live RAM utilization, recent "Can\'t keep up!" overload warnings, and OutOfMemoryError detection, safely clamped to your host RAM minus the configured reserve.',
      '1-Click "Increase to X GB & Restart" Button: shown directly inside the Server Detail RAM card when a running server needs more headroom (with an online-player confirmation prompt and automatic lease preservation), plus a 1-click "Set RAM to X GB" banner on stopped servers so you can right-size modpacks before booting.',
      'Java >16 GB GC Advisory: flags when a recommended Minecraft heap exceeds 16 GB so you know when larger heaps may introduce garbage-collection pause spikes.',
    ],
  },
  {
    version: '1.9.3',
    title: 'Fix Live Per-Server RAM & CPU Refresh on Server Detail Page',
    summary:
      'Fixes the Server RAM indicator getting stuck on "Measuring..." on the Server Detail page and replaces bulky Windows process JSON queries with a fast, compact Win32_Process sampler.',
    changed: [
      'Server Detail Live Sync: fixed missing stats dependencies in InstanceDetailPage so live WebSocket RAM, CPU, player, and uptime updates render immediately every 10 seconds (plus an initial sample 2 seconds after server boot).',
      'Fast Windows Process-Tree Telemetry: queries only numeric Win32_Process fields (PID, ParentPID, WorkingSetSize, UserModeTime, KernelModeTime) instead of full CommandLine JSON, eliminating PowerShell parse failures and reducing overhead.',
    ],
  },
  {
    version: '1.9.2',
    title: 'Live Per-Server RAM & CPU Resource Monitoring',
    summary:
      'Adds real-time per-server RAM and CPU usage tracking for both Native Windows/Linux game servers and Docker containers so you can see exactly how close each server is to its configured RAM limit.',
    added: [
      'Native Process-Tree RAM & CPU Telemetry: measures total RSS memory and CPU% across each native server and all child processes (e.g., run.bat -> java.exe, PalServer, ArkAscendedServer, FactoryServer) using a lightweight shared OS snapshot cache.',
      'Server Fleet & Detail Resource Monitoring: every running server card now shows live RAM usage vs cap (with color-coded green/amber/red utilization bars) and live CPU%, plus a dedicated Live Resource Strip on each Server Detail page with a 1-click "Near RAM cap — Increase in Config" shortcut when usage reaches 85%+.',
      '10-Second Live WebSocket Updates: per-server RAM, CPU, and player stats now refresh automatically every 10 seconds while the dashboard is open.',
    ],
  },
  {
    version: '1.9.1',
    title: 'Reliable Live Player Join/Leave Detection on Upgraded Installs & Modded Minecraft',
    summary:
      'Fixes real-time Discord Admin Channel player join/leave notifications on upgraded ServerForge installations, Docker/Paper/Forge/NeoForge ANSI-colored console output, and Minecraft servers with hidden or Anonymous Player listings.',
    changed: [
      'Upgraded Template Fallback: built-in CatalogService now automatically backfills playerEvents console hooks and RCON listPlayersNameRegex on existing on-disk catalog/games/*.yaml templates after self-updates.',
      'ANSI & Color-Code Stripping: Docker log streaming and console join/leave parsing now strip full ANSI CSI/OSC escape codes and Minecraft section-sign formatting codes (plus handle "(formerly known as ...)" renames and Bedrock dot-prefixed usernames) before matching.',
      'Immediate Boot Tracking & RCON Resilience: fresh server starts now track joins within the first 30 seconds without boot-snapshot suppression, immediately refresh the Web UI & Splash Screen roster on console join/leave, and fall back to Minecraft RCON list when SLP returns "Anonymous Player" or fails.',
      'Admin Channel Defaults: Player Join & Leave Activity now defaults ON alongside the other Admin Channel feeds (still strictly silent unless an optional Admin Channel is configured).',
    ],
  },
  {
    version: '1.9.0',
    title: 'Discord App Experience, Optional Admin Channel & Self-Service Server Creation',
    summary:
      'Reimagines the Discord integration as an interactive zero-clutter app inside Discord with a single updating Splash Screen, private ephemeral Server Cards, an optional categorized Admin Channel with cross-game player join/leave detection, player-driven idle auto-shutdown, and Allowed-Role first-of-type server creation with an Admin approval queue.',
    added: [
      'Discord App Splash Screen & Zero-Clutter Ephemeral Server Cards: single persistent auto-updating Splash Screen with a "Select a server..." dropdown, utility row (+ New Server & Refresh), pagination beyond 25 servers, live maintenance/idle countdown banners, and private in-place ephemeral Server Cards with live Starting -> Online updates (#191).',
      'Optional Discord Admin Channel & Role-Aware Controls: dedicated ops channel (migrated from legacy notification channel, never falling back to the Player App Channel) with independent toggles for Player Join/Leave, Server Start/Stop & User Audit, Crashes & Idle Shutdowns, and Security/Maintenance, plus an extra in-card Admin row (Backup Now, Broadcast modal, Whitelist modal, Make Permanent) shown automatically to Admins (#192).',
      'Cross-Game Player Join/Leave Detection Engine: fixes Factorio RCON /players online name extraction, strips ARK ASA ListPlayers indices/EOS IDs, adds Minecraft RCON list fallback when SLP samples are hidden, adds count-delta fallback for count-only servers (Satisfactory), and introduces real-time stdout console log hooks (playerEvents joinRegex/leaveRegex) with 45s deduplication (#193).',
      'Self-Service First-of-Type Server Creation, Approval Queue & Smart Modpack Resolver: Admins can instant-deploy any server and Allowed Roles can instant-deploy the first instance of any permitted game (with free-disk & game-allowlist guardrails); duplicate or restricted requests enter a SQLite Approval Queue with synced Admin Channel & Web UI Approve/Deny cards; CurseForge modpacks support shorthand aliases (ATM10, BMC4, RL Craft), typo fallback, and an interactive Pick Exact Modpack dropdown (#46, #87, #89).',
    ],
    changed: [
      'Player-Driven Temp Boot Idle Auto-Shutdown: removed hard maximum session TTL kicks while players are online — temp-booted servers stay alive as long as anyone is playing, auto-stop cleanly once empty after the configurable grace period (or stay up until nightly reboot when player count is unknown), and are skipped during nightly reboot auto-resume while still resuming across ServerForge self-updates (#184).',
      'All /server slash commands and status-board actions now reply ephemerally to keep the Player App Channel completely clutter-free (#191).',
    ],
  },
  {
    version: '1.8.3',
    title: 'Popup-Free Least-Privilege Windows Firewall Automation',
    summary:
      'Eliminates disruptive Windows Defender Firewall "Allow access" popups during native game server installs and first launches while tightening host firewall security to exact server executables and external game ports.',
    added: [
      'Program + Port Scoped Windows Firewall Rules: narrows inbound Private-profile allow rules to each server’s exact binary path (FactoryServer, PalServer, ArkAscendedServer, managed Java) and required external ports only — never opening RCON/REST or Public networks.',
      'Pre-Launch Automatic Firewall Setup: when running elevated on Windows, silently applies program-scoped allow rules, clears stale exact-path Windows auto-block rules, and sets Private-profile NotifyOnListen=False right before spawning the game binary (zero UAC surprises for standard users).',
      'Headless Firewall Popup Control: Network & Firewall tab now reports Private-profile NotifyOnListen status and includes a 1-click option (plus updated Windows setup scripts) to silence interactive Firewall desktop prompts while keeping Windows Firewall 100% enabled and default-block inbound.',
    ],
  },
  {
    version: '1.8.2',
    title: 'Game Deep Integrations — Satisfactory 1.1+, Palworld & ARK: Survival Ascended',
    summary:
      'Brings first-class visual settings, save management, live player/telemetry controls, mod management, and cluster tooling across Satisfactory 1.1+, Palworld, and ARK: Survival Ascended.',
    added: [
      'Satisfactory 1.1+ Deep Integration: pure-Node HTTPS Dedicated Server API client with TOFU TLS certificate pinning and SecretVault token encryption, live session/player/tick-rate telemetry, graceful SaveGame + Shutdown, hybrid visual Server Settings & Advanced Game Settings (AGS) editor, .sav Save Manager (upload, download, named save, load/switch with automatic pre-overwrite safety backup), and 1-click Stable vs Experimental Steam branch switcher with mandatory pre-switch backup (#114, #115, #116, #117).',
      'Palworld Deep Integration: lossless single-line PalWorldSettings.ini visual editor (Rates, World & Survival, Bases & Breeding, Raids/PvP) with Casual/Normal/Hard presets, live loopback REST API controls (player roster with SteamID/PlayerUID/Level/Ping, Kick/Ban, Broadcast, Manual Save, Countdown Shutdown), and a guided Co-Op/Local Save Import helper supporting %LOCALAPPDATA% scanning, manual folder paths, and .zip uploads with automatic DedicatedServerName sync (#118, #119, #120).',
      'ARK: Survival Ascended Deep Integration: comment- and mod-section-preserving visual GameUserSettings.ini & Game.ini editor with Official 1x / Friend Group 3x / Fast Weekend 5x presets, CurseForge crossplay Mod Manager (gameId=83374 + manual numeric Mod ID fallback, ordered -mods= list & -automanagedmods toggle), and Map Switcher with 1-click local multi-server Cluster Linking (-clusterid & -ClusterDirOverride) (#124, #125, #126).',
    ],
  },
  {
    version: '1.8.0',
    title: 'Windows Native Polish — System Tray, Sleep/Hibernation Guard & Desktop Toast Alerts',
    summary:
      'Turns ServerForge.exe into a seamless always-on Windows 11 background host using pure Windows built-ins (zero Electron overhead): System Tray hide-to-tray mode, automatic Sleep & Hibernation Guard while servers run, and opt-in Windows Desktop Toast notifications.',
    added: [
      'Windows System Tray Icon & Hide-to-Tray Mode: ServerForge.exe starts quietly in the Windows 11 System Tray with a live running-server tooltip, Show/Hide Console toggle, Open Dashboard, Check for Updates, Quit Safely, and --console / --no-tray CLI flags (#93).',
      'Windows Sleep & Hibernation Guard: automatically acquires a Win32 SetThreadExecutionState wake-lock whenever 1 or more servers are running and releases it as soon as all servers stop, with a live status indicator in Settings -> General (#95).',
      'Opt-In Windows Desktop Toast Notifications: non-blocking native Windows 11 toast alerts for Server Crash, Low Disk Space, Update Ready, and Scheduled Reboot Warnings with per-event toggles and a Send Test Toast button in Settings -> General (#96).',
    ],
  },
  {
    version: '1.7.0',
    title: 'Networking Polish — Per-Game Port Metadata, Alternate-Port Hints & How to Connect Guide',
    summary:
      'Completes the Networking, Port Forwarding & Connectivity milestone with richer per-game port metadata, alternate-port hints, automatic legacy Satisfactory YAML upgrades, clear port-offset warnings, and a dedicated "How to Connect" tab on every server.',
    added: [
      'Per-game network metadata across all 7 built-in templates (WAN requirements, per-port notes, alternate-port hints such as Satisfactory 15777/18888, and router coexistence notes) (#48).',
      'Automatic Port Offset Active banner and audit notices whenever two servers share a default port (such as Satisfactory and Ark: Survival Ascended on 7777) (#48).',
      'Dedicated "How to Connect" tab on every Server Detail page with live Online (WAN/DuckDNS) & Home Wi-Fi (LAN) join addresses, interpolated step-by-step join guides, and 1-click "Copy Instructions for Friends" for Discord (#60).',
      'Double-NAT & CGNAT WAN IP classification in UPnP router discovery plus deterministic unit test coverage for UPnP 718 conflicts, IGDv2, timeouts, and non-admin Windows Firewall .ps1 fallback (#53).',
    ],
    changed: [
      'Legacy on-disk satisfactory.yaml templates are automatically normalized on startup to include 7777 TCP+UDP, 8888 TCP Reliable Messaging, alternate-port hints, and router notes (#48).',
    ],
  },
  {
    version: '1.6.0',
    title: 'Factorio Deep Integration — Visual Server Settings, Save & Map Generator, and Mod Portal',
    summary:
      'Adds a complete in-app Factorio server management suite: a visual server-settings.json editor, drag-and-drop .zip save manager with built-in map generator & presets, and a Factorio Mod Portal browser with Space Age DLC toggles.',
    added: [
      'Visual Factorio Server Settings tab for editing server-settings.json (name, description, visibility, password, admins, auto-pause, autosave, and AFK kick) while preserving custom JSON fields and tokens (#122).',
      'Factorio Saves & Maps tab with .zip save upload/download, active save pinning, and a Generate New Map modal supporting built-in presets (Rich Resources, Rail World, Ribbon World, Death World, Marathon, Lakes, Island) and custom seeds (#123).',
      'Factorio Mods & DLC tab with toggle switches for Space Age expansion modules and installed community mods plus live Factorio Mod Portal search and 1-click authenticated installation (#121).',
    ],
  },
  {
    version: '1.5.3',
    title: 'Autonomous Factorio Auto-Download on Windows, Space Age Support & Cleaner Deploy',
    summary:
      'Makes Factorio automatically download and run the free official dedicated server on Windows 11 via a silent lightweight WSL2 runtime, simplifies deployment to a single autonomous flow, broadens Steam/GOG/Registry detection, and adds Base Game vs Space Age support.',
    added: [
      'Automatic lightweight ServerForge-Linux WSL2 runtime bootstrap (~29 MB Ubuntu Base + root CA certs) plus a built-in native Windows UDP bridge (with LAN broadcast port rewriting and Hyper-V Firewall rule support) so Windows 11 PCs auto-download, boot, and accept LAN/WAN players immediately without Hyper-V Firewall blocks (#181).',
      'Single-click "Enable & Auto-Download Factorio" setup with 1-click "Restart Server PC & Auto-Start Factorio" resume (POST /api/games/factorio/install-runtime) using silent hidden DISM/WSL2 enablement (#181).',
      'Windows Registry auto-detection for custom Steam install paths (and all libraryfolders.vdf libraries), Steam App 427520, GOG Galaxy, and standalone Factorio installs, plus multi-drive C:–G: scanning (#181).',
      'Base Game (2.0) vs Space Age DLC selector (FACTORIO_EDITION) for both free headless servers and Factorio.com Windows ZIP downloads, plus pre-flight readiness & path validation API (#181).',
    ],
    changed: [
      'Streamlined Factorio on One-Click Deploy with a clean Game Edition picker, quiet 1-line readiness status, collapsed Advanced manual overrides, and a standard Deploy & Boot Now flow (#181).',
      'Fixed WSL2 detection on Windows 11 when 0 distributions are installed (and when Docker Desktop owns the default distro), and automatically enable WSL2 silently during Start when ServerForge runs as Administrator (#181).',
      'FACTORIO_SOURCE now automatically strips surrounding quotes (from Windows Explorer "Copy as path") and accepts direct factorio.exe paths as well as extracted wrapper folders (#181).',
    ],
  },
  {
    version: '1.5.2',
    title: 'Reliable OS Startup Folder Support, Grace Period Sync & Sliding Switches',
    summary:
      'Fixes the Start-on-Startup toggle on Windows by using the Startup folder directly (with XDG autostart on Linux), syncs the Player Grace Period toggle with 0 minutes, and upgrades settings toggles to sliding switches with collapsible off-sections.',
    added: [
      'Linux XDG autostart support (~/.config/autostart/serverforge.desktop) matching the Windows Startup folder method (#177).',
      'Reusable sliding toggle switches across Settings tabs that cleanly collapse dependent configuration sections when turned OFF (#179).',
    ],
    changed: [
      'Fixed Start-on-Startup on Windows to write ServerForge.lnk directly to the Startup folder with strict PowerShell error handling, post-write verification, legacy task cleanup, and accurate Auto-Logon wording (#177, #94).',
      'Setting Max Grace Period to 0 minutes now turns the Player Grace Period switch OFF automatically, and re-enabling it restores your previous non-zero grace period (or 60m default) (#178).',
    ],
  },
  {
    version: '1.5.1',
    title: 'Reliable Windows Start-on-Boot & Player-Friendly Maintenance Resets',
    summary:
      'Fixes ServerForge not starting after unattended Windows reboots and upgrades the daily PC maintenance reset with customisable in-game/Discord/dashboard warnings, a capped player grace period, and mandatory per-game maintenance rules.',
    added: [
      'In-app "Start ServerForge when Windows starts" toggle in Settings -> Updates & Maintenance reading live Windows Task Scheduler / Startup folder & Auto-Logon status, with 1-click replacement of legacy At-startup tasks (#174).',
      'Multi-step maintenance countdown warnings (default 15, 5, 1 min before 06:00) broadcast in-game, to Discord, and on the dashboard, with customisable message templates, live preview, Reset-to-default buttons, and RCON sanitisation (#175).',
      'Capped player grace period (15-minute deferral steps up to configurable max grace, default 60 min, followed by a final 1-minute warning) and mandatory maintenance rules enforced across every game template via schema and CI (#175).',
    ],
    changed: [
      'Fixed register-autostart-exe.ps1 and install-windows.ps1 to register a logon-triggered Administrator task with explicit Principal instead of a broken Interactive At-startup task (#174).',
      'Daily PC reboot defaults updated to 06:00 and "Resume all servers that were running"; unknown/unsupported player counts no longer block resets while still receiving warnings (#175).',
    ],
  },
  {
    version: '1.5.0',
    title: 'Mobile LAN PWA, Discord Friend Guides & Minecraft Power Tools',
    summary:
      'Completes Milestones #16 and #22: makes ServerForge a mobile-friendly installable LAN PWA, adds Discord /server guide friend join cards, and ships Minecraft 5-loader switching, plugin & world datapack management, and automatic crash report culprit highlighting.',
    added: [
      'Discord /server guide command & "How to Connect" Live Status Panel buttons with per-game connectSteps, live status, modpack/loader details, and strict secret redaction (#109).',
      'Mobile-Responsive Dashboard Polish (slide-in navigation drawer, scrollable pill tabs, >=44px touch targets, and .table-scroll wrappers across all tables) and Installable LAN-Only PWA (manifest, network-first service worker bypassing /api/* and /ws, crisp icons, and SEA embedding) (#107, #108).',
      'Minecraft Server Loader Switcher supporting Vanilla, Paper, Fabric, Forge, and NeoForge with live version discovery, automatic pre-switch safety backups, exact Java 8/17/21/25 upgrade & downgrade, targeted stale-loader cleanup, Deploy quick picker, and a new Version & Updates tab (#127).',
      'Minecraft Plugin & Datapack Manager detecting Paper/Spigot/Purpur/Folia/Bukkit servers, resolving sandboxed <level-name>/datapacks/ folders, and supporting Modrinth plugin & datapack search, 1-click install, .zip upload, enable/disable toggling, and update checks (#128).',
      'Minecraft Crash Report & latest.log Culprit Analyzer highlighting missing dependencies, client-only mods, Java version mismatches, OOM, port conflicts, and plugin/mod errors right inside the crash banner and Bug Reporter (#129).',
    ],
    changed: [
      'Static and standalone EXE (SEA) asset handlers now serve index.html, sw.js, and manifest.webmanifest with Cache-Control: no-cache and hashed /assets/* with immutable caching while keeping the strict LAN-only IP allowlist.',
    ],
  },
  {
    version: '1.4.7',
    title: 'Version Selector & Rollback, Hybrid Bug Reporter & QA Gate',
    summary: 'Adds an in-app version selector with Experimental channel & rollback, prevents updates before ServerForge.exe is uploaded, adds a hybrid in-built GitHub bug reporter, and introduces the Manual QA & Pre-Release Gate.',
    added: [
      'In-App Version Selector & Rollback in Settings -> Updates & Maintenance with Stable vs Experimental (Pre-Release) channel toggle and full release picker.',
      'Hybrid In-Built Bug Reporter accessible from the sidebar and server crash cards — auto-attaches secret-redacted diagnostics for 1-click pre-filled GitHub issues or optional direct submission via encrypted GitHub PAT.',
      'Versioned Manual QA Matrix & Per-Game Verification Checklist (docs/QA_CHECKLIST.md) and automatic Pre-Release CI tagging for hyphenated RC/beta tags.',
    ],
    changed: [
      'Self-updater now checks that ServerForge.exe is actually attached to a GitHub release before advertising an update as ready (fixes #69).',
    ],
  },
  {
    version: '1.4.6',
    title: 'Opt-In Built-In HTTPS / TLS for Encrypted LAN Access',
    summary: 'Adds optional built-in HTTPS with zero-dependency local TLS certificate generation, custom PEM cert support, automatic Secure auth cookies, wss:// WebSockets, and safe HTTP fallback.',
    added: [
      'Opt-in HTTPS / TLS toggle in Settings -> Security & Audit supporting auto-generated local X.509 certificates (with localhost, LAN IP, and .local hostname SANs) or custom .crt/.key paths.',
      'One-click Download Local Certificate (.crt) and Regenerate Certificate controls with brief Windows/mobile trust steps.',
      'Safe automatic fallback to HTTP with a clear diagnostic alert if a custom certificate or key file fails to load.',
    ],
    changed: [
      'Auth session cookies automatically enable Secure when running over HTTPS and WebSockets connect over wss://.',
    ],
  },
  {
    version: '1.4.5',
    title: 'Security & Audit Dashboard, Host Lockdown & Loopback RCON',
    summary: 'Adds a live security health checklist, searchable audit log viewer with export, password-confirmed host lockdown switches, and strict localhost binding for internal management ports.',
    added: [
      'Live Security Health Checklist in Settings -> Security & Audit, including Windows Administrator elevation warning, IP allowlist, Vault, 2FA, HTTPS, and failed-login checks.',
      'Password-confirmed Host Lockdown switches to disable host drive browsing outside ServerForge data and block executable/script web uploads (.exe, .bat, .cmd, .ps1, .dll, .vbs, .msi, .sh).',
      'Searchable, filterable Audit Log viewer backed by GET /api/audit-logs with one-click JSON and CSV export.',
    ],
    changed: [
      'Docker internal-only management ports (RCON / REST API) now bind strictly to 127.0.0.1, and native Factorio RCON binds strictly to 127.0.0.1.',
    ],
  },
  {
    version: '1.4.4',
    title: 'Encrypted Secret Vault & Masked API Responses',
    summary: 'Encrypts stored tokens and server passwords at rest with AES-256-GCM + Windows DPAPI and stops sending raw secrets back to the browser.',
    added: [
      'Authenticated AES-256-GCM Secret Vault encrypting Discord bot tokens, DuckDNS tokens, CurseForge API keys, and sensitive instance passwords in SQLite.',
      'Windows DPAPI (CurrentUser) master-key protection on Windows 11 with automatic 0600 local keyfile fallback on Linux and transparent plaintext migration.',
      'Graceful recovery banner in Settings if a database is moved to another PC and stored secrets need to be re-entered.',
    ],
    changed: [
      'GET /api/settings and instance endpoints now return write-only masked previews instead of raw tokens or passwords.',
    ],
  },
  {
    version: '1.4.3',
    title: 'Auth Hardening, Active Sessions & Opt-In 2FA',
    summary: 'Adds brute-force login protection, revocable device sessions, in-app password changes, Discord security alerts, and optional TOTP two-factor authentication.',
    added: [
      'Login rate-limiting with progressive lockout (HTTP 429 + Retry-After) and optional Discord alerts on lockouts or logins from new IPs.',
      'SQLite-tracked active sessions in Settings -> Security with per-device revocation and "Sign Out All Devices".',
      'In-app Change Password flow with option to sign out all other devices immediately.',
      'Opt-in RFC 6238 TOTP Two-Factor Authentication (authenticator app key + 8 hashed single-use recovery codes).',
    ],
  },
  {
    version: '1.4.2',
    title: 'Strict CORS, CSRF Protection, Security Headers & IP Allowlisting',
    summary: 'Locks down the ServerForge dashboard against cross-origin browser attacks and accidental public internet exposure.',
    added: [
      'Default LAN + Tailscale IP allowlist on port 3000 — blocks any public internet IP from accessing the dashboard even if port 3000 were accidentally forwarded.',
      'Dashboard Access Control setting in Settings -> Network supporting LAN & Tailscale (default), Localhost-Only lockdown, or Custom Trusted CIDRs.',
      'Strict Same-Origin CORS & CSRF Origin/Referer protection rejecting cross-origin state-changing browser requests (403).',
      'Standard HTTP security headers (Content-Security-Policy, X-Frame-Options: DENY, X-Content-Type-Options: nosniff, Referrer-Policy, Permissions-Policy) on all API and Web UI responses.',
    ],
  },
  {
    version: '1.4.1',
    title: 'Opt-In Automatic Router Port Forwarding (UPnP / NAT-PMP)',
    summary: 'Automatically open and clean up required game ports on compatible routers — disabled by default for security, with per-server controls.',
    added: [
      'Opt-in UPnP IGD (v1/v2) & NAT-PMP automatic port forwarding: maps only required external game ports while a server is running, renews leases automatically, and deletes mappings immediately on stop, delete, or shutdown.',
      'Per-server UPnP override (Inherit / Enabled / Disabled) right inside each server\'s Network & Firewall tab so you can test UPnP on one game without affecting others.',
      'Router UPnP Discovery card in Settings -> Network showing router model, router-reported WAN IP, and existing port mappings with clear error hints for port conflicts (718) and permanent-lease routers (725).',
      'Crash-recovery cleanup persisted in SQLite so stale UPnP router rules are automatically removed on next startup.',
    ],
  },
  {
    version: '1.4.0',
    title: 'Security-First Network Guide, Firewall & External Reachability Tester',
    summary: 'Pinpoint why remote friends cannot connect, open only the exact required game ports on your Private network profile, and keep internal management ports locked down locally.',
    added: [
      'Dedicated Network tab on every server with a live 5-hop External Connectivity Troubleshooter (Process Bind -> Windows Firewall & Exposure Audit -> LAN IP Drift -> NAT/CGNAT -> External WAN Probe).',
      'Least-privilege Windows Firewall manager that inspects active rules, warns on Public network profiles or hidden Block rules, opens only required external ports on the Private profile, and auto-cleans old rules when ports change or a server is deleted.',
      'Per-server Router Port Forwarding Guide with Local Only security badges (so RCON/REST never get forwarded) and 1-click Copy Router Rules.',
      'Consolidated All-Server Port Map in Settings -> Network to spot port conflicts across all servers at a glance.',
    ],
  },
  {
    version: '1.3.6',
    title: 'Automatic Satisfactory Port Upgrade',
    summary: 'Automatically adds the Satisfactory 1.1+ Reliable Messaging port to existing installations without requiring manual YAML cleanup.',
    changed: [
      'Upgraded ServerForge installs now automatically show the Reliable Messaging Port (1.1+) (TCP) field on Deploy and Configuration screens even when an older satisfactory.yaml file exists on disk.',
    ],
  },
  {
    version: '1.3.5',
    title: 'Custom Port Configuration',
    summary: 'Choose custom ports when deploying a new server or edit ports anytime on an existing stopped server.',
    added: [
      'Editable port fields on the One-Click Deploy page so you can pick alternate ports (e.g. 27777 / 25577) when your router blocks defaults.',
      'Editable port fields in the Instance Configuration tab so existing servers can be reassigned to new ports without recreating them.',
    ],
  },
  {
    version: '1.3.4',
    title: 'Satisfactory 1.1+ Remote Connectivity Fix',
    summary: 'Adds Satisfactory 1.1+ Reliable Messaging port configuration and explicit IPv4 interface binding so remote friends can connect reliably.',
    added: [
      'Configurable Reliable Messaging TCP port (default 8888) for Satisfactory 1.1+ servers, supporting custom alternate ports when routers block default ports.',
    ],
    changed: [
      'Satisfactory native servers now launch with -ReliablePort and -multihome=0.0.0.0 for reliable remote connections on Windows and Linux.',
    ],
  },
  {
    version: '1.3.3',
    title: "What's New Splash Screen",
    summary: 'See a quick, plain-English overview of changes every time ServerForge updates.',
    added: [
      '"What\'s New" popup that appears once after each update with simple Added, Changed, and Removed highlights.',
      'Click the version number in the sidebar anytime to re-open release highlights or browse recent updates.',
    ],
    changed: [
      'Refreshing your browser on the Files, Server Properties, or Mods / Plugins tabs now keeps you on the same tab.',
    ],
  },
  {
    version: '1.3.2',
    title: 'Files, Mods & One-Click Updates',
    summary: 'Manage server files, Minecraft settings, Modrinth mods, and game updates right from your browser.',
    added: [
      'In-browser Files tab to browse folders, edit configs, and drag-and-drop mods or world files.',
      'Dedicated Minecraft Server Properties editor with friendly toggles and a Save & Restart option.',
      'Modrinth Modpack deployments and a Mods / Plugins tab to install, toggle, or update Minecraft mods without an API key.',
      'One-click Update Server button for SteamCMD games, CurseForge modpacks, and Modrinth modpacks with automatic safety backups.',
    ],
    changed: [
      'Minecraft now includes Standard, CurseForge Modpack, and Modrinth Modpack editions inside one tile.',
    ],
  },
  {
    version: '1.3.1',
    title: 'Cleaner Game Catalog',
    summary: 'Simplified the One-Click Deploy screen by combining Minecraft editions into one card.',
    changed: [
      'Combined Minecraft and Minecraft (CurseForge Modpack) into a single Minecraft tile with an edition switcher.',
      'Switching between Minecraft editions now keeps your server name, RAM cap, and shared settings intact.',
    ],
  },
  {
    version: '1.3.0',
    title: 'Guided Discord Bot & Live Panel',
    summary: 'Connect your Discord bot directly from Settings with zero manual config files.',
    added: [
      'Step-by-step Discord Bot setup wizard inside Settings with live server, channel, and role pickers.',
      'Auto-updating Live Status Panel for Discord with interactive Start, Extend, Stop, and Refresh buttons.',
      'Expanded Discord admin commands (/server backup, /server say, /server whitelist, /server panel) and optional player join/leave alerts.',
    ],
  },
  {
    version: '1.2.2',
    title: 'One-Click Steam & Native Game Boot Fixes',
    summary: 'Improved out-of-the-box booting for Satisfactory, Factorio, Palworld, and Ark: Survival Ascended.',
    changed: [
      'Automatically downloads SteamCMD and configures Satisfactory, Palworld, Factorio, and Ark: ASA on Windows without manual setup.',
    ],
  },
];

export function normalizeReleaseVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

export function getReleaseNotesForVersion(version: string): ReleaseNoteEntry | null {
  const clean = normalizeReleaseVersion(version);
  if (!clean) return null;
  const exact = RELEASE_NOTES.find((entry) => entry.version === clean);
  if (exact) return exact;
  const baseVersion = clean.split('-')[0];
  if (baseVersion && baseVersion !== clean) {
    return RELEASE_NOTES.find((entry) => entry.version === baseVersion) ?? null;
  }
  return null;
}
