/**
 * src/modules/creators/creator-pins-upsert.mjs
 *
 * Pin payload normalization, board fallback resolution, 4-table SSOT batch upsert,
 * and dead zero/one creator pruning helper for Creator Catalog Ingestion.
 */

import crypto from 'node:crypto';
import { extractCanonicalNumericPinId } from '../../core/pinterest/pin-formatter.mjs';
import { sanitizeDestinationUrl } from '../../core/pinterest/index.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { ingestPinsBatch as repoIngestPinsBatch } from '../pins/repository.mjs';
import { pruneDeadZeroOneCreators } from './competitors-seeds-repo.mjs';

function buildFallbackBoardId(competitorId, boardName) {
  const norm = String(boardName || '').trim().toLowerCase();
  if (!norm) return '';
  const hash = crypto.createHash('md5').update(`${competitorId}:${norm}`).digest('hex').slice(0, 16);
  return `cb-${hash}`;
}

export function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Bulk upserts raw pins from Pinterest into 4-table SSOT (universal_master_pins & competitor_board_pins)
 */
export async function upsertCompetitorPins(sql, competitorId, pins, options = {}) {
  if (!competitorId || !Array.isArray(pins) || pins.length === 0) return 0;

  const numericId = Number(competitorId);
  if (!Number.isFinite(numericId) || numericId <= 0) return 0;

  const boardLookupMap = new Map();
  const needsBoardResolution = pins.some(
    (p) => !(p?.board_id || p?.board?.entityId || p?.board?.id || options.board_id) && p?.board_name
  );
  if (needsBoardResolution && typeof sql === 'function') {
    try {
      const boardRows = await sql`
        SELECT board_id, name
        FROM competitor_boards
        WHERE competitor_id = ${numericId};
      `;
      if (Array.isArray(boardRows)) {
        for (const br of boardRows) {
          const normName = decodeHtmlEntities(String(br?.name || '')).trim().toLowerCase();
          const bid = String(br?.board_id || '').trim();
          if (normName && bid && (!boardLookupMap.has(normName) || !bid.startsWith('cb-'))) {
            boardLookupMap.set(normName, bid);
          }
        }
      }
    } catch (boardErr) {
      if (isFatalPgSqlError(boardErr)) throw boardErr;
      console.warn(
        `[upsertCompetitorPins] Board lookup warning (competitor #${numericId}):`,
        redactSecrets(boardErr?.message || String(boardErr))
      );
    }
  }

  const cleanedPins = [];
  for (const p of pins) {
    const pinId = extractCanonicalNumericPinId(p);
    if (!pinId) continue;

    const rawSavesCandidate = p.save_count != null ? Number(p.save_count) : (p.saves != null ? Number(p.saves) : null);
    const rawSaves = rawSavesCandidate !== null && Number.isFinite(rawSavesCandidate) ? rawSavesCandidate : null;
    const hasExplicitSaves = p.has_explicit_saves !== undefined
      ? Boolean(p.has_explicit_saves)
      : (rawSaves !== null && rawSaves >= 0);
    const rawRepinsCandidate = p.repin_count != null ? Number(p.repin_count) : (p.repins != null ? Number(p.repins) : null);
    const rawRepins = rawRepinsCandidate !== null && Number.isFinite(rawRepinsCandidate) ? rawRepinsCandidate : null;
    const hasExplicitRepins = p.has_explicit_repins !== undefined
      ? Boolean(p.has_explicit_repins)
      : (rawRepins !== null && rawRepins >= 0);

    const boardName = decodeHtmlEntities(String(p.board_name || p.board?.name || '')).trim();
    const normBoardName = boardName.toLowerCase();
    const explicitBoardId = String(p.board_id || p.board?.entityId || p.board?.id || options.board_id || '').trim();
    const resolvedBoardId = explicitBoardId
      || (normBoardName ? (boardLookupMap.get(normBoardName) || buildFallbackBoardId(numericId, boardName)) : '');

    cleanedPins.push({
      ...p,
      pin_id: pinId,
      competitor_id: numericId,
      creator_username: p.is_repin === true
        ? (p.origin_creator_username || p.creator_username || null)
        : (p.creator_username || options.creator_username || p.account_username || options.account_username || null),
      account_username: p.account_username || options.account_username || p.creator_username || options.creator_username || null,
      title: decodeHtmlEntities(p.title || ''),
      description: decodeHtmlEntities(p.description || ''),
      alt_text: p.alt_text ? decodeHtmlEntities(p.alt_text) : (p.alt_text ?? ''),
      link_domain: p.domain || p.link_domain || '',
      destination_url: sanitizeDestinationUrl(p.destination_url || p.link || '') || '',
      board_id: resolvedBoardId,
      board_name: boardName,
      board_slug: boardName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''),
      image_url: p.image_url || '',
      dominant_color: p.dominant_color || null,
      image_signature: p.image_signature || null,
      visual_annotations: Array.isArray(p.visual_annotations) ? p.visual_annotations.slice(0, MAX_VISUAL_ANNOTATION_TAGS) : (p.visual_annotations || null),
      canonical_pin_id: resolveNonSelfRootPinId(p.canonical_pin_id, pinId),
      save_count: rawSaves,
      repin_count: rawRepins,
      comment_count: p.comment_count != null ? Number(p.comment_count) : (p.comments != null ? Number(p.comments) : null),
      has_explicit_saves: hasExplicitSaves,
      has_explicit_repins: hasExplicitRepins,
      was_live_scraped: p.was_live_scraped !== undefined
        ? Boolean(p.was_live_scraped)
        : (p.from_hydration_cache !== true && p.scrape_failed !== true && hasExplicitSaves),
      is_product: Boolean(p.is_product),
      created_at_pinterest: (p.created_at_pinterest && !isNaN(new Date(p.created_at_pinterest).getTime())) ? new Date(p.created_at_pinterest).toISOString() : null
    });
  }

  if (cleanedPins.length === 0) return 0;

  const res = await repoIngestPinsBatch(sql, cleanedPins, {
    competitor_id: numericId,
    board_id: options.board_id || null,
    pillar: 'creator',
    ...options
  });
  return (res.inserted || 0) + (res.updated || 0) || cleanedPins.length;
}

export async function handleDeadZeroOrOneInPinSync(sql, profile, cleanUsername, reach, views, parsedWid) {
  if (!profile?.id) {
    return {
      ok: true, pruned: true, deleted: true, unlinked_only: false, protected: false, strike_recorded: false,
      username: cleanUsername, monthly_reach: reach, profile_views: views, reason: 'DEAD_ZERO_OR_ONE_CREATOR'
    };
  }
  const pruneRes = await pruneDeadZeroOneCreators(sql, {
    competitorIds: [profile.id],
    includeUnsynced: true,
    confirmedDead: true,
    deadReason: 'inactive',
    ...(parsedWid !== null ? { workspaceId: parsedWid } : {})
  });
  const wasPurged = Number(pruneRes?.deleted_count || 0) > 0;
  const wasUnlinkedOnly = !wasPurged && Number(pruneRes?.unlinked_count || 0) > 0;
  const wasPruned = wasPurged || wasUnlinkedOnly;
  const strikeRecorded = Array.isArray(pruneRes?.strike_recorded_ids) && pruneRes.strike_recorded_ids.length > 0;
  return {
    ok: true,
    pruned: wasPruned,
    deleted: wasPurged,
    unlinked_only: wasUnlinkedOnly,
    protected: Array.isArray(pruneRes?.protected_ids) && pruneRes.protected_ids.length > 0,
    strike_recorded: strikeRecorded,
    username: cleanUsername,
    monthly_reach: reach,
    profile_views: views,
    reason: 'DEAD_ZERO_OR_ONE_CREATOR'
  };
}
