/**
 * src/modules/keywords/keyword-registration.mjs
 *
 * 100% Symmetric Workspace-Scoped Keyword Registration & Slug Resolution (`< 240 LOC`).
 * Zero Workspace 1 special cases (`WS1 === WSN`), zero `preserveUngroupedWs1Keyword`,
 * clean separation between shared `tracked_keywords` and per-workspace `workspace_keywords`.
 */

import { clampSerpTopN } from '../../lib/validators.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { runInTx, runInSavepoint, jsonbParam } from '../../db/client.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizePopularPinsWire, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettings,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { initializeFolderKeywordNewbornScheduleTx } from '../newborn/cadence-store.mjs';

const DEFAULT_SERP_QUOTA = 25;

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

function projectSafeSharedKeyword(row) {
  return {
    id: row.id,
    keyword: row.keyword,
    canonical_keyword: row.canonical_keyword || null,
    category: row.category || 'General'
  };
}

async function resolveFolderForKeyword(sql, wid, rawFolderId, { autoLinkDefaultFolder = false } = {}) {
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    const parsedFid = parseStrictPositiveInt(rawFolderId);
    if (!parsedFid) {
      throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    }
    const folderRow = await assertFolderInWorkspace(sql, parsedFid, wid);
    return Number(folderRow.id);
  }
  if (autoLinkDefaultFolder) {
    const [df] = await sql`SELECT id FROM keyword_folders WHERE workspace_id = ${wid} ORDER BY id ASC LIMIT 1;`;
    if (df?.id) return Number(df.id);
  }
  return null;
}

async function linkKeywordToWorkspaceAndFolder(db, { folderId, wid, keywordId, explicitTopN = null, notes = null }) {
  await db`
    INSERT INTO workspace_keywords (workspace_id, keyword_id, last_crawl_status, first_tracked_at, created_at, updated_at)
    VALUES (${wid}, ${keywordId}, 'pending', NOW(), NOW(), NOW())
    ON CONFLICT (workspace_id, keyword_id) DO NOTHING;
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
    console.warn('[keyword-registration] Newborn schedule init warning:', schedErr?.message || String(schedErr));
  }
}

async function upsertOrLinkKeyword(tx, {
  cleanKeyword, category, kfiSerpTopN = null, wid = DEFAULT_WORKSPACE_ID, targetFolderId = null, notes = null
}) {
  const cleanSlug = cleanKeyword.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const existingRows = await tx`
    SELECT id, keyword, canonical_keyword, category
    FROM tracked_keywords
    WHERE LOWER(keyword) = ${cleanKeyword}
       OR (${cleanSlug} <> '' AND canonical_keyword = ${cleanSlug})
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
      ${cleanKeyword}, NULL, ${category}, NOW(), NOW()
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

export async function addKeyword(sql, {
  keyword, category = 'General', target_pin_count, serp_top_n,
  workspaceId = null, workspace_id = null, folderId = null, folder_id = null
} = {}, options = {}) {
  if (typeof keyword !== 'string' || !keyword.trim()) throw createHttpError(400, 'Keyword is required.', { code: 'BAD_REQUEST' });
  const cleanKeyword = keyword.trim().toLowerCase();
  if (category !== null && category !== undefined && typeof category !== 'string') {
    throw createHttpError(400, 'category must be a string.', { code: 'BAD_REQUEST' });
  }
  const cleanCategory = (typeof category === 'string' && category.trim()) ? category.trim() : 'General';

  const wid = parsePositiveWorkspaceId(options?.workspaceId ?? workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const targetFolderId = await resolveFolderForKeyword(sql, wid, options?.folderId ?? options?.folder_id ?? folderId ?? folder_id ?? null, {
    autoLinkDefaultFolder: options?.autoLinkDefaultFolder === true
  });

  const rawPins = serp_top_n ?? target_pin_count;
  const hasExplicitPins = rawPins !== undefined && rawPins !== null && rawPins !== '';
  if (hasExplicitPins && typeof rawPins !== 'number' && typeof rawPins !== 'string') {
    throw createHttpError(400, 'target_pin_count must be a positive number.', { code: 'BAD_REQUEST' });
  }
  let kfiSerpTopN = null;
  if (hasExplicitPins) {
    const parsedTopN = clampSerpTopN(rawPins, null);
    if (parsedTopN !== null) {
      kfiSerpTopN = parsedTopN;
    } else {
      const wsSettings = await getWorkspaceSettings(sql, wid);
      kfiSerpTopN = clampSerpTopN(wsSettings?.default_serp_top_n, DEFAULT_SERP_QUOTA);
    }
  }

  return await runInTx(sql, (tx) => upsertOrLinkKeyword(tx, {
    cleanKeyword, category: cleanCategory, kfiSerpTopN, wid, targetFolderId
  }));
}

/**
 * Batched workspace-scoped keyword registration (`1..500` keywords in ~4 PG statements inside
 * a single `runInTx` transaction), stamping workspace-isolated `intake_batch_id` metadata
 * Zero-DDL inside `workspace_keywords.metadata` and optional `tracked_keywords.metadata`.
 */
export async function batchRegisterKeywords(sql, {
  keywords = [],
  category = 'General',
  target_pin_count = null,
  serp_top_n = null,
  workspaceId = null,
  folderId = null,
  intakeBatchId = null,
  intakeBatchMeta = null,
  trackedIntakePatch = null,
  verifiedFolder = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanCategory = (typeof category === 'string' && category.trim()) ? category.trim() : 'General';
  const cleanTerms = Array.from(new Set(
    (Array.isArray(keywords) ? keywords : [keywords])
      .map((k) => String(k || '').replace(/\s+/g, ' ').trim().toLowerCase())
      .filter((k) => k.length >= 2)
  )).sort((a, b) => a.localeCompare(b));
  if (cleanTerms.length === 0) return [];

  let targetFolderId = null;
  if (folderId !== null && folderId !== undefined && folderId !== '') {
    const parsedFid = parseStrictPositiveInt(folderId);
    if (!parsedFid) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    if (verifiedFolder && Number(verifiedFolder.id) === parsedFid && Number(verifiedFolder.workspace_id) === wid) {
      targetFolderId = parsedFid;
    } else {
      const folderRow = await assertFolderInWorkspace(sql, parsedFid, wid);
      targetFolderId = Number(folderRow.id);
    }
  }

  const rawPins = serp_top_n ?? target_pin_count;
  const kfiSerpTopN = (rawPins !== undefined && rawPins !== null && rawPins !== '')
    ? clampSerpTopN(rawPins, null)
    : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;

  const termEntries = cleanTerms.map((term) => ({
    keyword: term,
    slug: term.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  }));
  const slugList = Array.from(new Set(termEntries.map((e) => e.slug).filter(Boolean)));

  return await runInTx(sql, async (tx) => {
    const existingRows = await tx`
      SELECT id, keyword, canonical_keyword, category
      FROM tracked_keywords
      WHERE LOWER(keyword) = ANY(${cleanTerms}::text[])
         OR (${slugList.length > 0}::boolean = TRUE AND canonical_keyword = ANY(${slugList}::text[]))
      ORDER BY id ASC;
    `;

    const byLower = new Map();
    const bySlug = new Map();
    for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
      const lk = String(row?.keyword || '').trim().toLowerCase();
      const cs = String(row?.canonical_keyword || '').trim().toLowerCase();
      if (lk && !byLower.has(lk)) byLower.set(lk, row);
      if (cs && !bySlug.has(cs)) bySlug.set(cs, row);
    }

    const resolvedMap = new Map();
    const missingToInsert = [];
    for (const entry of termEntries) {
      const hit = byLower.get(entry.keyword) || (entry.slug ? bySlug.get(entry.slug) : null);
      if (hit?.id) {
        resolvedMap.set(entry.keyword, projectSafeSharedKeyword(hit));
      } else {
        missingToInsert.push({ keyword: entry.keyword, category: cleanCategory });
      }
    }

    if (missingToInsert.length > 0) {
      missingToInsert.sort((a, b) => a.keyword.localeCompare(b.keyword));
      const insertedRows = await tx`
        INSERT INTO tracked_keywords (keyword, canonical_keyword, category, created_at, updated_at)
        SELECT x.keyword, NULL, x.category, NOW(), NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, missingToInsert)}) AS x(keyword text, category text)
        ORDER BY x.keyword ASC
        ON CONFLICT (keyword) DO UPDATE SET
          canonical_keyword = COALESCE(NULLIF(tracked_keywords.canonical_keyword, ''), NULL),
          updated_at = NOW()
        RETURNING id, keyword, canonical_keyword, category;
      `;
      for (const row of (Array.isArray(insertedRows) ? insertedRows : [])) {
        const lk = String(row?.keyword || '').trim().toLowerCase();
        if (lk && row?.id) resolvedMap.set(lk, projectSafeSharedKeyword(row));
      }
    }

    const registered = cleanTerms
      .map((term) => resolvedMap.get(term))
      .filter((r) => r && Number.isInteger(Number(r.id)) && Number(r.id) > 0)
      .map((r) => ({
        id: Number(r.id),
        keyword: r.keyword,
        canonical_keyword: r.canonical_keyword || null,
        category: r.category || cleanCategory,
        target_pin_count: kfiSerpTopN ?? DEFAULT_SERP_QUOTA
      }));

    const keywordIds = Array.from(new Set(registered.map((r) => r.id))).sort((a, b) => a - b);
    if (keywordIds.length === 0) return [];

    if (cleanBatchId) {
      const batchEntry = {
        created_at: new Date().toISOString(),
        ...(intakeBatchMeta && typeof intakeBatchMeta === 'object' ? intakeBatchMeta : {})
      };
      const wkBatchPatch = {
        intake_batch_id: cleanBatchId,
        intake_batches: { [cleanBatchId]: batchEntry }
      };
      const wkSingleBatchEntry = { [cleanBatchId]: batchEntry };
      await tx`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, last_crawl_status, first_tracked_at, metadata, created_at, updated_at)
        SELECT ${wid}, k_id, 'pending', NOW(), ${jsonbParam(tx, wkBatchPatch)}, NOW(), NOW()
        FROM UNNEST(${keywordIds}::int[]) AS k_id
        ORDER BY k_id ASC
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          metadata = jsonb_set(
            (CASE WHEN jsonb_typeof(workspace_keywords.metadata) = 'object' THEN workspace_keywords.metadata ELSE '{}'::jsonb END)
              || ${jsonbParam(tx, { intake_batch_id: cleanBatchId })},
            '{intake_batches}',
            COALESCE(
              CASE WHEN jsonb_typeof(workspace_keywords.metadata->'intake_batches') = 'object' THEN workspace_keywords.metadata->'intake_batches' ELSE NULL END,
              '{}'::jsonb
            ) || ${jsonbParam(tx, wkSingleBatchEntry)},
            true
          ),
          updated_at = NOW();
      `;
    } else {
      await tx`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, last_crawl_status, first_tracked_at, created_at, updated_at)
        SELECT ${wid}, k_id, 'pending', NOW(), NOW(), NOW()
        FROM UNNEST(${keywordIds}::int[]) AS k_id
        ORDER BY k_id ASC
        ON CONFLICT (workspace_id, keyword_id) DO NOTHING;
      `;
    }

    if (trackedIntakePatch && typeof trackedIntakePatch === 'object' && Object.keys(trackedIntakePatch).length > 0) {
      await tx`
        UPDATE tracked_keywords
        SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${jsonbParam(tx, trackedIntakePatch)},
            updated_at = NOW()
        WHERE id = ANY(${keywordIds}::int[]);
      `;
    }

    if (targetFolderId !== null) {
      if (kfiSerpTopN !== null) {
        await tx`
          INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, serp_top_n, added_at)
          SELECT ${targetFolderId}, ${wid}, k_id, ${kfiSerpTopN}, NOW()
          FROM UNNEST(${keywordIds}::int[]) AS k_id
          ORDER BY k_id ASC
          ON CONFLICT (folder_id, keyword_id) DO UPDATE SET
            serp_top_n = EXCLUDED.serp_top_n,
            is_active = TRUE;
        `;
      } else {
        await tx`
          INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
          SELECT ${targetFolderId}, ${wid}, k_id, NOW()
          FROM UNNEST(${keywordIds}::int[]) AS k_id
          ORDER BY k_id ASC
          ON CONFLICT (folder_id, keyword_id) DO UPDATE SET is_active = TRUE;
        `;
      }
      try {
        await runInSavepoint(tx, 'sp_init_batch_kw_newborn_sched', (sp) =>
          initializeFolderKeywordNewbornScheduleTx(sp, {
            workspaceId: wid,
            folderId: targetFolderId,
            keywordIds
          })
        );
      } catch (schedErr) {
        console.warn('[keyword-registration] Batch Newborn schedule init warning:', schedErr?.message || String(schedErr));
      }
    }

    return registered;
  });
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
        SELECT tk.*, wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at,
               wk.last_crawl_status, wk.top_pin_id, wk.top_pin_title, wk.top_pin_image, wk.popular_pins,
               COALESCE(
                 (SELECT BOOL_OR(kfi_a.is_active) FROM keyword_folder_items kfi_a WHERE kfi_a.workspace_id = ${wid} AND kfi_a.keyword_id = tk.id),
                 wk.is_active,
                 TRUE
               ) AS is_active
        FROM tracked_keywords tk
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
        WHERE (tk.canonical_keyword = ${cleanSlug} OR tk.keyword = ${normalized})
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${wid})
            OR wk.workspace_id IS NOT NULL
          )
        ORDER BY tk.created_at DESC LIMIT 1;
      `
    : await sql`SELECT * FROM tracked_keywords WHERE canonical_keyword = ${cleanSlug} OR keyword = ${normalized} ORDER BY created_at DESC LIMIT 1;`;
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
      } else {
        const [df] = await tx`SELECT id FROM keyword_folders WHERE workspace_id = ${wid} ORDER BY id ASC LIMIT 1;`;
        targetFolderId = df?.id ? Number(df.id) : null;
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
