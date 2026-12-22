/**
 * scripts/instabox/http-client.mjs — L0 InstaBox capsule utilities (100% Node core):
 * idempotency keys, lease TTL/ID normalization, Retry-After parsing, JSON HTTP client, CLI args.
 */

import crypto from 'node:crypto';

export const INSTABOX_DEFAULTS = Object.freeze({
  apiBaseUrl: 'https://api.instabox.sh/v1',
  defaultLeaseTtlSeconds: 3600,
  minLeaseTtlSeconds: 60,
  maxLeaseTtlSeconds: 3600,
  maxLeaseIdLength: 64,
  maxCooldownWaitSec: 1320, // 22 minutes
  maxWakeAttempts: 3,
  wakeWaitSeconds: 25,
  transitionPollMax: 30,
  transitionPollIntervalMs: 2000,
  wakeRetryDelayMs: 1500,
  pgReadyMaxAttempts: 10,
  pgReadyRetryDelayMs: 2000,
  pgContainerName: 'pae-postgres',
  pgUser: 'postgres',
  pgDatabase: 'pin_arbitrage',
  defaultAppDir: '/data/app',
  defaultOriginUrl: 'http://127.0.0.1:3000',
  execReadyMaxAttempts: 12,
  execReadyDelayMs: 3000,
  healthCheckMaxAttempts: 12,
  healthCheckDelayMs: 3000,
  originHealthMaxAttempts: 3,
  originHealthRetryDelayMs: 1000,
  originHealthTimeoutMs: 5000
});

const SAFE_SHELL_TOKEN_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_APP_DIR_RE = /^\/[a-zA-Z0-9._/-]{1,200}$/;
const VALID_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const LEASE_ID_HASH_LEN = 12;
const MAX_LEASE_RUN_LEN = 20;
const MAX_LEASE_PID_LEN = 12;
const BOOLEAN_CLI_FLAGS = new Set(['json', 'skip-wakeup', 'skip-pg-probe', 'no-health-pulse']);

export function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveNonNegMs(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolvePosInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * Parses an optional non-negative integer shard index (preserving explicit `0`, returning `null` when unset/invalid).
 */
export function parseOptionalShardIndex(raw) {
  if (raw === undefined || raw === null || raw === true) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const SECRET_KV_RE = new RegExp(
  '\\b((?:password|passwd|pwd|secret|token|shield_pin|shield-pin|session_hmac_secret|api_secret_key_prev|api_secret_key|api_key|api-key|apikey|admin_key|internal_ingest_key|instabox_api_key|ib_api_key|github_token|github_pat|gh_token|cookie_encryption_key_prev|cookie_encryption_key|cookie_enc|cf_access_client_secret|cf_access_client_id|vps_ssh_private_key|ssh_private_key|vps_deploy_hook_url|x-api-key|x-pae-edge-auth|pae_shield_auth|pae_session|postgres_password|database_url)["\']?\\s*[=:]\\s*)(?!["\']?\\[REDACTED(?:_[A-Z0-9_]+)?\\])(?:"[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s,;\'"`&}]+)',
  'gi'
);
const BEARER_SECRET_RE = /(\bBearer\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\s,;'"`<>]+/gi;
const AUTH_SCHEME_SECRET_RE = /(\b(?:proxy-)?authorization["']?\s*[=:]\s*["']?(?:Basic|Digest|Token)\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\s,;'"`<>}]+/gi;

function scrubPemPrivateKeys(text) {
  if (!text.includes('-----BEGIN ')) return text;
  let out = '';
  let pos = 0;
  let nextEnd = text.indexOf('-----END ', 0);
  while (pos < text.length) {
    const start = text.indexOf('-----BEGIN ', pos);
    if (start === -1) { out += text.slice(pos); break; }
    const hdrEnd = text.indexOf('-----', start + 11);
    if (hdrEnd === -1) { out += text.slice(pos); break; }
    const label = hdrEnd - (start + 11) <= 64 ? text.slice(start + 11, hdrEnd) : '';
    if (!label.includes('PRIVATE KEY')) { out += text.slice(pos, start + 11); pos = start + 11; continue; }
    out += `${text.slice(pos, start)}[REDACTED_PRIVATE_KEY]`;
    while (nextEnd !== -1 && nextEnd < hdrEnd + 5) nextEnd = text.indexOf('-----END ', nextEnd + 9);
    const endClose = nextEnd !== -1 ? text.indexOf('-----', nextEnd + 9) : -1;
    const endLabel = endClose !== -1 && endClose - (nextEnd + 9) <= 64 ? text.slice(nextEnd + 9, endClose) : '';
    pos = endLabel.includes('PRIVATE KEY') ? endClose + 5 : hdrEnd + 5;
  }
  return out;
}

/**
 * Scrubs InstaBox/GitHub/Bearer/Basic tokens, URL passwords, PEM private keys, `enc:v1:*` envelopes,
 * Pinterest cookies, sensitive env/header assignments, and caller-known secrets from error/log text.
 */
export function redactCapsuleSecrets(rawText, extraSecrets = []) {
  let out = String(rawText ?? '');
  if (!out) return '';
  if (Array.isArray(extraSecrets)) {
    for (const rawSecret of extraSecrets) {
      const secret = String(rawSecret ?? '').trim();
      if (secret.length < 6) continue;
      out = out.split(secret).join('[REDACTED_SECRET]');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length >= 6) out = out.split(encoded).join('[REDACTED_SECRET]');
    }
  }
  return scrubPemPrivateKeys(out)
    .replace(/\benc:v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+\b/g, '[REDACTED_ENC_V1]')
    .replace(/\bibk_[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/gi, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/gi, '[REDACTED_GH_PAT]')
    .replace(BEARER_SECRET_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_SECRET_RE, '$1[REDACTED]')
    .replace(/((?:postgres(?:ql)?|https?|wss?):\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi, '$1[REDACTED]$3')
    .replace(/(_pinterest_sess=)(?:"[^"]*"|'[^']*'|[^;\s"']+)/gi, '$1[REDACTED_COOKIE]')
    .replace(SECRET_KV_RE, (match, prefix) => {
      const q = match.charAt(prefix.length);
      return q === '"' || q === "'" ? `${prefix}${q}[REDACTED]${q}` : `${prefix}[REDACTED]`;
    });
}

export function clampLeaseTtlSeconds(raw, fallback = INSTABOX_DEFAULTS.defaultLeaseTtlSeconds) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(INSTABOX_DEFAULTS.minLeaseTtlSeconds, Math.min(INSTABOX_DEFAULTS.maxLeaseTtlSeconds, parsed));
}

/**
 * Resolves and validates a required InstaBox machine ID from explicit input or environment.
 * Fails closed whenever unset or whitespace-only (refusing implicit production fallback).
 */
export function requireInstaboxMachineId(rawMachineId, env = null) {
  let candidate = '';
  if (rawMachineId !== undefined && rawMachineId !== null) {
    candidate = String(rawMachineId).trim();
  } else if (env && typeof env === 'object') {
    candidate = String(env.INSTABOX_MACHINE_ID || '').trim() || String(env.IB_MACHINE_ID || '').trim();
  }
  if (!candidate) {
    throw new Error(
      'INSTABOX_MACHINE_ID is required (refusing implicit production fallback); pass --machine-id or set INSTABOX_MACHINE_ID.'
    );
  }
  return candidate;
}

/** Deterministic CI wake idempotency key (60s bucket or post-cooldown anchor epoch second). */
export function buildCiWakeIdempotencyKey(machineId, nowMs = Date.now(), { cooldownUntilMs = null } = {}) {
  const safeId = requireInstaboxMachineId(machineId);
  const cdMs = cooldownUntilMs === null || cooldownUntilMs === undefined || cooldownUntilMs === ''
    ? NaN
    : Number(cooldownUntilMs);
  if (Number.isFinite(cdMs) && cdMs > 0) {
    return `ci-wake-${safeId}-cd-${Math.floor(cdMs / 1000)}`;
  }
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const bucket60s = Math.floor(safeNow / 60_000);
  return `ci-wake-${safeId}-${bucket60s}`;
}

function sanitizeLeaseSegment(raw) {
  return String(raw ?? '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Validates InstaBox's `1..64` ASCII activity-lease ID rule (no edge `-`, no `--`). */
function isValidLeaseId(raw) {
  if (typeof raw !== 'string') return false;
  return raw.length >= 1 && raw.length <= INSTABOX_DEFAULTS.maxLeaseIdLength && VALID_LEASE_ID_RE.test(raw);
}

/** Deterministically normalizes a caller lease ID to `1..64` ASCII (idempotent if already valid). */
export function normalizeLeaseId(rawLeaseId, fallback = 'pae-lease') {
  const maxLen = INSTABOX_DEFAULTS.maxLeaseIdLength;
  const safeFallback = sanitizeLeaseSegment(fallback).slice(0, maxLen).replace(/-+$/g, '') || 'pae-lease';
  const rawTrimmed = String(rawLeaseId ?? '').trim();
  if (!rawTrimmed) return safeFallback;
  if (isValidLeaseId(rawTrimmed)) return rawTrimmed;

  const cleaned = sanitizeLeaseSegment(rawTrimmed);
  const digest = crypto.createHash('sha256').update(rawTrimmed).digest('hex').slice(0, LEASE_ID_HASH_LEN);
  const maxPrefixLen = maxLen - 1 - LEASE_ID_HASH_LEN;
  const prefix = cleaned.slice(0, maxPrefixLen).replace(/-+$/g, '') ||
    safeFallback.slice(0, maxPrefixLen).replace(/-+$/g, '') ||
    'pae';
  return `${prefix}-${digest}`;
}

/** Generates a collision-proof `1..64` character default activity-lease identifier. */
export function generateLeaseId({ label = 'ci-job', githubRunId = '', pid = process.pid } = {}) {
  const maxLen = INSTABOX_DEFAULTS.maxLeaseIdLength;
  const cleanRun = sanitizeLeaseSegment(githubRunId).slice(0, MAX_LEASE_RUN_LEN).replace(/-+$/g, '');
  const rawPid = pid === undefined || pid === null ? process.pid : pid;
  const cleanPid = sanitizeLeaseSegment(rawPid).slice(0, MAX_LEASE_PID_LEN).replace(/-+$/g, '') || '0';
  const nonce = crypto.randomBytes(4).toString('hex');
  const suffix = [cleanRun ? `r${cleanRun}` : '', `p${cleanPid}`, nonce].filter(Boolean).join('-');

  const reservedLabelLen = maxLen - 5 - suffix.length;
  const fallbackLabel = 'ci-job'.slice(0, reservedLabelLen).replace(/-+$/g, '') ||
    'job'.slice(0, reservedLabelLen) ||
    'j';
  const boundedLabel = sanitizeLeaseSegment(label).slice(0, reservedLabelLen).replace(/-+$/g, '') || fallbackLabel;
  return `pae-${boundedLabel}-${suffix}`;
}

export function sanitizeShellToken(raw, fallback) {
  const clean = String(raw ?? fallback).trim();
  return SAFE_SHELL_TOKEN_RE.test(clean) ? clean : fallback;
}

export function sanitizeAppDir(raw, fallback = INSTABOX_DEFAULTS.defaultAppDir) {
  const clean = String(raw ?? fallback).trim().replace(/\/+$/, '') || fallback;
  return SAFE_APP_DIR_RE.test(clean) && !clean.includes('..') ? clean : fallback;
}

export function shaMatches(actual, expected) {
  const a = String(actual || '').trim().toLowerCase();
  const e = String(expected || '').trim().toLowerCase();
  if (!e) return /^[0-9a-f]{7,40}$/.test(a);
  if (!a || !/^[0-9a-f]{7,40}$/.test(a)) return false;
  return a.startsWith(e) || e.startsWith(a);
}

export function buildAuthHeaders(apiKey, extra = {}) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'X-API-Key': apiKey,
    ...extra
  };
}

/** Extracts retry delay (whole positive seconds) from Retry-After, JSON retry fields, or cooldownUntil. */
export function parseRetryAfterSeconds(retryAfterHeader, bodyData = null, nowMs = Date.now()) {
  const candidates = [];

  if (retryAfterHeader !== undefined && retryAfterHeader !== null && String(retryAfterHeader).trim() !== '') {
    const rawHdr = String(retryAfterHeader).trim();
    const numeric = Number(rawHdr);
    if (Number.isFinite(numeric) && numeric > 0) {
      candidates.push(Math.ceil(numeric));
    } else {
      const parsedDate = Date.parse(rawHdr);
      if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
        candidates.push(Math.max(1, Math.ceil((parsedDate - nowMs) / 1000)));
      }
    }
  }

  if (bodyData && typeof bodyData === 'object') {
    const errObj = bodyData.error && typeof bodyData.error === 'object' ? bodyData.error : {};
    const numFields = [
      bodyData.retryAfterSeconds, bodyData.retry_after_seconds, bodyData.retryAfter, bodyData.retry_after,
      errObj.retryAfterSeconds, errObj.retry_after_seconds, errObj.retryAfter, errObj.retry_after
    ];
    for (const val of numFields) {
      if (val === undefined || val === null || val === '') continue;
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) candidates.push(Math.ceil(n));
    }

    const tsFields = [bodyData.cooldownUntil, bodyData.cooldown_until, errObj.cooldownUntil, errObj.cooldown_until];
    for (const ts of tsFields) {
      if (!ts) continue;
      const ms = Date.parse(String(ts));
      if (Number.isFinite(ms) && ms > nowMs) {
        candidates.push(Math.max(1, Math.ceil((ms - nowMs) / 1000)));
      }
    }
  }

  return candidates.length > 0 ? Math.max(...candidates) : null;
}

function formatFetchError(err) {
  const msg = String(err?.message || err || 'fetch_error');
  const cause = err?.cause;
  const details = [cause?.code || err?.code, cause?.syscall, cause?.message]
    .map((v) => String(v || '').trim())
    .filter((v, idx, arr) => v && v !== msg && arr.indexOf(v) === idx);
  return details.length > 0 ? `${msg} [${details.join(' | ')}]` : msg;
}

export async function fetchInstaBoxJson(
  fetchImpl,
  url,
  { method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000 } = {}
) {
  try {
    const init = {
      method,
      headers: { ...headers },
      ...(body !== undefined ? { body } : {})
    };
    if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await fetchImpl(url, init);
    const retryAfterHeader = typeof res?.headers?.get === 'function'
      ? (res.headers.get('retry-after') ?? res.headers.get('Retry-After') ?? null)
      : null;
    const raw = typeof res?.text === 'function' ? await res.text().catch(() => '') : '';
    let data = {};
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') data = parsed;
      } catch (_) {}
    }
    return {
      ok: Boolean(res?.ok),
      status: Number(res?.status || 0),
      data,
      raw,
      retryAfterHeader,
      error: ''
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: {},
      raw: '',
      retryAfterHeader: null,
      error: formatFetchError(err)
    };
  }
}

/**
 * Parses InstaBox CLI arguments (`--flag=val`, `--flag val`, boolean flags) with null-prototype output.
 */
export function parseCliArgs(argv = [], env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const flags = Object.create(null);
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] ?? '');
    if (token === '--') {
      positionals.push(...args.slice(i + 1).map(String));
      break;
    }
    if (!token.startsWith('--') || token.length === 2) {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    const rawKey = (eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx)).trim();
    if (!rawKey || rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue;

    if (eqIdx !== -1) {
      flags[rawKey] = token.slice(eqIdx + 1);
    } else if (BOOLEAN_CLI_FLAGS.has(rawKey)) {
      flags[rawKey] = true;
    } else if (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) {
      flags[rawKey] = String(args[++i]);
    } else {
      flags[rawKey] = true;
    }
  }

  const pick = (flagNames, envNames, fallback = '') => {
    for (const f of flagNames) {
      if (flags[f] !== undefined && flags[f] !== true && String(flags[f]).trim() !== '') {
        return String(flags[f]).trim();
      }
    }
    for (const e of envNames) {
      if (env && env[e] !== undefined && String(env[e]).trim() !== '') {
        return String(env[e]).trim();
      }
    }
    return fallback;
  };

  const toBool = (val) => val === true || String(val || '').trim().toLowerCase() === 'true' || String(val || '').trim() === '1';

  return {
    subcommand: String(positionals[0] || '').trim().toLowerCase(),
    positionals,
    flags,
    json: toBool(flags.json),
    apiKey: pick(['api-key'], ['INSTABOX_API_KEY', 'IB_API_KEY'], ''),
    machineId: pick(['machine-id'], ['INSTABOX_MACHINE_ID', 'IB_MACHINE_ID'], ''),
    apiBaseUrl: pick(['api-base-url'], ['INSTABOX_API_BASE_URL'], INSTABOX_DEFAULTS.apiBaseUrl),
    ttlSeconds: clampLeaseTtlSeconds(pick(['ttl-seconds'], ['INSTABOX_LEASE_TTL_SECONDS'], ''), INSTABOX_DEFAULTS.defaultLeaseTtlSeconds),
    leaseId: pick(['lease-id'], ['INSTABOX_LEASE_ID'], ''),
    label: pick(['label', 'reason'], ['INSTABOX_LEASE_LABEL'], ''),
    maxCooldownWaitSec: resolveNonNegMs(pick(['max-cooldown-wait-sec'], ['INSTABOX_MAX_COOLDOWN_WAIT_SEC'], ''), INSTABOX_DEFAULTS.maxCooldownWaitSec),
    pgContainerName: sanitizeShellToken(pick(['pg-container'], ['INSTABOX_PG_CONTAINER'], INSTABOX_DEFAULTS.pgContainerName), INSTABOX_DEFAULTS.pgContainerName),
    pgUser: sanitizeShellToken(pick(['pg-user'], ['INSTABOX_PG_USER'], INSTABOX_DEFAULTS.pgUser), INSTABOX_DEFAULTS.pgUser),
    pgDatabase: sanitizeShellToken(pick(['pg-db'], ['INSTABOX_PG_DB'], INSTABOX_DEFAULTS.pgDatabase), INSTABOX_DEFAULTS.pgDatabase),
    expectedCommitSha: pick(['commit-sha'], ['EXPECTED_COMMIT_SHA', 'EXPECTED_SHA', 'GITHUB_SHA'], ''),
    appDir: sanitizeAppDir(pick(['app-dir'], ['INSTABOX_APP_DIR'], INSTABOX_DEFAULTS.defaultAppDir)),
    originUrl: pick(['origin-url'], ['APP_BASE_URL'], INSTABOX_DEFAULTS.defaultOriginUrl),
    appPublicUrl: pick(['app-public-url'], ['APP_PUBLIC_URL'], ''),
    apiSecretKey: pick(['api-secret-key'], ['API_SECRET_KEY'], ''),
    cookieEncryptionKey: pick(['cookie-encryption-key'], ['COOKIE_ENCRYPTION_KEY'], ''),
    cookieEncryptionKeyPrev: pick(['cookie-encryption-key-prev'], ['COOKIE_ENCRYPTION_KEY_PREV'], ''),
    skipPgProbe: toBool(flags['skip-pg-probe']),
    noHealthPulse: toBool(flags['no-health-pulse']),
    githubRunId: pick(['github-run-id'], ['GITHUB_RUN_ID'], ''),
    shardIndex: parseOptionalShardIndex(pick(['shard-index', 'worker-index'], ['SHARD_INDEX', 'WORKER_INDEX'], ''))
  };
}
