#!/usr/bin/env node

/**
 * scripts/ci-deploy-webhook.mjs
 *
 * Bare-Node 22 authenticated deploy webhook client for `.github/workflows/ci.yml` Step 3
 * (0 third-party imports; reads `VPS_DEPLOY_HOOK_URL` & `API_SECRET_KEY` strictly from
 * `process.env` so zero secrets ever enter `curl` argv or `/proc/<pid>/cmdline`).
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

function collectWebhookSecretFragments(webhookUrl) {
  const raw = String(webhookUrl || '').trim();
  if (!raw) return [];
  const fragments = new Set([raw]);
  try {
    const parsed = new URL(raw);
    fragments.add(parsed.href);
    if (parsed.username) fragments.add(parsed.username);
    if (parsed.password) fragments.add(parsed.password);
    if (parsed.pathname && parsed.pathname.length > 1) {
      fragments.add(parsed.pathname);
      for (const seg of parsed.pathname.split('/')) {
        if (seg.length >= 6) fragments.add(seg);
      }
    }
    if (parsed.search && parsed.search.length > 1) {
      fragments.add(parsed.search);
      for (const [, val] of parsed.searchParams.entries()) {
        if (val && val.length >= 4) fragments.add(val);
      }
    }
  } catch (_) {}
  return [...fragments].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
}

export function redactDeployWebhookText(text, { apiSecretKey = '', webhookUrl = '', maxLen = 300 } = {}) {
  let out = redactCredentialSecrets(String(text ?? ''));
  const secretList = collectWebhookSecretFragments(webhookUrl);
  const cleanKey = String(apiSecretKey || '');
  if (cleanKey.length >= 4) secretList.push(cleanKey);
  secretList.sort((a, b) => b.length - a.length);
  for (const frag of secretList) {
    if (out.includes(frag)) out = out.split(frag).join('[REDACTED]');
  }
  return out.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
}

export function validateDeployWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('VPS_DEPLOY_HOOK_URL is required (fail-closed).');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('VPS_DEPLOY_HOOK_URL is not a valid URL — aborting deploy (fail-closed).');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:') {
    throw new Error(`VPS_DEPLOY_HOOK_URL must use https: (got "${proto}") — refusing non-HTTPS webhook deploy (fail-closed).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing VPS_DEPLOY_HOOK_URL with embedded URL credentials (fail-closed).');
  }
  return parsed;
}

async function cancelResponseBody(res) {
  try {
    if (res?.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch (_) {}
}

async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BODY_BYTES) {
  if (!res) return '';
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.trunc(Number(maxBytes)) : MAX_RESPONSE_BODY_BYTES;
  const rawLen = typeof res?.headers?.get === 'function' ? res.headers.get('content-length') : null;
  if (rawLen !== null && rawLen !== '' && Number.isFinite(Number(rawLen)) && Number(rawLen) > limit) {
    await cancelResponseBody(res);
    throw new Error(`HTTP response body exceeded max limit (${Number(rawLen)} > ${limit} bytes)`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = value instanceof Uint8Array
          ? value
          : (typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value));
        totalBytes += buf.byteLength;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response body exceeded max limit (${totalBytes} > ${limit} bytes)`);
        }
        chunks.push(buf);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks, totalBytes));
  }
  if (typeof res.text === 'function') {
    const text = String((await res.text()) ?? '');
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw new Error(`HTTP response body exceeded max limit (> ${limit} bytes)`);
    }
    return text;
  }
  return '';
}

export async function runCiDeployWebhook({
  env = process.env,
  fetchImpl = globalThis.fetch,
  logger = console,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const logOut = (msg) => (typeof logger?.log === 'function' ? logger.log(msg) : undefined);
  const logErr = (msg) => (typeof logger?.error === 'function' ? logger.error(msg) : logOut(msg));

  const rawWebhookUrl = String(sourceEnv.VPS_DEPLOY_HOOK_URL || '').trim();
  const apiSecretKey = String(sourceEnv.API_SECRET_KEY || '').trim();
  const expectedSha = String(sourceEnv.EXPECTED_COMMIT_SHA || '').trim();
  const ref = String(sourceEnv.GITHUB_REF || '').trim() || 'refs/heads/main';
  const repository = String(sourceEnv.GITHUB_REPOSITORY || '').trim();
  const payload = { expected_sha: expectedSha, commit_sha: expectedSha, ref, repository };
  const redact = (s) => redactDeployWebhookText(s, { apiSecretKey, webhookUrl: rawWebhookUrl, maxLen: 300 });

  let parsedUrl;
  try {
    parsedUrl = validateDeployWebhookUrl(rawWebhookUrl);
  } catch (err) {
    const msg = redact(err?.message || String(err));
    logErr(`❌ ${msg}`);
    return { ok: false, status: 0, error: msg, payload };
  }

  if (!apiSecretKey) {
    const msg = 'API_SECRET_KEY secret is required to authenticate VPS_DEPLOY_HOOK_URL — aborting deploy (fail-closed).';
    logErr(`❌ ${msg}`);
    return { ok: false, status: 0, error: msg, payload };
  }

  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.trunc(Number(timeoutMs))
    : DEFAULT_TIMEOUT_MS;

  logOut(`🚀 Deploying commit ${expectedSha || 'unknown'} to 24/7 VPS via authenticated webhook...`);

  let res = null;
  try {
    res = await fetchImpl(parsedUrl.href, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiSecretKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(effectiveTimeoutMs)
    });
    const status = Number(res?.status || 0);
    if (!res?.ok) {
      let bodySnippet = '';
      try {
        bodySnippet = redact(await readBoundedResponseText(res, MAX_RESPONSE_BODY_BYTES));
      } catch (readErr) {
        bodySnippet = redact(readErr?.message || String(readErr));
      }
      const msg = `Deploy webhook failed with HTTP ${status}${bodySnippet ? `: ${bodySnippet}` : ''}`;
      logErr(`❌ ${msg}`);
      return { ok: false, status, error: msg, payload };
    }
    await cancelResponseBody(res);
    logOut(`✅ Deploy webhook succeeded (HTTP ${status}).`);
    return { ok: true, status, payload };
  } catch (err) {
    const causeMsg = err?.cause?.message ? ` (${err.cause.message})` : '';
    const msg = redact(`Deploy webhook request error: ${err?.message || String(err)}${causeMsg}`);
    logErr(`❌ ${msg}`);
    return { ok: false, status: 0, error: msg, payload };
  } finally {
    await cancelResponseBody(res);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCiDeployWebhook({ env: process.env })
    .then((res) => { process.exit(res?.ok ? 0 : 1); })
    .catch((err) => {
      const msg = redactDeployWebhookText(err?.message || String(err), {
        apiSecretKey: process.env.API_SECRET_KEY,
        webhookUrl: process.env.VPS_DEPLOY_HOOK_URL
      });
      console.error(`❌ Unexpected deploy webhook error: ${msg}`);
      process.exit(1);
    });
}
