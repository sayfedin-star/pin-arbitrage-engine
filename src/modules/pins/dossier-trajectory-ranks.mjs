/**
 * src/modules/pins/dossier-trajectory-ranks.mjs
 *
 * Strict Dual-SERP rank projection for Pin Dossier `trajectory.daily_rows[].ranking_keywords[]`.
 * Auth (`rank_position`, `last_known_rank`) and Guest (`guest_rank_position`,
 * `last_known_guest_rank`) are resolved independently: zero cross-side coalescing,
 * zero cross-keyword inheritance, and zero synthetic vault/catalog ranks.
 */

import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import { pickFirstPositiveRank } from './dossier-creator-context.mjs';

const NO_SERP_RANKS = Object.freeze({
  is_displaced: false,
  rank_position: null,
  guest_rank_position: null,
  last_known_rank: null,
  last_known_guest_rank: null
});

/**
 * Resolves per-side ranks for one snapshot row. `ref` is the SAME keyword's
 * `keyword_serp_positions` row (never another keyword's); `forceDisplaced` mirrors
 * today's live displacement flag.
 */
export function resolveSnapshotSerpRanks(s, { ref = null, forceDisplaced = false, hasSerpContext = true } = {}) {
  if (!s || !hasSerpContext) return { ...NO_SERP_RANKS };
  const authPos = pickFirstPositiveRank(s.rank_position);
  const guestPos = pickFirstPositiveRank(s.guest_rank_position);
  const isDisplaced = Boolean(s.is_displaced || forceDisplaced) || (authPos === null && guestPos === null);
  return {
    is_displaced: isDisplaced,
    rank_position: isDisplaced ? null : authPos,
    guest_rank_position: isDisplaced ? null : guestPos,
    last_known_rank: pickFirstPositiveRank(s.last_known_rank, ref?.last_known_rank),
    last_known_guest_rank: pickFirstPositiveRank(s.last_known_guest_rank, ref?.last_known_guest_rank)
  };
}

/**
 * Projects one enriched snapshot onto a daily `ranking_keywords[]` entry with
 * server-derived `displaced_origin` (`'dual' | 'auth_only' | 'guest_only' | null`).
 */
export function buildDailyRankingKeyword(s, kwSerp = null) {
  const ranks = resolveSnapshotSerpRanks(s, { ref: kwSerp });
  return {
    keyword_id: s.keyword_id,
    keyword: s.keyword_name,
    ...ranks,
    displaced_origin: ranks.is_displaced
      ? deriveDisplacedOrigin({ ...(kwSerp || {}), ...ranks, is_displaced: true })
      : null
  };
}
