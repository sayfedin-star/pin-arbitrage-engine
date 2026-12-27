/**
 * src/modules/domains/rollup-self-heal.mjs
 *
 * Post-rollup workspace self-healing probe and fail-open 20-shard Domain Intelligence
 * workflow auto-dispatch (`< 240 LOC`, 0 SCCs):
 * - Probes whether the workspace has missing or stale due domain facts (WHOIS / ads.txt)
 * - Enforces a 60-second per-workspace dispatch cooldown
 * - Strict test-isolation: NEVER falls back to ambient `process.env.GITHUB_TOKEN` in test mode
 * - 100% fail-open: returns diagnostic dispatch telemetry without breaking HTTP 200 rollup completion
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { sqlFrag, execComposedSql } from '../../lib/sql-fragments.mjs';
import { buildWhoisDueWhereFrag, buildAdsDueWhereFrag } from './enrichment-scope-sql.mjs';
import { evaluateOvernightCollision } from '../overnight/overnight-collision-guard.mjs';

const ROLLUP_SELF_HEAL_COOLDOWN_MS = 60_000;
const ROLLUP_SELF_HEAL_COOLDOWN_MAX_ENTRIES = 512;
const DOMAIN_WORKFLOW_FILE = 'domain-intelligence.yml';
const DEFAULT_GITHUB_REPO = 'sayfedin-star/pin-arbitrage-engine';

const lastDispatchByWorkspace = new Map();

export function resetRollupSelfHealCooldownForTest() {
  lastDispatchByWorkspace.clear();
}

export function _getRollupSelfHealCooldownStatsForTest(probeWid = null) {
  return {
    size: lastDispatchByWorkspace.size,
    maxEntries: ROLLUP_SELF_HEAL_COOLDOWN_MAX_ENTRIES,
    hasWorkspace: probeWid !== null ? lastDispatchByWorkspace.has(probeWid) : false
  };
}

function isAutomatedTestMode(env) {
  const procEnv = (typeof process !== 'undefined' && process?.env) ? process.env : {};
  return Boolean(
    globalThis.__PAE_TEST_MODE__ ||
    String(env?.NODE_ENV || '').trim().toLowerCase() === 'test' ||
    String(env?.ENVIRONMENT || '').trim().toLowerCase() === 'test' ||
    String(procEnv.NODE_ENV || '').trim().toLowerCase() === 'test' ||
    String(procEnv.ENVIRONMENT || '').trim().toLowerCase() === 'test' ||
    Boolean(procEnv.NODE_TEST_CONTEXT)
  );
}

/**
 * Resolves workflow credentials with strict test-mode isolation:
 * in `NODE_ENV === 'test'`, NEVER falls back to ambient `process.env.GITHUB_TOKEN`
 * (including copies spread into `env` by `createFastifyApp`).
 */
function resolveSelfHealWorkflowAuth(env = null) {
  const procEnv = (typeof process !== 'undefined' && process?.env) ? process.env : {};
  const ambientToken = String(procEnv.GITHUB_TOKEN || '').trim();
  const hasAppToken = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'GITHUB_TOKEN'));
  const appToken = hasAppToken ? String(env.GITHUB_TOKEN || '').trim() : '';
  const hasAppRepo = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'GITHUB_REPOSITORY'));
  const appRepo = hasAppRepo ? String(env.GITHUB_REPOSITORY || '').trim() : '';
  const testMode = isAutomatedTestMode(env);

  if (testMode) {
    const inheritedAmbient = Boolean(ambientToken && appToken && appToken === ambientToken);
    if (!appToken || inheritedAmbient) {
      return { token: null, repo: null, testMode: true, isolated: true };
    }
    return {
      token: appToken,
      repo: appRepo || DEFAULT_GITHUB_REPO,
      testMode: true,
      isolated: false
    };
  }

  const token = appToken || ambientToken || null;
  const repo = appRepo || String(procEnv.GITHUB_REPOSITORY || '').trim() || DEFAULT_GITHUB_REPO;
  return { token, repo, testMode: false, isolated: false };
}

/**
 * Indexed probe checking whether `workspaceId` has at least one external domain
 * with missing or stale due WHOIS / ads.txt facts.
 */
async function probeWorkspaceDomainFactsDue(sql, workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !wid) return { hasDue: false, reason: 'invalid_workspace' };
  const whoisDueFrag = buildWhoisDueWhereFrag({ forceRefresh: false });
  const adsDueFrag = buildAdsDueWhereFrag({ forceRefresh: false });
  const queryFrag = sqlFrag`
    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT dir.domain
        FROM domain_intelligence_rollup dir
        LEFT JOIN domain_facts df ON df.domain = dir.domain
        WHERE dir.workspace_id = ${wid}
          AND ((${whoisDueFrag}) OR (${adsDueFrag}))
        LIMIT 1
      ) r_due
      UNION ALL
      SELECT 1 FROM (
        SELECT fpd.domain
        FROM folder_pinned_domains fpd
        LEFT JOIN domain_facts df ON df.domain = fpd.domain
        WHERE fpd.workspace_id = ${wid}
          AND fpd.domain IS NOT NULL
          AND fpd.domain <> ''
          AND ((${whoisDueFrag}) OR (${adsDueFrag}))
        LIMIT 1
      ) p_due
      UNION ALL
      SELECT 1 FROM (
        SELECT ww.entity_key AS domain
        FROM workspace_watchlist ww
        LEFT JOIN domain_facts df ON df.domain = ww.entity_key
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'domain'
          AND ww.is_paused = FALSE
          AND ww.entity_key IS NOT NULL
          AND ww.entity_key <> ''
          AND ((${whoisDueFrag}) OR (${adsDueFrag}))
        LIMIT 1
      ) w_due
    ) AS has_due;`;

  const rows = await execComposedSql(sql, ['', ''], queryFrag);
  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { hasDue, reason: hasDue ? 'facts_due' : 'fresh' };
}

function recordCooldownDispatch(wid, nowMs) {
  if (lastDispatchByWorkspace.has(wid)) {
    lastDispatchByWorkspace.delete(wid);
  } else {
    while (lastDispatchByWorkspace.size >= ROLLUP_SELF_HEAL_COOLDOWN_MAX_ENTRIES) {
      const oldestKey = lastDispatchByWorkspace.keys().next().value;
      if (oldestKey === undefined) break;
      lastDispatchByWorkspace.delete(oldestKey);
    }
  }
  lastDispatchByWorkspace.set(wid, nowMs);
}

/**
 * Self-healing post-rollup check: probes due workspace domain facts, enforces a
 * 60-second per-workspace cooldown, and fail-open dispatches `domain-intelligence.yml`
 * (`mode: 'full'`, scoped to `workspace_id`).
 */
export async function maybeAutoDispatchDomainEnrichment(sql, {
  workspaceId,
  env = null,
  nowMs = Date.now(),
  dispatchFn = dispatchGitHubWorkflow
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid) {
    return { status: 'skipped_invalid_workspace', dispatched: false, has_due: false };
  }

  let probe;
  try {
    probe = await probeWorkspaceDomainFactsDue(sql, wid);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return {
      status: 'probe_failed',
      dispatched: false,
      has_due: false,
      error: redactSecrets(err?.message || 'Due-facts probe failed')
    };
  }

  if (!probe.hasDue) {
    return { status: 'fresh', dispatched: false, has_due: false, workspace_id: wid };
  }

  const lastTs = lastDispatchByWorkspace.get(wid);
  if (lastTs !== undefined) {
    const elapsedMs = nowMs - lastTs;
    if (elapsedMs < ROLLUP_SELF_HEAL_COOLDOWN_MS) {
      lastDispatchByWorkspace.delete(wid);
      lastDispatchByWorkspace.set(wid, lastTs);
      const remainingSec = Math.max(1, Math.ceil((ROLLUP_SELF_HEAL_COOLDOWN_MS - elapsedMs) / 1000));
      return {
        status: 'cooldown',
        dispatched: false,
        has_due: true,
        cooldown_active: true,
        retry_after_seconds: remainingSec,
        workspace_id: wid
      };
    }
    lastDispatchByWorkspace.delete(wid);
  }

  const overnightGuard = await evaluateOvernightCollision(sql, {
    workflowFile: DOMAIN_WORKFLOW_FILE, workspaceId: wid, isFanout: true, nowMs
  });
  if (overnightGuard.action === 'defer') {
    return {
      status: 'deferred_overnight_active',
      dispatched: false,
      has_due: true,
      deferred_overnight_active: true,
      active_stage: overnightGuard.active_stage,
      retry_after_seconds: overnightGuard.retry_after_seconds,
      workspace_id: wid
    };
  }

  const auth = resolveSelfHealWorkflowAuth(env);
  if (!auth.token) {
    return {
      status: auth.isolated ? 'skipped_test_isolated' : 'skipped_no_credentials',
      dispatched: false,
      has_due: true,
      workspace_id: wid
    };
  }

  try {
    const dispatchRes = await dispatchFn(
      { GITHUB_TOKEN: auth.token, GITHUB_REPOSITORY: auth.repo },
      {
        workflowFile: DOMAIN_WORKFLOW_FILE,
        inputs: {
          mode: 'full',
          workspace_id: String(wid),
          skip_wakeup: 'false',
          trigger_source: 'fanout'
        }
      }
    );
    if (dispatchRes?.ok) {
      recordCooldownDispatch(wid, nowMs);
      return {
        status: 'dispatched',
        dispatched: true,
        has_due: true,
        workflow: DOMAIN_WORKFLOW_FILE,
        mode: 'full',
        workspace_id: wid
      };
    }
    return {
      status: 'dispatch_failed',
      dispatched: false,
      has_due: true,
      workflow: DOMAIN_WORKFLOW_FILE,
      http_status: Number(dispatchRes?.status || 0) || null,
      error: redactSecrets(dispatchRes?.error || 'Workflow dispatch failed'),
      workspace_id: wid
    };
  } catch (err) {
    return {
      status: 'dispatch_failed',
      dispatched: false,
      has_due: true,
      workflow: DOMAIN_WORKFLOW_FILE,
      error: redactSecrets(err?.message || 'Workflow dispatch error'),
      workspace_id: wid
    };
  }
}
