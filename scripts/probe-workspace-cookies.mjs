#!/usr/bin/env node

/**
 * scripts/probe-workspace-cookies.mjs
 *
 * GitHub Actions Fleet 1-runner Zone-A Pinterest Session Cookie Pool Probe CLI
 * (invoked by `.github/workflows/cookie-probe.yml`).
 *
 * Env:
 *   - `WORKSPACE_ID` (required positive integer)
 *   - `COOKIE_ID` (optional positive integer; empty probes all enabled cookies <= 25)
 *   - `DATABASE_URL` (required when `sqlClient` is not injected)
 *   - `COOKIE_ENCRYPTION_KEY` / `COOKIE_ENCRYPTION_KEY_PREV`
 *
 * Strictly logs redacted counts ONLY (`0` cookie/secret bytes ever logged).
 */

import { fileURLToPath } from 'node:url';
import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { parsePositiveWorkspaceId } from '../src/modules/workspaces/settings-helpers.mjs';
import {
  PROBE_CONCURRENCY_CAP,
  MAX_LIVE_PROBE_POOL_SIZE,
  COOKIE_PROBE_TIMEOUT_MS,
  createPerCookieProbeTimeoutSignal,
  executeWorkspaceCookiePoolProbe
} from '../src/modules/workspaces/cookie-probe.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';

const DEFAULT_SCRIPT_TIMEOUT_MS = 240_000;

export function parseProbeWorkspaceCookiesEnv(env = process.env) {
  const safeEnv = (env && typeof env === 'object') ? env : {};
  const workspaceId = parsePositiveWorkspaceId(safeEnv.WORKSPACE_ID);
  if (!workspaceId) {
    throw new Error('WORKSPACE_ID environment variable must be a valid positive integer.');
  }
  const rawCookieId = safeEnv.COOKIE_ID;
  const hasCookieId = rawCookieId !== undefined && rawCookieId !== null && String(rawCookieId).trim() !== '';
  let targetCookieId = null;
  if (hasCookieId) {
    targetCookieId = parsePositiveWorkspaceId(rawCookieId);
    if (!targetCookieId) {
      throw new Error('COOKIE_ID environment variable must be a valid positive integer when supplied.');
    }
  }
  const rawTimeout = Number(safeEnv.PINTEREST_COOKIE_PROBE_TIMEOUT_MS);
  const perCookieTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.round(rawTimeout)
    : COOKIE_PROBE_TIMEOUT_MS;
  return { workspaceId, targetCookieId, perCookieTimeoutMs };
}

export async function runProbeWorkspaceCookies({
  sqlClient = null,
  env = process.env,
  probeFn = null,
  signal = null,
  logger = console
} = {}) {
  const { workspaceId, targetCookieId, perCookieTimeoutMs } = parseProbeWorkspaceCookiesEnv(env);
  const hasInjectedSql = typeof sqlClient === 'function';
  const runTimeoutMs = Math.max(perCookieTimeoutMs, DEFAULT_SCRIPT_TIMEOUT_MS);

  return runFleetLifecycle(
    'cookie-probe',
    async ({ sql, signal: lifecycleSignal }) => {
      const parentSig = signal || lifecycleSignal || null;
      const runCtrl = createPerCookieProbeTimeoutSignal(parentSig, runTimeoutMs);
      try {
        const res = await executeWorkspaceCookiePoolProbe(sql, {
          workspaceId,
          targetCookieId,
          env,
          probeFn,
          signal: runCtrl.signal,
          timeoutMs: perCookieTimeoutMs,
          concurrency: PROBE_CONCURRENCY_CAP,
          maxPoolSize: MAX_LIVE_PROBE_POOL_SIZE
        });
        if (res.notFound) {
          logger?.log?.(
            `[probe-workspace-cookies] workspace=${workspaceId} cookie_id=${targetCookieId} not_found=true probed=0`
          );
          return res;
        }
        logger?.log?.(
          `[probe-workspace-cookies] workspace=${workspaceId} target_cookie_id=${targetCookieId ?? 'all'} ` +
          `probed=${res.probedCount} valid=${res.validCount} expired=${res.expiredCount} ` +
          `inconclusive=${res.inconclusiveCount} decrypt_failed=${res.decryptFailedCount} ` +
          `concurrency_cap=${PROBE_CONCURRENCY_CAP} pool_cap=${MAX_LIVE_PROBE_POOL_SIZE}`
        );
        return res;
      } finally {
        runCtrl.cleanup();
      }
    },
    {
      sqlClient: hasInjectedSql ? sqlClient : null,
      dbUrl: env?.DATABASE_URL,
      sqlOptions: { max: 1, applicationName: 'pae-cookie-probe' },
      enableHttpKeepAlive: !hasInjectedSql,
      ...(hasInjectedSql ? { setDefaultDispatcher: null, loadEnv: false, registerSignalHandlers: false } : {})
    }
  );
}

const isDirectExecution = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  process.argv[1].endsWith('probe-workspace-cookies.mjs')
);

if (isDirectExecution) {
  runProbeWorkspaceCookies({ env: process.env }).catch((err) => {
    console.error('[probe-workspace-cookies] Fatal error:', redactCredentialSecrets(err?.message || String(err)));
    process.exitCode = 1;
  });
}
