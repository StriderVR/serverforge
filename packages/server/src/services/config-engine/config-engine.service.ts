import fs from 'node:fs';
import path from 'node:path';
import {
  SECRET_MASK_SENTINEL,
  type ConfigFileField,
  type ConfigFileFieldValue,
  type ConfigFileFormat,
  type ConfigFileSpec,
  type SchemaConfigLockedField,
  type SchemaConfigReadResponse,
  type SchemaConfigSecretState,
  type SchemaConfigUpdateInput,
  type ServerInstance,
} from '@serverforge/shared';
import type { CatalogService } from '../../catalog/catalog-service.js';
import {
  FileSecurityError,
  MAX_EDITABLE_FILE_BYTES,
  resolveSandboxedPath,
} from '../file-service.js';
import type { ConfigFormatAdapter, ParsedConfigValues } from './adapters/format-adapter.js';
import { IniConfigAdapter } from './adapters/ini.adapter.js';
import { JsonConfigAdapter } from './adapters/json.adapter.js';
import { PropertiesConfigAdapter } from './adapters/properties.adapter.js';
import { TomlConfigAdapter } from './adapters/toml.adapter.js';
import { UnrealIniConfigAdapter } from './adapters/unreal-ini.adapter.js';
import { YamlConfigAdapter } from './adapters/yaml.adapter.js';

export class ConfigNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigNotFoundError';
  }
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

const ADAPTERS: Record<ConfigFileFormat, ConfigFormatAdapter> = {
  json: new JsonConfigAdapter(),
  ini: new IniConfigAdapter(),
  'unreal-ini': new UnrealIniConfigAdapter(),
  properties: new PropertiesConfigAdapter(),
  toml: new TomlConfigAdapter(),
  yaml: new YamlConfigAdapter(),
};

export function getConfigFormatAdapter(format: ConfigFileFormat): ConfigFormatAdapter {
  return ADAPTERS[format];
}

/**
 * Resolves a declarative `bindSystem` expression (e.g. `ports.game`, `ports.query`,
 * `config.SERVER_NAME`, `instance.name`) against the authoritative `ServerInstance`.
 */
export function resolveSystemBinding(
  bindSystem: string,
  instance: Pick<ServerInstance, 'id' | 'name' | 'ports' | 'config'>
): ConfigFileFieldValue | undefined {
  const trimmed = bindSystem.trim();
  if (trimmed.startsWith('ports.')) {
    const portKey = trimmed.slice('ports.'.length);
    const port = instance.ports[portKey];
    return typeof port === 'number' && Number.isFinite(port) ? port : undefined;
  }
  if (trimmed.startsWith('config.')) {
    const cfgKey = trimmed.slice('config.'.length);
    const val = instance.config[cfgKey];
    return val !== undefined ? val : undefined;
  }
  if (trimmed === 'instance.name') return instance.name;
  if (trimmed === 'instance.id') return instance.id;
  return undefined;
}

function validateFieldUpdate(field: ConfigFileField, value: ConfigFileFieldValue | null): void {
  if (value === null) return;

  switch (field.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ConfigValidationError(`Field "${field.label}" must be a valid number.`);
      }
      if (field.min !== undefined && value < field.min) {
        throw new ConfigValidationError(`Field "${field.label}" must be at least ${field.min}.`);
      }
      if (field.max !== undefined && value > field.max) {
        throw new ConfigValidationError(`Field "${field.label}" must be at most ${field.max}.`);
      }
      break;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        throw new ConfigValidationError(`Field "${field.label}" must be a boolean.`);
      }
      break;
    }
    case 'select': {
      if (field.options && field.options.length > 0) {
        const matched = field.options.some((opt) => opt.value === value);
        if (!matched) {
          throw new ConfigValidationError(`Field "${field.label}" has an invalid option value.`);
        }
      }
      break;
    }
    case 'string':
    case 'secret': {
      if (typeof value !== 'string') {
        throw new ConfigValidationError(`Field "${field.label}" must be a string.`);
      }
      break;
    }
  }
}

export class ConfigEngineService {
  constructor(private readonly catalog: CatalogService) {}

  resolveConfigFileSpec(gameId: string, fileId: string): ConfigFileSpec {
    const template = this.catalog.getTemplate(gameId);
    if (!template) {
      throw new ConfigNotFoundError(`Unknown game template: ${gameId}`);
    }
    const spec = (template.configFiles ?? []).find((f) => f.id === fileId);
    if (!spec) {
      throw new ConfigNotFoundError(`Config file "${fileId}" is not defined for game "${gameId}".`);
    }
    return spec;
  }

  readConfig(
    serverDir: string,
    instance: ServerInstance,
    fileId: string,
    options?: { revealSecrets?: boolean }
  ): SchemaConfigReadResponse {
    const spec = this.resolveConfigFileSpec(instance.gameId, fileId);
    return this.readConfigBySpec(serverDir, instance, spec, options);
  }

  readConfigBySpec(
    serverDir: string,
    instance: ServerInstance,
    spec: ConfigFileSpec,
    options?: { revealSecrets?: boolean }
  ): SchemaConfigReadResponse {
    const { absPath, relPosix } = resolveSandboxedPath(serverDir, spec.path);
    if (!relPosix) {
      throw new FileSecurityError('Config file path cannot point to the server root directory.');
    }

    const exists = fs.existsSync(absPath);
    let rawContent = '';
    if (exists) {
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        throw new ConfigValidationError(`Config path "${relPosix}" is not a regular file.`);
      }
      if (stat.size > MAX_EDITABLE_FILE_BYTES) {
        throw new ConfigValidationError(
          `Config file "${relPosix}" exceeds the ${Math.round(MAX_EDITABLE_FILE_BYTES / (1024 * 1024))} MB limit.`
        );
      }
      rawContent = fs.readFileSync(absPath, 'utf8');
    }

    const adapter = getConfigFormatAdapter(spec.format);
    let parsedValues: ParsedConfigValues;
    try {
      parsedValues = adapter.parse(rawContent, spec.fields);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse config file';
      throw new ConfigValidationError(`Failed to parse "${relPosix}" (${spec.format}): ${msg}`);
    }

    const revealSecrets = Boolean(options?.revealSecrets);
    const values: ParsedConfigValues = { ...parsedValues };
    const secretState: Record<string, SchemaConfigSecretState> = {};
    const lockedFields: Record<string, SchemaConfigLockedField> = {};
    const secretMaskPatches: ParsedConfigValues = {};

    for (const field of spec.fields) {
      if (field.bindSystem) {
        const systemValue = resolveSystemBinding(field.bindSystem, instance);
        lockedFields[field.key] = {
          reason: 'bindSystem',
          bindSystem: field.bindSystem,
          ...(systemValue !== undefined ? { systemValue } : {}),
        };
        if (systemValue !== undefined && (!exists || values[field.key] === null)) {
          values[field.key] = systemValue;
        }
      } else if (field.readOnly) {
        lockedFields[field.key] = { reason: 'readOnly' };
      }

      if (field.type === 'secret') {
        const rawSecret = parsedValues[field.key];
        const hasValue = typeof rawSecret === 'string' && rawSecret.length > 0;
        secretState[field.key] = { hasValue, revealed: revealSecrets };
        if (!revealSecrets) {
          values[field.key] = hasValue ? SECRET_MASK_SENTINEL : '';
          if (hasValue && exists) {
            secretMaskPatches[field.key] = SECRET_MASK_SENTINEL;
          }
        }
      }
    }

    // Never leak plaintext secrets in rawContent unless explicitly revealed
    let safeRawContent = rawContent;
    if (!revealSecrets && Object.keys(secretMaskPatches).length > 0) {
      try {
        safeRawContent = adapter.patch(rawContent, secretMaskPatches, spec.fields);
      } catch {
        safeRawContent = '';
      }
    }

    return {
      fileId: spec.id,
      label: spec.label,
      path: relPosix,
      format: spec.format,
      exists,
      restartRequired: spec.restartRequired,
      isRunning: instance.status === 'running',
      fields: spec.fields,
      values,
      secretState,
      lockedFields,
      rawContent: safeRawContent,
    };
  }

  writeConfig(
    serverDir: string,
    instance: ServerInstance,
    fileId: string,
    input: SchemaConfigUpdateInput
  ): SchemaConfigReadResponse {
    const spec = this.resolveConfigFileSpec(instance.gameId, fileId);
    return this.writeConfigBySpec(serverDir, instance, spec, input);
  }

  writeConfigBySpec(
    serverDir: string,
    instance: ServerInstance,
    spec: ConfigFileSpec,
    input: SchemaConfigUpdateInput
  ): SchemaConfigReadResponse {
    const { absPath, relPosix } = resolveSandboxedPath(serverDir, spec.path);
    if (!relPosix) {
      throw new FileSecurityError('Config file path cannot point to the server root directory.');
    }

    const exists = fs.existsSync(absPath);
    if (!exists && input.createIfMissing === false && input.rawContent === undefined) {
      throw new ConfigValidationError(`Config file "${relPosix}" does not exist yet.`);
    }

    const adapter = getConfigFormatAdapter(spec.format);
    const fieldMap = new Map(spec.fields.map((f) => [f.key, f]));

    // Collect authoritative system-bound values to enforce on every write
    const systemBoundPatches: ParsedConfigValues = {};
    for (const field of spec.fields) {
      if (field.bindSystem) {
        const sysVal = resolveSystemBinding(field.bindSystem, instance);
        if (sysVal !== undefined) {
          systemBoundPatches[field.key] = sysVal;
        }
      }
    }

    let nextContent: string;

    if (typeof input.rawContent === 'string') {
      if (Buffer.byteLength(input.rawContent, 'utf8') > MAX_EDITABLE_FILE_BYTES) {
        throw new ConfigValidationError('Config file content exceeds the 1 MB limit.');
      }
      // Validate syntax with the adapter before writing
      try {
        adapter.parse(input.rawContent, spec.fields);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid config syntax';
        throw new ConfigValidationError(`Invalid ${spec.format} content: ${msg}`);
      }
      // Re-enforce system-bound keys so raw edits cannot hijack allocated ports
      nextContent =
        Object.keys(systemBoundPatches).length > 0
          ? adapter.patch(input.rawContent, systemBoundPatches, spec.fields)
          : input.rawContent;
    } else {
      const submittedValues = input.values ?? {};
      const sanitizedUpdates: ParsedConfigValues = {};

      for (const [key, value] of Object.entries(submittedValues)) {
        const field = fieldMap.get(key);
        if (!field) {
          throw new ConfigValidationError(`Unknown config field "${key}" for "${spec.label}".`);
        }
        if (field.bindSystem) {
          throw new ConfigValidationError(
            `Field "${field.label}" is managed by ServerForge (${field.bindSystem}) and cannot be edited manually.`
          );
        }
        if (field.readOnly) {
          throw new ConfigValidationError(`Field "${field.label}" is read-only and cannot be modified.`);
        }
        if (field.type === 'secret' && value === SECRET_MASK_SENTINEL) {
          // Sentinel means unchanged secret — preserve existing value on disk
          continue;
        }
        validateFieldUpdate(field, value);
        sanitizedUpdates[key] = value;
      }

      const baseContent = exists ? fs.readFileSync(absPath, 'utf8') : '';
      const mergedPatches: ParsedConfigValues = {
        ...sanitizedUpdates,
        ...systemBoundPatches,
      };

      try {
        nextContent = adapter.patch(baseContent, mergedPatches, spec.fields);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to patch config file';
        throw new ConfigValidationError(`Failed to update "${relPosix}": ${msg}`);
      }
    }

    if (Buffer.byteLength(nextContent, 'utf8') > MAX_EDITABLE_FILE_BYTES) {
      throw new ConfigValidationError('Patched config file exceeds the 1 MB limit.');
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, nextContent, 'utf8');

    return this.readConfigBySpec(serverDir, instance, spec, { revealSecrets: false });
  }
}
