# ServerForge

**ServerForge** is a self-hosted, one-click game server deployment control plane and Discord temporary-boot orchestrator designed for Windows 11 and Linux server PCs.

## Key Capabilities

- **One-Click Web Dashboard**: Deploy, start, stop, restart, edit configuration, watch real-time streaming console logs (WebSocket), send RCON/console commands, and take timestamped `.zip` world backups from any browser (no Remote Desktop required).
- **One-Click GitHub Self-Updater**: Check for new GitHub Releases and update `ServerForge.exe` with a single click — automatically saving & stopping running servers before updating and rebooting them afterward with active leases preserved.
- **Managed Daily PC Reboots & Auto-Reboot Inspector**: Let ServerForge safely handle your Windows 11 PC's daily morning restart (10-min Discord warning, optional deferral if players are online, full graceful world save before `shutdown /r`, and auto-recovery on boot) — plus a built-in scanner to detect and disable conflicting Windows reboot Scheduled Tasks.
- **CurseForge Modded Minecraft**: Built-in CurseForge Modpack browser & version picker (All the Mods, Better MC, RLCraft, Create, etc.) with automatic Java 8/17/21 runtime selection, Docker `AUTO_CURSEFORGE`, and Native Server Pack `.zip` support.
- **Discord App Experience & Optional Admin Channel**: A single auto-updating Player App Splash Screen (`Select a server...` dropdown, `+ New Server`, zero-clutter private ephemeral Server Cards with 1-click Start, Stop, `+30m Idle Grace`, and `How to Connect`), plus an optional private Admin Channel with categorized feeds (cross-game Player Join/Leave, Server Start/Stop Audit, Crashes, Security/Maintenance, and Server Creation Approval cards) and role-aware in-card Admin controls.
- **Player-Driven Idle Auto-Shutdown**: Temp-booted servers stay alive as long as players are connected (no hard session kicks), run each game's native save command and stop cleanly once empty after your grace period, and are skipped during nightly reboot auto-resume while still resuming across ServerForge self-updates.
- **Self-Service Server Creation & Smart Modpacks**: Admins can instant-deploy any server from Discord and Allowed Roles can instant-deploy the first server of any permitted game (guarded by disk & game-allowlist rules); duplicate or restricted requests route to a synced Admin Approval Queue, and CurseForge modpacks resolve shorthand aliases (`ATM10`, `BMC4`, `RL Craft`), typos, and multi-match pickers.
- **Resource Guardrails & Zero-Code Scalability**: Enforces max concurrent servers, Windows OS RAM reserves, automatic port allocation, and declarative YAML templates (`catalog/games/*.yaml`) — Minecraft, Minecraft (CurseForge & Modrinth Modpacks), Satisfactory, Factorio, Palworld, and Ark: Survival Ascended included out of the box.

---

## Quick Start on Windows 11

### Option 1 (Easiest): Standalone `ServerForge.exe` (No Node.js Required)

1. Go to this repository's **Releases** page on GitHub and download **`ServerForge.exe`**.
2. Put `ServerForge.exe` in a dedicated folder on your Windows 11 server PC (for example `C:\ServerForge\ServerForge.exe`).
3. **Double-click `ServerForge.exe`**!
   - On first launch it automatically creates `.env` and `catalog/games/*.yaml` right beside the `.exe`, starts the control plane, and opens `http://localhost:3000` in your browser.
   - To enable Discord integration, open **Settings → Discord Bot** right in the Web UI, paste your Bot Token, and click **Connect Bot** (no `.env` edits or restart needed).
   - For running real game servers, install **Docker Desktop** (for Minecraft, Factorio, Satisfactory, Palworld) and/or **SteamCMD** (`C:\steamcmd\steamcmd.exe` for Native Windows **Ark: Survival Ascended**).

### Option 2: Run from Source (or Build `ServerForge.exe` Yourself)

#### Prerequisites
- **Node.js 22.5+** (`winget install OpenJS.NodeJS.LTS`)
- **Docker Desktop** (recommended for Minecraft, Factorio, Satisfactory, Palworld) and/or **SteamCMD** (recommended for Native Windows **Ark: Survival Ascended**)

#### Install & Build

Open PowerShell in the cloned `serverforge` directory:

```powershell
# Basic setup + auto-download Valve SteamCMD into data/tools/steamcmd
.\scripts\install-windows.ps1 -InstallSteamCmd

# Optional: build your own local standalone ServerForge.exe
.\scripts\build-windows-exe.ps1

# Optional: also register Windows Startup Task (runs at boot without RDP) and open port 3000
# (Run PowerShell as Administrator for these flags)
.\scripts\install-windows.ps1 -InstallSteamCmd -RegisterStartupTask -OpenFirewallPort
```

Start ServerForge:

```powershell
pnpm start
```

Open `http://localhost:3000` (or `http://<your-tailscale-ip>:3000`) to complete the first-run Admin account setup.

### Try Instant Preview Mode (No Docker / Game Downloads Needed)

```bash
pnpm build
pnpm start:mock
```

---

## Setting Up the Discord Bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and create a **New Application** (e.g. `ServerForge`).
2. Open **Bot** → click **Reset Token** and copy your Bot Token.
3. Open **Settings → Discord Bot** in the ServerForge Web UI, paste your Bot Token, and click **Connect Bot** — ServerForge encrypts the token in SQLite, connects live, and generates your 1-click least-privilege **Invite Bot to Discord** link.
4. Invite the bot to your Discord server, click **Refresh**, and configure:
   - **Player App Channel** — pick a clean (optionally read-only for `@everyone`) channel and click **Post Splash Screen** for the single auto-updating server hub.
   - **Optional Admin Channel** — pick a private ops channel and toggle the feeds you want (Player Join/Leave, Server Start/Stop Audit, Crashes, Security/Maintenance).
   - **Allowed & Admin Roles + Self-Service Creation Guardrails** — pick roles visually and configure optional game allowlist & minimum free-disk limits.

---

## Remote Access Recommendation

For the safest and easiest remote access without exposing your admin panel to the public internet:
- Install **Tailscale** on your Windows 11 server PC and your laptop/phone.
- Access the dashboard at `http://<server-tailscale-ip>:3000`.
- For friends connecting to game servers, either forward the game ports shown in ServerForge on your router, share a Tailscale node, or use a free game tunnel like Playit.gg.

---

## Adding a New Game in 5 Minutes

All games live in `catalog/games/*.yaml` (or can be imported live in **Game Templates** in the Web UI). No code changes are required — the deploy form, port allocator, guardrails, Discord autocomplete, and shutdown lifecycle read straight from the YAML schema.

See `catalog/games/minecraft.yaml` or click **Load Valheim Example** in the Web UI's **Game Templates** tab for a complete template example.

---

## Development & Testing

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev:mock
```

---

## Versioning & Releases

ServerForge uses **`vMAJOR.MINOR.PATCH`** (Major Release / Features & QoL / Bug Fixes & Hotfixes). See [VERSIONING.md](./VERSIONING.md) for the full policy and `pnpm bump:patch|minor|major` release workflow.
