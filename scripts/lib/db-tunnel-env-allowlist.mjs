/**
 * scripts/lib/db-tunnel-env-allowlist.mjs
 *
 * Bare-Node allowlisted subprocess environment builders, capsule CLI path resolver,
 * and secret-free `0o600` deferred lease handoff I/O for `setup-db-bridge`
 * (0 third-party deps, 0 AST imports into `scripts/instabox/`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LEASE_RENEW_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_LEASE_TTL_SECONDS = 3_600;
export const DEFAULT_LEASE_RENEW_TIMEOUT_MS = 15_000;
export const DEFAULT_LEASE_RENEW_MAX_RETRIES = 2;
export const DEFAULT_LEASE_RENEW_RETRY_DELAY_MS = 5_000;
export const DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS = 60_000;

const MIN_LEASE_RENEW_INTERVAL_MS = 10;
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;
const MIN_LEASE_TTL_SECONDS = 60;
const MAX_LEASE_TTL_SECONDS = 3_600;

const BASE_CHILD_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'USER', 'USERNAME',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'
]);
const WS_DAEMON_ENV_KEYS = Object.freeze([
  'PAE_WS_HEARTBEAT_INTERVAL_MS', 'PAE_WS_HEARTBEAT_TIMEOUT_MS', 'PAE_WS_MAX_RETRIES', 'PAE_WS_RETRY_DELAY_MS'
]);
const WS_DAEMON_LEASE_RENEW_KEYS = Object.freeze([
  'INSTABOX_API_BASE_URL', 'INSTABOX_LEASE_TTL_SECONDS',
  'PAE_LEASE_RENEW_INTERVAL_MS', 'PAE_LEASE_RENEW_RETRY_DELAY_MS',
  'PAE_LEASE_RENEW_MAX_RETRY_DELAY_MS', 'PAE_LEASE_RENEW_MAX_RETRIES', 'PAE_LEASE_RENEW_TIMEOUT_MS'
]);
const CAPSULE_COMMON_ENV_KEYS = Object.freeze([
  'INSTABOX_API_BASE_URL', 'INSTABOX_LEASE_TTL_SECONDS', 'INSTABOX_LEASE_ID', 'INSTABOX_LEASE_LABEL',
  'INSTABOX_MAX_COOLDOWN_WAIT_SEC', 'INSTABOX_PG_CONTAINER', 'INSTABOX_PG_USER', 'INSTABOX_PG_DB', 'INSTABOX_APP_DIR',
  'GITHUB_ACTIONS', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_JOB', 'GITHUB_WORKFLOW', 'GITHUB_SHA', 'GITHUB_REF',
  'SHARD_INDEX', 'WORKER_INDEX'
]);
const CAPSULE_WAKE_ENV_KEYS = Object.freeze(['APP_PUBLIC_URL', 'API_SECRET_KEY']);
const CAPSULE_TEST_HARNESS_KEYS = Object.freeze([
  'TEST_CAPSULE_MARKER', 'TEST_CAPSULE_VERBOSE', 'TEST_CAPSULE_FAIL', 'TEST_CAPSULE_LOG',
  'TEST_BRIDGE_OPEN_FILE', 'PAE_TUNNEL_PID_FILE'
]);

export function resolveClampedInt(raw, fallback, { min = 0, max = MAX_TIMER_INTERVAL_MS } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export function clampLeaseTtlSec(raw, fallback = DEFAULT_LEASE_TTL_SECONDS) {
  return resolveClampedInt(raw, fallback, { min: MIN_LEASE_TTL_SECONDS, max: MAX_LEASE_TTL_SECONDS });
}

/** Computes default optional capsule CLI path (`scripts/instabox/cli.mjs`) with 0 AST imports. */
export function resolveCapsuleCliPath(baseModuleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(baseModuleUrl)), '..', 'instabox', 'cli.mjs');
}

/** Builds a strictly allowlisted child environment object (case-insensitive Windows-safe matching). */
export function buildAllowlistedEnv(src, extraKeys = [], overrides = {}) {
  const out = {};
  if (src && typeof src === 'object') {
    const allowedUpper = new Set([...BASE_CHILD_ENV_KEYS, ...extraKeys].map((k) => k.toUpperCase()));
    for (const k of Object.keys(src)) {
      if (src[k] !== undefined && allowedUpper.has(k.toUpperCase())) out[k] = src[k];
    }
  }
  return Object.assign(out, overrides);
}

/** Builds a minimal explicit env allowlist for spawned InstaBox capsule CLI subcommands. */
export function buildCapsuleChildEnv(src, { subcommand = '', apiKey, machineId, apiBaseUrl = '', includeTestHarness = false } = {}) {
  const needsWake = subcommand === 'wake-and-lease' || subcommand === 'recover';
  const extra = [...CAPSULE_COMMON_ENV_KEYS, ...(needsWake ? CAPSULE_WAKE_ENV_KEYS : []), ...(includeTestHarness ? CAPSULE_TEST_HARNESS_KEYS : [])];
  const overrides = { INSTABOX_API_KEY: apiKey, INSTABOX_MACHINE_ID: machineId, ...(apiBaseUrl ? { INSTABOX_API_BASE_URL: apiBaseUrl } : {}) };
  return buildAllowlistedEnv(src, extra, overrides);
}

/**
 * Builds the strictly allowlisted child env for the detached Tier-2 WS tunnel daemon.
 * Includes minimal InstaBox lease-renewal keys ONLY when lease renewal is explicitly active.
 */
export function buildWsDaemonEnv(src, { host, port, appPublicUrl, apiSecretKey, capsuleCliPath = undefined } = {}) {
  const envObj = src && typeof src === 'object' ? src : {};
  const renewEnabled = String(envObj.PAE_LEASE_RENEW_ENABLED || '').trim() === '1';
  const renewApiKey = String(envObj.INSTABOX_API_KEY || '').trim();
  const renewMachineId = String(envObj.INSTABOX_MACHINE_ID || '').trim();
  const renewLeaseId = String(envObj.INSTABOX_LEASE_ID || '').trim();
  const renewLeaseFile = String(envObj.PAE_LEASE_RENEW_FILE || '').trim();
  const leaseRenewActive = Boolean(renewEnabled && renewApiKey && renewMachineId && (renewLeaseId || renewLeaseFile));

  const explicitCliOverride = capsuleCliPath
    ? path.resolve(String(capsuleCliPath))
    : (String(envObj.PAE_CAPSULE_CLI_PATH || '').trim() ? path.resolve(String(envObj.PAE_CAPSULE_CLI_PATH).trim()) : '');

  const extraKeys = [...WS_DAEMON_ENV_KEYS];
  const overrides = {
    PAE_WS_TUNNEL_DAEMON: '1',
    PAE_TUNNEL_LISTEN_HOST: host,
    PAE_TUNNEL_LISTEN_PORT: String(port),
    APP_PUBLIC_URL: appPublicUrl,
    API_SECRET_KEY: apiSecretKey
  };

  if (leaseRenewActive) {
    extraKeys.push(...WS_DAEMON_LEASE_RENEW_KEYS);
    if (explicitCliOverride) extraKeys.push(...CAPSULE_TEST_HARNESS_KEYS);
    overrides.PAE_LEASE_RENEW_ENABLED = '1';
    overrides.INSTABOX_API_KEY = renewApiKey;
    overrides.INSTABOX_MACHINE_ID = renewMachineId;
    if (renewLeaseId) overrides.INSTABOX_LEASE_ID = renewLeaseId;
    if (renewLeaseFile) overrides.PAE_LEASE_RENEW_FILE = renewLeaseFile;
    if (explicitCliOverride) overrides.PAE_CAPSULE_CLI_PATH = explicitCliOverride;
  }

  return buildAllowlistedEnv(envObj, extraKeys, overrides);
}

/** Atomically writes a secret-free owner-only (`0o600`) deferred lease activation handoff file. */
export function writeLeaseHandoffFile(filePath, payload = {}) {
  const target = String(filePath || '').trim();
  if (!target) return false;
  const active = payload?.active === true;
  const leaseId = active ? String(payload?.leaseId || '').trim() : '';
  const machineId = active ? String(payload?.machineId || '').trim() : '';
  const ttlSeconds = active && payload?.ttlSeconds !== undefined && payload?.ttlSeconds !== null
    ? clampLeaseTtlSec(payload.ttlSeconds)
    : undefined;
  const body = active && leaseId
    ? { active: true, leaseId, ...(machineId ? { machineId } : {}), ...(ttlSeconds ? { ttlSeconds } : {}) }
    : { active: false };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(body)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') { try { fs.chmodSync(tmpPath, 0o600); } catch (_) {} }
    fs.renameSync(tmpPath, target);
    if (process.platform !== 'win32') { try { fs.chmodSync(target, 0o600); } catch (_) {} }
    return true;
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    throw err;
  }
}

export function readLeaseHandoffFile(filePath) {
  const target = String(filePath || '').trim();
  if (!target) return { status: 'missing' };
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT' ? { status: 'missing' } : { status: 'error', error: err?.message || 'read_failed' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { status: 'error', error: 'invalid_json' };
    if (parsed.active === false) return { status: 'inactive' };
    const leaseId = typeof parsed.leaseId === 'string' ? parsed.leaseId.trim() : '';
    if (parsed.active === true && leaseId) {
      return {
        status: 'active',
        leaseId,
        machineId: typeof parsed.machineId === 'string' ? parsed.machineId.trim() : '',
        ttlSeconds: parsed.ttlSeconds !== undefined && parsed.ttlSeconds !== null ? clampLeaseTtlSec(parsed.ttlSeconds) : null
      };
    }
    return { status: 'inactive' };
  } catch (_) {
    return { status: 'error', error: 'corrupt_handoff' };
  }
}

/** Extracts validated daemon lease-renewal config from daemon env, returning `null` when inactive. */
export function extractDaemonLeaseRenewalConfig(env = process.env) {
  const src = env && typeof env === 'object' ? env : {};
  if (String(src.PAE_LEASE_RENEW_ENABLED || '').trim() !== '1') return null;
  const apiKey = String(src.INSTABOX_API_KEY || '').trim();
  const machineId = String(src.INSTABOX_MACHINE_ID || '').trim();
  const leaseId = String(src.INSTABOX_LEASE_ID || '').trim();
  const leaseStateFile = String(src.PAE_LEASE_RENEW_FILE || '').trim();
  if (!apiKey || !machineId || (!leaseId && !leaseStateFile)) return null;

  const explicitCli = String(src.PAE_CAPSULE_CLI_PATH || '').trim();
  return {
    apiKey,
    machineId,
    leaseId,
    leaseStateFile,
    apiBaseUrl: String(src.INSTABOX_API_BASE_URL || '').trim(),
    ttlSeconds: clampLeaseTtlSec(src.INSTABOX_LEASE_TTL_SECONDS, DEFAULT_LEASE_TTL_SECONDS),
    intervalMs: resolveClampedInt(src.PAE_LEASE_RENEW_INTERVAL_MS, DEFAULT_LEASE_RENEW_INTERVAL_MS, { min: MIN_LEASE_RENEW_INTERVAL_MS }),
    maxRetries: resolveClampedInt(src.PAE_LEASE_RENEW_MAX_RETRIES, DEFAULT_LEASE_RENEW_MAX_RETRIES, { min: 0, max: 5 }),
    retryBaseDelayMs: resolveClampedInt(src.PAE_LEASE_RENEW_RETRY_DELAY_MS, DEFAULT_LEASE_RENEW_RETRY_DELAY_MS, { min: 0, max: DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS }),
    maxRetryDelayMs: resolveClampedInt(src.PAE_LEASE_RENEW_MAX_RETRY_DELAY_MS, DEFAULT_LEASE_RENEW_MAX_RETRY_DELAY_MS, { min: 0, max: 300_000 }),
    timeoutMs: resolveClampedInt(src.PAE_LEASE_RENEW_TIMEOUT_MS, DEFAULT_LEASE_RENEW_TIMEOUT_MS, { min: 100, max: 120_000 }),
    capsuleCliPath: explicitCli ? path.resolve(explicitCli) : undefined,
    includeTestHarness: Boolean(explicitCli)
  };
}
