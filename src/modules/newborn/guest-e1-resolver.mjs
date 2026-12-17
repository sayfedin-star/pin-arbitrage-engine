/**
 * src/modules/newborn/guest-e1-resolver.mjs
 *
 * Thin L4 Adapter (`< 40 LOC`) delegating Zero-Cookie Guest `e1_*` resolution
 * to `src/modules/pins/guest-pin-resolver.mjs` + L4 `normalizeSurfaceCandidatePin`.
 */

import {
  MAX_GUEST_PIDGETS_CREATORS,
  extractTier1NestedPinId,
  isGuestE1ItemWithinAgeWindow,
  resolveGuestPinsFourTier
} from '../pins/guest-pin-resolver.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';

export {
  MAX_GUEST_PIDGETS_CREATORS,
  extractTier1NestedPinId,
  isGuestE1ItemWithinAgeWindow
};

export async function resolveGuestE1CandidatesZeroCookie(rawEntries = [], options = {}) {
  const { resolvedPins, stats } = await resolveGuestPinsFourTier(rawEntries, {
    ...options,
    normalizeItemFn: (mergedRaw, entry, extraRaw) => normalizeSurfaceCandidatePin(mergedRaw, {
      surface: entry?.surface || 'pin_serp_capsules',
      seed_query: entry?.seed_query || null,
      guided_capsules: entry?.guided_capsules || [],
      ...(extraRaw?._repin_source === 'pidgets' ? { has_hydrated_repins: true } : {})
    })
  });
  return { resolvedPins, stats };
}
