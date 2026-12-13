import type { ConnectionModeKind } from './schemas/instance.js';

export interface ConnectStepContext {
  address: string;
  host: string;
  port: number | string;
  joinCode?: string | null;
}

export interface ConnectGuideDisplayOptions {
  gameName: string;
  connectSteps?: readonly string[];
  joinHint?: string;
  address: string;
  host: string;
  port: number | string;
  hasPublicHost: boolean;
  hasJoinPassword?: boolean;
  connectionMode?: ConnectionModeKind;
  liveJoinCode?: string | null;
}

export interface FriendConnectInstructionsOptions {
  serverName: string;
  gameName: string;
  address: string;
  requiredPorts?: ReadonlyArray<{ label: string; port: number; protocol: string }>;
  steps: readonly string[];
  hasJoinPassword?: boolean;
  connectionMode?: ConnectionModeKind;
  liveJoinCode?: string | null;
  joinCodeLabel?: string | null;
}

/**
 * Replaces `{address}`, `{host}`, `{port}`, `{joinCode}`, and legacy `{{HOST}}` / `{{PORT_GAME}}`
 * placeholders in a per-game connect step or join hint.
 */
export function interpolateConnectStep(templateText: string, ctx: ConnectStepContext): string {
  const portStr = String(ctx.port);
  const joinCodeStr = ctx.joinCode?.trim() || '<check-console-for-code>';
  return templateText
    .replace(/\{\{HOST\}\}/g, ctx.host)
    .replace(/\{\{PORT_GAME\}\}/g, portStr)
    .replace(/\{address\}/gi, ctx.address)
    .replace(/\{host\}/gi, ctx.host)
    .replace(/\{port\}/gi, portStr)
    .replace(/\{joinCode\}/gi, joinCodeStr);
}

/**
 * Resolves and interpolates the ordered list of player connection steps for a server,
 * handling relay/invite-code modes cleanly and falling back from `connectSteps` -> `joinHint` -> generic multiplayer steps.
 */
export function buildConnectStepsForDisplay(options: ConnectGuideDisplayOptions): string[] {
  const cleanCode = options.liveJoinCode?.trim() || null;
  const ctx: ConnectStepContext = {
    address: options.address,
    host: options.host,
    port: options.port,
    joinCode: cleanCode,
  };

  if (options.connectionMode === 'invite_code') {
    const steps = [
      `Launch ${options.gameName} and click Play -> Connect to Server.`,
      cleanCode
        ? `Paste the case-sensitive Invite Code: ${cleanCode}`
        : 'Copy the live Invite Code from ServerForge (or Live Console) once the server finishes booting.',
    ];
    if (options.hasJoinPassword) {
      steps.push('Enter the server password when prompted (ask the host).');
    }
    return steps;
  }

  if (options.connectionMode === 'crossplay') {
    const directNote = options.hasPublicHost ? ` (PC players can also use ${ctx.address})` : '';
    const steps = [
      `Launch ${options.gameName}, select your character, and open the Join Game tab.`,
      cleanCode
        ? `Click Join Code and enter: ${cleanCode}${directNote}.`
        : `Click Join Code and enter the 6-digit Crossplay Join Code shown in ServerForge once booted${directNote}.`,
    ];
    if (options.hasJoinPassword) {
      steps.push('Enter the server password when prompted (ask the host).');
    }
    return steps;
  }

  const rawSteps = (options.connectSteps ?? []).map((s) => s.trim()).filter(Boolean);
  if (rawSteps.length > 0) {
    return rawSteps.map((step) => interpolateConnectStep(step, ctx));
  }

  const rawHint = options.joinHint?.trim() ?? '';
  if (rawHint) {
    const steps = [`Launch ${options.gameName}.`, interpolateConnectStep(rawHint, ctx)];
    if (options.hasJoinPassword) {
      steps.push('Enter the server password when prompted (ask the host).');
    }
    return steps;
  }

  const steps = options.hasPublicHost
    ? [
        `Launch ${options.gameName}.`,
        'Open the Multiplayer or Direct Connect menu.',
        `Connect to ${ctx.address}.`,
      ]
    : [
        'Ask the server host for the public join address (DuckDNS / Public IP is not configured yet).',
        `Launch ${options.gameName} and open the Multiplayer or Direct Connect menu.`,
        `Connect using the host's address on port ${ctx.port}.`,
      ];

  if (options.hasJoinPassword) {
    steps.push('Enter the server password when prompted (ask the host).');
  }
  return steps;
}

/**
 * Formats a clean, Discord-ready plain-text / Markdown join guide suitable for
 * 1-click "Copy Instructions for Friends". Only includes external join info.
 */
export function formatFriendConnectInstructions(options: FriendConnectInstructionsOptions): string {
  const cleanCode = options.liveJoinCode?.trim() || null;
  const codeLabel = options.joinCodeLabel?.trim() || (options.connectionMode === 'crossplay' ? 'Crossplay Join Code' : 'Invite Code');

  const lines: string[] = [
    `**How to Join: ${options.serverName}** (${options.gameName})`,
  ];

  if (options.connectionMode === 'invite_code') {
    lines.push(`${codeLabel}: ${cleanCode ? `\`${cleanCode}\`` : '_Boot server to reveal Invite Code_'}`);
  } else if (options.connectionMode === 'crossplay') {
    lines.push(`${codeLabel}: ${cleanCode ? `\`${cleanCode}\`` : '_Boot server to reveal Crossplay Join Code_'}`);
    lines.push(`PC Direct Address: \`${options.address}\``);
  } else {
    lines.push(`Join Address: \`${options.address}\``);
  }

  lines.push('', '**Steps:**');

  options.steps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });

  if (options.hasJoinPassword) {
    lines.push('');
    lines.push('Password required — ask the host for the server password.');
  }

  if (
    options.connectionMode !== 'invite_code' &&
    options.requiredPorts &&
    options.requiredPorts.length > 0
  ) {
    const portSummary = options.requiredPorts
      .map((p) => `${p.label}: ${p.port}/${p.protocol.toUpperCase()}`)
      .join(' | ');
    lines.push('');
    lines.push(`Ports: ${portSummary}`);
  }

  return lines.join('\n');
}
