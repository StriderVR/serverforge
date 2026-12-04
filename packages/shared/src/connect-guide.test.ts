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
});
