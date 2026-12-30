/**
 * workers/wake-shield/src/scheduled-cron.mjs
 *
 * Layer-2 deterministic Cloudflare Cron Trigger handler (`17 1 * * *`) for PAE Overnight Turbo Train:
 * 1. Best-effort preemptive InstaBox VM wake (`force: true`) when both `INSTABOX_MACHINE_ID`
 *    and `INSTABOX_API_KEY` secrets are configured (never blocks GitHub dispatch on failure).
 * 2. Fail-closed validation of `GITHUB_TOKEN` / `GITHUB_PAT`, repository slug, git ref, and workflow file.
 * 3. Hardened GitHub Actions `workflow_dispatch` POST (`redirect: 'error'`, defense-in-depth `3xx` block,
 *    10s `AbortSignal.timeout`, bounded stream read/cancel `<= 4096` chars, 1 transient retry honoring
 *    bounded `Retry-After <= 5s`, full secret redaction, and throwing on terminal failure).
 */

import { cancelBodySafely, parseRetryAfterSeconds } from './crypto-auth.mjs';
import { triggerInstaBoxWake } from './origin-proxy.mjs';

const DEFAULT_GITHUB_REPOSITORY = 'sayfedin-star/pin-arbitrage-engine';
const DEFAULT_OVERNIGHT_WORKFLOW_REF = 'main';
const DEFAULT_OVERNIGHT_WORKFLOW_FILE = 'overnight-orchestrator.yml';
const DISPATCH_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_AFTER_MS = 5000;
const MAX_ERROR_BODY_CHARS = 4096;
const MAX_LOG_MESSAGE_CHARS = 512;

const FORBIDDEN_CONTROL_RE = /[\r\n\0]/;
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ya?ml$/i;
const SECRET_FIELD_NAMES = [
  'authorization', 'x-api-key', 'x_api_key', 'api_secret_key', 'api-secret-key',
  'api_key', 'api-key', 'apikey', 'github_token', 'github-token', 'github_pat', 'github-pat',
  'instabox_api_key', 'instabox-api-key', 'instabox_machine_id', 'instabox-machine-id',
  'shield_pin', 'shield-pin', 'password', 'secret', 'token'
].join('|');
const SECRET_KV_RE = new RegExp(
  `\\b((?:${SECRET_FIELD_NAMES})["']?\\s*[=:]\\s*)(?!["']?\\[REDACTED(?:_[A-Z0-9_]+)?\\])(?:(["'])(?:(?!\\2)[^\\r\\n])+(?:\\2|$)|[^\\s,;'"&})\\]]+)`,
  'gi'
);

const defaultSleep = (ms) => (!Number.isFinite(ms) || ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);
const isRedirectFetchError = (err) => /redirect/i.test(`${err?.message || ''} ${err?.cause?.message || ''} ${err?.code || ''} ${err?.cause?.code || ''}`);

function collectKnownSecrets(env) {
  const unique = new Set();
  for (const val of [env?.GITHUB_TOKEN, env?.GITHUB_PAT, env?.INSTABOX_API_KEY, env?.INSTABOX_MACHINE_ID, env?.API_SECRET_KEY, env?.SHIELD_PIN]) {
    if (typeof val === 'string' && val.trim().length >= 4) unique.add(val.trim());
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function redactSecrets(rawInput, knownSecrets = [], maxLen = MAX_LOG_MESSAGE_CHARS) {
  let out = String(rawInput ?? '').replace(/[\r\n\0\t]+/g, ' ').trim();
  if (!out) return '';
  for (const secret of knownSecrets) if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  out = out
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[^\s,'";)}\]]+/gi, 'Bearer [REDACTED]')
    .replace(/\btoken\s+[^\s,'";)}\]]+/gi, 'token [REDACTED]')
    .replace(SECRET_KV_RE, (_m, prefix, quote) => (quote ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`));
  return out.length > maxLen ? `${out.slice(0, maxLen - 3)}...` : out;
}

function normalizeEnvSecret(val) {
  if (val === undefined || val === null) return '';
  const str = String(val);
  return FORBIDDEN_CONTROL_RE.test(str) ? '' : str.trim();
}

function resolveValidatedConfig(env, options) {
  const rawGhToken = env?.GITHUB_TOKEN === undefined || env?.GITHUB_TOKEN === null ? '' : String(env.GITHUB_TOKEN);
  const rawGhPat = env?.GITHUB_PAT === undefined || env?.GITHUB_PAT === null ? '' : String(env.GITHUB_PAT);
  if (FORBIDDEN_CONTROL_RE.test(rawGhToken) || FORBIDDEN_CONTROL_RE.test(rawGhPat)) {
    throw new Error('Scheduled overnight trigger misconfigured: GITHUB_TOKEN contains forbidden control characters.');
  }
  const githubToken = rawGhToken.trim() || rawGhPat.trim();
  if (!githubToken) {
    throw new Error('Scheduled overnight trigger misconfigured: GITHUB_TOKEN (or GITHUB_PAT) secret is required.');
  }

  const rawRepoStr = env?.GITHUB_REPOSITORY === undefined || env?.GITHUB_REPOSITORY === null ? '' : String(env.GITHUB_REPOSITORY);
  if (FORBIDDEN_CONTROL_RE.test(rawRepoStr)) {
    throw new Error('Scheduled overnight trigger misconfigured: GITHUB_REPOSITORY contains forbidden control characters.');
  }
  const repo = rawRepoStr.trim() || DEFAULT_GITHUB_REPOSITORY;
  if (!REPO_SLUG_RE.test(repo) || repo.includes('..')) {
    throw new Error('Scheduled overnight trigger misconfigured: invalid GITHUB_REPOSITORY format.');
  }

  const rawRefStr = env?.OVERNIGHT_WORKFLOW_REF === undefined || env?.OVERNIGHT_WORKFLOW_REF === null ? '' : String(env.OVERNIGHT_WORKFLOW_REF);
  if (FORBIDDEN_CONTROL_RE.test(rawRefStr)) {
    throw new Error('Scheduled overnight trigger misconfigured: OVERNIGHT_WORKFLOW_REF contains forbidden control characters.');
  }
  const ref = rawRefStr.trim() || DEFAULT_OVERNIGHT_WORKFLOW_REF;
  if (!GIT_REF_RE.test(ref) || ref.includes('..') || ref.includes('/')) {
    throw new Error('Scheduled overnight trigger misconfigured: invalid OVERNIGHT_WORKFLOW_REF value.');
  }

  const rawWfInput = options?.workflowFile ?? env?.OVERNIGHT_WORKFLOW_FILE;
  const rawWfStr = rawWfInput === undefined || rawWfInput === null ? '' : String(rawWfInput);
  if (FORBIDDEN_CONTROL_RE.test(rawWfStr)) {
    throw new Error('Scheduled overnight trigger misconfigured: workflowFile contains forbidden control characters.');
  }
  const workflowFile = rawWfStr.trim() || DEFAULT_OVERNIGHT_WORKFLOW_FILE;
  if (!WORKFLOW_FILE_RE.test(workflowFile) || workflowFile.includes('..') || workflowFile.includes('/')) {
    throw new Error('Scheduled overnight trigger misconfigured: invalid workflowFile name.');
  }

  return { githubToken, repo, ref, workflowFile };
}

export function isScheduledCronReady(env, options = {}) {
  try {
    resolveValidatedConfig(env && typeof env === 'object' ? env : {}, options && typeof options === 'object' ? options : {});
    return true;
  } catch (_) {
    return false;
  }
}

function resolveScheduledForUtc(controller, nowMs) {
  const scheduledTime = controller?.scheduledTime;
  if (typeof scheduledTime === 'number' && Number.isFinite(scheduledTime) && scheduledTime > 0) {
    const dt = new Date(scheduledTime);
    if (!Number.isNaN(dt.getTime())) return dt.toISOString();
  }
  const fallbackMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(fallbackMs).toISOString();
}

function computeRetryDelayMs(res, nowMs) {
  const hdr = res?.headers?.get?.('Retry-After');
  const parsedSec = parseRetryAfterSeconds(hdr, null, nowMs);
  if (parsedSec !== null) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedSec * 1000));
  return (hdr !== undefined && hdr !== null && String(hdr).trim() === '0') ? 0 : DEFAULT_RETRY_DELAY_MS;
}

async function readBoundedTextSafely(res, maxChars = MAX_ERROR_BODY_CHARS) {
  if (!res) return '';
  try {
    if (res.body && typeof res.body.getReader === 'function' && !res.bodyUsed) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let out = '';
      try {
        while (out.length < maxChars) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) out += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
        }
        out += decoder.decode();
      } finally {
        try { await reader.cancel(); } catch (_) {}
        try { reader.releaseLock(); } catch (_) {}
      }
      return out.length > maxChars ? out.slice(0, maxChars) : out;
    }
    if (typeof res.text === 'function' && !res.bodyUsed) return (await res.text()).slice(0, maxChars);
  } catch (_) {} finally {
    await cancelBodySafely(res);
  }
  return '';
}

export async function dispatchOvernightWorkflow({
  githubToken, repo = DEFAULT_GITHUB_REPOSITORY, ref = DEFAULT_OVERNIGHT_WORKFLOW_REF,
  workflowFile = DEFAULT_OVERNIGHT_WORKFLOW_FILE, scheduledForUtc = '',
  knownSecrets = [], fetchImpl = globalThis.fetch, sleepImpl = defaultSleep, nowMs = Date.now
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const sleep = typeof sleepImpl === 'function' ? sleepImpl : defaultSleep;
  const getNowMs = typeof nowMs === 'function' ? nowMs : (typeof nowMs === 'number' && Number.isFinite(nowMs) ? () => nowMs : () => Date.now());
  const secretSet = new Set(Array.isArray(knownSecrets) ? knownSecrets.filter((s) => typeof s === 'string' && s.length >= 4) : []);
  if (typeof githubToken === 'string' && githubToken.trim().length >= 4) secretSet.add(githubToken.trim());
  const secretsList = [...secretSet].sort((a, b) => b.length - a.length);
  const dispatchUrl = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`;
  const payloadJson = JSON.stringify({
    ref, inputs: { workspace_id: 'all', trigger_origin: 'wake_shield_cron', scheduled_for_utc: scheduledForUtc || new Date(getNowMs()).toISOString() }
  });
  const headers = {
    Accept: 'application/vnd.github+json', Authorization: `Bearer ${githubToken}`,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'PAE-Wake-Shield-Cron', 'Content-Type': 'application/json'
  };

  let lastStatus = 0;
  let lastDetail = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res = null;
    try {
      res = await doFetch(dispatchUrl, { method: 'POST', redirect: 'error', headers, body: payloadJson, signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS) });
    } catch (err) {
      lastStatus = 0;
      lastDetail = redactSecrets(err?.message || 'Network error dispatching GitHub workflow', secretsList);
      const redirectErr = isRedirectFetchError(err);
      if (attempt < MAX_ATTEMPTS && !redirectErr) {
        console.warn(JSON.stringify({ component: 'wake-shield:scheduled-cron', event: 'github_dispatch_retry', attempt, httpStatus: 0, delayMs: DEFAULT_RETRY_DELAY_MS, repo, workflowFile, ref, message: lastDetail }));
        await sleep(DEFAULT_RETRY_DELAY_MS);
        continue;
      }
      const errorName = String(err?.name || 'Error').slice(0, 64);
      const errorCode = redirectErr ? 'FETCH_REDIRECT_ERROR' : 'NETWORK_ERROR';
      console.error(JSON.stringify({ component: 'wake-shield:scheduled-cron', event: 'github_dispatch_failed', attempt, httpStatus: 0, status: 0, error_name: errorName, error_code: errorCode, repo, workflowFile, ref, message: lastDetail, detail: lastDetail }));
      return { dispatched: false, ok: false, status: 0, attempts: attempt, error: lastDetail, error_code: errorCode, error_name: errorName };
    }

    if (res.ok || res.status === 204) { await cancelBodySafely(res); return { dispatched: true, ok: true, status: res.status, attempts: attempt }; }
    if (res.status >= 300 && res.status < 400) {
      await cancelBodySafely(res);
      console.error(JSON.stringify({ component: 'wake-shield:scheduled-cron', event: 'wake_shield_github_dispatch_redirect_blocked', httpStatus: res.status, status: res.status, attempt, error_code: 'REDIRECT_BLOCKED', repo, workflowFile, ref }));
      return { dispatched: false, ok: false, status: res.status, attempts: attempt, error: 'http_3xx_redirect_rejected', error_code: 'REDIRECT_BLOCKED', kind: 'redirect' };
    }

    lastStatus = Number(res.status) || 0;
    lastDetail = redactSecrets((await readBoundedTextSafely(res, MAX_ERROR_BODY_CHARS)) || `GitHub API returned HTTP ${lastStatus}`, secretsList);
    if (attempt < MAX_ATTEMPTS && isRetryableStatus(lastStatus)) {
      const delayMs = computeRetryDelayMs(res, getNowMs());
      console.warn(JSON.stringify({ component: 'wake-shield:scheduled-cron', event: 'github_dispatch_retry', attempt, httpStatus: lastStatus, delayMs, repo, workflowFile, ref }));
      await sleep(delayMs);
      continue;
    }

    const errorCode = lastStatus ? `HTTP_${lastStatus}` : 'NETWORK_ERROR';
    console.error(JSON.stringify({ component: 'wake-shield:scheduled-cron', event: 'github_dispatch_failed', attempt, httpStatus: lastStatus, status: lastStatus, error_name: 'HttpError', error_code: errorCode, repo, workflowFile, ref, message: lastDetail, detail: lastDetail }));
    return { dispatched: false, ok: false, status: lastStatus, attempts: attempt, error: lastDetail, error_code: errorCode, error_name: 'HttpError' };
  }
  return { dispatched: false, ok: false, status: lastStatus, attempts: MAX_ATTEMPTS, error: lastDetail, error_code: lastStatus ? `HTTP_${lastStatus}` : 'NETWORK_ERROR', error_name: 'HttpError' };
}

export async function handleScheduledOvernightTrigger(controller, env, ctx, options = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const knownSecrets = collectKnownSecrets(safeEnv);
  const getNowMs = typeof options?.nowMs === 'function'
    ? options.nowMs
    : (typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? () => options.nowMs : () => Date.now());
  const scheduledForUtc = resolveScheduledForUtc(controller, getNowMs());

  const machineId = normalizeEnvSecret(safeEnv.INSTABOX_MACHINE_ID);
  const instaboxApiKey = normalizeEnvSecret(safeEnv.INSTABOX_API_KEY);
  const hasInstaboxCreds = Boolean(machineId && instaboxApiKey);
  const hasGithubToken = Boolean(normalizeEnvSecret(safeEnv.GITHUB_TOKEN) || normalizeEnvSecret(safeEnv.GITHUB_PAT));

  let config;
  try {
    config = resolveValidatedConfig(safeEnv, options);
  } catch (configErr) {
    console.error(JSON.stringify({
      component: 'wake-shield:scheduled-cron', event: 'scheduled_config_invalid', scheduledForUtc,
      has_github_token: hasGithubToken, has_instabox_creds: hasInstaboxCreds,
      message: redactSecrets(configErr?.message || 'Scheduled overnight trigger misconfigured.', knownSecrets)
    }));
    throw configErr;
  }
  const { githubToken, repo, ref, workflowFile } = config;

  console.log(JSON.stringify({
    component: 'wake-shield:scheduled-cron', event: 'scheduled_trigger_started',
    scheduledForUtc, repo, ref, workflowFile, has_instabox_creds: hasInstaboxCreds
  }));

  // Step 1: Best-effort preemptive InstaBox wake when BOTH machine ID and API key are present.
  let wakeAttempted = false;
  let wakeResult = null;
  if (hasInstaboxCreds) {
    wakeAttempted = true;
    try {
      wakeResult = await triggerInstaBoxWake(machineId, instaboxApiKey, { force: true });
    } catch (wakeErr) {
      console.error(JSON.stringify({
        component: 'wake-shield:scheduled-cron', event: 'instabox_prewake_error',
        message: redactSecrets(wakeErr?.message || 'InstaBox pre-wake failed', knownSecrets)
      }));
    }
  }

  // Step 2: Dispatch overnight-orchestrator.yml with strict HTTP hygiene & 1 transient retry.
  const dispatch = await dispatchOvernightWorkflow({
    githubToken, repo, ref, workflowFile, scheduledForUtc, knownSecrets,
    fetchImpl: options?.fetchImpl, sleepImpl: options?.sleepImpl, nowMs: getNowMs
  });

  if (dispatch.dispatched) {
    const result = {
      ok: true, status: dispatch.status, attempts: dispatch.attempts, repo, ref, workflowFile, scheduledForUtc,
      wakeAttempted, wakeTriggered: Boolean(wakeResult?.triggered), wakePhase: wakeResult?.phase || null
    };
    console.log(JSON.stringify({
      component: 'wake-shield:scheduled-cron', event: 'github_dispatch_succeeded',
      status: result.status, attempts: result.attempts, repo, ref, workflowFile, scheduledForUtc,
      wakeAttempted: result.wakeAttempted, wakeTriggered: result.wakeTriggered,
      wakePhase: result.wakePhase ? redactSecrets(result.wakePhase, knownSecrets, 64) : null
    }));
    return result;
  }

  if (dispatch.status === 0) {
    throw new Error(`Scheduled overnight dispatch failed (network error after ${dispatch.attempts} attempt(s)): ${dispatch.error}`);
  }
  throw new Error(`Scheduled overnight dispatch failed with HTTP ${dispatch.status} after ${dispatch.attempts} attempt(s): ${dispatch.error}`);
}
