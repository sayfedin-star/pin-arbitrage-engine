/**
 * src/modules/keywords/expansion-engine-helpers.mjs
 *
 * Extracted batch row deduplication and intake-dispatch routing sub-phases
 * for `src/modules/keywords/expansion-engine.mjs`.
 */

import { toNullableNumber, toNullableInt } from '../../lib/validators.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  SOURCE_TYPE_SET,
  ROUTING_STATUS_SET,
  cleanTermText,
  normalizeCountryCode,
  clampHopDepth
} from './expansion-mappers.mjs';

export function prepareExpansionUpsertRows(items, defaults = {}) {
  const wid = parsePositiveWorkspaceId(defaults.workspaceId) || DEFAULT_WORKSPACE_ID;
  const posOrNull = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const defaultFolderId = posOrNull(defaults.folderId);
  const defaultClusterId = posOrNull(defaults.clusterId);
  const defaultSeedKeywordId = posOrNull(defaults.seedKeywordId);
  const defaultSeedPinId = defaults.seedPinId ? String(defaults.seedPinId).trim().slice(0, 64) : null;
  const defaultCountry = normalizeCountryCode(defaults.country);
  const defaultHop = clampHopDepth(defaults.hopDepth, 1);

  const dedupMap = new Map();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const seedTerm = cleanTermText(raw.seed_term ?? defaults.seedTerm ?? '', 240).toLowerCase();
    const expandedTerm = cleanTermText(raw.expanded_term ?? raw.term ?? '', 240).toLowerCase();
    const sourceType = String(raw.source_type ?? defaults.sourceType ?? '').trim().toLowerCase();
    if (!seedTerm || !expandedTerm || !SOURCE_TYPE_SET.has(sourceType)) continue;

    const country = normalizeCountryCode(raw.country ?? defaultCountry);
    const dedupKey = `${wid}|${seedTerm}|${expandedTerm}|${sourceType}|${country}`;
    const score = toNullableNumber(raw.expansion_score ?? raw.score) ?? 0;

    const candidate = {
      workspace_id: wid,
      folder_id: posOrNull(raw.folder_id) ?? defaultFolderId,
      cluster_id: posOrNull(raw.cluster_id) ?? defaultClusterId,
      seed_keyword_id: posOrNull(raw.seed_keyword_id) ?? defaultSeedKeywordId,
      seed_pin_id: raw.seed_pin_id ? String(raw.seed_pin_id).trim().slice(0, 64) : defaultSeedPinId,
      seed_term: seedTerm,
      expanded_term: expandedTerm,
      display_label: cleanTermText(raw.display_label || raw.expanded_term || expandedTerm, 240),
      source_type: sourceType,
      hop_depth: clampHopDepth(raw.hop_depth, defaultHop),
      country,
      l1_interest: raw.l1_interest ? cleanTermText(raw.l1_interest, 128) : null,
      interest_id: raw.interest_id ? String(raw.interest_id).trim().slice(0, 64) : null,
      idea_url: raw.idea_url ? String(raw.idea_url).trim().slice(0, 1000) : null,
      search_volume: toNullableInt(raw.search_volume),
      has_taxonomy: Boolean(raw.has_taxonomy),
      weekly_change: toNullableNumber(raw.weekly_change),
      monthly_change: toNullableNumber(raw.monthly_change),
      yearly_change: toNullableNumber(raw.yearly_change),
      predicted_90d_growth: toNullableNumber(raw.predicted_90d_growth),
      predicted_peak_date: typeof raw.predicted_peak_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.predicted_peak_date.trim())
        ? raw.predicted_peak_date.trim().slice(0, 10)
        : null,
      seasonality_score: toNullableNumber(raw.seasonality_score),
      expansion_score: score,
      dominant_color: raw.dominant_color ? String(raw.dominant_color).trim().slice(0, 32) : null,
      image_url: raw.image_url ? String(raw.image_url).trim().slice(0, 1000) : null,
      routing_status: ROUTING_STATUS_SET.has(String(raw.routing_status || '').trim()) ? String(raw.routing_status).trim() : 'suggested',
      metadata: (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)) ? raw.metadata : {}
    };

    const existing = dedupMap.get(dedupKey);
    if (!existing || candidate.expansion_score > existing.expansion_score) {
      dedupMap.set(dedupKey, candidate);
    }
  }

  return Array.from(dedupMap.values()).sort((a, b) => (
    a.seed_term.localeCompare(b.seed_term) ||
    a.expanded_term.localeCompare(b.expanded_term) ||
    a.source_type.localeCompare(b.source_type) ||
    a.country.localeCompare(b.country)
  ));
}

export async function routeExpansionsViaIntake(sql, {
  wid,
  status,
  fid,
  cleanNewFolderName,
  kwId,
  ownedRows,
  env,
  ctx,
  runKeywordIntakeFn,
  intakeOptions
}) {
  const termEntries = ownedRows.map((row) => ({
    id: Number(row.id),
    term: cleanTermText(row.expanded_term || '', 240).toLowerCase(),
    country: row.country ? normalizeCountryCode(row.country) : null
  }));
  const uniqueTerms = Array.from(new Set(termEntries.map((e) => e.term).filter((t) => t.length >= 2)));
  if (uniqueTerms.length === 0) {
    const err = new Error('Selected keyword expansions contain no valid keyword terms (min 2 chars).');
    err.status = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  const distinctCountries = new Set(termEntries.map((e) => e.country).filter(Boolean));
  const sharedCountry = distinctCountries.size === 1 ? Array.from(distinctCountries)[0] : 'US';
  const targetCountry = intakeOptions?.country || sharedCountry || 'US';

  // Runs pre-flight GitHub auth verification & intake dispatch strictly BEFORE mutating keyword_expansions
  const intakeResult = await runKeywordIntakeFn(sql, {
    ...(intakeOptions && typeof intakeOptions === 'object' ? intakeOptions : {}),
    keywords: uniqueTerms,
    workspaceId: wid,
    folderId: fid,
    folder_id: fid,
    ...(cleanNewFolderName ? { new_folder_name: cleanNewFolderName } : {}),
    country: targetCountry,
    env,
    ctx
  });

  const effectiveFolderId = fid ?? (Number.isInteger(Number(intakeResult?.folder_id)) && Number(intakeResult.folder_id) > 0
    ? Number(intakeResult.folder_id)
    : null);

  const kwByLower = new Map();
  const kwBySlug = new Map();
  for (const kw of (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : [])) {
    const kid = Number(kw?.id);
    if (!Number.isInteger(kid) || kid <= 0) continue;
    const lk = String(kw.keyword || '').trim().toLowerCase();
    const sl = String(kw.canonical_keyword || lk.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).trim().toLowerCase();
    if (lk && !kwByLower.has(lk)) kwByLower.set(lk, kid);
    if (sl && !kwBySlug.has(sl)) kwBySlug.set(sl, kid);
  }

  const rowUpdates = termEntries.map((e) => {
    const slug = e.term.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const resolvedKwId = kwByLower.get(e.term) ?? (slug ? kwBySlug.get(slug) : null) ?? kwId ?? null;
    return { id: e.id, tracked_keyword_id: resolvedKwId };
  });

  const updated = await sql`
    UPDATE keyword_expansions ke
    SET
      routing_status = ${status},
      folder_id = COALESCE(${effectiveFolderId}::int, ke.folder_id),
      tracked_keyword_id = COALESCE(u.tracked_keyword_id, ${kwId}::int, ke.tracked_keyword_id),
      updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, rowUpdates)}) AS u(id bigint, tracked_keyword_id int)
    WHERE ke.workspace_id = ${wid}
      AND ke.id = u.id
    RETURNING ke.id, ke.tracked_keyword_id;
  `;
  const trackedKeywordIds = Array.from(new Set(
    rowUpdates.map((r) => r.tracked_keyword_id).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0)
  ));
  return {
    updated_count: Array.isArray(updated) && updated.length > 0 ? updated.length : rowUpdates.length,
    folder_id: effectiveFolderId,
    tracked_keyword_ids: trackedKeywordIds,
    intake: intakeResult
  };
}
