/**
 * src/modules/keywords/intake-wire.mjs
 *
 * Layer-3 `< 65 KiB` Wire Budget Projection for Modular Keyword Intake responses
 * (`POST /api/keywords/intake`, `POST /api/folders/:id/items`, `POST /api/keywords/expansions/route`).
 * Keeps full `registeredKeywords` accessible to in-process callers via a non-enumerable
 * property while guaranteeing serialized JSON responses remain strictly `< 65 KiB` even at 500 keywords.
 */

import { enforceArrayWireBudget, measureUtf8JsonBytes, WIRE_BUDGET_BYTES } from '../../lib/wire-budget.mjs';
import { projectWireNewbornRun } from '../newborn/run-queue-wire.mjs';

const SAFE_INTAKE_WIRE_BYTES = WIRE_BUDGET_BYTES - 1024;
const DIRECT_NEWBORN_HEAVY_KEYS = [
  'candidates',
  'crossover_matrix',
  'trends',
  'fresh_boards',
  'idea_page',
  'surface_diagnostics',
  'router_telemetry'
];

function compactKeywordWireRow(kw) {
  if (!kw || typeof kw !== 'object') return kw;
  return {
    id: Number(kw.id),
    keyword: String(kw.keyword || ''),
    ...(kw.canonical_keyword ? { canonical_keyword: String(kw.canonical_keyword) } : {}),
    ...(kw.category ? { category: String(kw.category) } : {}),
    ...(kw.target_pin_count != null ? { target_pin_count: Number(kw.target_pin_count) } : {})
  };
}

function slimSerpResultEntry(entry, keywordsCount = 0) {
  if (!entry || typeof entry !== 'object') return entry;
  if (entry.dispatched === true && entry.execution_mode === 'fleet') {
    const { keywords: rawKws, ...rest } = entry;
    const cnt = Array.isArray(rawKws) ? rawKws.length : Number(entry.keywords_count ?? keywordsCount ?? 0);
    return { ...rest, keywords_count: cnt };
  }
  const out = {};
  for (const key of [
    'keyword_id', 'keyword', 'success', 'skipped', 'reason', 'error', 'mode',
    'crawled_pins', 'guest_pins_count', 'unresolved_guest_count', 'promoted_count',
    'newborn_staged_count', 'incomplete', 'soft_blocked', 'in_progress', 'message',
    'folder_id', 'dispatched', 'execution_mode', 'workflow', 'intake_batch_id', 'keywords_count'
  ]) {
    if (entry[key] !== undefined) out[key] = entry[key];
  }
  return Object.keys(out).length > 0 ? out : entry;
}

function slimSerpResultsWire(serpResults, keywordsCount) {
  if (!Array.isArray(serpResults)) return [];
  return serpResults.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    if (entry.dispatched === true && entry.execution_mode === 'fleet') {
      return slimSerpResultEntry(entry, keywordsCount);
    }
    if (serpResults.length > 5) return slimSerpResultEntry(entry, keywordsCount);
    return entry;
  });
}

function minimalNewbornRunWire(newbornRun) {
  if (!newbornRun || typeof newbornRun !== 'object') return newbornRun;
  const out = {};
  for (const key of [
    'ok', 'success', 'status', 'run_id', 'cluster_id', 'run_type', 'queued',
    'skipped', 'reason', 'error', 'cookie_mode', 'stop_reason', 'partial_timeout',
    'keywords_completed', 'keywords_remaining', 'salvaged_pins_count',
    'candidates_count', 'crossover_matrix_count', 'trends_count', 'fresh_boards_count',
    'preflight_warnings', 'stripped_surfaces'
  ]) {
    if (newbornRun[key] !== undefined) out[key] = newbornRun[key];
  }
  if (Array.isArray(out.preflight_warnings) && out.preflight_warnings.length > 5) {
    out.preflight_warnings = out.preflight_warnings.slice(0, 5).map((w) => String(w ?? '').slice(0, 140));
  }
  return out;
}

function slimNewbornRunWire(newbornRun) {
  if (!newbornRun || typeof newbornRun !== 'object') return newbornRun;
  if (newbornRun.run && typeof newbornRun.run === 'object') {
    return {
      ...newbornRun,
      run: projectWireNewbornRun(newbornRun.run, { maxSeedPreview: 20, maxBytes: 8192 })
    };
  }
  const hasHeavyDirectFields = DIRECT_NEWBORN_HEAVY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(newbornRun, k));
  if (!hasHeavyDirectFields) return newbornRun;
  const {
    candidates,
    crossover_matrix: crossoverMatrix,
    trends,
    fresh_boards: freshBoards,
    idea_page: _dropIdeaPage,
    surface_diagnostics: _dropSurfDiag,
    router_telemetry: _dropRouterTel,
    ...rest
  } = newbornRun;
  return {
    ...rest,
    ...(Array.isArray(candidates) ? { candidates_count: candidates.length } : {}),
    ...(Array.isArray(crossoverMatrix) ? { crossover_matrix_count: crossoverMatrix.length } : {}),
    ...(Array.isArray(trends) ? { trends_count: trends.length } : {}),
    ...(Array.isArray(freshBoards) ? { fresh_boards_count: freshBoards.length } : {})
  };
}

/**
 * Formats an intake result object into a strictly `< 65 KiB` wire-safe JSON payload.
 * Preserves full `registeredKeywords` on a non-enumerable property when supplied so
 * internal callers (`folders.mjs`, `expansion-engine-helpers.mjs`, `promotions.mjs`)
 * can read all up-to-500 registered rows without bloating HTTP responses.
 */
export function formatIntakeWireResponse(result, {
  registeredKeywords = null,
  extraFields = null,
  maxBytes = SAFE_INTAKE_WIRE_BYTES
} = {}) {
  if (!result || typeof result !== 'object') return result;
  const fullKeywords = Array.isArray(registeredKeywords)
    ? registeredKeywords
    : (Array.isArray(result.registeredKeywords)
      ? result.registeredKeywords
      : (Array.isArray(result.keywords) ? result.keywords : []));

  const keywordsCount = Math.max(Number(result.keywords_count || 0), fullKeywords.length);
  const keywordIds = fullKeywords
    .map((k) => Number(k?.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const compactKeywords = fullKeywords.map(compactKeywordWireRow);

  const wireObj = {
    ...result,
    ...(extraFields && typeof extraFields === 'object' ? extraFields : {}),
    keywords: compactKeywords,
    keywords_count: keywordsCount,
    keyword_ids: Array.isArray(extraFields?.keyword_ids) ? extraFields.keyword_ids : keywordIds,
    serp_results: slimSerpResultsWire(result.serp_results, keywordsCount),
    newborn_run: slimNewbornRunWire(result.newborn_run)
  };
  delete wireObj.registeredKeywords;

  const limit = Math.max(4096, Math.min(WIRE_BUDGET_BYTES - 128, Number(maxBytes) || SAFE_INTAKE_WIRE_BYTES));
  const bounded = enforceArrayWireBudget(wireObj, {
    maxBytes: limit,
    listPaths: ['keywords'],
    compactSteps: [
      (p) => {
        if (Array.isArray(p.keywords)) {
          p.keywords = p.keywords.map((k) => (k && typeof k === 'object' ? { id: k.id, keyword: k.keyword } : k));
        }
      },
      (p) => {
        if (p.newborn_run?.run) {
          p.newborn_run = { ...p.newborn_run, run: projectWireNewbornRun(p.newborn_run.run, { maxSeedPreview: 5, maxBytes: 4096 }) };
        } else if (p.newborn_run && typeof p.newborn_run === 'object') {
          p.newborn_run = minimalNewbornRunWire(p.newborn_run);
        }
      },
      (p) => {
        if (Array.isArray(p.serp_results) && p.serp_results.length > 0) {
          p.serp_results = p.serp_results.map((entry) => slimSerpResultEntry(entry, keywordsCount));
        }
      }
    ],
    auxTrimSteps: [
      (p, { truncateText }) => {
        if (p.expansions_summary && Array.isArray(p.expansions_summary.errors) && p.expansions_summary.errors.length > 0) {
          p.expansions_summary = {
            ...p.expansions_summary,
            errors: p.expansions_summary.errors.slice(0, 10).map((e) => truncateText(String(e ?? ''), 180))
          };
        }
      },
      (p) => {
        if (Array.isArray(p.serp_results) && p.serp_results.length > 20) {
          p.serp_results = p.serp_results.slice(0, 20).map((entry) => slimSerpResultEntry(entry, keywordsCount));
          p.serp_results_truncated = true;
        }
      }
    ]
  });

  if (Array.isArray(bounded.keywords) && bounded.keywords.length < keywordsCount) {
    bounded.keywords_truncated = true;
  } else if (bounded.keywords_truncated === undefined) {
    bounded.keywords_truncated = false;
  }

  // Final fail-closed guard strictly < limit (<= SAFE_INTAKE_WIRE_BYTES < 65 KiB)
  if (measureUtf8JsonBytes(bounded) >= limit) {
    bounded.keywords = [];
    if (keywordsCount > 0) bounded.keywords_truncated = true;
    if (bounded.expansions_summary && Array.isArray(bounded.expansions_summary.errors)) {
      bounded.expansions_summary = {
        ...bounded.expansions_summary,
        errors: bounded.expansions_summary.errors.slice(0, 5).map((e) => String(e ?? '').slice(0, 120))
      };
    }
  }
  if (measureUtf8JsonBytes(bounded) >= limit) {
    if (Array.isArray(bounded.serp_results) && bounded.serp_results.length > 5) {
      bounded.serp_results = bounded.serp_results.slice(0, 5).map((entry) => slimSerpResultEntry(entry, keywordsCount));
      bounded.serp_results_truncated = true;
    }
    if (bounded.newborn_run && typeof bounded.newborn_run === 'object') {
      bounded.newborn_run = minimalNewbornRunWire(bounded.newborn_run);
    }
    if (Array.isArray(bounded.preflight_warnings) && bounded.preflight_warnings.length > 5) {
      bounded.preflight_warnings = bounded.preflight_warnings.slice(0, 5).map((w) => String(w ?? '').slice(0, 120));
    }
  }

  Object.defineProperty(bounded, 'registeredKeywords', {
    value: fullKeywords,
    enumerable: false,
    configurable: true
  });
  return bounded;
}

/**
 * Formats a `POST /api/keywords/expansions/route` response envelope (`{ success, routing_status, ...result }`)
 * strictly `< 64 KiB` (`< 65 KiB`) in both Fleet and Direct modes.
 */
export function formatExpansionRouteWireResponse(envelope, { maxBytes = SAFE_INTAKE_WIRE_BYTES } = {}) {
  if (!envelope || typeof envelope !== 'object') return envelope;
  const limit = Math.max(4096, Math.min(WIRE_BUDGET_BYTES - 128, Number(maxBytes) || SAFE_INTAKE_WIRE_BYTES));
  const preSlimmed = (envelope.intake && typeof envelope.intake === 'object')
    ? { ...envelope, intake: formatIntakeWireResponse(envelope.intake, { maxBytes: limit }) }
    : { ...envelope };

  const payload = enforceArrayWireBudget(preSlimmed, {
    maxBytes: limit,
    listPaths: ['intake.keywords'],
    compactSteps: [
      (p) => {
        if (Array.isArray(p.intake?.keywords)) {
          p.intake.keywords = p.intake.keywords.map((k) => (k && typeof k === 'object' ? { id: k.id, keyword: k.keyword } : k));
        }
      },
      (p) => {
        if (p.intake?.newborn_run && typeof p.intake.newborn_run === 'object') {
          p.intake.newborn_run = p.intake.newborn_run.run
            ? { ...p.intake.newborn_run, run: projectWireNewbornRun(p.intake.newborn_run.run, { maxSeedPreview: 5, maxBytes: 4096 }) }
            : minimalNewbornRunWire(p.intake.newborn_run);
        }
      }
    ],
    auxTrimSteps: [
      (p, { truncateText }) => {
        if (p.intake?.expansions_summary && Array.isArray(p.intake.expansions_summary.errors)) {
          p.intake.expansions_summary = {
            ...p.intake.expansions_summary,
            errors: p.intake.expansions_summary.errors.slice(0, 10).map((e) => truncateText(String(e ?? ''), 180))
          };
        }
        if (Array.isArray(p.intake?.serp_results) && p.intake.serp_results.length > 10) {
          p.intake.serp_results = p.intake.serp_results.slice(0, 10).map((e) => slimSerpResultEntry(e, p.intake?.keywords_count));
          p.intake.serp_results_truncated = true;
        }
      },
      (p) => {
        if (Array.isArray(p.tracked_keyword_ids) && Array.isArray(p.intake?.keyword_ids)) {
          delete p.intake.keyword_ids;
        }
      }
    ]
  });

  if (payload?.intake && Array.isArray(payload.intake.keywords) && payload.intake.keywords.length < Number(payload.intake.keywords_count || 0)) {
    payload.intake.keywords_truncated = true;
  }
  if (measureUtf8JsonBytes(payload) >= limit && payload?.intake && typeof payload.intake === 'object') {
    payload.intake.keywords = [];
    if (Number(payload.intake.keywords_count || 0) > 0) payload.intake.keywords_truncated = true;
    if (Array.isArray(payload.intake.serp_results) && payload.intake.serp_results.length > 5) {
      payload.intake.serp_results = payload.intake.serp_results.slice(0, 5).map((e) => slimSerpResultEntry(e, payload.intake.keywords_count));
      payload.intake.serp_results_truncated = true;
    }
    if (payload.intake.newborn_run && typeof payload.intake.newborn_run === 'object') {
      payload.intake.newborn_run = minimalNewbornRunWire(payload.intake.newborn_run);
    }
  }
  return payload;
}
