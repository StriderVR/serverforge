export interface ConnectStepContext {
  address: string;
  host: string;
  port: number | string;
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
}

export interface FriendConnectInstructionsOptions {
  serverName: string;
  gameName: string;
  address: string;
  requiredPorts?: ReadonlyArray<{ label: string; port: number; protocol: string }>;
  steps: readonly string[];
  hasJoinPassword?: boolean;
}

/**
 * Replaces `{address}`, `{host}`, `{port}`, and legacy `{{HOST}}` / `{{PORT_GAME}}`
 * placeholders in a per-game connect step or join hint.
 */
export function interpolateConnectStep(templateText: string, ctx: ConnectStepContext): string {
  const portStr = String(ctx.port);
  return templateText
    .replace(/\{\{HOST\}\}/g, ctx.host)
    .replace(/\{\{PORT_GAME\}\}/g, portStr)
    .replace(/\{address\}/gi, ctx.address)
    .replace(/\{host\}/gi, ctx.host)
    .replace(/\{port\}/gi, portStr);
}

/**
 * Resolves and interpolates the ordered list of player connection steps for a server,
 * falling back cleanly from `connectSteps` -> `joinHint` -> generic multiplayer steps.
 */
export function buildConnectStepsForDisplay(options: ConnectGuideDisplayOptions): string[] {
  const ctx: ConnectStepContext = {
    address: options.address,
    host: options.host,
    port: options.port,
  };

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
  const lines: string[] = [
    `**How to Join: ${options.serverName}** (${options.gameName})`,
    `Join Address: \`${options.address}\``,
    '',
    '**Steps:**',
  ];

  options.steps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });

  if (options.hasJoinPassword) {
    lines.push('');
    lines.push('Password required — ask the host for the server password.');
  }

  if (options.requiredPorts && options.requiredPorts.length > 0) {
    const portSummary = options.requiredPorts
      .map((p) => `${p.label}: ${p.port}/${p.protocol.toUpperCase()}`)
      .join(' | ');
    lines.push('');
    lines.push(`Ports: ${portSummary}`);
  }

  return lines.join('\n');
}
