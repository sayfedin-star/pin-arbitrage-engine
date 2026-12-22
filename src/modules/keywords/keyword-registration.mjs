/**
 * src/modules/keywords/keyword-registration.mjs
 *
 * 100% Symmetric Workspace-Scoped Keyword Registration & Slug Resolution (`< 240 LOC`).
 * Zero Workspace 1 special cases (`WS1 === WSN`), zero `preserveUngroupedWs1Keyword`,
 * clean separation between shared `tracked_keywords` and per-workspace `workspace_keywords`.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { runInTx, runInSavepoint } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { safeDecodeUriParam, toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { stripPgNulAndLoneSurrogates } from '../../domain/pg-payload-guards.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizePopularPinsWire, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { initializeFolderKeywordNewbornScheduleTx } from '../newborn/cadence-store.mjs';
import {
  projectSafeSharedKeyword,
  batchRegisterKeywords
} from './keyword-batch-registration.mjs';

export { batchRegisterKeywords };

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
  if ('seo_breadcrumbs' in out && Array.isArray(out.seo_breadcrumbs)) {
    out.seo_breadcrumbs = sanitizeWireMetadata({ seo_breadcrumbs: out.seo_breadcrumbs }, { parseJson: false }).seo_breadcrumbs;
  }
  return out;
}

async function linkKeywordToWorkspaceAndFolder(db, { folderId, wid, keywordId, explicitTopN = null, notes = null }) {
  await db`
    INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, last_crawl_status, first_tracked_at, created_at, updated_at)
    VALUES (${wid}, ${keywordId}, TRUE, 'pending', NOW(), NOW(), NOW())
    ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
      is_active = TRUE,
      updated_at = NOW();
  `;
  if (folderId === null) return;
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
  try {
    await runInSavepoint(db, 'sp_init_kw_newborn_sched', (sp) =>
      initializeFolderKeywordNewbornScheduleTx(sp, {
        workspaceId: wid,
        folderId,
        keywordIds: [keywordId]
      })
    );
  } catch (schedErr) {
    if (isFatalPgSqlError(schedErr)) throw schedErr;
    console.warn('[keyword-registration] Newborn schedule init warning:', schedErr?.message || String(schedErr));
  }
}

async function upsertOrLinkKeyword(tx, {
  cleanKeyword, category, kfiSerpTopN = null, wid = DEFAULT_WORKSPACE_ID, targetFolderId = null, notes = null
}) {
  const safeKeyword = stripPgNulAndLoneSurrogates(cleanKeyword).replace(/\s+/g, ' ').trim().toLowerCase();
  if (safeKeyword.length < 2 || safeKeyword.length > 255) {
    throw createHttpError(400, 'Keyword must be between 2 and 255 characters.', { code: 'BAD_REQUEST' });
  }
  const strippedCategory = typeof category === 'string' ? stripPgNulAndLoneSurrogates(category).trim() : '';
  if (strippedCategory.length > 100) {
    throw createHttpError(400, 'Keyword category must be 100 characters or fewer.', { code: 'BAD_REQUEST' });
  }
  const safeCategory = strippedCategory || 'General';
  const existingRows = await tx`
    SELECT id, keyword, canonical_keyword, category
    FROM tracked_keywords
    WHERE LOWER(keyword) = ${safeKeyword}
    ORDER BY id ASC
    LIMIT 1;
  `;
  const existingKw = Array.isArray(existingRows) ? existingRows[0] || null : null;

  if (existingKw?.id) {
    await linkKeywordToWorkspaceAndFolder(tx, {
      folderId: targetFolderId,
      wid,
      keywordId: Number(existingKw.id),
      explicitTopN: kfiSerpTopN,
      notes
    });
    return projectSafeSharedKeyword(existingKw);
  }

  const [row] = await tx`
    INSERT INTO tracked_keywords (
      keyword, canonical_keyword, category, created_at, updated_at
    ) VALUES (
      ${safeKeyword}, NULL, ${safeCategory}, NOW(), NOW()
    )
    ON CONFLICT (keyword) DO UPDATE SET
      canonical_keyword = COALESCE(NULLIF(tracked_keywords.canonical_keyword, ''), NULL),
      updated_at = NOW()
    RETURNING *;
  `;
  if (row?.id) {
    await linkKeywordToWorkspaceAndFolder(tx, {
      folderId: targetFolderId,
      wid,
      keywordId: Number(row.id),
      explicitTopN: kfiSerpTopN,
      notes
    });
  }
  return row ? sanitizeKeywordRowWire(row) : null;
}

export async function resolveKeywordBySlug(sql, slug, autoCreate = false, options = {}) {
  if (!slug || typeof slug !== 'string') return null;
  const dec = safeDecodeUriParam(slug);
  if (!dec.ok) return null;
  const raw = stripPgNulAndLoneSurrogates(dec.value).trim();
  if (!raw) return null;
  const rawLower = raw.replace(/\s+/g, ' ').toLowerCase();
  const normalized = raw.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanSlug = toCanonicalKeywordSlug(raw);
  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? options?.workspace_id);

  const [existing] = wid !== null
    ? await sql`
        SELECT tk.*, wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at,
               wk.last_crawl_status, wk.top_pin_id, wk.top_pin_title, wk.top_pin_image,
               COALESCE(
                 (SELECT BOOL_OR(kfi_a.is_active) FROM keyword_folder_items kfi_a WHERE kfi_a.workspace_id = ${wid} AND kfi_a.keyword_id = tk.id),
                 wk.is_active,
                 TRUE
               ) AS is_active
        FROM tracked_keywords tk
        CROSS JOIN (VALUES (${cleanSlug}::text, ${rawLower}::text, ${normalized}::text)) AS q(slug, raw_kw, norm_kw)
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
        WHERE ((q.slug <> '' AND tk.canonical_keyword = q.slug) OR LOWER(tk.keyword) = q.raw_kw OR LOWER(tk.keyword) = q.norm_kw)
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${wid})
            OR wk.workspace_id IS NOT NULL
          )
        ORDER BY (q.slug <> '' AND tk.canonical_keyword = q.slug) DESC,
                 (LOWER(tk.keyword) = q.raw_kw) DESC,
                 (LOWER(tk.keyword) = q.norm_kw) DESC,
                 tk.id ASC
        LIMIT 1;
      `
    : await sql`
        SELECT tk.*
        FROM tracked_keywords tk
        CROSS JOIN (VALUES (${cleanSlug}::text, ${rawLower}::text, ${normalized}::text)) AS q(slug, raw_kw, norm_kw)
        WHERE (q.slug <> '' AND tk.canonical_keyword = q.slug) OR LOWER(tk.keyword) = q.raw_kw OR LOWER(tk.keyword) = q.norm_kw
        ORDER BY (q.slug <> '' AND tk.canonical_keyword = q.slug) DESC,
                 (LOWER(tk.keyword) = q.raw_kw) DESC,
                 (LOWER(tk.keyword) = q.norm_kw) DESC,
                 tk.id ASC
        LIMIT 1;
      `;
  if (existing) return sanitizeKeywordRowWire(existing);
  if (!autoCreate || normalized.length < 2) return null;

  if (wid !== null) {
    const rawFid = options?.folderId ?? options?.folder_id ?? null;
    let explicitFid = null;
    if (rawFid !== null && rawFid !== undefined && String(rawFid).trim() !== '') {
      explicitFid = parseStrictPositiveInt(rawFid);
      if (!explicitFid) {
        throw createHttpError(400, 'Valid numeric folder_id is required.', { code: 'BAD_REQUEST' });
      }
    }
    return await runInTx(sql, async (tx) => {
      let targetFolderId = null;
      if (explicitFid !== null) {
        const [folderRow] = await tx`SELECT id FROM keyword_folders WHERE id = ${explicitFid} AND workspace_id = ${wid} LIMIT 1;`;
        if (!folderRow?.id) throw createHttpError(404, `Folder ${explicitFid} not found in workspace ${wid}.`, { code: 'NOT_FOUND' });
        targetFolderId = Number(folderRow.id);
      }
      return await upsertOrLinkKeyword(tx, {
        cleanKeyword: normalized, category: 'Organic Search', wid, targetFolderId, notes: 'Auto-linked on keyword resolve'
      });
    });
  }
  return await runInTx(sql, (tx) => upsertOrLinkKeyword(tx, {
    cleanKeyword: normalized, category: 'Organic Search', wid: DEFAULT_WORKSPACE_ID, targetFolderId: null
  }));
}
