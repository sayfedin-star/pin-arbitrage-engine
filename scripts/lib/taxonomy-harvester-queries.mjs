/**
 * scripts/lib/taxonomy-harvester-queries.mjs
 *
 * Zero-Cookie SQL Scope Resolution, 4-Tier Priority Term Collection,
 * Domain Table Back-Sync & Folder Metadata Stamping (`< 360 LOC`).
 * Strictly NEVER reads cookie tables or encryption keys.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { activeCampaignFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../src/domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { normalizeTaxonomyRefreshDays, VALID_TAXONOMY_REFRESH_DAYS } from '../../src/modules/workspaces/context.mjs';
import { buildFolderNewbornOwnershipSql } from '../../src/modules/newborn/inbox-sql-helpers.mjs';
import {
  getInterestTaxonomyCacheEntries,
  isInterestTaxonomyFresh,
  isPgProgrammingError
} from '../../src/modules/keywords/trends-cache.mjs';
import { buildCanonicalTaxonomyChain } from '../../src/modules/keywords/taxonomy-service.mjs';

function parseJsonObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw);
      return (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function resolveEffectiveRefreshDays(folderMetaRaw, wsTargetsRaw) {
  const fMeta = parseJsonObj(folderMetaRaw);
  const wsTargets = parseJsonObj(wsTargetsRaw);
  const wsDefault = normalizeTaxonomyRefreshDays(wsTargets.taxonomy_refresh_days, 7);
  const rawOverride = fMeta.taxonomy_refresh_days;
  if (rawOverride !== null && rawOverride !== undefined && rawOverride !== '' && typeof rawOverride !== 'boolean') {
    const n = Number(rawOverride);
    if (Number.isInteger(n) && VALID_TAXONOMY_REFRESH_DAYS.includes(n)) return n;
  }
  return wsDefault;
}

/**
 * Resolves harvest scopes for `'scheduled_due' | 'campaign_sync' | 'keyword_sync' | 'workspace_sync'`.
 * In `'scheduled_due'` mode, campaigns & workspaces with effective `taxonomy_refresh_days === 0`
 * (Manual) are strictly skipped.
 */
export async function resolveHarvestScopes(sql, {
  mode = 'scheduled_due',
  workspaceId = null,
  folderId = null,
  keywordId = null
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : null;
  const fid = (Number.isInteger(Number(folderId)) && Number(folderId) > 0) ? Number(folderId) : null;
  const kid = (Number.isInteger(Number(keywordId)) && Number(keywordId) > 0) ? Number(keywordId) : null;

  if (cleanMode === 'keyword_sync' && kid) {
    const rows = await sql`
      SELECT tk.id AS keyword_id, tk.keyword,
             COALESCE(${wid}, wk.workspace_id, 1)::int AS workspace_id,
             ws.extraction_targets AS ws_targets,
             (SELECT kf.metadata FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id AND (${wid}::int IS NULL OR kf.workspace_id = ${wid})
              ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
      LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(${wid}, wk.workspace_id, 1)
      WHERE tk.id = ${kid}
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { scopes: [], skippedManual: 0 };
    return {
      scopes: [{
        kind: 'keyword',
        workspaceId: Number(row.workspace_id || wid || 1),
        folderId: null,
        keywordId: Number(row.keyword_id),
        label: `keyword:${row.keyword_id}`,
        refreshDays: resolveEffectiveRefreshDays(row.folder_meta, row.ws_targets)
      }],
      skippedManual: 0
    };
  }

  if (cleanMode === 'campaign_sync' && fid) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid}
        AND (${wid}::int IS NULL OR kf.workspace_id = ${wid})
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { scopes: [], skippedManual: 0 };
    return {
      scopes: [{
        kind: 'campaign',
        workspaceId: Number(row.workspace_id),
        folderId: Number(row.folder_id),
        keywordId: null,
        label: `folder:${row.folder_id}`,
        refreshDays: resolveEffectiveRefreshDays(row.metadata, row.ws_targets)
      }],
      skippedManual: 0
    };
  }

  const activeFilterSql = activeCampaignFolderFilterSql(sql, 'kf');
  const folderRows = await sql`
    SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE (${wid}::int IS NULL OR kf.workspace_id = ${wid})
      AND ${activeFilterSql}
    ORDER BY kf.workspace_id ASC, kf.id ASC;
  `;

  const scopes = [];
  let skippedManual = 0;
  for (const r of (Array.isArray(folderRows) ? folderRows : [])) {
    const refreshDays = resolveEffectiveRefreshDays(r.metadata, r.ws_targets);
    if (cleanMode === 'scheduled_due' && refreshDays === 0) {
      skippedManual += 1;
      continue;
    }
    scopes.push({
      kind: 'campaign',
      workspaceId: Number(r.workspace_id),
      folderId: Number(r.folder_id),
      keywordId: null,
      label: `folder:${r.folder_id}`,
      refreshDays
    });
  }

  const wsRows = await sql`
    SELECT w.id AS workspace_id, ws.extraction_targets AS ws_targets
    FROM workspaces w
    LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
    WHERE (${wid}::int IS NULL OR w.id = ${wid})
      AND EXISTS (
        SELECT 1 FROM workspace_keywords wk
        WHERE wk.workspace_id = w.id AND wk.is_active = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            WHERE kfi.workspace_id = w.id AND kfi.keyword_id = wk.keyword_id
          )
      )
    ORDER BY w.id ASC;
  `;
  for (const w of (Array.isArray(wsRows) ? wsRows : [])) {
    const wsRefresh = resolveEffectiveRefreshDays(null, w.ws_targets);
    if (cleanMode === 'scheduled_due' && wsRefresh === 0) {
      skippedManual += 1;
      continue;
    }
    scopes.push({
      kind: 'workspace_standalone',
      workspaceId: Number(w.workspace_id),
      folderId: null,
      keywordId: null,
      label: `ws:${w.workspace_id}:standalone`,
      refreshDays: wsRefresh
    });
  }

  return { scopes, skippedManual };
}

function buildScopePinsUnionSql(sql, scope) {
  const { kind, workspaceId: wid, folderId: fid, keywordId: kid } = scope;
  if (kind === 'keyword' && kid) {
    return sql`
      SELECT ksp.pin_id FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)
      UNION
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND wnp.source_keyword_id = ${kid}
    `;
  }
  if (kind === 'campaign' && fid) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    return sql`
      SELECT ksp.pin_id FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      UNION
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND ${nbOwnSql}
      UNION
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION
      SELECT cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs
      JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
      WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled'
    `;
  }
  return sql`
    SELECT ksp.pin_id FROM workspace_keywords wk
    JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id
    WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
      AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id)
  `;
}

/**
 * Collects prioritized, deduplicated taxonomy harvest candidates across 4 tiers:
 * (1) Tracked keywords, (2) Expansions + cached `ideas_pivots` / `related_interests`,
 * (3) Multi-pin annotations (`pin_count >= 2` by `pin_count DESC, velocity_sum DESC`),
 * (4) 1-pin annotations (`max_saves DESC`).
 * Filters by `isInterestTaxonomyFresh(updated_at, scope.refreshDays)` unless `forceRefresh`.
 */
export async function collectPriorityTermsForScope(sql, scope, { forceRefresh = false, limit = 500 } = {}) {
  const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
  const { kind, workspaceId: wid, folderId: fid, keywordId: kid } = scope;
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const scopePinsSql = buildScopePinsUnionSql(sql, scope);

  const kwPromise = kind === 'keyword' && kid
    ? sql`SELECT id, keyword AS term FROM tracked_keywords WHERE id = ${kid};`
    : (kind === 'campaign' && fid
      ? sql`SELECT tk.id, tk.keyword AS term FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} ORDER BY tk.search_volume DESC NULLS LAST, tk.id ASC;`
      : sql`SELECT tk.id, tk.keyword AS term FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) ORDER BY tk.id ASC;`);

  const expPromise = kind === 'keyword' && kid
    ? sql`SELECT expanded_term AS term FROM keyword_expansions WHERE workspace_id = ${wid} AND seed_keyword_id = ${kid} AND routing_status <> 'dismissed' ORDER BY expansion_score DESC LIMIT 250;`
    : (kind === 'campaign' && fid
      ? sql`SELECT expanded_term AS term FROM keyword_expansions WHERE workspace_id = ${wid} AND routing_status <> 'dismissed' AND (folder_id = ${fid} OR seed_keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fid} AND workspace_id = ${wid})) ORDER BY expansion_score DESC LIMIT 400;`
      : sql`SELECT expanded_term AS term FROM keyword_expansions WHERE workspace_id = ${wid} AND folder_id IS NULL AND routing_status <> 'dismissed' ORDER BY expansion_score DESC LIMIT 200;`);

  const annPromise = sql`
    WITH scoped_pins AS (${scopePinsSql}),
    pin_tags AS (
      SELECT DISTINCT ON (sp.pin_id, sl.slug_val)
        sp.pin_id, ump.save_count, ump.daily_save_velocity, t.raw_tag, sl.slug_val
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag)
      CROSS JOIN LATERAL (SELECT ${tagSlugSql} AS slug_val) sl
      WHERE LENGTH(BTRIM(t.raw_tag)) >= 2
        AND sl.slug_val <> ''
      ORDER BY sp.pin_id, sl.slug_val, LENGTH(t.raw_tag) ASC
    )
    SELECT slug_val AS slug, MIN(raw_tag) AS term, COUNT(DISTINCT pin_id)::int AS pin_count,
           COALESCE(SUM(GREATEST(0, COALESCE(daily_save_velocity, 0))), 0)::double precision AS velocity_sum,
           COALESCE(MAX(save_count), 0)::bigint AS max_saves
    FROM pin_tags WHERE slug_val <> '' GROUP BY slug_val
    ORDER BY (COUNT(DISTINCT pin_id) >= 2) DESC,
             CASE WHEN COUNT(DISTINCT pin_id) >= 2 THEN COUNT(DISTINCT pin_id) ELSE 0 END DESC,
             CASE WHEN COUNT(DISTINCT pin_id) >= 2 THEN COALESCE(SUM(GREATEST(0, COALESCE(daily_save_velocity, 0))), 0) ELSE 0 END DESC,
             COALESCE(MAX(save_count), 0) DESC
    LIMIT 1500;
  `;

  const [kwRows, expRows, annRows] = await Promise.all([kwPromise, expPromise, annPromise]);

  const bySlug = new Map();
  const addCandidate = (rawTerm, tier, meta = {}) => {
    const clean = decodeHtmlEntities(toSafePrimitiveString(rawTerm)).replace(/\s+/g, ' ').trim();
    const slug = slugifyInterestTerm(clean);
    if (!slug || slug.length < 2 || bySlug.has(slug)) return;
    bySlug.set(slug, { slug, term: clean, tier, ...meta });
  };

  for (const r of (Array.isArray(kwRows) ? kwRows : [])) addCandidate(r.term, 1, { keywordId: r.id });
  for (const r of (Array.isArray(expRows) ? expRows : [])) addCandidate(r.term, 2);

  // Pull cached `ideas_pivots` (`full_name`) & `related_interests` from Tier 1/2 cached entries into Tier 2
  const seedSlugs = Array.from(bySlug.keys());
  const seedCache = seedSlugs.length > 0 ? await getInterestTaxonomyCacheEntries(sql, seedSlugs, { country: 'US' }) : new Map();
  for (const entry of seedCache.values()) {
    const p = entry?.payload;
    if (!p || p.mapped !== true) continue;
    for (const piv of (Array.isArray(p.ideas_pivots) ? p.ideas_pivots : [])) {
      addCandidate(typeof piv === 'string' ? piv : (piv?.full_name || piv?.name || piv?.label || ''), 2);
    }
    for (const rel of (Array.isArray(p.related_interests) ? p.related_interests : [])) {
      addCandidate(typeof rel === 'string' ? rel : (rel?.name || rel?.term || ''), 2);
    }
  }

  for (const r of (Array.isArray(annRows) ? annRows : [])) {
    const pinCount = Number(r.pin_count || 0);
    addCandidate(r.term || r.slug, pinCount >= 2 ? 3 : 4, {
      pinCount,
      velocitySum: Number(r.velocity_sum || 0),
      maxSaves: Number(r.max_saves || 0)
    });
  }

  const allCandidates = Array.from(bySlug.values());
  const existingMap = allCandidates.length > 0
    ? await getInterestTaxonomyCacheEntries(sql, allCandidates.map((c) => c.slug), { country: 'US' })
    : new Map();

  const due = [];
  let freshSkipped = 0;
  for (const cand of allCandidates) {
    const cached = existingMap.get(cand.slug);
    if (!forceRefresh && cached?.hit && isInterestTaxonomyFresh(cached.updated_at, scope.refreshDays)) {
      freshSkipped += 1;
      continue;
    }
    due.push(cand);
    if (due.length >= safeLimit) break;
  }

  return {
    due,
    totalCandidates: allCandidates.length,
    freshSkipped
  };
}

/**
 * Syncs mapped Pinterest Interest volume/interest_id/seo_breadcrumbs back to `tracked_keywords`
 * and `keyword_expansions`.
 */
export async function syncMappedTaxonomyToDomainTables(sql, { slug, term, mappedData, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !slug || !mappedData) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const interestId = toSafePrimitiveString(mappedData.interest_id || mappedData.id || '').trim() || null;
  const rawVol = mappedData.internal_search_count ?? mappedData.search_volume ?? null;
  const vol = (rawVol !== null && rawVol !== undefined && Number.isFinite(Number(rawVol)))
    ? Math.max(0, Math.round(Number(rawVol))) : null;
  const ideaUrl = sanitizeHttpUrl(toSafePrimitiveString(mappedData.canonical_url || ''), { pinterestBase: true }) || null;
  const rawCrumbs = Array.isArray(mappedData.seo_breadcrumb_links) && mappedData.seo_breadcrumb_links.length > 0
    ? mappedData.seo_breadcrumb_links
    : (Array.isArray(mappedData.seo_breadcrumbs) ? mappedData.seo_breadcrumbs : []);
  const chain = buildCanonicalTaxonomyChain(rawCrumbs, { keyword: mappedData.name || term || '', interestId, searchVolume: vol });

  const kwSlugSql = interestSlugPgExprSql(sql, 'keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'expanded_term');
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : null;

  try {
    const [kwRes, expRes] = await Promise.all([
      sql`
        UPDATE tracked_keywords
        SET search_volume = COALESCE(${vol}, search_volume),
            interest_id = COALESCE(${interestId}, interest_id),
            seo_breadcrumbs = CASE WHEN ${chain.length > 0} THEN ${jsonbParam(sql, chain)} ELSE seo_breadcrumbs END,
            taxonomy_checked_at = NOW(),
            updated_at = NOW()
        WHERE ${kwSlugSql} = ${slug}
        RETURNING id;
      `,
      sql`
        UPDATE keyword_expansions
        SET search_volume = COALESCE(${vol}, search_volume),
            interest_id = COALESCE(${interestId}, interest_id),
            idea_url = COALESCE(${ideaUrl}, idea_url),
            has_taxonomy = TRUE,
            updated_at = NOW()
        WHERE ${expSlugSql} = ${slug}
          AND (${wid}::int IS NULL OR workspace_id = ${wid})
        RETURNING id;
      `
    ]);
    return {
      keywordsUpdated: Array.isArray(kwRes) ? kwRes.length : 0,
      expansionsUpdated: Array.isArray(expRes) ? expRes.length : 0
    };
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    return { keywordsUpdated: 0, expansionsUpdated: 0 };
  }
}

/**
 * Stamps `keyword_folders.metadata.taxonomy_last_synced_at` and compact summary via `jsonbParam`.
 */
export async function stampFolderTaxonomySyncMetadata(sql, { workspaceId, folderId, summary = {} } = {}) {
  const wid = Number(workspaceId);
  const fid = Number(folderId);
  if (typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0 || !Number.isInteger(fid) || fid <= 0) return false;
  const patch = {
    taxonomy_last_synced_at: new Date().toISOString(),
    taxonomy_sync_summary: {
      processed: Number(summary.processed || 0),
      mapped: Number(summary.mapped || 0),
      unmapped: Number(summary.unmapped || 0),
      transient_errors: Number(summary.transient_errors || 0),
      rate_limited: Boolean(summary.rate_limited)
    }
  };
  await sql`
    UPDATE keyword_folders
    SET metadata = COALESCE(metadata, '{}'::jsonb) || ${jsonbParam(sql, patch)},
        updated_at = NOW()
    WHERE id = ${fid} AND workspace_id = ${wid};
  `;
  return true;
}
