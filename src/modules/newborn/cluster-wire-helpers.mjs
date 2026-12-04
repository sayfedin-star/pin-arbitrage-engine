/**
 * src/modules/newborn/cluster-wire-helpers.mjs
 *
 * Canonical wire sanitization & read queries for Newborn Keyword Clusters (`< 140 LOC`).
 * Re-exported by `src/modules/newborn/cluster-builder.mjs`.
 */

import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';

function sanitizeClusterKeywordItem(entry, decodeText = true) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const cleaned = sanitizeWireMetadata(entry, { parseJson: false, decodeText });
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  if ('idea_url' in cleaned) {
    const safeIdea = typeof cleaned.idea_url === 'string' ? sanitizeHttpUrl(cleaned.idea_url, { allowRelative: true }) : '';
    if (safeIdea) cleaned.idea_url = safeIdea;
    else delete cleaned.idea_url;
  }
  if ('image_url' in cleaned) {
    const safeImg = typeof cleaned.image_url === 'string' ? sanitizeHttpUrl(cleaned.image_url) : '';
    if (safeImg) cleaned.image_url = safeImg;
    else delete cleaned.image_url;
  }
  return cleaned;
}

function sanitizeClusterDiscoveredAccount(acc, decodeText = true) {
  if (!acc || typeof acc !== 'object' || Array.isArray(acc)) return acc;
  const cleaned = sanitizeWireMetadata(acc, { parseJson: false, decodeText });
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  if ('image_url' in cleaned) {
    const safeImg = typeof cleaned.image_url === 'string' ? sanitizeHttpUrl(cleaned.image_url) : '';
    if (safeImg) cleaned.image_url = safeImg;
    else delete cleaned.image_url;
  }
  if ('profile_url' in cleaned) {
    const safeProfile = typeof cleaned.profile_url === 'string' ? sanitizeHttpUrl(cleaned.profile_url, { allowRelative: true }) : '';
    if (safeProfile) cleaned.profile_url = safeProfile;
    else delete cleaned.profile_url;
  }
  return cleaned;
}

/**
 * Recursively sanitizes `metadata`, `idea_page`, `keywords`, and `discovered_accounts`
 * on any Newborn Keyword Cluster response row via the L0 `wire-sanitizer.mjs` SSOT.
 */
export function sanitizeNewbornClusterWireRow(row, { decodeText = true } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const already = !decodeText || isWireDecoded(row);
  const out = { ...row };
  if (typeof out.seed_keyword === 'string') {
    out.seed_keyword = decodeWireTextOnce(out.seed_keyword, already);
  }
  if (typeof out.l1_interest === 'string') {
    out.l1_interest = decodeWireTextOnce(out.l1_interest, already);
  }
  if (Array.isArray(out.include_terms)) {
    const incSkip = already || isWireDecoded(out.include_terms);
    const mappedInc = out.include_terms.map((t) => (typeof t === 'string' ? decodeWireTextOnce(t, incSkip) : t));
    out.include_terms = decodeText ? markWireDecoded(mappedInc) : mappedInc;
  }
  if (Array.isArray(out.exclude_terms)) {
    const excSkip = already || isWireDecoded(out.exclude_terms);
    const mappedExc = out.exclude_terms.map((t) => (typeof t === 'string' ? decodeWireTextOnce(t, excSkip) : t));
    out.exclude_terms = decodeText ? markWireDecoded(mappedExc) : mappedExc;
  }
  if ('metadata' in out && out.metadata !== null && out.metadata !== undefined) {
    const cleanMeta = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
    out.metadata = (cleanMeta && typeof cleanMeta === 'object' && !Array.isArray(cleanMeta)) ? cleanMeta : {};
  }
  if (out.idea_page !== undefined && out.idea_page !== null) {
    if (typeof out.idea_page === 'object' && !Array.isArray(out.idea_page)) {
      const cleanIdea = sanitizeWireMetadata(out.idea_page, { parseJson: false, fallback: {}, decodeText });
      out.idea_page = (cleanIdea && typeof cleanIdea === 'object' && !Array.isArray(cleanIdea)) ? cleanIdea : {};
    } else if (typeof out.idea_page === 'string') {
      const cleanIdea = sanitizeWireMetadata(out.idea_page, { fallback: {}, decodeText });
      out.idea_page = (cleanIdea && typeof cleanIdea === 'object' && !Array.isArray(cleanIdea)) ? cleanIdea : {};
    }
  }
  if (Array.isArray(out.keywords)) {
    out.keywords = out.keywords.map((k) => sanitizeClusterKeywordItem(k, decodeText));
  }
  if (Array.isArray(out.discovered_accounts)) {
    out.discovered_accounts = out.discovered_accounts.map((a) => sanitizeClusterDiscoveredAccount(a, decodeText));
  }
  return decodeText ? markWireDecoded(out) : out;
}

export async function listNewbornKeywordClusters(sql, { limit = 20, workspaceId = 1, folderId = null } = {}) {
  if (!sql || typeof sql !== 'function') return [];
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const fid = parseStrictPositiveInt(folderId);
  const rows = await sql`
    SELECT
      id, workspace_id, folder_id, seed_keyword, country, l1_interest, include_terms, exclude_terms,
      keyword_count, enriched_count, status, last_run_id, metadata, created_at, updated_at
    FROM newborn_keyword_clusters
    WHERE workspace_id = ${wid}
      AND (${fid}::int IS NULL OR folder_id = ${fid}::int)
    ORDER BY updated_at DESC, id DESC
    LIMIT ${lim};
  `;
  return (rows || []).map((r) => sanitizeNewbornClusterWireRow(r));
}

export async function getNewbornKeywordClusterById(sql, clusterId, { workspaceId = null } = {}) {
  if (!sql || typeof sql !== 'function') return null;
  const numericId = parseStrictPositiveInt(clusterId);
  if (numericId === null) return null;
  const wid = parseStrictPositiveInt(workspaceId);
  const rows = await sql`
    SELECT * FROM newborn_keyword_clusters
    WHERE id = ${numericId}
      AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
    LIMIT 1;
  `;
  const row = rows?.[0] || null;
  if (!row) return null;
  const keywords = Array.isArray(row.keywords) ? row.keywords : [];
  const enrichedCount = keywords.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = keywords.filter((k) => k.volume_error && !k.volume_enriched).length;
  return sanitizeNewbornClusterWireRow({
    ...row,
    id: Number(row.id),
    enriched_count: enrichedCount,
    failed_volume_count: failedVolumeCount,
    last_run_id: row.last_run_id ? Number(row.last_run_id) : null,
    remaining_unenriched_count: Math.max(0, keywords.length - enrichedCount)
  });
}
