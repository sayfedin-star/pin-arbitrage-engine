/**
 * src/modules/related-pins/rule-evaluator-helpers.mjs
 *
 * Pure Related-Pins rule evaluation, age resolution, and UMP candidate record builder
 * extracted from `src/modules/related-pins/rule-evaluator.mjs` (`< 200 LOC`, 0 SCCs).
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  normalizePinGraphRules
} from '../workspaces/context.mjs';

const MS_PER_DAY = 86_400_000;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isLinklessDomainValue(val) {
  const clean = String(val || '').trim().toLowerCase();
  return (
    !clean ||
    clean === 'uploaded by user' ||
    clean === 'uploaded-by-user' ||
    clean === 'organic' ||
    clean === 'pinterest.com' ||
    clean === 'www.pinterest.com' ||
    clean.endsWith('.pinterest.com') ||
    clean === 'pin.it' ||
    clean.endsWith('.pin.it')
  );
}

export function buildMasterRecordFromRelatedCandidate(c) {
  const pid = String(c?.candidate_pin_id || c?.pin_id || '').trim();
  const rawSaves = c?.saves ?? c?.save_count;
  const hasSaves = rawSaves !== null && rawSaves !== undefined && Number.isFinite(Number(rawSaves));
  const rawRepins = c?.repins ?? c?.repin_count;
  const parsedRepins = rawRepins !== null && rawRepins !== undefined && Number.isFinite(Number(rawRepins))
    ? Math.max(0, Math.round(Number(rawRepins)))
    : null;
  const isUnhydratedZeroRepin = parsedRepins === 0 && c?.has_explicit_repins === false && c?.is_hydrated !== true;
  const effectiveRepins = isUnhydratedZeroRepin ? null : parsedRepins;
  const hasRepins = effectiveRepins !== null;
  return {
    pin_id: pid,
    title: c?.title || '',
    image_url: c?.image_url || '',
    dominant_color: c?.dominant_color || '#888888',
    domain: c?.clean_domain || c?.domain || null,
    clean_domain: c?.clean_domain || null,
    destination_url: c?.destination_url || null,
    creator_username: c?.creator_username || null,
    created_at_pinterest: c?.pin_created_at || c?.created_at_pinterest || null,
    save_count: hasSaves ? Math.max(0, Math.round(Number(rawSaves))) : null,
    has_explicit_saves: hasSaves,
    repin_count: effectiveRepins,
    has_explicit_repins: hasRepins,
    is_hydrated: Boolean(c?.is_hydrated === true && (hasSaves || c?.pin_created_at || c?.created_at_pinterest || c?.pin_resource_checked === true)),
    is_product: Boolean(c?.is_product),
    is_video: Boolean(c?.is_video),
    was_live_scraped: false,
    metadata: {
      related_seed_pin_id: c?.seed_pin_id || null,
      provenance_engine: c?.provenance_engine || 'P2P_TWO_TOWER'
    }
  };
}

/**
 * Resolves a pin's verified age in days from `created_at_pinterest`, `pin_created_at`, or numeric `age_days`.
 * Returns `null` when no trustworthy timestamp or age is present.
 */
export function resolvePinVerifiedAgeDays(pin, nowMs = Date.now()) {
  if (!pin || typeof pin !== 'object') return null;

  const rawDate = pin.created_at_pinterest ?? pin.pin_created_at ?? pin.created_at ?? null;
  if (rawDate instanceof Date && Number.isFinite(rawDate.getTime())) {
    return Math.max(0, (nowMs - rawDate.getTime()) / MS_PER_DAY);
  }
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate.trim());
    if (Number.isFinite(parsed)) {
      return Math.max(0, (nowMs - parsed) / MS_PER_DAY);
    }
  }

  if (pin.age_days !== null && pin.age_days !== undefined && pin.age_days !== '') {
    const ageNum = Number(pin.age_days);
    if (Number.isFinite(ageNum) && ageNum >= 0) {
      return ageNum;
    }
  }
  return null;
}

/**
 * Merges workspace defaults, campaign folder overrides, and per-request overrides
 * into a canonical `pin_graph_rules` object using `normalizePinGraphRules`.
 */
export function mergeCampaignPinGraphRules(workspaceRules = {}, folderRules = {}, overrideRules = {}) {
  const base = normalizePinGraphRules(
    isPlainObject(workspaceRules) ? workspaceRules : {},
    DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules
  );
  const withFolder = isPlainObject(folderRules) && Object.keys(folderRules).length > 0
    ? normalizePinGraphRules(folderRules, base)
    : base;
  if (isPlainObject(overrideRules) && Object.keys(overrideRules).length > 0) {
    return normalizePinGraphRules(overrideRules, withFolder);
  }
  return withFolder;
}

/**
 * Pure rule evaluator for Related Pins seeds & candidates.
 * Always rejects tombstoned `404`/`410` candidates before checking age/engagement/linkless rules.
 */
export function evaluatePinGraphCandidateRules(candidate, rules = {}, { nowMs = Date.now() } = {}) {
  if (!candidate || (!candidate.candidate_pin_id && !candidate.pin_id)) return false;
  if (isPinTombstoned(candidate) || isPinTombstoned(candidate?.ump_metadata)) return false;
  const r = isPlainObject(rules) ? rules : {};

  // 1. Age window gate (enforced whenever rules.max_pin_age_days is explicitly positive)
  const maxAgeDays = r.max_pin_age_days !== undefined && r.max_pin_age_days !== null
    ? Number(r.max_pin_age_days)
    : 0;
  if (Number.isFinite(maxAgeDays) && maxAgeDays > 0) {
    const ageDays = resolvePinVerifiedAgeDays(candidate, nowMs);
    if (ageDays === null || ageDays > maxAgeDays) {
      return false;
    }
  }

  // 2. Engagement threshold gate (`min_saves` & `min_repins` with `match_mode: 'all' | 'any'`)
  const minSaves = Math.max(0, Number(r.min_saves ?? 0) || 0);
  const minRepins = Math.max(0, Number(r.min_repins ?? 0) || 0);
  const matchMode = String(r.match_mode || 'all').trim().toLowerCase() === 'any' ? 'any' : 'all';

  const rawSaves = candidate.saves ?? candidate.save_count;
  const saves = rawSaves !== null && rawSaves !== undefined && Number.isFinite(Number(rawSaves))
    ? Number(rawSaves)
    : 0;
  const rawRepins = candidate.repins ?? candidate.repin_count;
  const repins = rawRepins !== null && rawRepins !== undefined && Number.isFinite(Number(rawRepins))
    ? Number(rawRepins)
    : 0;

  if (minSaves > 0 && minRepins > 0) {
    const meetsSaves = saves >= minSaves;
    const meetsRepins = repins >= minRepins;
    if (matchMode === 'all' ? !(meetsSaves && meetsRepins) : !(meetsSaves || meetsRepins)) {
      return false;
    }
  } else if (minSaves > 0) {
    if (saves < minSaves) return false;
  } else if (minRepins > 0) {
    if (repins < minRepins) return false;
  }

  // 3. Linkless arbitrage filter
  if (r.linkless_only === true) {
    if (candidate.is_linkless === true && !String(candidate.destination_url || '').trim()) {
      return true;
    }
    const dest = String(candidate.destination_url || '').trim();
    const dom = String(candidate.clean_domain || candidate.domain || '').trim().toLowerCase();

    if (dest) {
      try {
        const host = new URL(dest).hostname.toLowerCase().replace(/^www\./, '');
        if (!isLinklessDomainValue(host)) return false;
      } catch (_) {
        if (!isLinklessDomainValue(dest)) return false;
      }
    }
    if (!isLinklessDomainValue(dom)) return false;
  }

  return true;
}
