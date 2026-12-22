/**
 * Shared GitHub Actions Workflow Dispatch Helper (src/http/github-workflow.mjs)
 * Centralizes token/repo resolution, workflow choice validation, and GitHub Actions
 * REST API dispatch calls across keywords, creators, watchlist, folders, and cluster routes.
 */

import { cancelResponseBody, readBoundedResponseText } from '../lib/bounded-response.mjs';

const DEFAULT_GITHUB_REPOSITORY = 'sayfedin-star/pin-arbitrage-engine';

const VALID_WORKFLOW_CHOICES = Object.freeze({
  'crawler-pipeline.yml': Object.freeze({
    crawl_mode: Object.freeze(['sharded_boards', 'discovery', 'refresh', 'pulse_only']),
    trigger_source: Object.freeze(['manual', 'fanout', 'overnight'])
  }),
  'keyword-intelligence-velocity.yml': Object.freeze({
    trigger_source: Object.freeze(['manual', 'fanout', 'overnight'])
  }),
  'newborn-hunter.yml': Object.freeze({
    mode: Object.freeze(['auto_cycle', 'discovery', 'db_run']),
    concurrency_scope: Object.freeze(['manual', 'scheduled_rehunt']),
    trigger_source: Object.freeze(['manual', 'scheduled_rehunt', 'overnight_tail'])
  }),
  'related-pins-crawler.yml': Object.freeze({
    mode: Object.freeze(['seed_deep', 'watchlist_pins']),
    trigger_source: Object.freeze(['manual', 'related_drain', 'fanout', 'overnight_tail'])
  }),
  'taxonomy-harvester.yml': Object.freeze({
    mode: Object.freeze(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync', 'cluster_sync']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'creator-profile-metrics.yml': Object.freeze({
    mode: Object.freeze(['due_only', 'workspace_sync', 'force_all']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'domain-intelligence.yml': Object.freeze({
    mode: Object.freeze(['full', 'whois', 'ads_txt', 'rollup']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'ci.yml': Object.freeze({
    mode: Object.freeze(['verify_only', 'deploy_and_verify'])
  })
});

const MAX_GITHUB_WORKFLOW_INPUTS = 10;
const MAX_GITHUB_WORKFLOW_INPUTS_BYTES = 65_535;

const DECLARED_WORKFLOW_INPUTS = Object.freeze({
  'crawler-pipeline.yml': new Set([
    'target_account', 'crawl_mode', 'max_pages', 'personal_boards_only',
    'target_boards', 'folder_id', 'workspace_id', 'force_refresh', 'trigger_source'
  ]),
  'keyword-intelligence-velocity.yml': new Set([
    'target_keyword', 'intake_batch_id', 'max_serp_pins',
    'max_catalog_inspect', 'enable_serp_harvest', 'folder_id',
    'force_refresh', 'force_deep_refresh', 'workspace_id', 'trigger_source'
  ]),
  'newborn-hunter.yml': new Set([
    'mode', 'query', 'shards', 'run_id', 'cluster_id', 'workspace_id', 'force', 'concurrency_scope', 'trigger_source'
  ]),
  'related-pins-crawler.yml': new Set([
    'mode', 'seed_pin_id', 'max_pages', 'workspace_id', 'folder_id', 'force_recrawl', 'trigger_source'
  ]),
  'taxonomy-harvester.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'keyword_id', 'cluster_id', 'country', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'creator-profile-metrics.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'domain-intelligence.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'max_limit', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'ci.yml': new Set(['mode'])
});

const BOOLEAN_WORKFLOW_INPUTS = Object.freeze({
  'crawler-pipeline.yml': new Set(['personal_boards_only', 'force_refresh']),
  'keyword-intelligence-velocity.yml': new Set(['enable_serp_harvest', 'force_refresh', 'force_deep_refresh']),
  'newborn-hunter.yml': new Set(['force']),
  'related-pins-crawler.yml': new Set(['force_recrawl']),
  'taxonomy-harvester.yml': new Set(['force_refresh', 'skip_wakeup']),
  'creator-profile-metrics.yml': new Set(['force_refresh', 'skip_wakeup']),
  'domain-intelligence.yml': new Set(['force_refresh', 'skip_wakeup'])
});

export function parseStrictWorkflowBoolean(raw) {
  if (raw === true || raw === 1) return { ok: true, value: 'true' };
  if (raw === false || raw === 0) return { ok: true, value: 'false' };
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'true' || norm === '1') return { ok: true, value: 'true' };
    if (norm === 'false' || norm === '0') return { ok: true, value: 'false' };
  }
  return { ok: false, value: null };
}

/**
 * Validates choice-typed workflow_dispatch inputs against canonical GitHub workflow schemas.
 */
export function validateWorkflowChoiceInputs(workflowFile, inputs = {}) {
  const rawWorkflow = String(workflowFile || '').trim();
  const basename = rawWorkflow.split(/[\\/]/).pop() || '';
  const schema = VALID_WORKFLOW_CHOICES[basename];
  if (!schema) return { ok: true };

  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return { ok: true };
  for (const [key, allowed] of Object.entries(schema)) {
    if (inputs[key] !== undefined && inputs[key] !== null && inputs[key] !== '') {
      if (typeof inputs[key] !== 'string') {
        return {
          ok: false,
          status: 400,
          code: 'BAD_REQUEST',
          error: 'BAD_REQUEST',
          message: `Invalid ${key} for ${basename}. Allowed values: ${allowed.join(', ')}`
        };
      }
      const val = inputs[key].trim();
      if (!val || !allowed.includes(val)) {
        return {
          ok: false,
          status: 400,
          code: 'BAD_REQUEST',
          error: 'BAD_REQUEST',
          message: `Invalid ${key} "${val}" for ${basename}. Allowed values: ${allowed.join(', ')}`
        };
      }
    }
  }
  return { ok: true };
}

function validateWorkflowInputContract(workflowFile, inputs) {
  if (inputs !== undefined && (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs))) {
    return { ok: false, message: 'Workflow dispatch inputs must be a plain object.' };
  }
  const safeInputs = inputs ?? {};
  const keys = Object.keys(safeInputs);
  if (keys.length > MAX_GITHUB_WORKFLOW_INPUTS) {
    return { ok: false, message: `GitHub workflow_dispatch supports at most ${MAX_GITHUB_WORKFLOW_INPUTS} inputs (received ${keys.length} for ${workflowFile}).` };
  }
  const declared = DECLARED_WORKFLOW_INPUTS[workflowFile];
  const boolKeys = BOOLEAN_WORKFLOW_INPUTS[workflowFile];
  const normalizedInputs = { ...safeInputs };
  for (const key of keys) {
    if (declared && !declared.has(key)) {
      return { ok: false, message: `Undeclared workflow_dispatch input "${key}" for ${workflowFile}.` };
    }
    if (boolKeys?.has(key) && safeInputs[key] !== undefined && safeInputs[key] !== null && safeInputs[key] !== '') {
      const parsed = parseStrictWorkflowBoolean(safeInputs[key]);
      if (!parsed.ok) {
        return { ok: false, message: `Invalid boolean input "${key}" for ${workflowFile}. Allowed values: true, false, 1, 0.` };
      }
      normalizedInputs[key] = parsed.value;
    }
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(normalizedInputs), 'utf8');
  if (serializedBytes > MAX_GITHUB_WORKFLOW_INPUTS_BYTES) {
    return {
      ok: false,
      message: `GitHub workflow_dispatch inputs payload (${serializedBytes} bytes) exceeds the ${MAX_GITHUB_WORKFLOW_INPUTS_BYTES}-byte GitHub API limit for ${workflowFile}.`
    };
  }
  return { ok: true, normalizedInputs };
}

/**
 * Resolves GitHub API token and repository from Worker env or Node process.env.
 */
export function resolveGitHubAuth(env = null, { allowPat = false, defaultRepo = DEFAULT_GITHUB_REPOSITORY } = {}) {
  const procEnv = (typeof process !== 'undefined' && process?.env) ? process.env : {};
  const githubToken = (env && env.GITHUB_TOKEN)
    || (allowPat && env && env.GITHUB_PAT)
    || procEnv.GITHUB_TOKEN
    || (allowPat ? procEnv.GITHUB_PAT : null)
    || null;
  const githubRepo = (env && env.GITHUB_REPOSITORY)
    || procEnv.GITHUB_REPOSITORY
    || defaultRepo;

  const resolvedToken = githubToken ? String(githubToken).trim() : null;
  const resolvedRepo = String(githubRepo || defaultRepo).trim();
  return {
    token: resolvedToken,
    githubToken: resolvedToken,
    repo: resolvedRepo,
    githubRepo: resolvedRepo,
    authHeader: resolvedToken ? `Bearer ${resolvedToken}` : null
  };
}

/**
 * Dispatches a GitHub Actions workflow_dispatch event.
 */
export async function dispatchGitHubWorkflow(envOrOptions, maybeOptions = {}) {
  let env = envOrOptions;
  let options = maybeOptions;
  if (
    envOrOptions &&
    typeof envOrOptions === 'object' &&
    ('workflowFile' in envOrOptions || ('env' in envOrOptions && !('GITHUB_TOKEN' in envOrOptions)))
  ) {
    env = envOrOptions.env ?? null;
    options = envOrOptions;
  }

  const {
    workflowFile,
    ref = 'main',
    inputs = {},
    timeoutMs = 10000,
    userAgent = 'PAE-Fastify-Engine',
    allowPat = false,
    defaultRepo = DEFAULT_GITHUB_REPOSITORY
  } = options || {};

  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat, defaultRepo });
  const failDispatch = (status, msg, extra = {}) => ({
    ok: false, status, missingToken: false, hasToken: Boolean(githubToken), githubRepo, error: msg, errorText: msg, ...extra
  });
  if (!workflowFile) return failDispatch(400, 'Missing workflowFile for GitHub dispatch');

  const cleanWorkflow = String(workflowFile).trim();
  if (!/^[a-zA-Z0-9._-]+\.ya?ml$/i.test(cleanWorkflow) || cleanWorkflow.includes('..') || cleanWorkflow.includes('/')) {
    return failDispatch(400, 'Invalid workflowFile name for GitHub dispatch');
  }

  const choiceCheck = validateWorkflowChoiceInputs(cleanWorkflow, inputs);
  if (!choiceCheck.ok) return failDispatch(400, choiceCheck.message, { code: 'BAD_REQUEST' });

  const inputContract = validateWorkflowInputContract(cleanWorkflow, inputs);
  if (!inputContract.ok) return failDispatch(400, inputContract.message, { code: 'BAD_REQUEST' });

  if (!githubToken || !githubRepo) {
    const missingToken = !githubToken;
    return failDispatch(503, missingToken ? 'GITHUB_TOKEN_MISSING' : 'Missing GITHUB_REPOSITORY in environment', { code: 'GITHUB_TOKEN_MISSING', missingToken });
  }

  const cleanRepo = String(githubRepo).trim();
  const cleanRef = String(ref ?? '').trim() || 'main';
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(cleanRepo) || cleanRepo.includes('..')) {
    return failDispatch(400, 'Invalid GITHUB_REPOSITORY format for GitHub dispatch', { hasToken: true, githubRepo: cleanRepo });
  }
  if (!cleanRef || !/^[^\s?#\\]+$/.test(cleanRef) || cleanRef.includes('..')) {
    return failDispatch(400, 'Invalid git ref for GitHub dispatch', { hasToken: true, githubRepo: cleanRepo });
  }

  const dispatchUrl = `https://api.github.com/repos/${cleanRepo}/actions/workflows/${cleanWorkflow}/dispatches`;
  let ghRes;
  try {
    ghRes = await fetch(dispatchUrl, {
      method: 'POST',
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${githubToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ref: cleanRef,
        inputs: inputContract.normalizedInputs
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    return failDispatch(502, err?.message || 'GitHub workflow dispatch network error', { hasToken: true });
  }

  if (ghRes.ok || ghRes.status === 204) {
    await cancelResponseBody(ghRes);
    return {
      ok: true,
      status: ghRes.status,
      missingToken: false,
      hasToken: true,
      githubRepo,
      error: '',
      errorText: ''
    };
  }

  const errorText = await readBoundedResponseText(ghRes, 64 * 1024).catch(() => '');
  return {
    ok: false,
    status: ghRes.status,
    missingToken: false,
    hasToken: true,
    githubRepo,
    error: errorText || `GitHub API returned HTTP ${ghRes.status}`,
    errorText
  };
}

/**
 * Cancels an active GitHub Actions workflow run via POST /actions/runs/{run_id}/cancel.
 */
export async function cancelGitHubWorkflowRun(
  env,
  { runId, allowPat = true, timeoutMs = 10_000, userAgent = 'PAE-Fastify-Engine', defaultRepo = DEFAULT_GITHUB_REPOSITORY } = {}
) {
  const numericRunId = Number(runId);
  if (!Number.isInteger(numericRunId) || numericRunId <= 0) {
    const msg = 'Invalid GitHub Actions runId for workflow cancellation';
    return {
      ok: false,
      status: 400,
      missingToken: false,
      hasToken: false,
      error: msg
    };
  }

  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat, defaultRepo });
  if (!githubToken || !githubRepo) {
    const msg = 'Missing GITHUB_TOKEN or GITHUB_REPOSITORY in environment';
    return {
      ok: false,
      status: 400,
      missingToken: true,
      hasToken: Boolean(githubToken),
      githubRepo,
      error: msg
    };
  }

  const cleanRepo = String(githubRepo).trim();
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(cleanRepo) || cleanRepo.includes('..')) {
    const msg = 'Invalid GITHUB_REPOSITORY format for workflow cancellation';
    return {
      ok: false,
      status: 400,
      missingToken: false,
      hasToken: true,
      githubRepo: cleanRepo,
      error: msg
    };
  }

  const cancelUrl = `https://api.github.com/repos/${cleanRepo}/actions/runs/${numericRunId}/cancel`;
  let ghRes;
  try {
    ghRes = await fetch(cancelUrl, {
      method: 'POST',
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${githubToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const msg = err?.message || 'GitHub workflow cancel network error';
    return {
      ok: false,
      status: 502,
      missingToken: false,
      hasToken: true,
      githubRepo: cleanRepo,
      error: msg
    };
  }

  if (ghRes.ok || ghRes.status === 202 || ghRes.status === 409) {
    await cancelResponseBody(ghRes);
    return {
      ok: true,
      status: ghRes.status,
      alreadyCompleted: ghRes.status === 409,
      missingToken: false,
      hasToken: true,
      githubRepo: cleanRepo,
      error: ''
    };
  }

  const errorText = await readBoundedResponseText(ghRes, 64 * 1024).catch(() => '');
  return {
    ok: false,
    status: ghRes.status,
    missingToken: false,
    hasToken: true,
    githubRepo: cleanRepo,
    error: errorText || `GitHub cancel API returned HTTP ${ghRes.status}`
  };
}
