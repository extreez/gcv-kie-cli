/**
 * Config and API key resolution. CLI-CONTRACT v1 §9.
 *
 * Order: --api-key → project/.env → process.env → ~/.gcv/config.json → MCP argument
 * The key's source is always known and shown by doctor. The value — never.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { auth } from './errors.mjs';

export const SERVICE = 'kie';
export const CONTRACT = '1';

/**
 * Read from package.json rather than typed here. The envelope's `meta.cliVersion`
 * was a separate literal and had said 0.1.0 since the first release — a version
 * a consumer reads and cannot act on is worse than none, and the only way it
 * stays right is to have one copy of it.
 */
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const GCV_HOME = process.env.GCV_HOME || join(homedir(), '.gcv');
export const CONFIG_PATH = join(GCV_HOME, 'config.json');
export const CACHE_DIR = join(GCV_HOME, 'cache', SERVICE);
export const CATALOG_PATH = join(CACHE_DIR, 'catalog.json');
export const LEDGER_PATH = join(GCV_HOME, 'ledger.jsonl');
export const IDEMPOTENCY_PATH = join(GCV_HOME, 'idempotency.json');
export const DEFAULT_OUTPUT_DIR = join(GCV_HOME, 'output');

/** Key passed when the MCP server was started. Priority 4. */
let mcpApiKey = null;
export function setMcpApiKey(key) {
  mcpApiKey = key || null;
}

export function ensureHome() {
  mkdirSync(GCV_HOME, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
}

export function readConfig() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    throw new Error(`Config file is corrupted (${CONFIG_PATH}): ${e.message}`);
  }
}

export function writeConfig(cfg) {
  ensureHome();
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  // Mode 600 — ignored on Windows, mandatory on POSIX.
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* Windows */
  }
}

/** Sets a single value by a dotted path such as "providers.kie.apiKey". */
export function setConfigValue(path, value) {
  const cfg = readConfig();
  const parts = path.split('.');
  let node = cfg;
  for (const part of parts.slice(0, -1)) {
    if (typeof node[part] !== 'object' || node[part] === null) node[part] = {};
    node = node[part];
  }
  node[parts.at(-1)] = value;
  writeConfig(cfg);
  return cfg;
}

export function getConfigValue(path) {
  return path.split('.').reduce((acc, p) => (acc == null ? acc : acc[p]), readConfig());
}

/** Minimal .env parser — dependency-free, understands quotes and `export`. */
function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

/** Looks for .env upwards from cwd — until the drive root or the home dir. */
function findProjectEnv(startDir) {
  let dir = resolve(startDir);
  const stop = resolve(homedir(), '..');
  for (let i = 0; i < 24; i++) {
    for (const name of ['.env', '.env.local']) {
      const p = join(dir, name);
      if (existsSync(p)) {
        try {
          return { path: p, vars: parseEnvFile(readFileSync(p, 'utf8')) };
        } catch {
          /* an unreadable .env must not crash the CLI */
        }
      }
    }
    const parent = resolve(dir, '..');
    if (parent === dir || parent === stop) break;
    dir = parent;
  }
  return null;
}

/**
 * @returns {{key: string|null, source: string}} source formatted as "env:KIE_API_KEY"
 */
export function resolveApiKey(explicitKey, cwd = process.cwd()) {
  if (explicitKey) return { key: explicitKey, source: 'flag:--api-key' };

  const envFile = findProjectEnv(cwd);
  if (envFile) {
    for (const name of ['KIE_API_KEY', 'GCV_KIE_API_KEY']) {
      if (envFile.vars[name]) {
        return { key: envFile.vars[name], source: `dotenv:${envFile.path}#${name}` };
      }
    }
  }

  for (const name of ['KIE_API_KEY', 'GCV_KIE_API_KEY']) {
    if (process.env[name]) return { key: process.env[name], source: `env:${name}` };
  }

  const fromConfig = getConfigValue(`providers.${SERVICE}.apiKey`);
  if (fromConfig) return { key: fromConfig, source: `config:${CONFIG_PATH}` };

  // The MCP server argument comes last on purpose: a key set once through the
  // CLI must work everywhere, and the argument stays the emergency option for
  // environments that have no config of their own.
  if (mcpApiKey) return { key: mcpApiKey, source: 'mcp:--api-key' };

  return { key: null, source: 'none' };
}

export function requireApiKey(explicitKey, cwd) {
  const r = resolveApiKey(explicitKey, cwd);
  if (!r.key) {
    throw auth(
      'kie.ai API key not found. Set it in one of these ways:\n' +
        '  KIE_API_KEY=... in the project .env\n' +
        '  export KIE_API_KEY=...\n' +
        '  gcv-kie config set providers.kie.apiKey <key>\n' +
        'Get a key at https://kie.ai/api-key',
    );
  }
  return r;
}

export function maskKey(key) {
  if (!key) return null;
  if (key.length <= 10) return '***';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** Credit-to-USD rate. null when unset. Never invented. */
export function creditUsdRate() {
  const v = getConfigValue(`providers.${SERVICE}.creditUsd`);
  return typeof v === 'number' && v > 0 ? v : null;
}

export function creditsToUsd(credits) {
  const rate = creditUsdRate();
  if (rate == null || credits == null) return null;
  return Math.round(credits * rate * 1e6) / 1e6;
}

export const BASE_URL = () =>
  process.env.KIE_BASE_URL || getConfigValue(`providers.${SERVICE}.baseUrl`) || 'https://api.kie.ai';

/**
 * Where results go when --out is not passed explicitly.
 *
 * Downloading is ON by default — results live on kie.ai servers for a limited
 * time (their own docs say media files are deleted after 14 days), so silently
 * skipping the download means silently losing the result. Opting out has to be
 * explicit: --no-download for a single call or `download.enabled: false` in the
 * config forever — never by omitting a path.
 *
 * @returns {{dir: string|null, source: string, enabled: boolean}}
 */
export function resolveOutputDir() {
  if (getConfigValue('download.enabled') === false) {
    return { dir: null, source: 'config:download.enabled=false', enabled: false };
  }

  const configured = getConfigValue('download.dir');
  if (configured) {
    return { dir: configured, source: `config:${CONFIG_PATH}#download.dir`, enabled: true };
  }

  // With nothing configured — a path of our own inside ~/.gcv that stays out of
  // the user's way. A flat folder, no per-date subfolder: every file already
  // carries the date in its name and in the spend ledger (`gcv-kie jobs`), so
  // there is no reason to duplicate it in the directory structure too.
  return { dir: DEFAULT_OUTPUT_DIR, source: 'default', enabled: true };
}
