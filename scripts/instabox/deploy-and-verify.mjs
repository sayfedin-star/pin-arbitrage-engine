/**
 * scripts/instabox/deploy-and-verify.mjs
 *
 * Remote InstaBox VM Deployment Orchestration & Read-Only Live Diagnostics (100% Node core):
 * - `deployToInstaBox`: wakes VM via official Free-Tier lifecycle, probes `/exec`, runs remote
 *   deploy (with pre-flight `.env`, `COOKIE_ENCRYPTION_KEY`, and Cloudflare `CF-Ray` proxy trust
 *   validation from `./deploy-preflight.mjs`), and verifies post-start commit SHA via `/api/health`.
 * - `verifyInstaBoxLiveReadOnly`: executes read-only remote VM log, Cloudflare loopback proxy
 *   trust (`CF-Ray` vs `TRUST_CLOUDFLARE_HEADER=1`), and `BEGIN READ ONLY` PG16 checks.
 */

import {
  INSTABOX_DEFAULTS, waitMs, resolveNonNegMs, resolvePosInt, sanitizeAppDir,
  sanitizeShellToken, shaMatches, buildAuthHeaders, fetchInstaBoxJson, redactCapsuleSecrets
} from './http-client.mjs';
import { WAKE_SHIELD_PROTOCOL_REV, probeWakeShieldRevision } from './probes.mjs';
import { ensureInstaBoxMachineReady } from './lifecycle.mjs';
import {
  evaluateLoopbackCfProxyTrust,
  evaluateRemotePgReadOnlyPayload,
  probeHealthPulseWithCfRay,
  buildRemoteDeployScript
} from './deploy-preflight.mjs';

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

  // Optional non-fatal Layer-1 Edge Wake-Shield pulse (captures any CF-Ray header for pre-flight guard)
  let pulseCfRay = '';
  if (appPublicUrl && !opts.noHealthPulse) {
    logger.log(`[instabox:deploy] Pulsing ${appPublicUrl}/api/health...`);
    const pulseHeaders = apiSecretKey ? { 'x-api-key': apiSecretKey } : {};
    const pulseRes = await probeHealthPulseWithCfRay(fetchImpl, `${appPublicUrl}/api/health`, {
      headers: pulseHeaders, timeoutMs: 8000
    });
    pulseCfRay = pulseRes.cfRay;
  }

  const cfRayObserved = Boolean(opts.cfRayObserved) || Boolean(pulseCfRay);
  if (opts.trustCloudflareHeader !== undefined) {
    const cfPrecheck = evaluateLoopbackCfProxyTrust({
      cfRayReceived: cfRayObserved,
      cfRayHeader: pulseCfRay,
      trustCloudflareHeader: opts.trustCloudflareHeader
    });
    if (!cfPrecheck.pass) {
      throw new Error(`InstaBox pre-deploy Cloudflare proxy trust check failed: ${cfPrecheck.detail}`);
    }
  }

  // Wake machine cleanly using official Free-Tier lifecycle (skip PG probe before deploy)
  const wakeRes = await ensureInstaBoxMachineReady({
    ...opts, env, apiKey, machineId, apiBaseUrl, fetchImpl, sleepFn, nowFn, logger, skipPgProbe: true
  });

  const execUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/exec`;
  const headers = buildAuthHeaders(apiKey, { 'Content-Type': 'application/json', Connection: 'close' });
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
  if (cfRayObserved) deployEnv.CF_RAY_OBSERVED = '1';

  const deployPayload = {
    cmd: buildRemoteDeployScript({ appDir }),
    cwd: appDir,
    noHistory: true,
    timeoutSeconds: 300,
    ...(Object.keys(deployEnv).length > 0 ? { env: deployEnv } : {})
  };

  const probeOriginHealthCommit = async () => {
    const healthExec = await fetchInstaBoxJson(fetchImpl, execUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ argv: ['curl', '-s', `${originUrl}/api/health`], noHistory: true, timeoutSeconds: 15 }),
      timeoutMs: 20_000
    });
    let healthJson = null;
    try { healthJson = JSON.parse(String(healthExec.data?.stdout || '')); } catch (_) {}
    return {
      status: String(healthJson?.status || '').trim(),
      commit: String(healthJson?.commit || '').trim()
    };
  };

  logger.log(`[instabox:deploy] Executing deployment in ${appDir} on ${machineId}...`);
  let execRes = null;
  let recoveredCommit = '';
  for (let deployAttempt = 1; deployAttempt <= 2; deployAttempt++) {
    execRes = await fetchInstaBoxJson(fetchImpl, execUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(deployPayload),
      timeoutMs: 315_000
    });
    if (execRes.status !== 0 || deployAttempt >= 2) break;
    const retryWaitMs = execReadyDelayMs > 0 ? Math.min(execReadyDelayMs, 2000) : 0;
    if (retryWaitMs > 0) await sleepFn(retryWaitMs);
    if (expectedCommitSha) {
      const check = await probeOriginHealthCommit();
      if (check.status === 'healthy' && shaMatches(check.commit, expectedCommitSha)) {
        recoveredCommit = check.commit;
        logger.log(`[instabox:deploy] Transport dropped after remote deploy succeeded (verified commit=${check.commit}).`);
        break;
      }
    }
    logger.log(redactCapsuleSecrets(
      `[instabox:deploy] Transport error on attempt ${deployAttempt} (${execRes.error || 'fetch_error'}); retrying once on fresh connection...`,
      knownSecrets
    ));
  }
  const exitCode = recoveredCommit ? 0 : (typeof execRes?.data?.exitCode === 'number' ? execRes.data.exitCode : 1);
  const timedOut = recoveredCommit ? false : Boolean(execRes?.data?.timedOut);
  const stdout = String(execRes?.data?.stdout || '');
  const stderr = String(execRes?.data?.stderr || '');

  if (!recoveredCommit && (execRes.status !== 200 || exitCode !== 0 || timedOut)) {
    throw new Error(redactCapsuleSecrets(
      `InstaBox deployment failed on ${machineId} (http=${execRes.status}, exitCode=${exitCode}, timedOut=${timedOut}): ${stderr || execRes.error || execRes.raw}`,
      knownSecrets
    ));
  }

  // Post-start /api/health & deployed commit-SHA verification
  let verifiedCommit = recoveredCommit;
  let healthAttempts = 0;
  for (let i = 1; i <= healthCheckMaxAttempts && !verifiedCommit; i++) {
    healthAttempts = i;
    if (healthCheckDelayMs > 0) await sleepFn(healthCheckDelayMs);
    const { status, commit } = await probeOriginHealthCommit();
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
 * error counts, Cloudflare loopback proxy trust, pae-postgres logs, and `BEGIN READ ONLY` PG16 check).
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
    `TRUST_CF=$(grep -E '^[[:space:]]*TRUST_CLOUDFLARE_HEADER=' "${appDir}/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '"\\047\\r ' || true)`,
    'CF_RAY_LOOPBACK=$(journalctl -u pae-server --since "${SINCE_TS}" --no-pager 2>/dev/null | grep -Eic "cf-ray" || true)',
    'echo "ERR_500=${ERR_500}"',
    'echo "ERR_PG_APP=${ERR_PG_APP}"',
    'echo "ERR_PG_SVC=${ERR_PG_SVC}"',
    'echo "TRUST_CLOUDFLARE_HEADER=${TRUST_CF}"',
    'echo "CF_RAY_LOOPBACK=${CF_RAY_LOOPBACK}"',
    'PG_JSON=""',
    `if command -v docker >/dev/null 2>&1 && docker ps --format "{{.Names}}" | grep -Eq "^${pgContainer}$"; then`,
    `  PG_JSON=$(docker exec -i ${pgContainer} psql -U ${pgUser} -d ${pgDatabase} -v ON_ERROR_STOP=1 -Atq <<'PAE_RO_SQL' 2>/dev/null | grep -E '^\\{' | tail -n 1 || true`,
    'BEGIN READ ONLY;',
    'SELECT json_build_object(',
    "  'workspace_ids', (SELECT COALESCE(json_agg(id ORDER BY id), '[]'::json) FROM workspaces),",
    "  'ws1_min_repin_count', (SELECT COALESCE(min_repin_count, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'ws1_max_boards_per_keyword', (SELECT COALESCE((extraction_targets->'boards'->>'max_boards_per_keyword')::int, -1) FROM workspace_settings WHERE workspace_id = 1 LIMIT 1),",
    "  'unencrypted_cookies', (SELECT COUNT(*)::int FROM workspace_settings WHERE pinterest_cookie_enc IS NOT NULL AND BTRIM(pinterest_cookie_enc) <> '' AND pinterest_cookie_enc NOT LIKE 'enc:v1:%'),",
    "  'anchors_dropped', (to_regclass('public.newborn_daily_anchors') IS NULL),",
    "  'rule_profiles_dropped', (to_regclass('public.newborn_rule_profiles') IS NULL),",
    "  'newborn_cluster_keywords_present', (to_regclass('public.newborn_cluster_keywords') IS NOT NULL)",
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
  const cfRayCount = Number(parsed.CF_RAY_LOOPBACK || 0);
  const cfProxyTrust = evaluateLoopbackCfProxyTrust({
    cfRayReceived: Boolean(opts.cfRayObserved) || (Number.isFinite(cfRayCount) && cfRayCount > 0),
    cfRayHeader: String(parsed.CF_RAY || opts.cfRayHeader || '').trim(),
    trustCloudflareHeader: parsed.TRUST_CLOUDFLARE_HEADER ?? opts.trustCloudflareHeader ?? ''
  });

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
    },
    {
      name: 'Cloudflare Loopback Proxy Trust (CF-Ray vs TRUST_CLOUDFLARE_HEADER=1)',
      pass: Boolean(execOk && cfProxyTrust.pass),
      detail: cfProxyTrust.detail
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
    pgRo: pgEval.parsed, cfProxyTrust, edgeWakeShieldRev, checks, leaseId: null, ttlSeconds: null
  };
}
