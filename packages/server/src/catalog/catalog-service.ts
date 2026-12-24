import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { GameTemplateSchema, type GameTemplate } from '@serverforge/shared';

export interface CatalogTemplateEntry {
  template: GameTemplate;
  rawYaml: string;
  filePath: string;
  isCustom: boolean;
}

export const DEFAULT_BUILTIN_CONNECT_STEPS: Readonly<Record<string, readonly string[]>> = {
  'ark-survival-ascended': [
    'Launch Ark: Survival Ascended and wait for any server mods to finish syncing if prompted.',
    'Open the in-game console (~) and run: open {address}',
    'Alternatively, go to Join Game -> Unofficial (enable Show Player Servers) and search for the server name.',
  ],
  'core-keeper': [
    'Launch Core Keeper and click Join Game.',
    'For Steam players (default Relay mode), paste the Game ID printed in the Live Console or GameID.txt.',
    'For Direct Connect mode (or non-Steam stores), enter {address} and the server password if configured.',
  ],
  eco: [
    'Launch Eco and open Your Worlds -> New / Direct Connect.',
    'Enter {address} (or search your server name if Public Server is enabled).',
    'Enter the server password if configured and click Join.',
  ],
  enshrouded: [
    'Launch Enshrouded and select Play -> Join.',
    'Search for your Server Name in the server browser, or add {host}:{port} via Steam View -> Game Servers -> Favorites.',
    'Enter the Friend or Admin password configured for your server to join.',
  ],
  factorio: [
    'Launch Factorio (make sure your game version matches the server).',
    'Click Multiplayer -> Connect to address.',
    'Enter {address} and click Connect (sync mods if prompted).',
  ],
  minecraft: [
    'Open Minecraft: Java Edition using the matching game version (and loader/mods if modded).',
    'Click Multiplayer -> Add Server (or Direct Connection).',
    'Enter {address} as the Server Address and click Join Server.',
  ],
  'minecraft-curseforge': [
    'Install the matching CurseForge modpack and version using the CurseForge App (or Prism Launcher).',
    'Launch Minecraft through that modpack profile.',
    'Go to Multiplayer -> Add Server, enter {address}, and click Join Server.',
  ],
  'minecraft-modrinth': [
    'Install the matching Modrinth modpack and version using the Modrinth App (or Prism Launcher).',
    'Launch Minecraft through that modpack profile.',
    'Go to Multiplayer -> Add Server, enter {address}, and click Join Server.',
  ],
  'minecraft-custom': [
    'Install the matching Minecraft version, modloader (Forge / NeoForge / Fabric), and custom modpack files shared by your server host.',
    'Launch Minecraft through that custom modded profile.',
    'Go to Multiplayer -> Add Server, enter {address}, and click Join Server.',
  ],
  palworld: [
    'Launch Palworld and click Join Multiplayer Game.',
    'At the bottom of the server browser, enter {address} into the direct-connect field.',
    'If the server requires a join password, check Enter Password and click Connect.',
  ],
  'project-zomboid': [
    'Launch Project Zomboid and click Join on the main menu.',
    'Enter the server IP and Port ({address}) on the right-hand panel.',
    'Choose a survivor username/password (and enter the Server Password if set), then click Add and Join Server.',
  ],
  'rimworld-together': [
    'Subscribe to Harmony (2009463077) and RimWorld Together (3005289691) on Steam Workshop, and ensure your RimWorld version matches the server (1.7 for Latest or 1.6 for Legacy 26.10.15.1).',
    'Launch RimWorld, enable Harmony, RimWorld Together, and any required server mods in Mods, then restart the game if prompted.',
    'Click Multiplayer -> Direct Connect (or Server Browser if public), enter {address}, and sign in with your server username/password (plus the Join Password if configured).',
  ],
  'runescape-dragonwilds': [
    'Before starting the server, copy your in-game Player ID (bottom of Settings in RuneScape: Dragonwilds) into Owner ID.',
    'Launch RuneScape: Dragonwilds and open Play -> Join Server.',
    'Connect directly to {address} or search for your server/world name, and enter the World Password if set.',
  ],
  rust: [
    'Launch Rust and stay on the main menu.',
    'Press F1 to open the in-game console.',
    'Type client.connect {address} and press Enter to join.',
  ],
  satisfactory: [
    'Launch Satisfactory and open Server Manager from the main menu.',
    'Click Add Server, enter {host} as the Address and {port} as the Port, then confirm.',
    'Accept the server certificate prompt if shown, select the server, and click Join Game.',
  ],
  'sons-of-the-forest': [
    'Launch Sons Of The Forest and open Multiplayer -> Join -> Dedicated.',
    'Search for your Server Name (or filter by Dedicated) and select your server ({address}).',
    'Enter the join password if configured, then click Join.',
  ],
  terraria: [
    'Launch Terraria (ensure your client version matches the server).',
    'Click Multiplayer -> Join via IP, select your character, and enter {host} then port {port}.',
    'Enter the server password if configured to join the world.',
  ],
  'the-forest': [
    'Launch The Forest and open Multiplayer -> Join Game.',
    'Switch to the Dedicated (Internet) tab and search for your Server Name, or enter {address}.',
    'Enter the join password if configured, then click Join.',
  ],
  tmodloader: [
    'Launch tModLoader (not vanilla Terraria) on Steam.',
    'Click Multiplayer -> Join via IP, select your character, and enter {host} then port {port}.',
    'Enter the server password if configured — tModLoader automatically syncs enabled server mods to joining players.',
  ],
  'v-rising': [
    'Launch V Rising and click Play -> Online Play -> Find Servers.',
    'Click Direct Connect at the bottom of the server browser.',
    'Enter {address} and click Connect (enter the password if set).',
  ],
  valheim: [
    'Launch Valheim, select your character, and open the Join Game tab.',
    'Click Add Server and enter {address}.',
    'Select the server, click Connect, and enter the join password.',
  ],
  'vintage-story': [
    'Launch Vintage Story (make sure your client version matches the server version).',
    'Open Multiplayer -> Add new server and enter {address} as the Host / IP address.',
    'Since Vintage Story 1.20, dedicated servers are whitelisted by default — run /whitelist add <Username> (or /op <Username>) in the Live Console, or set Whitelist Mode to 1 (Off) in Game Settings.',
    'Enter the join password if configured, then click Join — server mods in Mods/ are automatically offered to clients on join.',
  ],
  'ark-survival-evolved': [
    'In Steam, open View -> Game Servers -> Favorites and add {host}:{port_query} (or search your session name under Unofficial servers in-game).',
    'Click Connect in Steam or join from the in-game Unofficial browser.',
    'Wait for any configured Steam Workshop mods to finish syncing on first join.',
  ],
  'astro-colony': [
    'Launch Astro Colony and open Multiplayer -> Join Server.',
    'Choose Direct Connect and enter {address} (or search for your server name in the browser).',
    'Enter the server password if one is configured.',
  ],
  astroneer: [
    "Set your host's Public IPv4 Address in Server Configuration if inviting external WAN friends.",
    'Launch ASTRONEER, open the Dedicated Servers tab (globe icon), and click Add Dedicated Server.',
    'Enter {address} and a friendly nickname, then save and join.',
  ],
  barotrauma: [
    'Launch Barotrauma and open Server Browser.',
    'Click Direct Join and enter {address} (or search for your server name if Public Server is enabled).',
    'Enter the server password if one is configured.',
  ],
  'colony-survival': [
    'Launch Colony Survival and click Play -> Connect to Server.',
    'Enter {address} (or search for your server name in the server list).',
    'Enter the server password if one is configured.',
  ],
  'dont-starve-together': [
    'Ensure your Klei Cluster Token is set in Server Configuration (generate one free at accounts.klei.com).',
    "Launch Don't Starve Together -> Browse Games and search for your server name.",
    'Or open the in-game console (~) and run: c_connect("{host}", {port})',
  ],
  icarus: [
    'Launch Icarus, select your character, and open Join -> Dedicated Servers.',
    'Click Direct Connect and enter {address} (or search for your server name).',
    'Enter the join password if configured, then launch or join the active prospect.',
  ],
  'space-engineers': [
    'Launch Space Engineers and open Join Game.',
    'Click Direct Connect and enter {address} (or search for your server name in the browser).',
    'Enter the server password if one is configured.',
  ],
  starbound: [
    'Launch Starbound, select your character, and click Join Game.',
    'Enter {host} as the Server Address and {port} as the Server Port.',
    'Leave Server Account / Password blank if anonymous connections are enabled, or enter your credentials.',
  ],
  windrose: [
    'Launch Windrose and click Play -> Connect to Server.',
    'In Invite Code mode (default), paste the case-sensitive Invite Code from the Live Console or ServerDescription.json.',
    'In Direct IP mode (UseDirectConnection=true), enter {address} instead.',
    'If a join password is configured, enter it when prompted.',
  ],
};

export const DEFAULT_BUILTIN_NETWORK_NOTES: Readonly<Record<string, readonly string[]>> = {
  'ark-survival-ascended': [
    'Ark: Survival Ascended requires both the Game UDP port (default 7777) and the Peer UDP port (Game Port + 1, default 7778) forwarded externally.',
    'Shares default port 7777 with Satisfactory — if both are installed, ServerForge auto-offsets the newer server (or use alternate ports 7787/7788).',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  'core-keeper': [
    'By default Core Keeper uses Steam Datagram Relay (Game ID join) so no router port forwarding is required.',
    'If using Direct Connect mode, forward UDP ports 27015 and 27016 (or your custom Game/Query ports) on your router.',
  ],
  eco: [
    'Forward UDP port 3000 (Game) on your router for WAN players.',
    "TCP port 3001 (Web UI & query) is optional and only needed if you want external access to Eco's web dashboard.",
    'Keep RCON TCP port 3002 strictly local (127.0.0.1) — never forward RCON on your router.',
  ],
  enshrouded: [
    'Forward UDP ports 15636 (Game) and 15637 (Query) on your router for WAN players.',
    'Enshrouded Dedicated Server ships a Windows-only binary (AppID 2278520) and requires a Windows host.',
  ],
  factorio: [
    'Factorio only requires its UDP Game Port (default 34197) forwarded externally.',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  minecraft: [
    'Minecraft Java Edition only requires its TCP Game Port (default 25565) forwarded externally.',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  'minecraft-curseforge': [
    'Minecraft Java Edition only requires its TCP Game Port (default 25565) forwarded externally.',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  'minecraft-modrinth': [
    'Minecraft Java Edition only requires its TCP Game Port (default 25565) forwarded externally.',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  'minecraft-custom': [
    'Minecraft Java Edition only requires its TCP Game Port (default 25565) forwarded externally.',
    'Keep the RCON port strictly local — never forward RCON on your router.',
  ],
  palworld: [
    'Palworld requires its UDP Game Port (default 8211) forwarded externally for direct IP connections.',
    'The Steam Query UDP port (default 27015) is optional and only needed if listing on the public Community Servers browser.',
    'Keep REST API (8212) and RCON (25575) strictly local — never forward them on your router.',
  ],
  'project-zomboid': [
    'Forward both UDP Game Port (default 16261) and UDP Direct Port (default 16262) for external WAN connections.',
    'Keep the RCON TCP port (default 27015) strictly local — never forward it on your router.',
    'Steam Workshop mods are optional: leave Workshop Items & Mod IDs blank for a clean vanilla server.',
  ],
  'rimworld-together': [
    'RimWorld Together only requires a single TCP Game Port (default 25555) forwarded externally for WAN players.',
    'Keep UseUPnP disabled in Configs/ServerConfig.json so ServerForge manages router port forwarding cleanly.',
    'Client RimWorld version (1.7 vs 1.6) and RimWorld Together mod version must match the server release.',
  ],
  'runescape-dragonwilds': [
    'Forward UDP port 7777 (or your custom Game Port) on your router for WAN players.',
    'Shares default port 7777 with ARK and Satisfactory — ServerForge auto-offsets if another server uses 7777.',
    'OwnerId is mandatory for the official dedicated server to boot; configure it in Deploy or Game Settings -> DedicatedServer.ini.',
  ],
  rust: [
    'Forward the Game UDP port (default 28015) and Query UDP port (default 28017) for external WAN connections.',
    'Keep the RCON TCP port (default 28016) strictly local on loopback — never forward it on your router.',
    'Larger map sizes (4000–6000) significantly increase RAM usage during procedural map generation.',
  ],
  satisfactory: [
    'Satisfactory 1.1+ requires BOTH the Game & API port (7777 TCP + UDP) and the Reliable Messaging port (8888 TCP) with 1:1 external-to-internal port mapping.',
    'If your router rejects port 7777 or 8888 (or if you also host Ark: Survival Ascended on 7777), switch to alternate ports such as 15777 (Game) and 18888 (Reliable) in Configuration.',
  ],
  'sons-of-the-forest': [
    'Forward UDP ports 8766 (Game), 27016 (Query), and 9700 (Blob Sync) on your router for WAN players.',
    'Sons Of The Forest Dedicated Server ships a Windows-only binary (AppID 2465200) and requires a Windows host.',
  ],
  terraria: [
    'Forward TCP port 7777 (or your custom Game Port) on your router for WAN players.',
    'Shares default port 7777 with ARK and Satisfactory — ServerForge auto-offsets if another server uses 7777.',
  ],
  'the-forest': [
    'Forward UDP ports 8766 (Steam), 27015 (Game), and 27016 (Query) on your router for WAN players.',
    'The Forest Dedicated Server ships a Windows-only binary (AppID 556450) and requires a Windows host.',
  ],
  tmodloader: [
    'Forward TCP port 7777 (or your custom Game Port) on your router for WAN players.',
    'Shares default port 7777 with ARK and Satisfactory — ServerForge auto-offsets if another server uses 7777.',
    'Configure Steam Workshop Mod IDs (comma-separated) to auto-download mods via SteamCMD on start and update.',
  ],
  'v-rising': [
    'Forward UDP Game Port (default 9876) and UDP Query Port (default 9877) for external WAN connections.',
    'Keep the RCON TCP port (default 25575) strictly local — never forward it on your router.',
  ],
  valheim: [
    'Valheim requires UDP ports 2456–2458 (or your custom Game Port through Game Port + 2) forwarded for direct IP / Steam connections.',
    'Enabling Crossplay (-crossplay) uses PlayFab relay join codes in addition to direct IP.',
    'Join password must be at least 5 characters and must not appear inside the Server Name.',
  ],
  'vintage-story': [
    'Vintage Story 1.20+ uses port 42420 over BOTH TCP and UDP — create separate TCP and UDP port-forwarding rules on your router for WAN players.',
    'Keep Upnp disabled in serverconfig.json so ServerForge manages router port forwarding cleanly.',
    'Dedicated servers are private/whitelisted by default (WhitelistMode: 0, AdvertiseServer: false).',
  ],
  'ark-survival-evolved': [
    'ARK: Survival Evolved requires Game UDP (default 7777), Peer UDP (Game Port + 1, default 7778), and Steam Query UDP (default 27015) forwarded externally.',
    'Keep the RCON TCP port (default 27020) strictly local — never forward RCON on your router.',
    'Large disk footprint (~55 GB+) — ensure adequate SSD space before installing.',
  ],
  'astro-colony': [
    'Astro Colony requires both the Game UDP port (default 7777) and Steam Query UDP port (default 27015) forwarded externally.',
    'Shares default port 7777 with Satisfactory and ARK — ServerForge auto-offsets conflicting ports (or use 7797/27035).',
  ],
  astroneer: [
    'Forward the ASTRONEER Game UDP port (default 8777) externally for WAN players.',
    'ASTRONEER validates PublicIP in AstroServerSettings.ini — leave blank for LAN-only play, or set your WAN IPv4 address for internet joins.',
  ],
  barotrauma: [
    'Forward both the Game UDP port (default 27015) and Steam Query UDP port (default 27016) externally.',
    'Supports anonymous SteamCMD installation on both Windows and Linux.',
  ],
  'colony-survival': [
    'Forward the Colony Survival Game UDP port (default 27016) externally for WAN players.',
    'Supports anonymous SteamCMD installation on both Windows and Linux.',
  ],
  'dont-starve-together': [
    'Forward both the Master Shard UDP port (default 10999) and Caves Shard UDP port (default 10998) for external WAN players.',
    'A free Klei cluster_token.txt from accounts.klei.com is required to authenticate public or LAN-listed clusters.',
  ],
  icarus: [
    'Icarus requires both the Game UDP port (default 17777) and Steam Query UDP port (default 27015) forwarded externally.',
    'Windows-native SteamCMD dedicated server (~45 GB disk space recommended for game files and prospect saves).',
  ],
  'space-engineers': [
    'Forward the Space Engineers Game UDP port (default 27016) externally for WAN players.',
    'Windows-native dedicated server; configuration is generated in Instance/SpaceEngineers-Dedicated.cfg.',
  ],
  starbound: [
    'Forward the Starbound Game TCP port (default 21025) externally for WAN players.',
    'RCON is disabled by default and bound strictly to 127.0.0.1 in starbound_server.config.',
  ],
  windrose: [
    "Invite Code mode uses Windrose's built-in NAT punch-through relay — no router port forwarding is required.",
    'If you switch to Direct IP mode, forward 7777 TCP+UDP (or your custom Game Port) on your router.',
    'Always keep the dedicated server updated to match your game client version after Early Access patches.',
  ],
};

const MINECRAFT_DEFAULT_MAINTENANCE = {
  broadcastCommand: 'tellraw @a {"text":"{message}"}',
  escapeJson: true,
  playerCount: 'query' as const,
};

export const DEFAULT_BUILTIN_MAINTENANCE: Readonly<
  Record<
    string,
    { broadcastCommand: string; playerCount: 'query' | 'unsupported'; escapeSpacesWith?: string; escapeJson?: boolean }
  >
> = {
  'ark-survival-ascended': { broadcastCommand: 'ServerChat {message}', playerCount: 'query' },
  'ark-survival-evolved': { broadcastCommand: 'ServerChat {message}', playerCount: 'query' },
  'astro-colony': { broadcastCommand: 'unsupported', playerCount: 'query' },
  astroneer: { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  barotrauma: { broadcastCommand: 'say {message}', playerCount: 'query' },
  'colony-survival': { broadcastCommand: 'unsupported', playerCount: 'query' },
  'core-keeper': { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  'dont-starve-together': { broadcastCommand: 'c_announce("{message}")', playerCount: 'unsupported' },
  eco: { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  enshrouded: { broadcastCommand: 'unsupported', playerCount: 'query' },
  factorio: { broadcastCommand: '{message}', playerCount: 'query' },
  icarus: { broadcastCommand: 'unsupported', playerCount: 'query' },
  minecraft: MINECRAFT_DEFAULT_MAINTENANCE,
  'minecraft-curseforge': MINECRAFT_DEFAULT_MAINTENANCE,
  'minecraft-modrinth': MINECRAFT_DEFAULT_MAINTENANCE,
  'minecraft-custom': MINECRAFT_DEFAULT_MAINTENANCE,
  palworld: { broadcastCommand: 'Broadcast {message}', escapeSpacesWith: '_', playerCount: 'query' },
  'project-zomboid': { broadcastCommand: 'servermsg "{message}"', playerCount: 'query' },
  'rimworld-together': { broadcastCommand: 'broadcast {message}', playerCount: 'unsupported' },
  'runescape-dragonwilds': { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  rust: { broadcastCommand: 'say {message}', playerCount: 'query' },
  satisfactory: { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  'sons-of-the-forest': { broadcastCommand: 'unsupported', playerCount: 'query' },
  'space-engineers': { broadcastCommand: 'unsupported', playerCount: 'query' },
  starbound: { broadcastCommand: 'unsupported', playerCount: 'unsupported' },
  terraria: { broadcastCommand: 'say {message}', playerCount: 'query' },
  'the-forest': { broadcastCommand: 'unsupported', playerCount: 'query' },
  tmodloader: { broadcastCommand: 'say {message}', playerCount: 'query' },
  'v-rising': { broadcastCommand: 'announcerestart 1 {message}', playerCount: 'query' },
  valheim: { broadcastCommand: 'unsupported', playerCount: 'query' },
  'vintage-story': { broadcastCommand: '/announce {message}', playerCount: 'query' },
  windrose: { broadcastCommand: 'unsupported', playerCount: 'query' },
};

const MINECRAFT_DEFAULT_PLAYER_EVENTS = {
  joinRegex: ':\\s+([A-Za-z0-9_.]{2,32})(?:\\s+\\(formerly known as [^)]+\\))?\\s+joined the game\\s*$',
  leaveRegex: ':\\s+([A-Za-z0-9_.]{2,32})\\s+left the game\\s*$',
} as const;

export const DEFAULT_BUILTIN_PLAYER_EVENTS: Readonly<Record<string, { joinRegex?: string; leaveRegex?: string }>> = {
  'ark-survival-ascended': {
    joinRegex: '(.+?)\\s+joined this ARK!\\s*$',
    leaveRegex: '(.+?)\\s+left this ARK!\\s*$',
  },
  'ark-survival-evolved': {
    joinRegex: '(.+?)\\s+joined this ARK!\\s*$',
    leaveRegex: '(.+?)\\s+left this ARK!\\s*$',
  },
  factorio: {
    joinRegex: '\\[JOIN\\]\\s+(.+?)\\s+joined the game\\s*$',
    leaveRegex: '\\[LEAVE\\]\\s+(.+?)\\s+left the game\\s*$',
  },
  minecraft: MINECRAFT_DEFAULT_PLAYER_EVENTS,
  'minecraft-curseforge': MINECRAFT_DEFAULT_PLAYER_EVENTS,
  'minecraft-modrinth': MINECRAFT_DEFAULT_PLAYER_EVENTS,
  'minecraft-custom': MINECRAFT_DEFAULT_PLAYER_EVENTS,
  'project-zomboid': {
    joinRegex: '(?:user|player)\\s+([A-Za-z0-9_.-]{2,32})\\s+fully connected',
    leaveRegex: '(?:user|player)\\s+([A-Za-z0-9_.-]{2,32})\\s+(?:disconnected|left)',
  },
  rust: {
    joinRegex: '\\/\\d{17}\\/([^\\s\\]]+)\\s+joined\\s+\\[',
    leaveRegex: '\\/\\d{17}\\/([^\\s\\]]+)\\s+disconnecting:',
  },
  terraria: {
    joinRegex: '^(.+?)\\s+has joined\\.',
    leaveRegex: '^(.+?)\\s+has left\\.',
  },
  tmodloader: {
    joinRegex: '^(.+?)\\s+has joined\\.',
    leaveRegex: '^(.+?)\\s+has left\\.',
  },
  valheim: {
    joinRegex: 'Got character ZDOID from\\s+(.+?)\\s*:',
  },
  'v-rising': {
    joinRegex: "User\\s+'([^']+)'\\s+connected",
    leaveRegex: "User\\s+'([^']+)'\\s+disconnected",
  },
  'vintage-story': {
    joinRegex: 'Player\\s+(.+?)\\s+(?:joins|joined)\\b',
    leaveRegex: 'Player\\s+(.+?)\\s+(?:left|disconnected)\\b',
  },
  windrose: {
    joinRegex: 'LogNet:.*Join succeeded:\\s+(.+?)\\s*$',
    leaveRegex: 'LogNet:.*(?:Player\\s+disconnected|Client\\s+disconnected)[:\\s]+(.+?)\\s*$',
  },
};

export const DEFAULT_BUILTIN_LIST_PLAYERS_NAME_REGEX: Readonly<Record<string, string>> = {
  'ark-survival-ascended': '^\\d+\\.\\s+(.+?),\\s*',
  'ark-survival-evolved': '^\\d+\\.\\s+(.+?),\\s*',
  factorio: '^\\s+(.+?)(?:\\s+\\(online\\))?\\s*$',
  'project-zomboid': '^-([A-Za-z0-9_ .-]+)$',
  rust: '^\\d{17}\\s+"([^"]+)"',
};

const MINECRAFT_KEY_ART_URL =
  'https://www.minecraft.net/content/dam/minecraftnet/games/minecraft/key-art/Hero-Image_Vanilla_Standard_1200x675.jpg';

export const DEFAULT_BUILTIN_ARTWORK: Readonly<Record<string, { steamStoreAppId?: number; boxArtUrl?: string }>> = {
  'ark-survival-ascended': { steamStoreAppId: 2399830 },
  'ark-survival-evolved': { steamStoreAppId: 346110 },
  'astro-colony': { steamStoreAppId: 1614550 },
  astroneer: { steamStoreAppId: 361420 },
  barotrauma: { steamStoreAppId: 602960 },
  'colony-survival': { steamStoreAppId: 366090 },
  'core-keeper': { steamStoreAppId: 1621690 },
  'dont-starve-together': { steamStoreAppId: 322330 },
  eco: { steamStoreAppId: 382310 },
  enshrouded: { steamStoreAppId: 1203620 },
  factorio: { steamStoreAppId: 427520 },
  icarus: { steamStoreAppId: 1149460 },
  minecraft: { boxArtUrl: MINECRAFT_KEY_ART_URL },
  'minecraft-curseforge': { boxArtUrl: MINECRAFT_KEY_ART_URL },
  'minecraft-modrinth': { boxArtUrl: MINECRAFT_KEY_ART_URL },
  'minecraft-custom': { boxArtUrl: MINECRAFT_KEY_ART_URL },
  palworld: { steamStoreAppId: 1623730 },
  'project-zomboid': { steamStoreAppId: 108600 },
  'rimworld-together': { steamStoreAppId: 294100 },
  'runescape-dragonwilds': { steamStoreAppId: 1374490 },
  rust: { steamStoreAppId: 252490 },
  satisfactory: { steamStoreAppId: 526870 },
  'sons-of-the-forest': { steamStoreAppId: 1326470 },
  'space-engineers': { steamStoreAppId: 244850 },
  starbound: { steamStoreAppId: 211820 },
  terraria: { steamStoreAppId: 105600 },
  'the-forest': { steamStoreAppId: 242760 },
  tmodloader: { steamStoreAppId: 1281930 },
  'v-rising': { steamStoreAppId: 1604030 },
  valheim: { steamStoreAppId: 892970 },
  'vintage-story': { boxArtUrl: 'https://i.ytimg.com/vi/NJjifFq1NGY/maxresdefault.jpg' },
  windrose: {
    steamStoreAppId: 3041230,
    boxArtUrl:
      'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/3041230/7e838d87d787735d5d29d72777c5ee55653dfb2b/header.jpg',
  },
};

export class CatalogService {
  private templates = new Map<string, CatalogTemplateEntry>();

  constructor(
    private readonly builtInDir: string,
    private readonly customDir: string
  ) {
    fs.mkdirSync(this.customDir, { recursive: true });
    this.reload();
  }

  reload(): void {
    this.templates.clear();
    this.loadDirectory(this.builtInDir, false);
    this.loadDirectory(this.customDir, true);
  }

  private loadDirectory(dir: string, isCustom: boolean): void {
    if (!fs.existsSync(dir)) return;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort();

    for (const file of files) {
      const filePath = path.join(dir, file);
      try {
        const rawYaml = fs.readFileSync(filePath, 'utf8');
        const parsed = YAML.parse(rawYaml) as Record<string, unknown> | null;
        const withLegacyMaintenance =
          parsed &&
          !isCustom &&
          !parsed.maintenance &&
          typeof parsed.id === 'string' &&
          DEFAULT_BUILTIN_MAINTENANCE[parsed.id]
            ? { ...parsed, maintenance: DEFAULT_BUILTIN_MAINTENANCE[parsed.id] }
            : parsed;
        const template = GameTemplateSchema.parse({ ...withLegacyMaintenance, isCustom });
        if (!isCustom && template.id === 'minecraft') {
          if (!template.group) {
            template.group = 'minecraft';
            template.groupName = template.groupName ?? 'Minecraft';
            template.groupDescription =
              template.groupDescription ??
              'Dedicated Minecraft Java Edition server — choose Standard (Vanilla, Paper, Fabric, Forge, NeoForge) or one-click CurseForge modpacks with automatic Java 8/17/21/25.';
            template.variantLabel = template.variantLabel ?? 'Standard (Vanilla / Paper / Fabric)';
            template.variantDescription =
              template.variantDescription ?? 'Vanilla, Paper plugins, Fabric, Forge, NeoForge, or Modrinth';
            template.variantOrder = template.variantOrder ?? 1;
          }
        }
        if (!isCustom && template.id === 'minecraft-curseforge') {
          if (!template.group) {
            template.group = 'minecraft';
            template.groupName = template.groupName ?? 'Minecraft';
            template.variantLabel = template.variantLabel ?? 'CurseForge Modpack';
            template.variantDescription =
              template.variantDescription ??
              'Browse & auto-install CurseForge modpacks (ATM, Better MC, RLCraft, etc.)';
            template.variantOrder = template.variantOrder ?? 2;
          }
          const javaField = template.configFields.find((f) => f.key === 'JAVA_IMAGE_TAG');
          if (javaField && Array.isArray(javaField.options) && !javaField.options.includes('java25')) {
            javaField.options = ['java25', ...javaField.options];
            if (javaField.description && !javaField.description.includes('Java 25')) {
              javaField.description =
                'Java 25 for MC 26.1+ (e.g. ATM11), Java 21 for MC 1.20.5-1.21.x, Java 17 for MC 1.18-1.20.4, Java 8 for MC 1.16.5 and older. Auto-installed natively if missing.';
            }
          }
        }
        if (!isCustom && template.id === 'factorio') {
          const existingKeys = new Set(template.configFields.map((f) => f.key));
          if (!existingKeys.has('FACTORIO_SOURCE')) {
            template.configFields.push({
              key: 'FACTORIO_SOURCE',
              label: 'Factorio Install Folder, ZIP Path, or URL (Optional)',
              description:
                'Leave blank to auto-detect Steam/local Factorio on Windows (or auto-download the free official headless server on Linux/WSL).',
              type: 'string',
              default: '',
              required: false,
              autoGenerate: false,
            });
          }
          if (!existingKeys.has('FACTORIO_USERNAME')) {
            template.configFields.push({
              key: 'FACTORIO_USERNAME',
              label: 'Factorio.com Username (Optional, Windows ZIP Auto-Download)',
              description:
                'Optional — paired with your Factorio.com Token to auto-download the official Windows 64-bit ZIP without Steam.',
              type: 'string',
              default: '',
              required: false,
              autoGenerate: false,
            });
          }
          if (!existingKeys.has('FACTORIO_TOKEN')) {
            template.configFields.push({
              key: 'FACTORIO_TOKEN',
              label: 'Factorio.com Auth Token (Optional)',
              description:
                'Found on https://factorio.com/profile (only needed if auto-downloading the Windows ZIP without Steam or WSL).',
              type: 'secret',
              default: '',
              required: false,
              autoGenerate: false,
            });
          }
          if (!existingKeys.has('FACTORIO_EDITION')) {
            template.configFields.push({
              key: 'FACTORIO_EDITION',
              label: 'Factorio.com Download Edition (Windows ZIP)',
              description:
                "Choose 'alpha' for Base Game or 'expansion' for Space Age DLC when auto-downloading the official Windows ZIP via Factorio.com credentials.",
              type: 'select',
              options: ['alpha', 'expansion'],
              default: 'alpha',
              required: false,
              autoGenerate: false,
            });
          }
        }
        if (!isCustom && template.id === 'satisfactory') {
          const gamePort = template.ports.find((p) => p.key === 'game');
          if (gamePort) {
            if (gamePort.protocol !== 'both') {
              gamePort.protocol = 'both';
            }
            if (gamePort.requiredForWan === undefined) {
              gamePort.requiredForWan = true;
            }
            if (gamePort.alternatePortHint === undefined) {
              gamePort.alternatePortHint = 15777;
            }
            if (!gamePort.notes) {
              gamePort.notes =
                'Used for gameplay, Server Manager HTTPS API, and Lightweight Query (TCP + UDP). Shares default 7777 with Ark: ASA.';
            }
          }
          const reliablePort = template.ports.find((p) => p.key === 'reliable');
          if (!reliablePort) {
            template.ports.push({
              key: 'reliable',
              label: 'Reliable Messaging Port (1.1+)',
              defaultPort: 8888,
              protocol: 'tcp',
              internalOnly: false,
              primary: false,
              requiredForWan: true,
              alternatePortHint: 18888,
              notes:
                'Required by Satisfactory 1.1+ for Reliable Messaging transport (TCP). External and internal port numbers must match 1:1.',
            });
          } else {
            if (reliablePort.requiredForWan === undefined) {
              reliablePort.requiredForWan = true;
            }
            if (reliablePort.alternatePortHint === undefined) {
              reliablePort.alternatePortHint = 18888;
            }
            if (!reliablePort.notes) {
              reliablePort.notes =
                'Required by Satisfactory 1.1+ for Reliable Messaging transport (TCP). External and internal port numbers must match 1:1.';
            }
          }
        }
        if (!isCustom && (!template.connectSteps || template.connectSteps.length === 0)) {
          const defaultSteps = DEFAULT_BUILTIN_CONNECT_STEPS[template.id];
          if (defaultSteps) {
            template.connectSteps = [...defaultSteps];
          }
        }
        if (!isCustom && (!template.networkNotes || template.networkNotes.length === 0)) {
          const defaultNetworkNotes = DEFAULT_BUILTIN_NETWORK_NOTES[template.id];
          if (defaultNetworkNotes) {
            template.networkNotes = [...defaultNetworkNotes];
          }
        }
        if (!isCustom && !template.playerEvents) {
          const defaultPlayerEvents = DEFAULT_BUILTIN_PLAYER_EVENTS[template.id];
          if (defaultPlayerEvents) {
            template.playerEvents = { ...defaultPlayerEvents };
          }
        }
        if (!isCustom && !template.query.listPlayersNameRegex) {
          const defaultNameRegex = DEFAULT_BUILTIN_LIST_PLAYERS_NAME_REGEX[template.id];
          if (defaultNameRegex) {
            template.query.listPlayersNameRegex = defaultNameRegex;
          }
        }
        if (
          !isCustom &&
          (template.id === 'minecraft' ||
            template.id === 'minecraft-curseforge' ||
            template.id === 'minecraft-modrinth' ||
            template.id === 'minecraft-custom')
        ) {
          if (!template.query.listPlayersCommand) {
            template.query.listPlayersCommand = 'list';
          }
          if (!template.query.listPlayersCountRegex) {
            template.query.listPlayersCountRegex = 'There are (\\d+) of a max';
          }
          if (template.maintenance.broadcastCommand === 'say {message}') {
            template.maintenance.broadcastCommand = MINECRAFT_DEFAULT_MAINTENANCE.broadcastCommand;
            template.maintenance.escapeJson = true;
          }
        }
        // Backfill live player-count query settings on upgraded pre-v1.10.6 built-in YAMLs
        if (!isCustom) {
          if (template.id === 'project-zomboid' && template.query.protocol === 'rcon' && !template.query.portKey) {
            template.query.portKey = template.query.rconPortKey || 'rcon';
          }
          if (template.id === 'rust' && template.query.protocol === 'rcon') {
            if (!template.query.portKey) template.query.portKey = template.query.rconPortKey || 'rcon';
            if (!template.query.listPlayersCountRegex) {
              template.query.listPlayersCountRegex = 'players\\s*:\\s*(\\d+)';
            }
            if (template.maintenance.playerCount === 'unsupported') {
              template.maintenance.playerCount = 'query';
            }
          }
          if (template.id === 'valheim' && template.query.protocol === 'none') {
            template.query.protocol = 'a2s';
            template.query.portKey = 'query';
            if (template.maintenance.playerCount === 'unsupported') {
              template.maintenance.playerCount = 'query';
            }
          }
          if (template.id === 'v-rising' && template.query.protocol === 'rcon' && !template.query.listPlayersCommand) {
            template.query.protocol = 'a2s';
            template.query.portKey = 'query';
            if (template.maintenance.playerCount === 'unsupported') {
              template.maintenance.playerCount = 'query';
            }
          }
          if (template.id === 'windrose' && template.maintenance.playerCount === 'unsupported') {
            template.maintenance.playerCount = 'query';
          }
          if (template.id === 'ark-survival-ascended') {
            const peerPort = template.ports.find((p) => p.key === 'peer');
            if (peerPort && peerPort.relativeToPrimaryOffset === undefined) {
              peerPort.relativeToPrimaryOffset = 1;
            }
          }
          if (template.id === 'valheim') {
            const queryPort = template.ports.find((p) => p.key === 'query');
            if (queryPort && queryPort.relativeToPrimaryOffset === undefined) {
              queryPort.relativeToPrimaryOffset = 1;
            }
            const extraPort = template.ports.find((p) => p.key === 'extra');
            if (extraPort && extraPort.relativeToPrimaryOffset === undefined) {
              extraPort.relativeToPrimaryOffset = 2;
            }
          }
          if (template.runtimes.docker) {
            template.runtimes.preferred = 'docker';
            const dockerEnv = template.runtimes.docker.envTemplate;
            if (template.id === 'satisfactory' && dockerEnv.SERVERMESSAGINGPORT === undefined) {
              dockerEnv.SERVERMESSAGINGPORT = '{{PORT_RELIABLE}}';
            } else if (template.id === 'palworld' && dockerEnv.PUBLIC_PORT === undefined) {
              dockerEnv.PUBLIC_PORT = '{{PORT_GAME}}';
            } else if (template.id === 'project-zomboid' && dockerEnv.UPNP === undefined) {
              dockerEnv.UPNP = 'false';
            } else if (template.id === 'rust') {
              if (dockerEnv.RUST_RCON_WEB === undefined) {
                dockerEnv.RUST_RCON_WEB = '0';
              }
              if (dockerEnv.RUST_SERVER_STARTUP_ARGUMENTS === undefined) {
                dockerEnv.RUST_SERVER_STARTUP_ARGUMENTS = '-batchmode -load -nographics +app.port -1';
              }
            }
          }
        }
        if (!isCustom && !template.boxArtUrl && !template.steamStoreAppId) {
          const defaultArtwork = DEFAULT_BUILTIN_ARTWORK[template.id];
          if (defaultArtwork) {
            if (defaultArtwork.steamStoreAppId) {
              template.steamStoreAppId = defaultArtwork.steamStoreAppId;
            }
            if (defaultArtwork.boxArtUrl) {
              template.boxArtUrl = defaultArtwork.boxArtUrl;
            }
          }
        }
        if (
          !isCustom &&
          (!template.genres || template.genres.length === 0) &&
          (template.id === 'minecraft' ||
            template.id === 'minecraft-curseforge' ||
            template.id === 'minecraft-modrinth' ||
            template.id === 'minecraft-custom')
        ) {
          template.genres = ['Sandbox', 'Adventure', 'Survival'];
        }
        this.templates.set(template.id, { template, rawYaml, filePath, isCustom });
      } catch (err) {
        console.error(`[CatalogService] Failed to parse template ${filePath}:`, err);
      }
    }
  }

  listTemplates(): GameTemplate[] {
    return Array.from(this.templates.values())
      .map((entry) => entry.template)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getTemplate(id: string): GameTemplate | null {
    return this.templates.get(id)?.template ?? null;
  }

  getTemplateYaml(id: string): string | null {
    return this.templates.get(id)?.rawYaml ?? null;
  }

  validateYaml(rawYaml: string): { valid: true; template: GameTemplate } | { valid: false; errors: string[] } {
    try {
      const parsed = YAML.parse(rawYaml);
      if (!parsed || typeof parsed !== 'object') {
        return { valid: false, errors: ['YAML document must be a key-value object.'] };
      }
      const result = GameTemplateSchema.safeParse({ ...parsed, isCustom: true });
      if (!result.success) {
        return {
          valid: false,
          errors: result.error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`),
        };
      }
      return { valid: true, template: result.data };
    } catch (err) {
      return {
        valid: false,
        errors: [err instanceof Error ? err.message : 'Invalid YAML syntax'],
      };
    }
  }

  importCustomTemplate(rawYaml: string): GameTemplate {
    const validation = this.validateYaml(rawYaml);
    if (!validation.valid) {
      throw new Error(`Invalid game template YAML:\n${validation.errors.join('\n')}`);
    }
    const { template } = validation;
    const existing = this.templates.get(template.id);
    if (existing && !existing.isCustom) {
      throw new Error(`Template ID "${template.id}" conflicts with a built-in template. Pick a different ID.`);
    }

    const filePath = path.join(this.customDir, `${template.id}.yaml`);
    fs.writeFileSync(filePath, rawYaml.trim() + '\n', 'utf8');
    this.templates.set(template.id, { template, rawYaml, filePath, isCustom: true });
    return template;
  }

  deleteCustomTemplate(id: string): boolean {
    const entry = this.templates.get(id);
    if (!entry || !entry.isCustom) {
      return false;
    }
    if (fs.existsSync(entry.filePath)) {
      fs.unlinkSync(entry.filePath);
    }
    this.templates.delete(id);
    return true;
  }
}

/**
 * Renders mustache-style {{VAR}} placeholders using config fields, allocated ports,
 * memory limit, and host information.
 */
export function renderTemplateString(
  templateStr: string,
  variables: Record<string, string | number | boolean>
): string {
  return templateStr.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_match, key: string) => {
    const val = variables[key];
    if (val === undefined || val === null) return '';
    return String(val);
  });
}

export function buildTemplateVariables(params: {
  config: Record<string, string | number | boolean>;
  ports: Record<string, number>;
  memoryLimitMb: number;
  publicHost?: string;
}): Record<string, string | number | boolean> {
  const vars: Record<string, string | number | boolean> = {
    ...params.config,
    MEMORY_MB: params.memoryLimitMb,
    HOST: params.publicHost || 'localhost',
  };
  for (const [key, port] of Object.entries(params.ports)) {
    vars[`PORT_${key.toUpperCase()}`] = port;
  }
  return vars;
}
