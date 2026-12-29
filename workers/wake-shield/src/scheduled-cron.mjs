/**
 * workers/wake-shield/src/scheduled-cron.mjs
 *
 * Layer-2 deterministic Cloudflare Cron Trigger handler (`17 1 * * *`) for PAE Overnight Turbo Train:
 * 1. Best-effort preemptive InstaBox VM wake (`force: true`) when both `INSTABOX_MACHINE_ID`
 *    and `INSTABOX_API_KEY` secrets are configured (never blocks GitHub dispatch on failure).
 * 2. Fail-closed validation of `GITHUB_TOKEN` / `GITHUB_PAT`, repository slug, git ref, and workflow file.
 * 3. Hardened GitHub Actions `workflow_dispatch` POST (`redirect: 'error'`, 10s `AbortSignal.timeout`,
 *    bounded stream read/cancel `<= 4096` chars, 1 transient retry honoring bounded `Retry-After <= 5s`,
 *    secret redaction on all logs/errors, and throwing on terminal failure so Cloudflare records failed runs).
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

function defaultSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectKnownSecrets(env) {
  const candidates = [
    env?.GITHUB_TOKEN,
    env?.GITHUB_PAT,
    env?.INSTABOX_API_KEY,
    env?.INSTABOX_MACHINE_ID,
    env?.API_SECRET_KEY,
    env?.SHIELD_PIN
  ];
  const unique = new Set();
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed.length >= 4) unique.add(trimmed);
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function redactSecrets(rawInput, knownSecrets = [], maxLen = MAX_LOG_MESSAGE_CHARS) {
  let out = String(rawInput ?? '').replace(/[\r\n\0\t]+/g, ' ').trim();
  if (!out) return '';
  for (const secret of knownSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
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

  const rawRepoInput = env?.GITHUB_REPOSITORY;
  const rawRepoStr = rawRepoInput === undefined || rawRepoInput === null ? '' : String(rawRepoInput);
  if (FORBIDDEN_CONTROL_RE.test(rawRepoStr)) {
    throw new Error('Scheduled overnight trigger misconfigured: GITHUB_REPOSITORY contains forbidden control characters.');
  }
  const repo = rawRepoStr.trim() || DEFAULT_GITHUB_REPOSITORY;
  if (!REPO_SLUG_RE.test(repo) || repo.includes('..')) {
    throw new Error('Scheduled overnight trigger misconfigured: invalid GITHUB_REPOSITORY format.');
  }

  const rawRefInput = env?.OVERNIGHT_WORKFLOW_REF;
  const rawRefStr = rawRefInput === undefined || rawRefInput === null ? '' : String(rawRefInput);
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

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isRedirectFetchError(err) {
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return /\bredirect/i.test(msg);
}

function computeRetryDelayMs(res, nowMs) {
  const retryAfterHeader = res?.headers?.get?.('Retry-After');
  const parsedSec = parseRetryAfterSeconds(retryAfterHeader, null, nowMs);
  if (parsedSec !== null) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedSec * 1000));
  }
  if (retryAfterHeader !== undefined && retryAfterHeader !== null && String(retryAfterHeader).trim() === '0') {
    return 0;
  }
  return DEFAULT_RETRY_DELAY_MS;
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
          if (value) {
            out += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
          }
        }
        out += decoder.decode();
      } finally {
        try { await reader.cancel(); } catch (_) {}
        try { reader.releaseLock(); } catch (_) {}
      }
      return out.length > maxChars ? out.slice(0, maxChars) : out;
    }
    if (typeof res.text === 'function' && !res.bodyUsed) {
      const txt = await res.text();
      return txt.length > maxChars ? txt.slice(0, maxChars) : txt;
    }
  } catch (_) {
    // Fall through to cancelBodySafely in finally
  } finally {
    await cancelBodySafely(res);
  }
  return '';
}

export async function handleScheduledOvernightTrigger(controller, env, ctx, options = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const knownSecrets = collectKnownSecrets(safeEnv);
  const getNowMs = typeof options?.nowMs === 'function'
    ? options.nowMs
    : (typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? () => options.nowMs : () => Date.now());
  const sleep = typeof options?.sleepImpl === 'function' ? options.sleepImpl : defaultSleep;
  const scheduledForUtc = resolveScheduledForUtc(controller, getNowMs());

  const machineId = normalizeEnvSecret(safeEnv.INSTABOX_MACHINE_ID);
  const instaboxApiKey = normalizeEnvSecret(safeEnv.INSTABOX_API_KEY);
  const hasInstaboxCreds = Boolean(machineId && instaboxApiKey);
  const hasGithubToken = Boolean(
    normalizeEnvSecret(safeEnv.GITHUB_TOKEN) || normalizeEnvSecret(safeEnv.GITHUB_PAT)
  );

  let config;
  try {
    config = resolveValidatedConfig(safeEnv, options);
  } catch (configErr) {
    console.error(JSON.stringify({
      component: 'wake-shield:scheduled-cron',
      event: 'scheduled_config_invalid',
      scheduledForUtc,
      has_github_token: hasGithubToken,
      has_instabox_creds: hasInstaboxCreds,
      message: redactSecrets(configErr?.message || 'Scheduled overnight trigger misconfigured.', knownSecrets)
    }));
    throw configErr;
  }
  const { githubToken, repo, ref, workflowFile } = config;

  console.log(JSON.stringify({
    component: 'wake-shield:scheduled-cron',
    event: 'scheduled_trigger_started',
    scheduledForUtc,
    repo,
    ref,
    workflowFile,
    has_instabox_creds: hasInstaboxCreds
  }));

  // Step 1: Best-effort preemptive InstaBox wake when BOTH machine ID and API key are present.
  // Any wake failure or rejection MUST NEVER prevent dispatching the GitHub Actions orchestrator.
  let wakeAttempted = false;
  let wakeResult = null;
  if (hasInstaboxCreds) {
    wakeAttempted = true;
    try {
      wakeResult = await triggerInstaBoxWake(machineId, instaboxApiKey, { force: true });
    } catch (wakeErr) {
      console.error(JSON.stringify({
        component: 'wake-shield:scheduled-cron',
        event: 'instabox_prewake_error',
        message: redactSecrets(wakeErr?.message || 'InstaBox pre-wake failed', knownSecrets)
      }));
    }
  }

  // Step 2: Dispatch overnight-orchestrator.yml with strict HTTP hygiene & 1 transient retry.
  const dispatchUrl = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`;
  const payloadJson = JSON.stringify({
    ref,
    inputs: {
      workspace_id: 'all',
      trigger_origin: 'wake_shield_cron',
      scheduled_for_utc: scheduledForUtc
    }
  });

  let lastStatus = 0;
  let lastDetail = '';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res = null;
    try {
      res = await fetch(dispatchUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${githubToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'PAE-Wake-Shield-Cron',
          'Content-Type': 'application/json'
        },
        body: payloadJson,
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS)
      });
    } catch (err) {
      lastStatus = 0;
      lastDetail = redactSecrets(err?.message || 'Network error dispatching GitHub workflow', knownSecrets);
      const canRetry = attempt < MAX_ATTEMPTS && !isRedirectFetchError(err);
      if (canRetry) {
        const delayMs = DEFAULT_RETRY_DELAY_MS;
        console.warn(JSON.stringify({
          component: 'wake-shield:scheduled-cron', event: 'github_dispatch_retry',
          attempt, httpStatus: 0, delayMs, repo, workflowFile, ref, message: lastDetail
        }));
        await sleep(delayMs);
        continue;
      }
      console.error(JSON.stringify({
        component: 'wake-shield:scheduled-cron', event: 'github_dispatch_failed',
        attempt, httpStatus: 0, repo, workflowFile, ref, message: lastDetail
      }));
      throw new Error(`Scheduled overnight dispatch failed (network error after ${attempt} attempt(s)): ${lastDetail}`);
    }

    if (res.ok || res.status === 204) {
      await cancelBodySafely(res);
      const result = {
        ok: true,
        status: res.status,
        attempts: attempt,
        repo,
        ref,
        workflowFile,
        scheduledForUtc,
        wakeAttempted,
        wakeTriggered: Boolean(wakeResult?.triggered),
        wakePhase: wakeResult?.phase || null
      };
      console.log(JSON.stringify({
        component: 'wake-shield:scheduled-cron',
        event: 'github_dispatch_succeeded',
        status: result.status,
        attempts: result.attempts,
        repo,
        ref,
        workflowFile,
        scheduledForUtc,
        wakeAttempted: result.wakeAttempted,
        wakeTriggered: result.wakeTriggered,
        wakePhase: result.wakePhase ? redactSecrets(result.wakePhase, knownSecrets, 64) : null
      }));
      return result;
    }

    lastStatus = Number(res.status) || 0;
    const rawErrBody = await readBoundedTextSafely(res, MAX_ERROR_BODY_CHARS);
    lastDetail = redactSecrets(rawErrBody || `GitHub API returned HTTP ${lastStatus}`, knownSecrets);

    if (attempt < MAX_ATTEMPTS && isRetryableStatus(lastStatus)) {
      const delayMs = computeRetryDelayMs(res, getNowMs());
      console.warn(JSON.stringify({
        component: 'wake-shield:scheduled-cron', event: 'github_dispatch_retry',
        attempt, httpStatus: lastStatus, delayMs, repo, workflowFile, ref
      }));
      await sleep(delayMs);
      continue;
    }

    console.error(JSON.stringify({
      component: 'wake-shield:scheduled-cron', event: 'github_dispatch_failed',
      attempt, httpStatus: lastStatus, repo, workflowFile, ref, message: lastDetail
    }));
    throw new Error(`Scheduled overnight dispatch failed with HTTP ${lastStatus} after ${attempt} attempt(s): ${lastDetail}`);
  }

  throw new Error(`Scheduled overnight dispatch failed with HTTP ${lastStatus}: ${lastDetail}`);
}
