/**
 * scripts/instabox/deploy-and-verify.mjs
 *
 * Remote InstaBox VM Deployment Orchestration & Read-Only Live Diagnostics (100% Node core):
 * - `buildRemoteDeployScript`: preserves 100% of pre-flight `.env` symlink refusal & strict
 *   32-byte `COOKIE_ENCRYPTION_KEY` validation/rotation BEFORE stopping service or resetting git,
 *   and installs `scripts/instabox/boot-sync.sh --install-hook` IMMEDIATELY after git reset and
 *   BEFORE `npm ci`, cookie backfill, and DB migrations.
 * - `deployToInstaBox`: wakes VM via official Free-Tier lifecycle, probes `/exec`, runs remote
 *   deploy, and verifies post-start deployed commit SHA via `/api/health`.
 * - `verifyInstaBoxLiveReadOnly`: executes read-only remote VM log & `BEGIN READ ONLY` PG16 checks.
 */

import {
  INSTABOX_DEFAULTS, waitMs, resolveNonNegMs, resolvePosInt, sanitizeAppDir,
  sanitizeShellToken, shaMatches, buildAuthHeaders, fetchInstaBoxJson, redactCapsuleSecrets
} from './http-client.mjs';
import { WAKE_SHIELD_PROTOCOL_REV, probeWakeShieldRevision } from './probes.mjs';
import { ensureInstaBoxMachineReady } from './lifecycle.mjs';

export function evaluateRemotePgReadOnlyPayload(rawPgRo) {
  const trimmed = String(rawPgRo || '').trim();
  if (!trimmed) return { pass: false, reason: 'MISSING_PG_RO_OUTPUT', parsed: null };
  try {
    const parsed = JSON.parse(trimmed);
    const unencryptedCookies = Number(parsed?.unencrypted_cookies ?? -1);
    const anchorsDropped = parsed?.anchors_dropped === true;
    const ruleProfilesDropped = parsed?.rule_profiles_dropped !== false;
    const pass = unencryptedCookies === 0 && anchorsDropped && ruleProfilesDropped;
    return {
      pass,
      reason: pass
        ? 'OK'
        : `unencrypted_cookies=${unencryptedCookies}, anchors_dropped=${String(parsed?.anchors_dropped)}, rule_profiles_dropped=${String(parsed?.rule_profiles_dropped)}`,
      parsed
    };
  } catch (_) {
    return { pass: false, reason: 'INVALID_PG_RO_JSON', parsed: null };
  }
}

/**
 * Builds the Node pre-flight validator source verifying `.env` is a non-symlink regular file
 * and contains a valid 32-byte `COOKIE_ENCRYPTION_KEY` (with atomic `0600` seeding/rotation).
 */
export function buildPreFlightCookieEnvNodeScript(appDir = INSTABOX_DEFAULTS.defaultAppDir) {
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
 * 1. Pre-flight `.env` symlink refusal & 32-byte `COOKIE_ENCRYPTION_KEY` check BEFORE stop/reset.
 * 2. `git fetch origin main`, `systemctl stop pae-server`, clean git reset to `origin/main`.
 * 3. `bash scripts/instabox/boot-sync.sh --install-hook` IMMEDIATELY after git reset and BEFORE
 *    `npm ci`, cookie backfill, and DB migrations (eliminating mid-deploy drop-in path mismatch).
 * 4. `npm ci`, `encrypt-workspace-cookies.mjs --allow-duplicates`, `migrate.mjs`, `systemctl start`.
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
    'echo "Stopping pae-server before code cutover, boot-hook install, cookie backfill, and migrations..."',
    'sudo systemctl stop pae-server || true',
    `git -c safe.directory=${safeDir} reset --hard HEAD`,
    `git -c safe.directory=${safeDir} clean -fd -e .env -e '.env.*' -e '*.env'`,
    `git -c safe.directory=${safeDir} checkout -f -B main origin/main`,
    `git -c safe.directory=${safeDir} reset --hard origin/main`,
    'bash scripts/instabox/boot-sync.sh --install-hook',
    '(npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund)',
    'node scripts/encrypt-workspace-cookies.mjs --allow-duplicates',
    'node scripts/migrate.mjs',
    'sudo systemctl start pae-server'
  ].join('\n');
}

/**
 * Orchestrates remote InstaBox VM wake, `/exec` readiness, atomic deploy, and post-start
 * `/api/health` commit-SHA verification.
 */
export async function deployToInstaBox(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  if (!apiKey) {
    return {
      ok: true, subcommand: 'deploy', skipped: true, reason: 'no_api_key',
      machineId: null, state: null, leaseId: null, ttlSeconds: null
    };
  }

  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const appDir = sanitizeAppDir(opts.appDir ?? env.INSTABOX_APP_DIR ?? INSTABOX_DEFAULTS.defaultAppDir);
  const originUrl = String(opts.originUrl ?? env.APP_BASE_URL ?? INSTABOX_DEFAULTS.defaultOriginUrl).replace(/\/+$/, '');
  const appPublicUrl = String(opts.appPublicUrl ?? env.APP_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const apiSecretKey = String(opts.apiSecretKey ?? env.API_SECRET_KEY ?? '').trim();
  const expectedCommitSha = String(opts.expectedCommitSha ?? env.EXPECTED_COMMIT_SHA ?? env.EXPECTED_SHA ?? env.GITHUB_SHA ?? '').trim();
  const cookieKey = String(opts.cookieEncryptionKey ?? env.COOKIE_ENCRYPTION_KEY ?? '').trim();
  const cookieKeyPrev = String(opts.cookieEncryptionKeyPrev ?? env.COOKIE_ENCRYPTION_KEY_PREV ?? '').trim();

  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const logger = opts.logger && typeof opts.logger.log === 'function' ? opts.logger : console;

  const execReadyMaxAttempts = resolvePosInt(opts.execReadyMaxAttempts, INSTABOX_DEFAULTS.execReadyMaxAttempts);
  const execReadyDelayMs = resolveNonNegMs(opts.execReadyDelayMs, INSTABOX_DEFAULTS.execReadyDelayMs);
  const healthCheckMaxAttempts = resolvePosInt(opts.healthCheckMaxAttempts, INSTABOX_DEFAULTS.healthCheckMaxAttempts);
  const healthCheckDelayMs = resolveNonNegMs(opts.healthCheckDelayMs, INSTABOX_DEFAULTS.healthCheckDelayMs);

  // Optional non-fatal Layer-1 Edge Wake-Shield pulse
  if (appPublicUrl && !opts.noHealthPulse) {
    logger.log(`[instabox:deploy] Pulsing ${appPublicUrl}/api/health...`);
    const pulseHeaders = apiSecretKey ? { 'x-api-key': apiSecretKey } : {};
    await fetchInstaBoxJson(fetchImpl, `${appPublicUrl}/api/health`, {
      method: 'GET', headers: pulseHeaders, timeoutMs: 8000
    });
  }

  // Wake machine cleanly using official Free-Tier lifecycle (skip PG probe before deploy)
  const wakeRes = await ensureInstaBoxMachineReady({
    ...opts, env, apiKey, machineId, apiBaseUrl, fetchImpl, sleepFn, nowFn, logger, skipPgProbe: true
  });

  const execUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/exec`;
  const headers = buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' });
  const knownSecrets = [apiKey, apiSecretKey, cookieKey, cookieKeyPrev];

  // Probe /exec agent readiness — fail closed immediately if exhausted without readiness
  let agentReady = false;
  let execReadyAttempts = 0;
  let lastProbeStatus = 0;
  let lastProbeExitCode = -1;
  let lastProbeDetail = '';
  for (let i = 1; i <= execReadyMaxAttempts; i++) {
    execReadyAttempts = i;
    const probeRes = await fetchInstaBoxJson(fetchImpl, execUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ argv: ['echo', 'ready'], noHistory: true, timeoutSeconds: 15 }),
      timeoutMs: 20_000
    });
    const code = typeof probeRes.data?.exitCode === 'number' ? probeRes.data.exitCode : -1;
    lastProbeStatus = probeRes.status;
    lastProbeExitCode = code;
    lastProbeDetail = String(probeRes.data?.stderr || probeRes.data?.error?.message || probeRes.error || probeRes.raw || '').trim();
    if (probeRes.status === 200 && code === 0) {
      agentReady = true;
      break;
    }
    if (i < execReadyMaxAttempts && execReadyDelayMs > 0) await sleepFn(execReadyDelayMs);
  }
  if (!agentReady) {
    throw new Error(redactCapsuleSecrets(
      `InstaBox /exec agent readiness failed on ${machineId} after ${execReadyAttempts} attempt(s) ` +
      `(http=${lastProbeStatus}, exitCode=${lastProbeExitCode}${lastProbeDetail ? `, detail=${lastProbeDetail}` : ''}).`,
      knownSecrets
    ));
  }

  // Dispatch atomic remote deploy command
  const deployEnv = {};
  if (cookieKey) deployEnv.COOKIE_ENCRYPTION_KEY = cookieKey;
  if (cookieKeyPrev) deployEnv.COOKIE_ENCRYPTION_KEY_PREV = cookieKeyPrev;

  const deployPayload = {
    cmd: buildRemoteDeployScript({ appDir }),
    cwd: appDir,
    noHistory: true,
    timeoutSeconds: 300,
    ...(Object.keys(deployEnv).length > 0 ? { env: deployEnv } : {})
  };

  logger.log(`[instabox:deploy] Executing deployment in ${appDir} on ${machineId}...`);
  const execRes = await fetchInstaBoxJson(fetchImpl, execUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(deployPayload),
    timeoutMs: 315_000
  });
  const exitCode = typeof execRes.data?.exitCode === 'number' ? execRes.data.exitCode : 1;
  const timedOut = Boolean(execRes.data?.timedOut);
  const stdout = String(execRes.data?.stdout || '');
  const stderr = String(execRes.data?.stderr || '');

  if (execRes.status !== 200 || exitCode !== 0 || timedOut) {
    throw new Error(redactCapsuleSecrets(
      `InstaBox deployment failed on ${machineId} (http=${execRes.status}, exitCode=${exitCode}, timedOut=${timedOut}): ${stderr || execRes.error || execRes.raw}`,
      knownSecrets
    ));
  }

  // Post-start /api/health & deployed commit-SHA verification
  let verifiedCommit = '';
  let healthAttempts = 0;
  for (let i = 1; i <= healthCheckMaxAttempts; i++) {
    healthAttempts = i;
    if (healthCheckDelayMs > 0) await sleepFn(healthCheckDelayMs);
    const healthExec = await fetchInstaBoxJson(fetchImpl, execUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ argv: ['curl', '-s', `${originUrl}/api/health`], noHistory: true, timeoutSeconds: 15 }),
      timeoutMs: 20_000
    });
    let healthJson = null;
    try { healthJson = JSON.parse(String(healthExec.data?.stdout || '')); } catch (_) {}
    const status = String(healthJson?.status || '').trim();
    const commit = String(healthJson?.commit || '').trim();
    if (status === 'healthy' && shaMatches(commit, expectedCommitSha)) {
      verifiedCommit = commit;
      break;
    }
  }

  if (!verifiedCommit) {
    throw new Error(redactCapsuleSecrets(
      `Post-deployment /api/health & commit SHA verification failed on ${machineId} (expected=${expectedCommitSha || 'valid-sha'}) after ${healthAttempts} attempt(s).`,
      knownSecrets
    ));
  }

  return {
    ok: true, subcommand: 'deploy', skipped: false, machineId, state: wakeRes.finalState || 'running',
    appDir, agentReady, execReadyAttempts, execExitCode: 0, deployedCommit: verifiedCommit,
    expectedCommitSha: expectedCommitSha || null, healthAttempts, stdout, leaseId: null, ttlSeconds: null
  };
}

/**
 * Runs optional read-only InstaBox VM diagnostics (HEAD, systemd service, journalctl 500/PG
 * error counts, pae-postgres logs, and `BEGIN READ ONLY` PostgreSQL sanity query).
 */
export async function verifyInstaBoxLiveReadOnly(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  if (!apiKey) {
    return {
      ok: true,
      subcommand: 'verify-live',
      skipped: true,
      reason: 'no_api_key',
      machineId: null,
      state: null,
      leaseId: null,
      ttlSeconds: null,
      checks: [{ name: 'InstaBox VM Read-Only Diagnostics (optional)', pass: true, detail: 'Skipped (INSTABOX_API_KEY unset)' }]
    };
  }

  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_DEFAULTS.defaultMachineId;
  const apiBaseUrl = String(opts.apiBaseUrl ?? env.INSTABOX_API_BASE_URL ?? INSTABOX_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const appDir = sanitizeAppDir(opts.appDir ?? env.INSTABOX_APP_DIR ?? INSTABOX_DEFAULTS.defaultAppDir);
  const pgContainer = sanitizeShellToken(opts.pgContainerName ?? env.INSTABOX_PG_CONTAINER, INSTABOX_DEFAULTS.pgContainerName);
  const pgUser = sanitizeShellToken(opts.pgUser ?? env.INSTABOX_PG_USER, INSTABOX_DEFAULTS.pgUser);
  const pgDatabase = sanitizeShellToken(opts.pgDatabase ?? env.INSTABOX_PG_DB, INSTABOX_DEFAULTS.pgDatabase);
  const expectedSha = String(opts.expectedCommitSha ?? opts.deployedCommit ?? env.EXPECTED_COMMIT_SHA ?? env.EXPECTED_SHA ?? '').trim();
  const appPublicUrl = String(opts.appPublicUrl ?? env.APP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const expectedWakeShieldRev = String(opts.expectedWakeShieldRev || WAKE_SHIELD_PROTOCOL_REV).trim();
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;

  const vmCmd = [
    'set -e',
    `echo "HEAD=$(git -c safe.directory=${appDir} rev-parse --short HEAD)"`,
    'echo "SERVICE=$(systemctl is-active pae-server || true)"',
    'SINCE_TS=$(systemctl show -p ActiveEnterTimestamp --value pae-server 2>/dev/null || true)',
    'if [ -z "${SINCE_TS}" ] || [ "${SINCE_TS}" = "n/a" ]; then SINCE_TS="15 min ago"; fi',
    'DOCKER_SINCE=$(date -u -d "${SINCE_TS}" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "15m")',
    'ERR_500=$(journalctl -u pae-server --since "${SINCE_TS}" --no-pager 2>/dev/null | grep -Ec "statusCode\\\":500|HTTP 500|\\b500 Internal Server Error\\b" || true)',
    'ERR_PG_APP=$(journalctl -u pae-server --since "${SINCE_TS}" --no-pager 2>/dev/null | grep -Ec "PostgresError|SQLSTATE|ERROR:[[:space:]]+column|ERROR:[[:space:]]+relation|integer out of range" || true)',
    `ERR_PG_SVC=$(docker logs --since "\${DOCKER_SINCE}" ${pgContainer} 2>&1 | grep -Ec "ERROR:|FATAL:" || true)`,
    'echo "ERR_500=${ERR_500}"',
    'echo "ERR_PG_APP=${ERR_PG_APP}"',
    'echo "ERR_PG_SVC=${ERR_PG_SVC}"',
    'PG_JSON=""',
    `if command -v docker >/dev/null 2>&1 && docker ps --format "{{.Names}}" | grep -Eq "^${pgContainer}$"; then`,
    `  PG_JSON=$(docker exec -i ${pgContainer} psql -U ${pgUser} -d ${pgDatabase} -v ON_ERROR_STOP=1 -Atq <<'PAE_RO_SQL' 2>/dev/null | grep -E '^\\{' | tail -n 1 || true`,
    'BEGIN READ ONLY;',
    'SELECT json_build_object(',
    "  'workspace_ids', (SELECT COALESCE(json_agg(id ORDER BY id), '[]'::json) FROM workspaces),",
    "  'ws1_min_repin_count', (SELECT COALESCE(min_repin_count, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'ws1_max_boards', (SELECT COALESCE((extraction_targets->'boards'->>'max_boards')::int, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'unencrypted_cookies', (SELECT COUNT(*)::int FROM workspace_settings WHERE pinterest_cookie_enc IS NOT NULL AND BTRIM(pinterest_cookie_enc) <> '' AND pinterest_cookie_enc NOT LIKE 'enc:v1:%'),",
    "  'anchors_dropped', (to_regclass('public.newborn_daily_anchors') IS NULL),",
    "  'rule_profiles_dropped', (to_regclass('public.newborn_rule_profiles') IS NULL)",
    ');',
    'ROLLBACK;',
    'PAE_RO_SQL',
    '  )',
    'fi',
    'echo "PG_RO=${PG_JSON}"'
  ].join('\n');

  const execUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/exec`;
  const execRes = await fetchInstaBoxJson(fetchImpl, execUrl, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ cmd: vmCmd, cwd: appDir, noHistory: true, timeoutSeconds: 30 }),
    timeoutMs: 45_000
  });

  const exitCode = typeof execRes.data?.exitCode === 'number' ? execRes.data.exitCode : -1;
  const stdout = String(execRes.data?.stdout || '');
  const parsed = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) parsed[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  const execOk = execRes.status === 200 && exitCode === 0;
  const err500 = Number(parsed.ERR_500 || 0);
  const errPgApp = Number(parsed.ERR_PG_APP || 0);
  const errPgSvc = Number(parsed.ERR_PG_SVC || 0);
  const pgEval = evaluateRemotePgReadOnlyPayload(parsed.PG_RO);

  const checks = [
    {
      name: 'InstaBox VM HEAD & pae-server status',
      pass: Boolean(execOk && shaMatches(parsed.HEAD, expectedSha) && parsed.SERVICE === 'active'),
      detail: `HEAD=${parsed.HEAD || 'unknown'}, service=${parsed.SERVICE || 'unknown'}, exit=${exitCode}`
    },
    {
      name: 'InstaBox Logs (0 HTTP 500 & 0 pae-postgres errors since boot)',
      pass: Boolean(execOk && err500 === 0 && errPgApp === 0 && errPgSvc === 0),
      detail: `http500=${err500}, pgAppErrors=${errPgApp}, paePostgresErrors=${errPgSvc}`
    },
    {
      name: 'PostgreSQL BEGIN READ ONLY Sanity Check (0 plaintext cookies & retired tables dropped)',
      pass: Boolean(execOk && pgEval.pass),
      detail: parsed.PG_RO || pgEval.reason
    }
  ];

  let edgeWakeShieldRev = null;
  if (appPublicUrl) {
    edgeWakeShieldRev = await probeWakeShieldRevision({
      appPublicUrl,
      expectedRev: expectedWakeShieldRev,
      fetchImpl
    });
    checks.push({
      name: 'Edge Wake-Shield Protocol Revision (x-pae-wake-shield-rev)',
      pass: edgeWakeShieldRev.pass,
      detail: edgeWakeShieldRev.actualRev
        ? `HTTP ${edgeWakeShieldRev.status}, actual=${edgeWakeShieldRev.actualRev}, expected=${edgeWakeShieldRev.expectedRev}`
        : `HTTP ${edgeWakeShieldRev.status}, actual=missing, expected=${edgeWakeShieldRev.expectedRev}${edgeWakeShieldRev.error ? `, error=${edgeWakeShieldRev.error}` : ''}`
    });
  }

  return {
    ok: checks.every((c) => c.pass), subcommand: 'verify-live', skipped: false, machineId,
    state: execOk && parsed.SERVICE === 'active' ? 'running' : 'degraded',
    head: parsed.HEAD || '', service: parsed.SERVICE || '', err500, errPgApp, errPgSvc,
    pgRo: pgEval.parsed, edgeWakeShieldRev, checks, leaseId: null, ttlSeconds: null
  };
}
