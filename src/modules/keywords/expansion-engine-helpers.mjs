/**
 * src/modules/keywords/expansion-engine-helpers.mjs
 *
 * Extracted batch row deduplication and intake-dispatch routing sub-phases
 * for `src/modules/keywords/expansion-engine.mjs`.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeCountryCode } from '../../domain/normalizers.mjs';
import {
  stripPgNulAndLoneSurrogates,
  clampPgVarchar,
  clampPgBigInt,
  toSafePgDate
} from '../../domain/pg-payload-guards.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  SOURCE_TYPE_SET,
  ROUTING_STATUS_SET,
  cleanTermText,
  clampHopDepth
} from './expansion-mappers.mjs';
import { formatIntakeWireResponse } from './intake-wire.mjs';

export function prepareExpansionUpsertRows(items, defaults = {}) {
  const wid = parsePositiveWorkspaceId(defaults.workspaceId) || DEFAULT_WORKSPACE_ID;
  const posInt4OrNull = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
  };
  const posBigIntOrNull = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const defaultFolderId = posInt4OrNull(defaults.folderId);
  const defaultClusterId = posBigIntOrNull(defaults.clusterId);
  const defaultSeedKeywordId = posInt4OrNull(defaults.seedKeywordId);
  const defaultSeedPinId = defaults.seedPinId ? (clampPgVarchar(defaults.seedPinId, 64, { trim: true }) || null) : null;
  const defaultCountry = normalizeCountryCode(defaults.country);
  const defaultHop = clampHopDepth(defaults.hopDepth, 1);

  const dedupMap = new Map();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const seedTerm = clampPgVarchar(cleanTermText(stripPgNulAndLoneSurrogates(raw.seed_term ?? defaults.seedTerm ?? ''), 512), 240, { trim: true }).toLowerCase();
    const expandedTerm = clampPgVarchar(cleanTermText(stripPgNulAndLoneSurrogates(raw.expanded_term ?? raw.term ?? ''), 512), 240, { trim: true }).toLowerCase();
    const sourceType = stripPgNulAndLoneSurrogates(raw.source_type ?? defaults.sourceType ?? '').trim().toLowerCase();
    if (!seedTerm || !expandedTerm || !SOURCE_TYPE_SET.has(sourceType)) continue;

    const country = normalizeCountryCode(raw.country ?? defaultCountry);
    const dedupKey = `${wid}|${seedTerm}|${expandedTerm}|${sourceType}|${country}`;
    const score = toNullableNumber(raw.expansion_score ?? raw.score) ?? 0;

    const candidate = {
      workspace_id: wid,
      folder_id: posInt4OrNull(raw.folder_id) ?? defaultFolderId,
      cluster_id: posBigIntOrNull(raw.cluster_id) ?? defaultClusterId,
      seed_keyword_id: posInt4OrNull(raw.seed_keyword_id) ?? defaultSeedKeywordId,
      seed_pin_id: raw.seed_pin_id ? (clampPgVarchar(raw.seed_pin_id, 64, { trim: true }) || null) : defaultSeedPinId,
      seed_term: seedTerm,
      expanded_term: expandedTerm,
      interest_slug: slugifyInterestTerm(expandedTerm).slice(0, 255),
      display_label: clampPgVarchar(cleanTermText(stripPgNulAndLoneSurrogates(raw.display_label || raw.expanded_term || expandedTerm), 512), 240, { trim: true }),
      source_type: sourceType,
      hop_depth: clampHopDepth(raw.hop_depth, defaultHop),
      country,
      l1_interest: raw.l1_interest ? (clampPgVarchar(cleanTermText(stripPgNulAndLoneSurrogates(raw.l1_interest), 256), 128, { trim: true }) || null) : null,
      interest_id: raw.interest_id ? (clampPgVarchar(raw.interest_id, 64, { trim: true }) || null) : null,
      idea_url: raw.idea_url ? (clampPgVarchar(raw.idea_url, 1000, { trim: true }) || null) : null,
      search_volume: clampPgBigInt(raw.search_volume, { fallback: null, min: 0 }),
      has_taxonomy: Boolean(raw.has_taxonomy),
      weekly_change: toNullableNumber(raw.weekly_change),
      monthly_change: toNullableNumber(raw.monthly_change),
      yearly_change: toNullableNumber(raw.yearly_change),
      predicted_90d_growth: toNullableNumber(raw.predicted_90d_growth),
      predicted_peak_date: toSafePgDate(raw.predicted_peak_date),
      seasonality_score: toNullableNumber(raw.seasonality_score),
      expansion_score: score,
      dominant_color: raw.dominant_color ? (clampPgVarchar(raw.dominant_color, 32, { trim: true }) || null) : null,
      image_url: raw.image_url ? (clampPgVarchar(raw.image_url, 1000, { trim: true }) || null) : null,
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
    term: clampPgVarchar(cleanTermText(stripPgNulAndLoneSurrogates(row.expanded_term || ''), 512), 240, { trim: true }).toLowerCase(),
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
  const fullIntakeKeywords = Array.isArray(intakeResult?.registeredKeywords)
    ? intakeResult.registeredKeywords
    : (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : []);
  for (const kw of fullIntakeKeywords) {
    const kid = Number(kw?.id);
    if (!Number.isInteger(kid) || kid <= 0) continue;
    const lk = String(kw.keyword || '').trim().toLowerCase();
    if (lk && !kwByLower.has(lk)) kwByLower.set(lk, kid);
  }

  const rowUpdates = termEntries.map((e) => {
    const resolvedKwId = kwByLower.get(e.term) ?? kwId ?? null;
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
    intake: formatIntakeWireResponse(intakeResult, { registeredKeywords: fullIntakeKeywords })
  };
}
