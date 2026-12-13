import { describe, expect, it } from 'vitest';
import {
  buildConnectStepsForDisplay,
  formatFriendConnectInstructions,
  interpolateConnectStep,
} from './connect-guide.js';

describe('Connect Guide Helpers (#60)', () => {
  it('interpolates {address}, {host}, {port}, and legacy {{HOST}}/{{PORT_GAME}} placeholders', () => {
    expect(
      interpolateConnectStep('Click Add Server, enter {host} and port {port} (or {address}).', {
        address: 'play.example.duckdns.org:7777',
        host: 'play.example.duckdns.org',
        port: 7777,
      })
    ).toBe('Click Add Server, enter play.example.duckdns.org and port 7777 (or play.example.duckdns.org:7777).');

    expect(
      interpolateConnectStep('Direct connect -> {{HOST}}:{{PORT_GAME}}', {
        address: '192.168.1.50:25565',
        host: '192.168.1.50',
        port: 25565,
      })
    ).toBe('Direct connect -> 192.168.1.50:25565');
  });

  it('falls back cleanly from connectSteps -> joinHint -> generic steps', () => {
    const fromSteps = buildConnectStepsForDisplay({
      gameName: 'Satisfactory',
      connectSteps: ['Open Server Manager.', 'Enter {host} and port {port}.'],
      address: 'factory.duckdns.org:15777',
      host: 'factory.duckdns.org',
      port: 15777,
      hasPublicHost: true,
    });
    expect(fromSteps).toEqual(['Open Server Manager.', 'Enter factory.duckdns.org and port 15777.']);

    const fromHint = buildConnectStepsForDisplay({
      gameName: 'Custom Game',
      joinHint: 'Multiplayer -> {{HOST}}:{{PORT_GAME}}',
      address: 'play.duckdns.org:9999',
      host: 'play.duckdns.org',
      port: 9999,
      hasPublicHost: true,
      hasJoinPassword: true,
    });
    expect(fromHint).toEqual([
      'Launch Custom Game.',
      'Multiplayer -> play.duckdns.org:9999',
      'Enter the server password when prompted (ask the host).',
    ]);

    const generic = buildConnectStepsForDisplay({
      gameName: 'Bare Game',
      address: 'localhost:8000',
      host: 'localhost',
      port: 8000,
      hasPublicHost: false,
    });
    expect(generic).toHaveLength(3);
    expect(generic[2]).toContain('8000');
  });

  it('formats Discord-ready friend connection instructions', () => {
    const text = formatFriendConnectInstructions({
      serverName: 'Friends Factory',
      gameName: 'Factorio',
      address: 'myhome.duckdns.org:34197',
      steps: ['Launch Factorio.', 'Click Multiplayer -> Connect to address.', 'Enter myhome.duckdns.org:34197.'],
      requiredPorts: [{ label: 'Game Port', port: 34197, protocol: 'udp' }],
      hasJoinPassword: true,
    });

    expect(text).toContain('**How to Join: Friends Factory** (Factorio)');
    expect(text).toContain('Join Address: `myhome.duckdns.org:34197`');
    expect(text).toContain('1. Launch Factorio.');
    expect(text).toContain('3. Enter myhome.duckdns.org:34197.');
    expect(text).toContain('Password required');
    expect(text).toContain('Game Port: 34197/UDP');
  });

  it('supports {joinCode}, Windrose invite_code mode, and Valheim crossplay mode', () => {
    expect(
      interpolateConnectStep('Paste code: {joinCode}', {
        address: 'localhost:7777',
        host: 'localhost',
        port: 7777,
        joinCode: 'Crew42Abc',
      })
    ).toBe('Paste code: Crew42Abc');

    const inviteSteps = buildConnectStepsForDisplay({
      gameName: 'Windrose',
      address: 'play.example.duckdns.org:7777',
      host: 'play.example.duckdns.org',
      port: 7777,
      hasPublicHost: true,
      hasJoinPassword: true,
      connectionMode: 'invite_code',
      liveJoinCode: 'f1014dc1',
    });
    expect(inviteSteps[1]).toContain('f1014dc1');
    expect(inviteSteps[2]).toContain('ask the host');

    const inviteText = formatFriendConnectInstructions({
      serverName: 'Pirate Ship',
      gameName: 'Windrose',
      address: 'play.example.duckdns.org:7777',
      steps: inviteSteps,
      requiredPorts: [{ label: 'Game Port', port: 7777, protocol: 'both' }],
      connectionMode: 'invite_code',
      liveJoinCode: 'f1014dc1',
      joinCodeLabel: 'Invite Code',
      hasJoinPassword: true,
    });
    expect(inviteText).toContain('Invite Code: `f1014dc1`');
    expect(inviteText).not.toContain('Join Address:');
    expect(inviteText).not.toContain('Ports:');

    const crossplaySteps = buildConnectStepsForDisplay({
      gameName: 'Valheim',
      address: 'val.duckdns.org:2456',
      host: 'val.duckdns.org',
      port: 2456,
      hasPublicHost: true,
      connectionMode: 'crossplay',
      liveJoinCode: '860226',
    });
    expect(crossplaySteps[1]).toContain('860226');
    expect(crossplaySteps[1]).toContain('val.duckdns.org:2456');

    const crossplayText = formatFriendConnectInstructions({
      serverName: 'Midgard',
      gameName: 'Valheim',
      address: 'val.duckdns.org:2456',
      steps: crossplaySteps,
      connectionMode: 'crossplay',
      liveJoinCode: '860226',
      joinCodeLabel: 'Crossplay Join Code',
    });
    expect(crossplayText).toContain('Crossplay Join Code: `860226`');
    expect(crossplayText).toContain('PC Direct Address: `val.duckdns.org:2456`');
  });
});
