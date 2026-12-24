/**
 * src/domain/dual-serp-origin.mjs
 *
 * Layer-0 pure leaf (zero imports, <= 80 NL) deriving pre-displacement Dual-SERP origin
 * (`'dual' | 'auth_only' | 'guest_only' | null`) across `keyword_serp_positions` and
 * `keyword_serp_guest_unresolved` row shapes without false Auth/Guest bleed.
 */

function hasPositiveRank(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return false;
  const n = Number(val);
  return Number.isFinite(n) && n >= 1;
}

function hasPositiveCount(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return false;
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
}

function hasSeenTimestamp(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return false;
  if (val instanceof Date) return Number.isFinite(val.getTime());
  if (typeof val === 'number') return Number.isFinite(val) && val > 0;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 && Number.isFinite(Date.parse(trimmed));
  }
  return false;
}

/**
 * Derives canonical pre-displacement Dual-SERP origin (`'dual' | 'auth_only' | 'guest_only' | null`).
 * Returns `null` for active (non-displaced) rows or rows lacking both Auth and Guest evidence.
 */
export function deriveDisplacedOrigin(row) {
  if (!row || typeof row !== 'object') return null;

  const presence = typeof row.serp_presence === 'string' ? row.serp_presence.trim().toLowerCase() : '';
  const vaultKind = typeof row.vault_kind === 'string' ? row.vault_kind.trim().toLowerCase() : '';
  const isUnresolvedGuest = (
    vaultKind === 'unresolved'
    || row.is_unresolved_guest === true
    || presence === 'guest_unresolved'
  );
  const hasActiveAuth = hasPositiveRank(row.rank_position);
  const hasActiveGuest = hasPositiveRank(row.guest_rank_position);
  const explicitlyDisplaced = row.is_displaced === true || presence === 'displaced';

  if (presence === 'grace' || (row.is_displaced === false && presence !== 'displaced')) return null;
  if (!explicitlyDisplaced && (hasActiveAuth || hasActiveGuest)) return null;
  if (isUnresolvedGuest) return 'guest_only';

  const hasAuth = (
    hasActiveAuth
    || hasPositiveRank(row.last_known_auth_rank)
    || hasPositiveRank(row.last_known_rank)
    || hasPositiveRank(row.best_auth_rank)
    || hasPositiveRank(row.prev_rank_position)
    || hasSeenTimestamp(row.auth_last_seen_at)
    || hasSeenTimestamp(row.best_auth_rank_at)
  );
  const hasGuest = (
    hasActiveGuest
    || hasPositiveRank(row.last_known_guest_rank)
    || hasPositiveRank(row.best_guest_rank)
    || hasPositiveRank(row.prev_guest_rank_position)
    || hasSeenTimestamp(row.guest_last_seen_at)
    || hasSeenTimestamp(row.guest_first_seen_at)
    || hasSeenTimestamp(row.best_guest_rank_at)
    || hasPositiveCount(row.guest_seen_count)
  );

  if (hasAuth && hasGuest) return 'dual';
  if (hasAuth) return 'auth_only';
  if (hasGuest) return 'guest_only';
  return null;
}

function toPositiveRankInt(val) {
  return hasPositiveRank(val) ? Math.round(Number(val)) : null;
}

/**
 * Computes same-track Dual-SERP rank delta (`prev - curr`, positive = climbed) without
 * cross-bleeding Auth and Guest tracks. Prefers the Auth track when both current and
 * previous Auth ranks exist; otherwise uses the Guest track when both Guest ranks exist.
 */
export function computeSameTrackSerpRankDelta(rowOrTracks) {
  if (!rowOrTracks || typeof rowOrTracks !== 'object') return null;
  const authCurr = toPositiveRankInt(rowOrTracks.authRank ?? rowOrTracks.rank_position);
  const authPrev = toPositiveRankInt(rowOrTracks.prevAuthRank ?? rowOrTracks.prev_rank_position);
  if (authCurr !== null && authPrev !== null) return authPrev - authCurr;
  const guestCurr = toPositiveRankInt(rowOrTracks.guestRank ?? rowOrTracks.guest_rank_position);
  const guestPrev = toPositiveRankInt(rowOrTracks.prevGuestRank ?? rowOrTracks.prev_guest_rank_position);
  if (guestCurr !== null && guestPrev !== null) return guestPrev - guestCurr;
  return null;
}
