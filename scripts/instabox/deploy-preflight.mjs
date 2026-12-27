/**
 * scripts/instabox/deploy-preflight.mjs
 *
 * Pre-flight `.env` validation, Cloudflare loopback proxy-trust evaluation,
 * remote deploy script builder, and PG16 read-only payload evaluator (100% Node core).
 * Extracted from `scripts/instabox/deploy-and-verify.mjs` so both stay strictly `<= 418 NL`.
 */

import { INSTABOX_DEFAULTS, sanitizeAppDir } from './http-client.mjs';

function readHeaderCaseInsensitive(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return val === null || val === undefined ? '' : String(val).trim();
  }
  const lower = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return v === null || v === undefined ? '' : String(v).trim();
  }
  return '';
}

/**
 * Evaluates whether loopback/origin receives `CF-Ray` traffic while `TRUST_CLOUDFLARE_HEADER`
 * is unset (`!== '1'`). Fails loudly when `CF-Ray` is observed without explicit `TRUST_CLOUDFLARE_HEADER=1`.
 */
export function evaluateLoopbackCfProxyTrust({
  cfRayReceived = false,
  cfRayHeader = '',
  trustCloudflareHeader = ''
} = {}) {
  const cleanCfRay = String(cfRayHeader || '').trim();
  const hasCfRay = Boolean(cfRayReceived) || cleanCfRay.length > 0;
  const trustVal = String(trustCloudflareHeader ?? '').trim();
  const trustEnabled = trustVal === '1';

  if (hasCfRay && !trustEnabled) {
    return {
      pass: false,
      cfRayReceived: true,
      trustCloudflareHeader: trustVal,
      reason: 'LOOPBACK_CF_RAY_WITHOUT_TRUST_CLOUDFLARE_HEADER',
      detail: `Loopback received CF-Ray${cleanCfRay ? ` (${cleanCfRay})` : ''} while TRUST_CLOUDFLARE_HEADER=${trustVal ? JSON.stringify(trustVal) : 'unset'} (expected "1")`
    };
  }
  return {
    pass: true,
    cfRayReceived: hasCfRay,
    trustCloudflareHeader: trustVal,
    reason: hasCfRay ? 'OK' : 'NO_CF_RAY_ON_LOOPBACK',
    detail: hasCfRay
      ? `CF-Ray observed with TRUST_CLOUDFLARE_HEADER=1 enabled`
      : `No CF-Ray observed on loopback (TRUST_CLOUDFLARE_HEADER=${trustVal || 'unset'})`
  };
}

export function evaluateRemotePgReadOnlyPayload(rawPgRo) {
  const trimmed = String(rawPgRo || '').trim();
  if (!trimmed) return { pass: false, reason: 'MISSING_PG_RO_OUTPUT', parsed: null };
  try {
    const parsed = JSON.parse(trimmed);
    const unencryptedCookies = Number(parsed?.unencrypted_cookies ?? -1);
    const anchorsDropped = parsed?.anchors_dropped === true;
    const ruleProfilesDropped = parsed?.rule_profiles_dropped !== false;
    const camDropped = parsed?.cam_dropped !== false;
    const pass = unencryptedCookies === 0 && anchorsDropped && ruleProfilesDropped && camDropped;
    return {
      pass,
      reason: pass
        ? 'OK'
        : `unencrypted_cookies=${unencryptedCookies}, anchors_dropped=${String(parsed?.anchors_dropped)}, rule_profiles_dropped=${String(parsed?.rule_profiles_dropped)}, cam_dropped=${String(parsed?.cam_dropped)}`,
      parsed
    };
  } catch (_) {
    return { pass: false, reason: 'INVALID_PG_RO_JSON', parsed: null };
  }
}

/**
 * Performs the non-fatal Layer-1 Edge Wake-Shield health pulse while capturing any `cf-ray` header.
 */
export async function probeHealthPulseWithCfRay(fetchImpl, url, { headers = {}, timeoutMs = 8000 } = {}) {
  let res = null;
  try {
    const init = { method: 'GET', headers: { ...headers } };
    if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    res = await fetchImpl(url, init);
    const cfRay = readHeaderCaseInsensitive(res?.headers, 'cf-ray');
    try {
      if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
        await res.body.cancel();
      }
    } catch (_) {}
    return { ok: Boolean(res?.ok), status: Number(res?.status || 0), cfRay };
  } catch (_) {
    try {
      if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
        await res.body.cancel();
      }
    } catch (_) {}
    return { ok: false, status: 0, cfRay: '' };
  }
}

/**
 * Builds the Node pre-flight validator source verifying `.env` is a non-symlink regular file,
 * contains a valid 32-byte `COOKIE_ENCRYPTION_KEY` (with atomic `0600` seeding/rotation),
 * and sets `TRUST_CLOUDFLARE_HEADER=1` whenever `CF-Ray` traffic is observed on loopback/origin.
 */
function buildPreFlightCookieEnvNodeScript(appDir = INSTABOX_DEFAULTS.defaultAppDir) {
  const safeDir = sanitizeAppDir(appDir);
  return [
    'const fs = require("node:fs");',
    `const envPath = ${JSON.stringify(`${safeDir}/.env`)};`,
    'const stripQuotes = (s) => {',
    '  let v = String(s || "").trim();',
    '  if ((v.startsWith("\\"") && v.endsWith("\\"")) || (v.startsWith("\\x27") && v.endsWith("\\x27"))) v = v.slice(1, -1).trim();',
    '  return v;',
    '};',
    'const decode32ByteKey = (rawKey) => {',
    '  const trimmed = stripQuotes(rawKey);',
    '  if (!trimmed) return null;',
    '  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");',
    '  if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(trimmed)) {',
    '    const norm = trimmed.replace(/-/g, "+").replace(/_/g, "/");',
    '    const decoded = Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64");',
    '    if (decoded.length === 32) return decoded;',
    '  }',
    '  return null;',
    '};',
    'const parseEnvMap = (rawText) => {',
    '  const out = {};',
    '  for (const line of rawText.split("\\n")) {',
    '    const trimmed = line.trim();',
    '    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;',
    '    const idx = trimmed.indexOf("=");',
    '    const k = trimmed.slice(0, idx).trim();',
    '    let v = trimmed.slice(idx + 1).trim();',
    '    if ((v.startsWith("\\"") && v.endsWith("\\"")) || (v.startsWith("\\x27") && v.endsWith("\\x27"))) v = v.slice(1, -1);',
    '    if (k && out[k] === undefined) out[k] = v;',
    '  }',
    '  return out;',
    '};',
    'const writeEnvAtomic = (rawText, updates) => {',
    '  const lines = rawText.replace(/\\r\\n/g, "\\n").split("\\n");',
    '  const seen = new Set();',
    '  const nextLines = [];',
    '  for (const line of lines) {',
    '    const trimmed = line.trim();',
    '    if (trimmed && !trimmed.startsWith("#") && trimmed.includes("=")) {',
    '      const k = trimmed.slice(0, trimmed.indexOf("=")).trim();',
    '      if (Object.prototype.hasOwnProperty.call(updates, k)) {',
    '        if (!seen.has(k)) { seen.add(k); nextLines.push(k + "=" + updates[k]); }',
    '        continue;',
    '      }',
    '    }',
    '    nextLines.push(line);',
    '  }',
    '  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") nextLines.pop();',
    '  for (const [k, v] of Object.entries(updates)) { if (!seen.has(k)) nextLines.push(k + "=" + v); }',
    '  const tmpPath = envPath + ".tmp." + process.pid;',
    '  fs.writeFileSync(tmpPath, nextLines.join("\\n") + "\\n", { mode: 0o600 });',
    '  fs.chmodSync(tmpPath, 0o600);',
    '  fs.renameSync(tmpPath, envPath);',
    '};',
    'if (!fs.existsSync(envPath) || fs.lstatSync(envPath).isSymbolicLink()) {',
    '  console.error("FATAL: .env is missing or a symlink - refusing to proceed.");',
    '  process.exit(1);',
    '}',
    'const raw = fs.readFileSync(envPath, "utf8");',
    'const fileEnv = parseEnvMap(raw);',
    'const cfRayObserved = stripQuotes(process.env.CF_RAY_OBSERVED || process.env.CF_RAY || "");',
    'const fileTrustCf = stripQuotes(fileEnv.TRUST_CLOUDFLARE_HEADER || "");',
    'if (cfRayObserved && cfRayObserved !== "0" && fileTrustCf !== "1") {',
    '  console.error("FATAL: Loopback/origin receives CF-Ray while TRUST_CLOUDFLARE_HEADER is not set to 1 in .env.");',
    '  process.exit(1);',
    '}',
    'const rawFileKey = stripQuotes(fileEnv.COOKIE_ENCRYPTION_KEY || "");',
    'const rawFilePrev = stripQuotes(fileEnv.COOKIE_ENCRYPTION_KEY_PREV || "");',
    'const rawEnvKey = stripQuotes(process.env.COOKIE_ENCRYPTION_KEY || "");',
    'const rawEnvPrev = stripQuotes(process.env.COOKIE_ENCRYPTION_KEY_PREV || "");',
    'if (rawFilePrev && !decode32ByteKey(rawFilePrev)) { console.error("FATAL: COOKIE_ENCRYPTION_KEY_PREV in .env is invalid."); process.exit(1); }',
    'const envPrevBuf = rawEnvPrev ? decode32ByteKey(rawEnvPrev) : null;',
    'if (rawEnvPrev && !envPrevBuf) { console.error("FATAL: COOKIE_ENCRYPTION_KEY_PREV from CI secret is invalid."); process.exit(1); }',
    'if (!rawFileKey) {',
    '  const envKeyBuf = decode32ByteKey(rawEnvKey);',
    '  if (!envKeyBuf) { console.error("FATAL: COOKIE_ENCRYPTION_KEY missing or invalid in both .env and CI."); process.exit(1); }',
    '  const updates = { COOKIE_ENCRYPTION_KEY: rawEnvKey };',
    '  if (rawEnvPrev) updates.COOKIE_ENCRYPTION_KEY_PREV = rawEnvPrev;',
    '  writeEnvAtomic(raw, updates);',
    '  console.log("Pre-flight seeded valid 32-byte COOKIE_ENCRYPTION_KEY into .env (0600).");',
    '} else {',
    '  const fileKeyBuf = decode32ByteKey(rawFileKey);',
    '  if (!fileKeyBuf) { console.error("FATAL: COOKIE_ENCRYPTION_KEY in .env is invalid."); process.exit(1); }',
    '  if (rawEnvKey) {',
    '    const envKeyBuf = decode32ByteKey(rawEnvKey);',
    '    if (!envKeyBuf) { console.error("FATAL: COOKIE_ENCRYPTION_KEY from CI secret is invalid."); process.exit(1); }',
    '    if (!fileKeyBuf.equals(envKeyBuf)) {',
    '      if (envPrevBuf && envPrevBuf.equals(fileKeyBuf)) {',
    '        writeEnvAtomic(raw, { COOKIE_ENCRYPTION_KEY: rawEnvKey, COOKIE_ENCRYPTION_KEY_PREV: rawEnvPrev });',
    '        console.log("Pre-flight rotated .env COOKIE_ENCRYPTION_KEY (0600).");',
    '      } else {',
    '        console.error("FATAL: COOKIE_ENCRYPTION_KEY mismatch and COOKIE_ENCRYPTION_KEY_PREV does not match existing VM key.");',
    '        process.exit(1);',
    '      }',
    '    } else { console.log("Pre-flight verified: valid 32-byte COOKIE_ENCRYPTION_KEY matches across .env and CI."); }',
    '  } else { console.log("Pre-flight verified: valid 32-byte COOKIE_ENCRYPTION_KEY is present in .env."); }',
    '}'
  ].join('\n');
}

/**
 * Builds the remote InstaBox VM bash deployment script with strict ordering:
 * 1. Pre-flight `.env` symlink refusal, `COOKIE_ENCRYPTION_KEY` & Cloudflare proxy check BEFORE stop/reset.
 * 2. `git fetch origin main`, `systemctl stop pae-server`, clean git reset to `origin/main`.
 * 3. `bash scripts/instabox/boot-sync.sh --install-hook` IMMEDIATELY after git reset and BEFORE
 *    `npm ci`, DB migrations, and cookie pool rotation/fingerprint backfill.
 * 4. `npm ci`, `migrate.mjs`, `encrypt-workspace-cookies.mjs --allow-duplicates`, `systemctl start`.
 */
export function buildRemoteDeployScript({ appDir = INSTABOX_DEFAULTS.defaultAppDir } = {}) {
  const safeDir = sanitizeAppDir(appDir);
  const preFlightNode = buildPreFlightCookieEnvNodeScript(safeDir);
  return [
    'set -euo pipefail',
    `if [ ! -f "${safeDir}/.env" ] || [ -L "${safeDir}/.env" ]; then`,
    `  echo "FATAL: ${safeDir}/.env is missing or a symlink on InstaBox VM - aborting before git reset, service stop, or migrations." >&2`,
    '  exit 1',
    'fi',
    "node -e '",
    preFlightNode,
    "'",
    `git -c safe.directory=${safeDir} fetch origin main`,
    'echo "Stopping pae-server before code cutover, boot-hook install, migrations, and cookie backfill..."',
    'sudo systemctl stop pae-server || true',
    `git -c safe.directory=${safeDir} reset --hard HEAD`,
    `git -c safe.directory=${safeDir} clean -fd -e .env -e '.env.*' -e '*.env'`,
    `git -c safe.directory=${safeDir} checkout -f -B main origin/main`,
    `git -c safe.directory=${safeDir} reset --hard origin/main`,
    'bash scripts/instabox/boot-sync.sh --install-hook',
    'npm ci --omit=dev --no-audit --no-fund',
    'node scripts/migrate.mjs',
    'node scripts/encrypt-workspace-cookies.mjs --allow-duplicates',
    'sudo systemctl start pae-server'
  ].join('\n');
}
