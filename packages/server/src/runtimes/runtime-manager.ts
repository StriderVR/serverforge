import type { RuntimeKind } from '@serverforge/shared';
import type { RuntimeMode } from '../config.js';
import type { QueryService } from '../query/query-service.js';
import type { CurseForgeService } from '../services/curseforge-service.js';
import type { ModrinthService } from '../services/modrinth-service.js';
import { DockerRuntimeAdapter } from './docker-runtime.js';
import {
  probeDockerReadiness,
  startDockerDaemon,
  type DockerSetupOptions,
} from './docker-setup-helper.js';
import { MockRuntimeAdapter } from './mock-runtime.js';
import { NativeProcessRuntimeAdapter } from './native-runtime.js';
import type { RuntimeAdapter } from './runtime-adapter.js';

export class RuntimeManager {
  public readonly docker: DockerRuntimeAdapter;
  public readonly native: NativeProcessRuntimeAdapter;
  public readonly mock: MockRuntimeAdapter;
  private dockerSetupOptions: DockerSetupOptions = {};
  private dockerAutoStartInFlight: Promise<void> | null = null;

  constructor(
    public readonly mode: RuntimeMode,
    toolsDir: string,
    queryService: QueryService,
    getGlobalVars: () => Record<string, string> = () => ({}),
    curseforge?: CurseForgeService,
    fetchImpl: typeof fetch = fetch,
    modrinth?: ModrinthService,
    dataDir?: string,
    dockerSetupOptions?: DockerSetupOptions
  ) {
    this.docker = new DockerRuntimeAdapter(queryService, getGlobalVars, undefined, dataDir);
    this.native = new NativeProcessRuntimeAdapter(
      toolsDir,
      queryService,
      curseforge,
      getGlobalVars,
      fetchImpl,
      modrinth,
      dataDir
    );
    this.mock = new MockRuntimeAdapter();
    if (dockerSetupOptions) {
      this.dockerSetupOptions = dockerSetupOptions;
    }
  }

  setDockerSetupOptions(options: DockerSetupOptions): void {
    this.dockerSetupOptions = options;
  }

  private async checkDockerRunning(): Promise<boolean> {
    if (this.dockerSetupOptions.pingDocker) {
      const ping = await this.dockerSetupOptions.pingDocker();
      return ping.ok;
    }
    return this.docker.isAvailable();
  }

  async getAvailability(): Promise<{ docker: boolean; native: boolean; mock: boolean }> {
    if (this.mode === 'mock') {
      return { docker: false, native: false, mock: true };
    }
    const dockerOk = this.mode === 'native' ? false : await this.checkDockerRunning();
    const nativeOk = this.mode !== 'docker';
    return { docker: dockerOk, native: nativeOk, mock: false };
  }

  async ensureDockerReady(onLog?: (line: string) => void): Promise<void> {
    if (this.mode === 'native') {
      throw new Error('Docker runtime is disabled (RUNTIME_MODE=native).');
    }
    if (await this.checkDockerRunning()) {
      return;
    }

    const setupOpts: DockerSetupOptions = {
      pingDocker: async () => {
        const version = await this.docker.getDockerVersion();
        if (version !== null) return { ok: true, version };
        return { ok: await this.docker.isAvailable(), version: null };
      },
      ...this.dockerSetupOptions,
      runtimeMode: this.mode,
      onLog: onLog ?? this.dockerSetupOptions.onLog,
    };

    const status = await probeDockerReadiness(setupOpts);
    if (status.ready) {
      return;
    }

    if (status.state === 'installed_stopped') {
      if (!this.dockerAutoStartInFlight) {
        this.dockerAutoStartInFlight = (async () => {
          const res = await startDockerDaemon(setupOpts);
          if (!res.ok) {
            throw new Error(res.message);
          }
        })().finally(() => {
          this.dockerAutoStartInFlight = null;
        });
      }
      await this.dockerAutoStartInFlight;
      return;
    }

    if (status.state === 'needs_reboot') {
      throw new Error(
        'WSL2 and Docker Desktop setup need a one-time PC restart before Docker servers can start. Click "Restart Server PC & Resume" on the server page, or switch this instance to Local Native.'
      );
    }

    if (status.state === 'needs_wsl' || status.state === 'needs_install') {
      throw new Error(
        'Docker is not installed or enabled on this PC yet. Click "Install & Set Up Docker" on the Server Fleet / server page (or switch this instance to Local Native).'
      );
    }

    throw new Error(status.summary);
  }

  async resolveAdapter(preferred: RuntimeKind, onLog?: (line: string) => void): Promise<RuntimeAdapter> {
    if (this.mode === 'mock') {
      return this.mock;
    }

    if (preferred === 'docker') {
      await this.ensureDockerReady(onLog);
      return this.docker;
    }

    if (this.mode === 'docker') {
      throw new Error('Native runtime is disabled (RUNTIME_MODE=docker).');
    }
    return this.native;
  }
}
