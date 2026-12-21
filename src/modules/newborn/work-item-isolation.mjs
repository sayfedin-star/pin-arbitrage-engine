/**
 * src/modules/newborn/work-item-isolation.mjs
 *
 * Layer-4a Per-Work-Item Poison-Pill Isolation & Chunk Outcome Persistence (`< 200 NL`):
 * - Always rethrows fatal PG SQL errors (`isFatalPgSqlError`) and aborts (`signal?.aborted`).
 * - Leaves transient upstream failures (`CIRCUIT_BREAKER_OPEN`, HTTP 429/403/5xx, network
 *   timeouts / `fetch failed` socket drops) `'pending'` so auto-resume retries them cleanly.
 * - Isolates deterministic per-item poison errors (local request `TypeError` via
 *   `isLocalClientRequestTypeError`, `RangeError`, `URIError`, malformed payload/argument errors),
 *   records redacted metadata, marks them `'failed'` in `newborn_run_work_items`, and lets
 *   sibling work items on the shard complete.
 */

import {
  isFatalPgSqlError,
  isTransientPgConnectionError,
  isStatementTimeoutError,
  isRetryablePgLockError
} from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { CircuitBreakerOpenError, isLocalClientRequestTypeError } from '../../core/pinterest/client.mjs';
import { isTimeoutError } from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  normalizeWorkItemKey,
  markWorkItemsCompleted,
  markWorkItemsFailed
} from './work-items-repo.mjs';

const TRANSIENT_NETWORK_MSG_RE = /^fetch failed\b|network error|socket hang up|terminated|other side closed|premature close|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|EPIPE|UND_ERR_|rate limit|too many requests/i;
const TRANSIENT_NET_CODE_RE = /^(?:E[A-Z0-9_]+|UND_ERR_|ERR_TLS_|ERR_SSL_|HPE_)/i;
const DETERMINISTIC_POISON_CODE_RE = /^(?:ERR_INVALID_URL|ERR_INVALID_ARG_TYPE|ERR_INVALID_ARG_VALUE|ERR_OUT_OF_RANGE)$/i;
const DETERMINISTIC_POISON_MSG_RE = /ByteString|Invalid URL|invalid header|Header name|Failed to parse URL|malformed|invalid argument|cannot parse/i;

function classifyWorkItemError(err, { signal = null, isBudgetAbortError = null } = {}) {
  if (typeof isBudgetAbortError === 'function' && isBudgetAbortError(err)) return 'abort';
  if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return 'abort';
  if (isFatalPgSqlError(err)) return 'fatal_db';
  if (
    err instanceof CircuitBreakerOpenError ||
    err?.name === 'CircuitBreakerOpenError' ||
    err?.code === 'CIRCUIT_BREAKER_OPEN'
  ) {
    return 'breaker_open';
  }

  const status = Number(err?.httpStatus ?? err?.status ?? 0);
  if (status === 429 || status === 403 || status >= 500) return 'transient';
  if (err?.rate_limited === true) return 'transient';
  if (isTimeoutError(err) || isTransientPgConnectionError(err) || isStatementTimeoutError(err) || isRetryablePgLockError(err)) {
    return 'transient';
  }
  if (isLocalClientRequestTypeError(err)) return 'poison';

  const msg = String(err?.message || '');
  const code = String(err?.code || '').trim();
  const causeCode = String(err?.cause?.code || '').trim();
  if (
    TRANSIENT_NETWORK_MSG_RE.test(msg) ||
    (code && TRANSIENT_NET_CODE_RE.test(code)) ||
    (causeCode && TRANSIENT_NET_CODE_RE.test(causeCode))
  ) {
    return 'transient';
  }

  if (
    err instanceof RangeError || err instanceof URIError ||
    err?.name === 'RangeError' || err?.name === 'URIError' ||
    (code && DETERMINISTIC_POISON_CODE_RE.test(code)) ||
    DETERMINISTIC_POISON_MSG_RE.test(msg)
  ) {
    return 'poison';
  }

  return 'transient';
}

export function createWorkItemTracker() {
  const failedMap = new Map();
  const pendingKeys = new Set();

  const makeKey = (itemKind, itemKey) => {
    const kind = String(itemKind || '').trim().toLowerCase();
    const key = normalizeWorkItemKey(itemKey) || String(itemKey || '').trim().slice(0, 255);
    return { kind, key, composite: kind && key ? `${kind}:${key}` : '' };
  };

  return {
    recordFailed(itemKind, itemKey, redactedError, surface = '') {
      const { kind, key, composite } = makeKey(itemKind, itemKey);
      if (!composite) return;
      if (!failedMap.has(composite)) {
        failedMap.set(composite, {
          item_kind: kind,
          item_key: key,
          error: String(redactedError || 'work_item_failed').slice(0, 300),
          surface: String(surface || '').trim()
        });
      }
    },
    recordTransientPending(itemKind, itemKey) {
      const { composite } = makeKey(itemKind, itemKey);
      if (composite) pendingKeys.add(composite);
    },
    getFailedItems() {
      const out = [];
      for (const [composite, entry] of failedMap.entries()) {
        if (!pendingKeys.has(composite)) out.push(entry);
      }
      return out;
    },
    getPendingKeys() {
      return new Set(pendingKeys);
    }
  };
}

export async function runIsolatedWorkItem({
  itemKind,
  itemKey,
  surface = '',
  tracker = null,
  signal = null,
  isBudgetAbortError = null,
  fn
}) {
  try {
    return await fn();
  } catch (err) {
    const kind = classifyWorkItemError(err, { signal, isBudgetAbortError });
    if (kind === 'abort' || kind === 'fatal_db') throw err;
    if (kind === 'breaker_open') {
      tracker?.recordTransientPending(itemKind, itemKey);
      throw err;
    }

    const cleanKey = normalizeWorkItemKey(itemKey) || String(itemKey || '').trim().slice(0, 255);
    const redactedErr = redactSecrets(err?.message || String(err || 'work_item_error')).slice(0, 300);
    if (kind === 'transient') {
      tracker?.recordTransientPending(itemKind, cleanKey);
      console.warn(
        `[newborn/isolation] Transient ${surface || itemKind} error on ${itemKind}="${redactSecrets(cleanKey)}" (leaving pending for retry):`,
        redactedErr
      );
      return null;
    }

    tracker?.recordFailed(itemKind, cleanKey, redactedErr, surface);
    console.warn(
      `[newborn/isolation] Deterministic poison ${surface || itemKind} error on ${itemKind}="${redactSecrets(cleanKey)}" (marking failed, continuing shard):`,
      redactedErr
    );
    return null;
  }
}

export async function persistChunkWorkItemOutcomes(sql, {
  runId,
  workspaceId,
  chunkSeeds = [],
  chunkPivots = [],
  deferKeywordCompletion = false,
  chunkFinishedCleanly = true,
  tracker = null,
  surfaceDiagnostics = null
} = {}) {
  const pendingKeys = tracker ? tracker.getPendingKeys() : new Set();
  const failedItems = tracker ? tracker.getFailedItems() : [];
  const failedKeys = new Set(failedItems.map((it) => `${it.item_kind}:${it.item_key}`));

  if (failedItems.length > 0 && surfaceDiagnostics && typeof surfaceDiagnostics === 'object') {
    surfaceDiagnostics.failed_work_items_count = (Number(surfaceDiagnostics.failed_work_items_count) || 0) + failedItems.length;
    const prev = Array.isArray(surfaceDiagnostics.failed_work_items) ? surfaceDiagnostics.failed_work_items : [];
    surfaceDiagnostics.failed_work_items = [...prev, ...failedItems.map(({ item_kind, item_key, error }) => ({ item_kind, item_key, error }))].slice(0, 20);
  }

  let failedUpdated = 0;
  let completedUpdated = 0;
  const canPersist = typeof sql === 'function' && Number(runId) > 0;

  if (canPersist && failedItems.length > 0) {
    const failRes = await markWorkItemsFailed(sql, { runId, workspaceId, items: failedItems }).catch((wiErr) => {
      if (isFatalPgSqlError(wiErr)) throw wiErr;
      console.warn('[newborn/harvester] markWorkItemsFailed warning:', redactSecrets(wiErr?.message || String(wiErr)));
      return { updatedCount: 0 };
    });
    failedUpdated = Number(failRes?.updatedCount || 0);
  }

  const succeededKeywords = chunkSeeds.filter((k) => {
    const ck = `keyword:${normalizeWorkItemKey(k)}`;
    return !failedKeys.has(ck) && !pendingKeys.has(ck);
  });

  if (chunkFinishedCleanly && canPersist && (chunkSeeds.length > 0 || chunkPivots.length > 0)) {
    const doneItems = [
      ...(deferKeywordCompletion ? [] : succeededKeywords.map((k) => ({ item_kind: 'keyword', item_key: k }))),
      ...chunkPivots
        .filter((p) => {
          const pk = `pivot:${normalizeWorkItemKey(p?.item_key || p?.query)}`;
          return !failedKeys.has(pk) && !pendingKeys.has(pk);
        })
        .map((p) => ({ item_kind: 'pivot', item_key: p.item_key }))
    ];
    if (doneItems.length > 0) {
      const doneRes = await markWorkItemsCompleted(sql, { runId, workspaceId, items: doneItems }).catch((wiErr) => {
        if (isFatalPgSqlError(wiErr)) throw wiErr;
        console.warn('[newborn/harvester] markWorkItemsCompleted warning:', redactSecrets(wiErr?.message || String(wiErr)));
        return { updatedCount: 0 };
      });
      completedUpdated = Number(doneRes?.updatedCount || 0);
    }
  }

  return {
    completedCount: completedUpdated,
    failedCount: failedUpdated,
    pendingTransientCount: pendingKeys.size,
    completedKeywordsInChunk: chunkFinishedCleanly ? succeededKeywords.length : 0
  };
}
