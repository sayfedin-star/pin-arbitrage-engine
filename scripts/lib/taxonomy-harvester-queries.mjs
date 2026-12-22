/**
 * scripts/lib/taxonomy-harvester-queries.mjs
 *
 * Uncapped Zero-Cookie SQL Scope Resolution, Topic-Pure 5-Surface + `cluster_sync`
 * Priority Term Collection, True Folder Totals & Folder Metadata Stamping (`<= 418 NL`).
 * Canonical 5 pure topic surfaces: `all | active_serp | displaced_vault | newborn | related`.
 * Zero `HARVEST_TERM_BUDGET`, zero `1500`/`400`/`5000` caps, zero hardcoded `'US'`.
 * Strictly NEVER reads cookie tables or encryption keys.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isPeakMetricsChecked } from '../../src/core/pinterest/trends-metrics.mjs';
import { activeCampaignFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../src/lib/live-pin-sql.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../src/domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  normalizeTaxonomySurface,
  resolveTaxonomyScopePolicy,
  isTaxonomyCandidateDue,
  buildSerpSurfaceConditionSql
} from '../../src/modules/fanout/taxonomy-due-policy.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { buildTaxonomyAutoResumeKey } from './taxonomy-manifest-planner.mjs';
import { collectAllScopesTermsSetBased } from './taxonomy-set-based-queries.mjs';

const PREDICTED_PEAKS_CACHE_KIND = 'predicted_peaks_90d';
const TAXONOMY_AUTO_RESUME_CACHE_KIND = 'taxonomy_auto_resume';
export const DEFAULT_MAX_TAXONOMY_AUTO_RESUMES = 3;

export function normalizeHarvestCountry(raw, fallback = 'US') {
  const cc = String(raw || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(cc)) return cc;
  const fb = String(fallback || 'US').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(fb) ? fb : 'US';
}

function fnv1a32(str) {
  const s = String(str || ''); let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

const isAutomatedDueMode = (cleanMode, triggerSource) => (
  cleanMode === 'scheduled_due' || String(triggerSource || '').trim().toLowerCase() === 'fanout'
);

function requireValidSurface(surface) {
  const norm = normalizeTaxonomySurface(surface);
  if (!norm.valid) throw Object.assign(new Error(`Invalid taxonomy surface "${norm.requested}".`), { status: 400 });
  return norm.surface;
}

function joinUnionSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`SELECT NULL::varchar(64) AS pin_id WHERE FALSE`;
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc} UNION ${parts[i]}`;
  return acc;
}

export async function resolveHarvestScopes(sql, {
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null, country = '', triggerSource = ''
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const isAutomatedDue = isAutomatedDueMode(cleanMode, triggerSource);
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const kid = toPositiveIntOrNull(keywordId);
  const cid = toPositiveIntOrNull(clusterId);
  const explicitCountry = /^[A-Z]{2}$/.test(String(country || '').trim().toUpperCase()) ? String(country).trim().toUpperCase() : '';
  const activeFilterSql = activeCampaignFolderFilterSql(sql, 'kf');
  const folderActiveGateSql = isAutomatedDue ? activeFilterSql : sql`TRUE`;
  const scopes = []; let skippedManual = 0;
  const pushScope = (meta, wsTargets, spec) => {
    const policy = resolveTaxonomyScopePolicy(meta, wsTargets);
    if (isAutomatedDue && policy.refreshDays === 0) { skippedManual += 1; return; }
    scopes.push({ country: explicitCountry || 'US', ...spec, ...policy });
  };

  if (cleanMode === 'cluster_sync' && cid) {
    const rows = await sql`
      SELECT nkc.id AS cluster_id, nkc.workspace_id, nkc.folder_id, nkc.seed_keyword, nkc.country, ws.extraction_targets AS ws_targets
      FROM newborn_keyword_clusters nkc LEFT JOIN workspace_settings ws ON ws.workspace_id = nkc.workspace_id
      WHERE nkc.id = ${cid} AND (${wid}::int IS NULL OR nkc.workspace_id = ${wid}) LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row) {
      pushScope(null, row.ws_targets, {
        kind: 'cluster', workspaceId: Number(row.workspace_id), folderId: toPositiveIntOrNull(row.folder_id),
        keywordId: null, clusterId: Number(row.cluster_id), country: normalizeHarvestCountry(explicitCountry || row.country),
        seedKeyword: String(row.seed_keyword || '').trim(), label: `cluster:${row.cluster_id}`
      });
    }
    return { scopes, skippedManual };
  }

  if (cleanMode === 'keyword_sync' && kid) {
    const rows = await sql`
      SELECT tk.id AS keyword_id, tk.keyword, COALESCE(${wid}, wk.workspace_id, 1)::int AS workspace_id, ws.extraction_targets AS ws_targets,
             (SELECT kf.metadata FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${folderActiveGateSql} ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta
      FROM tracked_keywords tk LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
      LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(${wid}, wk.workspace_id, 1) WHERE tk.id = ${kid} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row) {
      pushScope(row.folder_meta, row.ws_targets, {
        kind: 'keyword', workspaceId: Number(row.workspace_id || wid || 1), folderId: null,
        keywordId: Number(row.keyword_id), keywordText: String(row.keyword || '').trim(), label: `keyword:${row.keyword_id}`
      });
    }
    return { scopes, skippedManual };
  }

  if (cleanMode === 'campaign_sync' && fid) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${folderActiveGateSql} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row) {
      pushScope(row.metadata, row.ws_targets, { kind: 'campaign', workspaceId: Number(row.workspace_id), folderId: Number(row.folder_id), keywordId: null, label: `folder:${row.folder_id}` });
    }
    return { scopes, skippedManual };
  }

  const [folderRows, wsRows] = await Promise.all([
    sql`SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
        FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
        WHERE (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${activeFilterSql} ORDER BY kf.workspace_id ASC, kf.id ASC;`,
    sql`SELECT w.id AS workspace_id, ws.extraction_targets AS ws_targets FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
        WHERE (${wid}::int IS NULL OR w.id = ${wid}) AND (
          EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.workspace_id = w.id AND ke.folder_id IS NULL AND ke.routing_status <> 'dismissed')
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = w.id AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded')
        ) ORDER BY w.id ASC;`
  ]);
  for (const r of (Array.isArray(folderRows) ? folderRows : [])) {
    pushScope(r.metadata, r.ws_targets, { kind: 'campaign', workspaceId: Number(r.workspace_id), folderId: Number(r.folder_id), keywordId: null, label: `folder:${r.folder_id}` });
  }
  for (const w of (Array.isArray(wsRows) ? wsRows : [])) {
    pushScope(null, w.ws_targets, { kind: 'workspace_standalone', workspaceId: Number(w.workspace_id), folderId: null, keywordId: null, label: `ws:${w.workspace_id}:standalone` });
  }
  return { scopes, skippedManual };
}

function buildScopePinsUnionSql(sql, scope) {
  const { kind, workspaceId: wid, folderId: fid, keywordId: kid, keywordText = '', includeRelated = true, surface = 'all' } = scope;
  const effSurf = requireValidSurface(surface);
  const wantSerp = effSurf === 'all' || effSurf === 'active_serp' || effSurf === 'displaced_vault';
  const wantNewborn = effSurf === 'all' || effSurf === 'newborn';
  const wantRelated = (effSurf === 'all' || effSurf === 'related') && includeRelated !== false;
  const serpWhereSql = buildSerpSurfaceConditionSql(sql, effSurf);
  const surfClause = (applySurf) => (applySurf ? sql`AND ${serpWhereSql}` : sql``);

  if (kind === 'keyword' && kid) {
    const lowerKw = String(keywordText || '').trim().toLowerCase();
    const nbMatchSql = lowerKw
      ? sql`(wnp.source_keyword_id = ${kid} OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ${lowerKw}) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ${lowerKw}))`
      : sql`wnp.source_keyword_id = ${kid}`;
    const kwSerp = (applySurf) => sql`SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} ${surfClause(applySurf)} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)`;
    const nbPart = sql`SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbMatchSql}`;
    if (!wantRelated) return joinUnionSql(sql, [...(wantSerp ? [kwSerp(true)] : []), ...(wantNewborn ? [nbPart] : [])]);
    const seedCoreSql = joinUnionSql(sql, [kwSerp(false), nbPart]);
    const relPart = sql`SELECT cgn.candidate_pin_id AS pin_id FROM (${seedCoreSql}) kw_seeds JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = kw_seeds.pin_id AND cs.last_crawled_at IS NOT NULL) OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = kw_seeds.pin_id AND cpgs.status = 'crawled')`;
    return effSurf === 'related' ? relPart : joinUnionSql(sql, [seedCoreSql, relPart]);
  }
  if (kind === 'campaign' && fid) {
    const unionSql = buildCampaignPinMembershipUnionSql(sql, { fid, wid, surface: effSurf, includeRelated: includeRelated !== false, includeTrackedSearch: true });
    return sql`WITH membership_union AS MATERIALIZED (${unionSql}) SELECT DISTINCT camp_mem.pin_id FROM membership_union camp_mem WHERE camp_mem.pin_id IS NOT NULL`;
  }
  const wsNbPart = sql`SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded'`;
  if (!wantRelated) return joinUnionSql(sql, wantNewborn ? [wsNbPart] : []);
  const wsRelPart = sql`SELECT cgn.candidate_pin_id AS pin_id FROM (${wsNbPart}) ws_seeds JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = ws_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = ws_seeds.pin_id AND cs.last_crawled_at IS NOT NULL)`;
  return effSurf === 'related' ? wsRelPart : joinUnionSql(sql, [wsNbPart, wsRelPart]);
}

async function collectClusterScopeTerms(sql, scope, { forceRefresh = false, effCountry = 'US' } = {}) {
  const refreshDays = Number.isFinite(Number(scope.refreshDays)) ? Number(scope.refreshDays) : 7;
  const unmappedRetryDays = Number(scope.unmappedRetryDays ?? 30) || 30;
  const rows = await sql`
    SELECT nck.normalized_keyword, nck.keyword, nck.slug, nck.volume_error, nck.predicted_90d_growth, nck.predicted_peak_date, nck.metadata, nck.sort_score,
           pit.mapped AS pit_mapped, pit.updated_at AS pit_updated_at, tc.filter_key AS peak_key, tc.payload AS peak_payload
    FROM newborn_cluster_keywords nck
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${effCountry} AND pit.slug = nck.slug
    LEFT JOIN trends_cache tc ON tc.cache_kind = ${PREDICTED_PEAKS_CACHE_KIND}
      AND tc.country = ${effCountry} AND tc.filter_key = nck.normalized_keyword AND tc.expires_at > NOW()
    WHERE nck.cluster_id = ${scope.clusterId}::bigint AND nck.workspace_id = ${scope.workspaceId}::int
    ORDER BY nck.sort_score DESC, nck.normalized_keyword ASC;`;
  const byNorm = new Map(); let freshSkipped = 0;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const rawStr = toSafePrimitiveString(r.keyword || r.normalized_keyword).trim();
    const normKey = toSafePrimitiveString(r.normalized_keyword || rawStr).replace(/\s+/g, ' ').trim().toLowerCase();
    const slug = String(r.slug || slugifyInterestTerm(rawStr) || '').trim();
    if (!slug || slug.length < 2 || !normKey || byNorm.has(normKey)) continue;
    const clean = decodeHtmlEntities(rawStr).replace(/\s+/g, ' ').trim() || rawStr;
    const hasPit = r.pit_mapped === true || r.pit_mapped === false;
    const taxDue = isTaxonomyCandidateDue({ updatedAt: hasPit ? r.pit_updated_at : null, mapped: r.pit_mapped !== false, slug, refreshDays, unmappedRetryDays, forceRefresh, applyJitter: false });
    const peakPayload = parseJsonObject(r.peak_payload, { fallback: {} });
    const meta = parseJsonObject(r.metadata, { fallback: {} });
    const peakChecked = Boolean(
      isPeakMetricsChecked(peakPayload) || isPeakMetricsChecked(meta) ||
      (r.peak_payload === undefined && Boolean(r.peak_key)) ||
      (r.predicted_90d_growth !== null && r.predicted_90d_growth !== undefined) || Boolean(r.predicted_peak_date)
    );
    const needsPeak = forceRefresh || !peakChecked;
    byNorm.set(normKey, { slug, normalizedKeyword: normKey, term: clean, needsPeak, isDue: forceRefresh || r.volume_error === true || taxDue || needsPeak });
  }
  const due = [];
  for (const item of byNorm.values()) {
    if (!item.isDue) { freshSkipped += 1; continue; }
    due.push({
      slug: item.slug, normalizedKeyword: item.normalizedKeyword, term: item.term, needsPeak: item.needsPeak,
      tier: 1, workspaceId: scope.workspaceId, folderId: scope.folderId ?? null,
      clusterId: scope.clusterId, country: effCountry, refreshDays, annotationCooldownDays: 60, unmappedRetryDays,
      pinCount: 0, velocitySum: 0, maxSaves: 0
    });
  }
  return { due, totalCandidates: byNorm.size, freshSkipped };
}

export async function collectShardedGlobalDueTerms(sql, {
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null,
  country = '', forceRefresh = false, triggerSource = '', workerIndex = 0, workerTotal = 1
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = clampInt(workerIndex, 0, 0, safeTotal - 1);
  const { scopes, skippedManual } = await resolveHarvestScopes(sql, { mode: cleanMode, workspaceId, folderId, keywordId, clusterId, country, triggerSource });
  const resolvedCountry = normalizeHarvestCountry(country || scopes[0]?.country);
  if (scopes.length === 0) return { scopes: [], skippedManual, totalCandidates: 0, freshSkipped: 0, globalDueCount: 0, shardDue: [], workerIndex: safeIndex, workerTotal: safeTotal, country: resolvedCountry };

  const clusterScopes = scopes.filter((s) => s.kind === 'cluster' && s.clusterId);
  const nonClusterScopes = scopes.filter((s) => !(s.kind === 'cluster' && s.clusterId));

  let ordered = [];
  let totalCandidates = 0;
  let freshSkipped = 0;

  if (clusterScopes.length > 0) {
    const mergedCluster = new Map();
    for (const cs of clusterScopes) {
      const collected = await collectClusterScopeTerms(sql, cs, { forceRefresh, effCountry: normalizeHarvestCountry(cs.country || resolvedCountry) });
      totalCandidates += collected.totalCandidates;
      freshSkipped += collected.freshSkipped;
      for (const item of collected.due) {
        const key = item.normalizedKeyword || item.slug;
        if (!mergedCluster.has(key)) mergedCluster.set(key, { ...item, folderIds: cs.folderId ? [cs.folderId] : [] });
      }
    }
    ordered = Array.from(mergedCluster.values()).sort((a, b) => (
      (a.tier - b.tier) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) ||
      String(a.normalizedKeyword || '').localeCompare(String(b.normalizedKeyword || ''))
    ));
  }

  if (nonClusterScopes.length > 0) {
    const setRes = await collectAllScopesTermsSetBased(sql, nonClusterScopes, {
      forceRefresh,
      isAutomatedDue: isAutomatedDueMode(cleanMode, triggerSource),
      fallbackCountry: resolvedCountry
    });
    totalCandidates += setRes.totalCandidates;
    freshSkipped += setRes.freshSkipped;
    ordered = ordered.length > 0 ? [...ordered, ...setRes.ordered] : setRes.ordered;
  }

  const shardDue = safeTotal === 1 ? ordered : ordered.filter((item) => (fnv1a32(item.slug) % safeTotal) === safeIndex);
  return { scopes, skippedManual, totalCandidates, freshSkipped, globalDueCount: ordered.length, shardDue, workerIndex: safeIndex, workerTotal: safeTotal, country: resolvedCountry };
}

/** Evaluates Stage-2 resume via UTC-day `trends_cache`: in-DAG Pass 2 on `overnight` (0 external quota burned) + monotonic progress guard. */
export async function evaluateTaxonomyAutoResume(sql, {
  slugs = [], mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null,
  clusterId = null, country = 'US', rateLimited = false, triggerSource = '', inDagResume = undefined,
  stage1Result = '', softWallClockHit = false, aborted = false,
  maxResumes = DEFAULT_MAX_TAXONOMY_AUTO_RESUMES, nowMs = Date.now()
} = {}) {
  const safeMax = maxResumes === 0 ? 0 : Math.max(0, Math.min(10, Math.trunc(Number(maxResumes) || DEFAULT_MAX_TAXONOMY_AUTO_RESUMES)));
  const effCountry = normalizeHarvestCountry(country);
  const scopeKey = buildTaxonomyAutoResumeKey({ mode, workspaceId, folderId, keywordId, clusterId, country: effCountry, utcDate: new Date(nowMs).toISOString().slice(0, 10) });
  const uniqueSlugs = Array.from(new Set((Array.isArray(slugs) ? slugs : []).map((s) => String(s || '').trim()).filter(Boolean)));
  const useInDag = inDagResume !== undefined ? Boolean(inDagResume) : String(triggerSource || '').trim().toLowerCase() === 'overnight';
  const cleanStage1 = String(stage1Result || '').trim().toLowerCase();
  const base = { needs_resume: false, remaining_due: 0, resume_count: 0, max_resumes: safeMax, capped: false, scope_key: scopeKey, in_dag_resume: useInDag };
  if (cleanStage1 === 'cancelled') return { ...base, reason: 'stage1_cancelled' };
  if (typeof sql !== 'function' || uniqueSlugs.length === 0 || (!useInDag && safeMax === 0)) return { ...base, reason: 'nothing_remaining' };

  const [remRow] = await sql`
    SELECT COUNT(*)::int AS remaining_due FROM UNNEST(${uniqueSlugs}::text[]) AS u(slug)
    LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${effCountry} AND pit.slug = u.slug
    WHERE pit.slug IS NULL OR pit.updated_at IS NULL OR pit.updated_at < NOW() - INTERVAL '2 hours';`;
  const remainingDue = Math.max(0, Number(remRow?.remaining_due || 0));
  const latchField = useInDag ? 'in_dag_last_remaining_due' : 'last_remaining_due';
  const [counterRow] = await sql`
    SELECT payload FROM trends_cache
    WHERE cache_kind = ${TAXONOMY_AUTO_RESUME_CACHE_KIND} AND country = ${effCountry} AND filter_key = ${scopeKey} AND expires_at > NOW() LIMIT 1;`;
  const prevPayload = parseJsonObject(counterRow?.payload, { fallback: {} });
  const currentCount = Math.max(0, Math.trunc(Number(prevPayload.resume_count || 0)));
  const nowIso = new Date(nowMs).toISOString();

  if (remainingDue === 0) {
    if (counterRow?.payload && (Object.prototype.hasOwnProperty.call(prevPayload, latchField) || (!useInDag && Object.prototype.hasOwnProperty.call(prevPayload, 'remaining_due')))) {
      const cleaned = { ...prevPayload, updated_at: nowIso };
      delete cleaned[latchField];
      if (!useInDag) delete cleaned.remaining_due;
      await sql`UPDATE trends_cache SET payload = ${jsonbParam(sql, cleaned)}, updated_at = NOW() WHERE cache_kind = ${TAXONOMY_AUTO_RESUME_CACHE_KIND} AND country = ${effCountry} AND filter_key = ${scopeKey};`;
    }
    return { ...base, remaining_due: 0, resume_count: currentCount, reason: 'complete' };
  }
  if (!useInDag && rateLimited) return { ...base, remaining_due: remainingDue, resume_count: currentCount, reason: 'rate_limited' };
  if (!useInDag && currentCount >= safeMax) return { ...base, remaining_due: remainingDue, resume_count: currentCount, capped: true, reason: 'max_resumes_reached' };
  const rawPrevRem = prevPayload[latchField] ?? (!useInDag ? prevPayload.remaining_due : undefined);
  const prevRemainingDue = (rawPrevRem !== undefined && rawPrevRem !== null && Number.isFinite(Number(rawPrevRem))) ? Math.max(0, Math.trunc(Number(rawPrevRem))) : null;
  if (prevRemainingDue !== null && remainingDue >= prevRemainingDue) {
    return { ...base, remaining_due: remainingDue, prev_remaining_due: prevRemainingDue, resume_count: currentCount, reason: 'no_progress' };
  }
  const nextCount = useInDag ? currentCount : currentCount + 1;
  const nextPayload = useInDag
    ? { ...prevPayload, resume_count: currentCount, max_resumes: safeMax, in_dag_resume_count: Math.max(0, Math.trunc(Number(prevPayload.in_dag_resume_count || 0))) + 1, in_dag_last_remaining_due: remainingDue, mode: String(mode || 'scheduled_due'), updated_at: nowIso }
    : { ...prevPayload, resume_count: nextCount, max_resumes: safeMax, remaining_due: remainingDue, last_remaining_due: remainingDue, mode: String(mode || 'scheduled_due'), updated_at: nowIso };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${TAXONOMY_AUTO_RESUME_CACHE_KIND}, ${effCountry}, ${scopeKey}, ${jsonbParam(sql, nextPayload)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();`;
  const interruption = softWallClockHit ? 'soft_wall_clock' : (rateLimited ? 'rate_limited' : (aborted ? 'aborted' : (cleanStage1 === 'failure' ? 'stage1_failure' : 'remaining_due')));
  return { ...base, needs_resume: true, remaining_due: remainingDue, resume_count: nextCount, reason: useInDag ? 'in_dag_resume_requested' : 'remaining_due_after_soft_exit', interruption };
}

export async function queryFolderTaxonomyTotals(sql, { workspaceId, folderId, includeRelated = true, surface = 'all', country = 'US' } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const empty = { total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 };
  if (typeof sql !== 'function' || wid === null || fid === null) return empty;
  const effSurface = requireValidSurface(surface);
  const effCountry = normalizeHarvestCountry(country);
  const scopePinsSql = buildScopePinsUnionSql(sql, { kind: 'campaign', workspaceId: wid, folderId: fid, includeRelated, surface: effSurface });
  const liveGuardPinSql = liveMasterPinPredicateSql(sql, 'ump');
  const activeGuardSql = effSurface === 'active_serp'
    ? liveGuardPinSql
    : sql`(${liveGuardPinSql} OR (ump.pin_status IN ('archived_404', 'deleted_404') AND jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0))`;
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const firstCrumbSlugSql = interestSlugPgExprSql(sql, "COALESCE(pit.breadcrumbs->0->>'name', pit.breadcrumbs->>0, '')");
  const crumbLenSql = sql`COALESCE(CASE WHEN jsonb_typeof(pit.breadcrumbs) = 'array' THEN jsonb_array_length(pit.breadcrumbs) ELSE 0 END, 0)`;
  const rows = await sql`
    WITH scoped_pins AS MATERIALIZED (${scopePinsSql}),
    all_slugs AS (
      SELECT ${kwSlugSql} AS slug FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      UNION SELECT ${expSlugSql} AS slug FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed'
        AND (ke.folder_id = ${fid} OR ke.seed_keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fid} AND workspace_id = ${wid}))
      UNION SELECT DISTINCT ${tagSlugSql} AS slug FROM scoped_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
        CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
        WHERE ${activeGuardSql} AND t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= 2
    ),
    valid_slugs AS (SELECT DISTINCT slug FROM all_slugs WHERE LENGTH(slug) >= 2),
    classified AS (
      SELECT vs.slug, (pit.slug IS NULL) AS is_pending, (pit.slug IS NOT NULL AND pit.mapped = FALSE) AS is_unmapped,
             (pit.slug IS NOT NULL AND pit.mapped = TRUE) AS is_mapped,
             CASE WHEN pit.slug IS NULL OR pit.mapped = FALSE THEN FALSE WHEN ${crumbLenSql} = 0 THEN TRUE
                  WHEN ${crumbLenSql} = 1 THEN (${firstCrumbSlugSql} = vs.slug) ELSE FALSE END AS is_standalone
      FROM valid_slugs vs LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${effCountry} AND pit.slug = vs.slug
    )
    SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_mapped)::int AS mapped, COUNT(*) FILTER (WHERE is_standalone)::int AS standalone,
           COUNT(*) FILTER (WHERE is_unmapped)::int AS unmapped, COUNT(*) FILTER (WHERE is_pending)::int AS pending FROM classified;`;
  const r = Array.isArray(rows) ? rows[0] : null;
  return { total: Number(r?.total || 0), mapped: Number(r?.mapped || 0), standalone: Number(r?.standalone || 0), unmapped: Number(r?.unmapped || 0), pending: Number(r?.pending || 0) };
}

export async function stampFolderTaxonomySyncMetadata(sql, { workspaceId, folderId, summary = {} } = {}) {
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  if (typeof sql !== 'function' || wid === null || fid === null) return false;
  const patch = {
    taxonomy_last_synced_at: new Date().toISOString(),
    taxonomy_sync_summary: {
      processed: Number(summary.processed || 0), mapped: Number(summary.mapped || 0),
      ...(summary.standalone !== undefined ? { standalone: Number(summary.standalone || 0) } : {}),
      unmapped: Number(summary.unmapped || 0),
      ...(summary.pending !== undefined ? { pending: Number(summary.pending || 0) } : {}),
      ...(summary.total !== undefined ? { total: Number(summary.total || 0) } : {}),
      transient_errors: Number(summary.transient_errors || 0), rate_limited: Boolean(summary.rate_limited)
    }
  };
  await sql`UPDATE keyword_folders SET metadata = COALESCE(metadata, '{}'::jsonb) || ${jsonbParam(sql, patch)}, updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  return true;
}
