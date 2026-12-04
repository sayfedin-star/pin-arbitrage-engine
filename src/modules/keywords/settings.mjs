/**
 * Keyword Settings, Workspace SERP Quota Configuration & Dynamic Registration (`< 500 LOC`)
 *
 * Aligns 100% to `workspace_settings.default_serp_top_n` (`20`) and nullable `keyword_folders.serp_top_n`
 * (`COALESCE(kf.serp_top_n, ws.default_serp_top_n, 20)`).
 */

import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';

const MIN_SERP_QUOTA = 10;
const MAX_SERP_QUOTA = 2000;
const DEFAULT_SERP_QUOTA = 20;

export function clampSerpQuota(value, fallback = DEFAULT_SERP_QUOTA) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(MIN_SERP_QUOTA, Math.min(MAX_SERP_QUOTA, Math.round(parsed)));
}

export function clampSerpTopN(value, fallback = DEFAULT_SERP_QUOTA, { allowNull = false } = {}) {
  if (value === null) return allowNull ? null : fallback;
  if (value === undefined || value === '') return allowNull ? null : fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return allowNull ? null : fallback;
  return Math.max(5, Math.min(100, Math.round(parsed)));
}

export function computePagesForQuota(pins) {
  const safePins = clampSerpQuota(pins, DEFAULT_SERP_QUOTA);
  return Math.max(1, Math.min(100, Math.ceil(safePins / 25)));
}

/**
 * Precedence resolver for SERP pin harvest quota:
 * explicitMaxPins > keywordTargetPins > folderMaxPins > appSettings.default_serp_top_n/max_serp_pins > keywordPagesLimit * 25 > 20
 */
export function resolveEffectiveSerpQuota({
  explicitMaxPins = null,
  keywordTargetPins = null,
  keywordPagesLimit = null,
  folderMaxPins = null,
  appSettings = null
} = {}) {
  const candidates = [
    explicitMaxPins,
    keywordTargetPins,
    folderMaxPins,
    appSettings?.default_serp_top_n,
    appSettings?.max_serp_pins,
    appSettings?.default_max_pins,
    (keywordPagesLimit !== undefined && keywordPagesLimit !== null && keywordPagesLimit !== '' && Number(keywordPagesLimit) > 0)
      ? Number(keywordPagesLimit) * 25
      : null
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const num = Number(candidate);
    if (Number.isFinite(num) && num > 0) {
      return clampSerpQuota(num, DEFAULT_SERP_QUOTA);
    }
  }
  return DEFAULT_SERP_QUOTA;
}

/**
 * Retrieves workspace-scoped keyword crawl intelligence settings from `workspace_settings` SSOT.
 * Never returns raw Pinterest cookies.
 */
export async function getAppSettings(sql, { workspaceId = DEFAULT_WORKSPACE_ID, env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let defaultSerpTopN = DEFAULT_SERP_QUOTA;
  let maxPinAgeDays = 30;
  let minRepinCount = 20;
  let minSaveCount = 0;
  let executionMode = 'fleet';
  let pinGraphRules = {};
  let expansionRules = { auto_route_to_newborn: false, auto_track_keywords: false, max_hop_depth: 2 };

  if (sql && typeof sql === 'function') {
    try {
      const rows = await sql`
        SELECT
          default_serp_top_n,
          max_pin_age_days,
          min_repin_count,
          min_save_count,
          execution_mode,
          pin_graph_rules,
          expansion_rules,
          updated_at
        FROM workspace_settings
        WHERE workspace_id = ${wid}
        LIMIT 1;
      `;
      const row = rows?.[0] || null;
      if (row) {
        if (row.default_serp_top_n != null) defaultSerpTopN = clampSerpTopN(row.default_serp_top_n, DEFAULT_SERP_QUOTA);
        if (row.max_pin_age_days != null) maxPinAgeDays = Math.max(1, Math.min(3650, Math.round(Number(row.max_pin_age_days) || 30)));
        if (row.min_repin_count != null) minRepinCount = Math.max(0, Math.round(Number(row.min_repin_count) || 0));
        if (row.min_save_count != null) minSaveCount = Math.max(0, Math.round(Number(row.min_save_count) || 0));
        if (row.execution_mode) executionMode = String(row.execution_mode);
        if (row.pin_graph_rules && typeof row.pin_graph_rules === 'object') pinGraphRules = row.pin_graph_rules;
        if (row.expansion_rules && typeof row.expansion_rules === 'object') {
          expansionRules = { ...expansionRules, ...row.expansion_rules };
        }
      }
    } catch (err) {
      console.warn('[Settings] Failed reading workspace_settings from DB:', err.message);
    }
  }

  const cookieState = await resolveActivePinterestCookie(sql, { workspaceId: wid, env })
    .catch(() => ({ hasCookie: false }));

  return {
    workspace_id: wid,
    enable_serp_harvest: true,
    default_serp_top_n: defaultSerpTopN,
    default_crawl_pages: computePagesForQuota(defaultSerpTopN),
    default_max_pins: defaultSerpTopN,
    max_serp_pins: defaultSerpTopN,
    max_catalog_inspect: 0,
    default_crawl_scope: 'all_pins',
    default_inspection_mode: 'full_catalog',
    exclude_promoted: true,
    exclude_boards_and_suggestions: true,
    exclude_ignored_pins: true,
    execution_mode: executionMode,
    max_pin_age_days: maxPinAgeDays,
    min_repin_count: minRepinCount,
    min_save_count: minSaveCount,
    pin_graph_rules: pinGraphRules,
    expansion_rules: expansionRules,
    pinterest_cookie: '',
    has_pinterest_cookie: Boolean(cookieState?.hasCookie),
    breakout_rules: {
      max_pin_age_days: maxPinAgeDays,
      min_daily_save_velocity: 3.0,
      min_repins: minRepinCount,
      target_rank_zone: [20, 400]
    }
  };
}

/**
 * Updates workspace SERP Top-N (`workspace_settings.default_serp_top_n`) and optionally propagates
 * updated limits atomically to non-shared workspace `tracked_keywords`, demoting excess ranks to vault.
 */
export async function updateAppSettings(sql, newSettings = {}, { workspaceId = DEFAULT_WORKSPACE_ID, env = null } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const current = await getAppSettings(sql, { workspaceId: wid, env });
  const rawIncoming = (newSettings && typeof newSettings === 'object' ? newSettings : {});
  const applyToAll = Boolean(
    rawIncoming.apply_to_all === true ||
    rawIncoming.apply_to_all === 'true' ||
    rawIncoming.apply_global_to_keywords === true
  );

  const requestedTopN = rawIncoming.default_serp_top_n ?? rawIncoming.max_serp_pins ?? rawIncoming.default_max_pins;
  const nextTopN = requestedTopN !== undefined
    ? clampSerpTopN(requestedTopN, current.default_serp_top_n)
    : current.default_serp_top_n;

  const targetPinCount = resolveEffectiveSerpQuota({
    explicitMaxPins: requestedTopN !== undefined ? requestedTopN : nextTopN,
    keywordPagesLimit: rawIncoming.default_crawl_pages
  });
  const pagesLimit = computePagesForQuota(targetPinCount);
  const inspMode = rawIncoming.default_inspection_mode ? String(rawIncoming.default_inspection_mode).trim() : null;

  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  await runInTx(async (tx) => {
    await tx`
      INSERT INTO workspace_settings (workspace_id, default_serp_top_n, updated_at)
      VALUES (${wid}, ${nextTopN}, NOW())
      ON CONFLICT (workspace_id) DO UPDATE SET
        default_serp_top_n = EXCLUDED.default_serp_top_n,
        updated_at = NOW();
    `;

    if (applyToAll) {
      await tx`
        UPDATE tracked_keywords tk
        SET target_pin_count = ${targetPinCount}, crawl_pages_limit = ${pagesLimit},
            inspection_mode = COALESCE(${inspMode}, tk.inspection_mode), updated_at = NOW()
        WHERE EXISTS (
          SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${wid}
        )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${wid}
          );
      `;
      await tx`
        UPDATE keyword_serp_positions ksp
        SET is_displaced = TRUE, last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
            rank_position = NULL, displaced_date = COALESCE(ksp.displaced_date, (NOW() AT TIME ZONE 'UTC')::date),
            updated_at = NOW()
        WHERE ksp.is_displaced = FALSE AND ksp.rank_position IS NOT NULL AND ksp.rank_position > ${targetPinCount}
          AND EXISTS (
            SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid}
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            WHERE kfi2.keyword_id = ksp.keyword_id AND kf2.workspace_id <> ${wid}
          );
      `;
    }
  });

  return {
    ...current,
    default_serp_top_n: nextTopN,
    default_max_pins: nextTopN,
    max_serp_pins: nextTopN,
    default_crawl_pages: computePagesForQuota(nextTopN),
    pinterest_cookie: '',
    has_pinterest_cookie: Boolean(current.has_pinterest_cookie)
  };
}

/**
 * Updates individual keyword settings (`target_pin_count`, `crawl_pages_limit`, `inspection_mode`)
 * and atomically demotes active ranks exceeding `target_pin_count` to the Displaced Vault.
 */
export async function updateKeywordSettings(sql, keywordId, settings = {}, options = {}) {
  const kid = Number(keywordId);
  if (!kid) throw new Error('Valid keyword ID is required');
  const rawWorkspaceId = options?.workspaceId ?? settings?.workspaceId ?? settings?.workspace_id ?? null;
  const wid = parsePositiveWorkspaceId(rawWorkspaceId);
  if (rawWorkspaceId !== null && rawWorkspaceId !== undefined) {
    const kwOwn = await assertKeywordInWorkspace(sql, kid, rawWorkspaceId);
    if (Number(kwOwn?.otherWorkspaceCount || 0) > 0) {
      const err = new Error(`Keyword ${kid} is shared across multiple workspaces and cannot be modified globally.`);
      err.status = 409;
      err.code = 'KEYWORD_SHARED';
      throw err;
    }
  }
  const hasExplicitPins = settings.target_pin_count !== undefined && settings.target_pin_count !== null && settings.target_pin_count !== '';
  const hasExplicitPages = settings.crawl_pages_limit !== undefined && settings.crawl_pages_limit !== null && settings.crawl_pages_limit !== '';
  if (hasExplicitPins && typeof settings.target_pin_count !== 'number' && typeof settings.target_pin_count !== 'string') {
    throw Object.assign(new Error('target_pin_count must be a positive number.'), { status: 400, statusCode: 400 });
  }
  if (hasExplicitPages && typeof settings.crawl_pages_limit !== 'number' && typeof settings.crawl_pages_limit !== 'string') {
    throw Object.assign(new Error('crawl_pages_limit must be a positive number.'), { status: 400, statusCode: 400 });
  }
  if (settings.inspection_mode !== undefined && settings.inspection_mode !== null && typeof settings.inspection_mode !== 'string') {
    throw Object.assign(new Error('inspection_mode must be a string.'), { status: 400, statusCode: 400 });
  }
  const pinCount = hasExplicitPins
    ? clampSerpQuota(settings.target_pin_count, DEFAULT_SERP_QUOTA)
    : (hasExplicitPages ? clampSerpQuota(Number(settings.crawl_pages_limit) * 25, DEFAULT_SERP_QUOTA) : null);
  const pages = pinCount !== null
    ? computePagesForQuota(pinCount)
    : (hasExplicitPages ? Math.max(1, Math.min(100, Math.round(Number(settings.crawl_pages_limit) || 1))) : null);
  const mode = typeof settings.inspection_mode === 'string' ? settings.inspection_mode.trim() : null;

  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  return await runInTx(async (tx) => {
    const [row] = wid !== null
      ? await tx`
          UPDATE tracked_keywords tk
          SET crawl_pages_limit = COALESCE(${pages}, tk.crawl_pages_limit),
              inspection_mode = COALESCE(${mode}, tk.inspection_mode),
              target_pin_count = COALESCE(${pinCount}, tk.target_pin_count), updated_at = NOW()
          WHERE tk.id = ${kid}
            AND NOT EXISTS (
              SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
              WHERE kfi2.keyword_id = tk.id AND kf2.workspace_id <> ${wid}
            )
          RETURNING tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.crawl_pages_limit, tk.inspection_mode;
        `
      : await tx`
          UPDATE tracked_keywords
          SET crawl_pages_limit = COALESCE(${pages}, crawl_pages_limit),
              inspection_mode = COALESCE(${mode}, inspection_mode),
              target_pin_count = COALESCE(${pinCount}, target_pin_count), updated_at = NOW()
          WHERE id = ${kid}
          RETURNING id, keyword, category, target_pin_count, crawl_pages_limit, inspection_mode;
        `;
    if (wid !== null && !row) {
      const err = new Error(`Keyword ${kid} is shared across multiple workspaces and cannot be modified globally.`);
      err.status = 409;
      err.code = 'KEYWORD_SHARED';
      throw err;
    }
    const effectiveLimit = row?.target_pin_count != null ? Number(row.target_pin_count) : pinCount;
    if (effectiveLimit && Number.isFinite(effectiveLimit) && effectiveLimit > 0) {
      if (wid !== null) {
        await tx`
          UPDATE keyword_serp_positions ksp
          SET is_displaced = TRUE, last_known_rank = COALESCE(ksp.rank_position, ksp.last_known_rank),
              rank_position = NULL, displaced_date = COALESCE(ksp.displaced_date, (NOW() AT TIME ZONE 'UTC')::date),
              updated_at = NOW()
          WHERE ksp.keyword_id = ${kid} AND ksp.is_displaced = FALSE
            AND ksp.rank_position IS NOT NULL AND ksp.rank_position > ${effectiveLimit}
            AND NOT EXISTS (
              SELECT 1 FROM keyword_folder_items kfi2 JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
              WHERE kfi2.keyword_id = ksp.keyword_id AND kf2.workspace_id <> ${wid}
            );
        `;
      } else {
        await tx`
          UPDATE keyword_serp_positions
          SET is_displaced = TRUE, last_known_rank = COALESCE(rank_position, last_known_rank),
              rank_position = NULL, displaced_date = COALESCE(displaced_date, (NOW() AT TIME ZONE 'UTC')::date),
              updated_at = NOW()
          WHERE keyword_id = ${kid} AND is_displaced = FALSE AND rank_position IS NOT NULL AND rank_position > ${effectiveLimit};
        `;
      }
    }
    return row;
  });
}

export { addKeyword, resolveKeywordBySlug } from './keyword-registration.mjs';
