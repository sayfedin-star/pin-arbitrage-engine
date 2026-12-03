/**
 * src/modules/keywords/keyword-registration.mjs
 *
 * Workspace-scoped keyword registration & slug resolution (`< 300 LOC`, leaf within keywords/).
 * Enforces folder ownership validation, WS1 ungrouped ownership preservation,
 * and zero-global-overwrite / zero-private-leakage on cross-workspace collisions.
 */

import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizePopularPinsWire, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettings,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';

const DEFAULT_SERP_QUOTA = 20;

export function sanitizeKeywordRowWire(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if ('top_pin_title' in out && out.top_pin_title != null) {
    out.top_pin_title = decodeHtmlEntities(String(out.top_pin_title));
  }
  if ('top_pin_image' in out && out.top_pin_image != null && out.top_pin_image !== '') {
    out.top_pin_image = sanitizeHttpUrl(String(out.top_pin_image)) || '';
  }
  if ('top_pin_image_url' in out && out.top_pin_image_url != null && out.top_pin_image_url !== '') {
    out.top_pin_image_url = sanitizeHttpUrl(String(out.top_pin_image_url)) || '';
  }
  if ('popular_pins' in out && out.popular_pins !== undefined && out.popular_pins !== null) {
    out.popular_pins = Array.isArray(out.popular_pins)
      ? sanitizePopularPinsWire(out.popular_pins)
      : sanitizeWireMetadata(out.popular_pins);
  }
  if ('metadata' in out && out.metadata !== undefined && out.metadata !== null) {
    out.metadata = sanitizeWireMetadata(out.metadata, { fallback: {} });
  }
  return out;
}

const makeHttpError = (status, code, message) => Object.assign(new Error(message), { status, statusCode: status, code });
const clampQuota = (v, fb = DEFAULT_SERP_QUOTA) => {
  if (v === undefined || v === null || v === '' || (typeof v !== 'number' && typeof v !== 'string')) return fb;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.max(10, Math.min(2000, Math.round(n))) : fb;
};
const clampKfiTopN = (v) => ((typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.max(5, Math.min(100, Math.round(Number(v)))) : DEFAULT_SERP_QUOTA);
const computePages = (pins) => Math.max(1, Math.min(100, Math.ceil(clampQuota(pins) / 25)));

function resolveQuotaPins({ explicitMaxPins = null, keywordPagesLimit = null, defaultTopN = null } = {}) {
  const pagesPins = (keywordPagesLimit !== undefined && keywordPagesLimit !== null && keywordPagesLimit !== '' && (typeof keywordPagesLimit === 'number' || typeof keywordPagesLimit === 'string') && Number(keywordPagesLimit) > 0)
    ? Number(keywordPagesLimit) * 25
    : null;
  for (const c of [explicitMaxPins, defaultTopN, pagesPins]) {
    if (c !== undefined && c !== null && c !== '' && (typeof c === 'number' || typeof c === 'string') && Number.isFinite(Number(c)) && Number(c) > 0) return clampQuota(c);
  }
  return DEFAULT_SERP_QUOTA;
}

function projectSafeSharedKeyword(row) {
  return {
    id: row.id,
    keyword: row.keyword,
    category: row.category || 'General',
    is_active: row.is_active !== false,
    target_pin_count: row.target_pin_count,
    crawl_pages_limit: row.crawl_pages_limit,
    inspection_mode: row.inspection_mode
  };
}

async function resolveFolderForKeyword(sql, wid, rawFolderId, { requireWorkspaceOwnership = false, autoLinkDefaultFolder = false } = {}) {
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    const parsedFid = parseStrictPositiveInt(rawFolderId);
    if (!parsedFid) {
      throw makeHttpError(400, 'BAD_REQUEST', 'Valid positive integer folder_id is required.');
    }
    const folderRow = await assertFolderInWorkspace(sql, parsedFid, wid);
    return Number(folderRow.id);
  }
  if (wid > DEFAULT_WORKSPACE_ID) {
    if (autoLinkDefaultFolder) {
      const [df] = await sql`SELECT id FROM keyword_folders WHERE workspace_id = ${wid} ORDER BY id ASC LIMIT 1;`;
      if (df?.id) return Number(df.id);
    }
    if (requireWorkspaceOwnership) {
      throw makeHttpError(400, 'BAD_REQUEST', 'Create a campaign folder in this workspace (or pass folder_id) before adding keywords.');
    }
  }
  return null;
}

async function findKeywordOwnership(db, cleanKeyword, wid) {
  const cleanSlug = cleanKeyword.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const rows = await db`
    SELECT
      tk.*,
      COALESCE((
        SELECT BOOL_OR(kf.workspace_id = ${wid})
        FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.keyword_id = tk.id
      ), FALSE) AS owned_by_caller,
      COALESCE((
        SELECT COUNT(DISTINCT kf.workspace_id) FILTER (WHERE kf.workspace_id <> ${wid})::int
        FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.keyword_id = tk.id
      ), 0)::int AS other_workspace_count
    FROM tracked_keywords tk
    WHERE LOWER(tk.keyword) = ${cleanKeyword}
       OR (${cleanSlug} <> '' AND tk.canonical_keyword = ${cleanSlug})
    LIMIT 1;
  `;
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function linkKeywordToFolder(db, { folderId, wid, keywordId, explicitTopN = null, notes = null }) {
  if (explicitTopN !== null) {
    await db`
      INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, serp_top_n, added_at)
      VALUES (${folderId}, ${wid}, ${keywordId}, ${explicitTopN}, NOW())
      ON CONFLICT (folder_id, keyword_id) DO UPDATE SET serp_top_n = EXCLUDED.serp_top_n;
    `;
  } else if (notes) {
    await db`
      INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, notes, added_at)
      VALUES (${folderId}, ${wid}, ${keywordId}, ${notes}, NOW())
      ON CONFLICT (folder_id, keyword_id) DO NOTHING;
    `;
  } else {
    await db`
      INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
      VALUES (${folderId}, ${wid}, ${keywordId}, NOW())
      ON CONFLICT (folder_id, keyword_id) DO NOTHING;
    `;
  }
}

export async function preserveUngroupedWs1Keyword(tx, keywordId, { checkUnlinkedFirst = false } = {}) {
  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return false;
  if (checkUnlinkedFirst) {
    const [unlinked] = await tx`
      SELECT tk.id FROM tracked_keywords tk
      WHERE tk.id = ${kid} AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id)
      LIMIT 1;
    `;
    if (!unlinked || Number(unlinked.id) !== kid) return false;
  }
  let [ws1Folder] = await tx`SELECT id FROM keyword_folders WHERE workspace_id = 1 ORDER BY id ASC LIMIT 1;`;
  if (!ws1Folder?.id) {
    [ws1Folder] = await tx`
      INSERT INTO keyword_folders (workspace_id, name, description, color, icon)
      VALUES (1, 'General', 'Default workspace campaign folder', '#6366f1', 'folder')
      RETURNING id;
    `;
  }
  if (ws1Folder?.id) {
    const ws1Fid = Number(ws1Folder.id);
    await tx`
      INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
      VALUES (${ws1Fid}, 1, ${kid}, NOW())
      ON CONFLICT (folder_id, keyword_id) DO NOTHING;
    `;
    invalidateFolderCache(ws1Fid, DEFAULT_WORKSPACE_ID);
    return true;
  }
  return false;
}

async function upsertOrLinkKeyword(tx, {
  cleanKeyword, category, resolvedPins, resolvedPages, resolvedMode,
  explicitPinVal = null, explicitPageVal = null, hasExplicitMode = false,
  kfiSerpTopN = null, wid = DEFAULT_WORKSPACE_ID, targetFolderId = null, notes = null
}) {
  const existingKw = await findKeywordOwnership(tx, cleanKeyword, wid);
  const ownedByCaller = Boolean(existingKw?.owned_by_caller);
  const otherWsCount = Number(existingKw?.other_workspace_count || 0);
  const isUngroupedWs1Keyword = Boolean(existingKw?.id && !ownedByCaller && otherWsCount === 0);
  const isForeignOrShared = Boolean(existingKw?.id && (
    otherWsCount > 0 || (wid > DEFAULT_WORKSPACE_ID && !ownedByCaller)
  ));

  let effectiveFolderId = targetFolderId;
  if (isForeignOrShared && effectiveFolderId === null && wid === DEFAULT_WORKSPACE_ID) {
    const [ws1Default] = await tx`SELECT id FROM keyword_folders WHERE workspace_id = 1 ORDER BY id ASC LIMIT 1;`;
    if (ws1Default?.id) effectiveFolderId = Number(ws1Default.id);
  }
  if (isForeignOrShared && effectiveFolderId === null) {
    throw makeHttpError(400, 'BAD_REQUEST', 'Create a campaign folder in this workspace (or pass folder_id) before adding a shared keyword.');
  }
  if (isForeignOrShared) {
    if (wid > DEFAULT_WORKSPACE_ID && isUngroupedWs1Keyword) {
      await preserveUngroupedWs1Keyword(tx, Number(existingKw.id));
    }
    await linkKeywordToFolder(tx, { folderId: effectiveFolderId, wid, keywordId: Number(existingKw.id), explicitTopN: kfiSerpTopN, notes });
    return projectSafeSharedKeyword(existingKw);
  }
  const [row] = await tx`
    INSERT INTO tracked_keywords (
      keyword, canonical_keyword, category, target_pin_count, crawl_pages_limit,
      inspection_mode, is_active, created_at, updated_at
    ) VALUES (
      ${cleanKeyword}, NULL, ${category}, ${resolvedPins}, ${resolvedPages},
      ${resolvedMode}, TRUE, NOW(), NOW()
    )
    ON CONFLICT (keyword) DO UPDATE SET
      canonical_keyword = COALESCE(NULLIF(tracked_keywords.canonical_keyword, ''), NULL),
      is_active = TRUE,
      target_pin_count = COALESCE(${explicitPinVal}::int, tracked_keywords.target_pin_count, EXCLUDED.target_pin_count),
      crawl_pages_limit = COALESCE(${explicitPageVal}::int, tracked_keywords.crawl_pages_limit, EXCLUDED.crawl_pages_limit),
      inspection_mode = COALESCE(NULLIF(${hasExplicitMode ? resolvedMode : ''}, ''), tracked_keywords.inspection_mode, EXCLUDED.inspection_mode),
      updated_at = NOW()
    RETURNING *;
  `;
  if (targetFolderId !== null && row?.id) {
    await linkKeywordToFolder(tx, { folderId: targetFolderId, wid, keywordId: Number(row.id), explicitTopN: kfiSerpTopN, notes });
  }
  return row ? sanitizeKeywordRowWire(row) : null;
}

export async function addKeyword(sql, {
  keyword, category = 'General', target_pin_count, crawl_pages_limit, inspection_mode,
  workspaceId = null, workspace_id = null, folderId = null, folder_id = null
} = {}, options = {}) {
  if (typeof keyword !== 'string' || !keyword.trim()) throw makeHttpError(400, 'BAD_REQUEST', 'Keyword is required.');
  const cleanKeyword = keyword.trim().toLowerCase();
  if (category !== null && category !== undefined && typeof category !== 'string') {
    throw makeHttpError(400, 'BAD_REQUEST', 'category must be a string.');
  }
  const cleanCategory = (typeof category === 'string' && category.trim()) ? category.trim() : 'General';

  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const targetFolderId = await resolveFolderForKeyword(sql, wid, options?.folderId ?? options?.folder_id ?? folderId ?? folder_id ?? null, {
    requireWorkspaceOwnership: options?.requireWorkspaceOwnership === true,
    autoLinkDefaultFolder: options?.autoLinkDefaultFolder === true
  });

  const hasExplicitPins = target_pin_count !== undefined && target_pin_count !== null && target_pin_count !== '';
  const hasExplicitPages = crawl_pages_limit !== undefined && crawl_pages_limit !== null && crawl_pages_limit !== '';
  if (hasExplicitPins && typeof target_pin_count !== 'number' && typeof target_pin_count !== 'string') {
    throw makeHttpError(400, 'BAD_REQUEST', 'target_pin_count must be a positive number.');
  }
  if (hasExplicitPages && typeof crawl_pages_limit !== 'number' && typeof crawl_pages_limit !== 'string') {
    throw makeHttpError(400, 'BAD_REQUEST', 'crawl_pages_limit must be a positive number.');
  }
  if (inspection_mode !== undefined && inspection_mode !== null && typeof inspection_mode !== 'string') {
    throw makeHttpError(400, 'BAD_REQUEST', 'inspection_mode must be a string.');
  }
  const hasExplicitMode = typeof inspection_mode === 'string' && inspection_mode.trim().length > 0;
  const wsSettings = !hasExplicitPins ? await getWorkspaceSettings(sql, wid).catch(() => null) : null;
  const resolvedPins = resolveQuotaPins({
    explicitMaxPins: hasExplicitPins ? target_pin_count : null,
    keywordPagesLimit: hasExplicitPages ? crawl_pages_limit : null,
    defaultTopN: wsSettings?.default_serp_top_n
  });
  const resolvedPages = hasExplicitPages ? Math.max(1, Math.min(100, Number(crawl_pages_limit) || computePages(resolvedPins))) : computePages(resolvedPins);
  const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
  return await runInTx((tx) => upsertOrLinkKeyword(tx, {
    cleanKeyword, category: cleanCategory, resolvedPins, resolvedPages,
    resolvedMode: hasExplicitMode ? inspection_mode.trim() : 'full_catalog',
    explicitPinVal: hasExplicitPins ? resolvedPins : null,
    explicitPageVal: hasExplicitPages ? resolvedPages : (hasExplicitPins ? resolvedPages : null),
    hasExplicitMode, kfiSerpTopN: hasExplicitPins ? clampKfiTopN(resolvedPins) : null, wid, targetFolderId
  }));
}

export async function resolveKeywordBySlug(sql, slug, autoCreate = false, options = {}) {
  if (!slug || typeof slug !== 'string') return null;
  const raw = decodeURIComponent(slug).trim();
  if (!raw) return null;
  const normalized = raw.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanSlug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? options?.workspace_id);

  const [existing] = wid !== null
    ? await sql`
        SELECT tk.* FROM tracked_keywords tk
        WHERE (tk.canonical_keyword = ${cleanSlug} OR tk.keyword = ${normalized})
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${wid})
            OR (${wid}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.keyword_id = tk.id))
          )
        ORDER BY tk.created_at DESC LIMIT 1;
      `
    : await sql`SELECT * FROM tracked_keywords WHERE canonical_keyword = ${cleanSlug} OR keyword = ${normalized} ORDER BY created_at DESC LIMIT 1;`;
  if (existing) return sanitizeKeywordRowWire(existing);
  if (!autoCreate || normalized.length < 2) return null;

  const wsSettings = await getWorkspaceSettings(sql, wid || DEFAULT_WORKSPACE_ID).catch(() => null);
  const defaultPins = resolveQuotaPins({ defaultTopN: wsSettings?.default_serp_top_n });
  const defaultPages = computePages(defaultPins);

  if (wid !== null) {
    const rawFid = options?.folderId ?? options?.folder_id ?? null;
    let explicitFid = null;
    if (rawFid !== null && rawFid !== undefined && String(rawFid).trim() !== '') {
      explicitFid = parseStrictPositiveInt(rawFid);
      if (!explicitFid) {
        throw makeHttpError(400, 'BAD_REQUEST', 'Valid numeric folder_id is required.');
      }
    }
    const runInTx = async (fn) => (typeof sql?.begin === 'function' ? sql.begin(fn) : fn(sql));
    return await runInTx(async (tx) => {
      let targetFolderId = null;
      if (explicitFid !== null) {
        const [folderRow] = await tx`SELECT id FROM keyword_folders WHERE id = ${explicitFid} AND workspace_id = ${wid} LIMIT 1;`;
        if (!folderRow?.id) throw makeHttpError(404, 'NOT_FOUND', `Folder ${explicitFid} not found in workspace ${wid}.`);
        targetFolderId = Number(folderRow.id);
      } else if (wid > DEFAULT_WORKSPACE_ID) {
        const [df] = await tx`SELECT id FROM keyword_folders WHERE workspace_id = ${wid} ORDER BY id ASC LIMIT 1;`;
        if (!df?.id) {
          throw makeHttpError(400, 'BAD_REQUEST', 'Create a campaign folder in this workspace before auto-creating keywords.');
        }
        targetFolderId = Number(df.id);
      }
      return await upsertOrLinkKeyword(tx, {
        cleanKeyword: normalized, category: 'Organic Search', resolvedPins: defaultPins, resolvedPages: defaultPages,
        resolvedMode: 'full_catalog', wid, targetFolderId, notes: 'Auto-linked on keyword resolve'
      });
    });
  }
  return await upsertOrLinkKeyword(sql, {
    cleanKeyword: normalized, category: 'Organic Search', resolvedPins: defaultPins, resolvedPages: defaultPages,
    resolvedMode: 'full_catalog', wid: DEFAULT_WORKSPACE_ID, targetFolderId: null
  });
}
