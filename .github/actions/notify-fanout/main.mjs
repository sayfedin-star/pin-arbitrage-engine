#!/usr/bin/env node

/**
 * .github/actions/notify-fanout/main.mjs
 *
 * Bare Node 24 action entrypoint (zero third-party deps, zero node_modules, ubuntu-slim compatible).
 * Consolidates non-fatal authenticated POST notifications for VPS post-crawl fan-out,
 * global/scoped cache invalidation, and server-authenticated scheduled triggers.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const RETRYABLE_STATUSES = new Set([0, 502, 503, 504]);

function readActionInput(env, hyphenName, fallback = '') {
  const upperHyphen = `INPUT_${hyphenName.toUpperCase()}`;
  const upperUnder = `INPUT_${hyphenName.toUpperCase().replace(/-/g, '_')}`;
  const raw = env[upperHyphen] ?? env[upperUnder];
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  return trimmed === '' ? fallback : trimmed;
}

function parseScopesInput(rawScopes) {
  const str = String(rawScopes || '').trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((s) => String(s || '').trim()).filter(Boolean);
  }
  return str.split(',').map((s) => s.trim()).filter(Boolean);
}

function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function redactSecret(text, secret) {
  const s = String(text || '');
  if (!secret || secret.length < 4) return s;
  return s.split(secret).join('***');
}

export function buildNotifyPayloadForTest(env = process.env) {
  const payload = {};
  const source = readActionInput(env, 'source', '');
  const eventName = readActionInput(env, 'event', '');
  const scopes = parseScopesInput(readActionInput(env, 'scopes', ''));
  const workspaceId = readActionInput(env, 'workspace-id', '');
  const workspaceIdMode = readActionInput(env, 'workspace-id-mode', 'positive-int').toLowerCase();
  const folderId = readActionInput(env, 'folder-id', '');
  const intakeBatchId = readActionInput(env, 'intake-batch-id', '');
  const runId = readActionInput(env, 'run-id', '');

  if (source) payload.source = source;
  if (eventName) payload.event = eventName;
  if (scopes.length > 0) payload.scopes = scopes;
  if (workspaceId) {
    if (workspaceIdMode === 'raw') {
      payload.workspace_id = workspaceId;
    } else if (POSITIVE_INT_RE.test(workspaceId)) {
      payload.workspace_id = Number(workspaceId);
    }
  }
  if (POSITIVE_INT_RE.test(folderId)) payload.folder_id = Number(folderId);
  if (intakeBatchId) payload.intake_batch_id = intakeBatchId;
  if (POSITIVE_INT_RE.test(runId)) payload.run_id = Number(runId);
  return payload;
}

export async function runNotifyFanoutForTest({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = console,
  retryBackoffMs = 5000
} = {}) {
  const label = readActionInput(env, 'label', 'VPS post-crawl fan-out');
  const apiSecretKey = readActionInput(env, 'api-secret-key', '');
  if (!apiSecretKey) {
    logger.log(`⚠️ API_SECRET_KEY secret is not configured — skipping ${label}.`);
    return { ok: true, skipped: true, status: 0, attempts: 0, targetUrl: '', payload: null };
  }

  const rawBaseUrl = readActionInput(env, 'app-public-url', '');
  if (!rawBaseUrl) {
    logger.log(`⚠️ APP_PUBLIC_URL is empty — skipping ${label}.`);
    return { ok: false, skipped: true, status: 0, attempts: 0, targetUrl: '', payload: null };
  }

  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const rawEndpoint = readActionInput(env, 'endpoint', '/api/cache/post-crawl-fanout');
  const endpoint = rawEndpoint.startsWith('/') ? rawEndpoint : `/${rawEndpoint}`;
  const targetUrl = `${baseUrl}${endpoint}`;
  const authHeader = readActionInput(env, 'auth-header', 'x-api-key').toLowerCase();
  const timeoutSeconds = clampInt(readActionInput(env, 'timeout-seconds', '25'), 25, 1, 180);
  const maxAttempts = clampInt(readActionInput(env, 'max-attempts', '3'), 3, 1, 5);
  const payload = buildNotifyPayloadForTest(env);

  const headers = { 'Content-Type': 'application/json' };
  if (authHeader === 'authorization') {
    headers.Authorization = `Bearer ${apiSecretKey}`;
  } else {
    headers['x-api-key'] = apiSecretKey;
  }

  let status = 0;
  let lastSnippet = '';
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    status = 0;
    lastSnippet = '';
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutSeconds * 1000)
      });
      status = Number(res?.status || 0);
      if (status < 200 || status >= 300) {
        const bodyText = typeof res?.text === 'function' ? await res.text().catch(() => '') : '';
        lastSnippet = redactSecret(bodyText, apiSecretKey).slice(0, 200);
      }
    } catch (err) {
      status = 0;
      lastSnippet = redactSecret(err?.message || String(err), apiSecretKey).slice(0, 200);
    }

    const codeStr = status === 0 ? '000' : String(status);
    logger.log(`Attempt ${attempt}/${maxAttempts}: ${label} (${targetUrl}) returned HTTP ${codeStr}.`);

    if (RETRYABLE_STATUSES.has(status) && attempt < maxAttempts) {
      await sleepImpl(attempt * retryBackoffMs);
      continue;
    }
    break;
  }

  if (status < 200 || status >= 300) {
    logger.log(`⚠️ Non-2xx response from ${label} (non-fatal): ${lastSnippet}`);
  }

  return {
    ok: status >= 200 && status < 300,
    skipped: false,
    status,
    attempts,
    targetUrl,
    payload
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runNotifyFanoutForTest({ env: process.env })
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.warn('⚠️ Unexpected error in notify-fanout action (non-fatal):', err?.message || String(err));
      process.exit(0);
    });
}
