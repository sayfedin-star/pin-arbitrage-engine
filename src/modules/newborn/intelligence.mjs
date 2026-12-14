/**
 * src/modules/newborn/intelligence.mjs
 *
 * Newborn Qualification, Provenance Classification, Golden Pin Breakout Scoring,
 * Automatic Promotion Rule Evaluation, and Crossover Blueprint re-exports (`< 500 LOC`).
 * (Rookie subsystem permanently removed in Phase 4A.)
 */

import { roundTo } from '../../utils.mjs';
import { deriveIsLinkless } from '../../domain/normalizers.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../../domain/pin-format.mjs';
import { DEFAULT_NEWBORN_SETTINGS, normalizeNewbornSettings } from './settings.mjs';
import {
  buildPeerAnnotationCounts,
  synthesizeNewbornCrossoverBlueprint,
  buildNewbornCrossoverMatrix
} from './intelligence-crossover.mjs';

export {
  buildPeerAnnotationCounts,
  synthesizeNewbornCrossoverBlueprint,
  buildNewbornCrossoverMatrix
};

const round2 = (n) => roundTo(n, 2, 0);

/**
 * Classifies upload provenance into canonical Newborn provenance enums while detecting
 * AI disclosure flags and Linkless Vacuum state.
 */
export function classifyPinProvenance(pin = {}) {
  const existing = String(pin.upload_provenance || '').trim().toUpperCase();
  const rawMethod = String(
    pin.raw_creation_method ||
    pin.creation_method ||
    pin.method ||
    pin.insertion_source ||
    ''
  ).trim().toLowerCase();

  let provenance = 'UNKNOWN';

  if (existing === 'SHARE_EXTENSION_IOS' || /share_extension_ios|ios_share|iphone_share|ipad_share/.test(rawMethod)) {
    provenance = 'SHARE_EXTENSION_IOS';
  } else if (existing === 'SHARE_EXTENSION_ANDROID' || /share_extension_android|android_share/.test(rawMethod)) {
    provenance = 'SHARE_EXTENSION_ANDROID';
  } else if (
    existing === 'UPLOADED' ||
    /^(uploaded|upload|user_upload|uploaded_by_user|native_upload|web_upload|pin_builder|created_by_user|photos|pin_scheduling|ios_photos|android_photos|native_create|mobile_upload|web_create|create_pin)$/.test(rawMethod)
  ) {
    provenance = 'UPLOADED';
  } else if (existing === 'BOOKMARKLET' || /bookmarklet|browser_extension|save_button|chrome_extension/.test(rawMethod)) {
    provenance = 'BOOKMARKLET';
  } else if (existing === 'CAROUSEL' || pin.is_carousel || rawMethod === 'carousel') {
    provenance = 'CAROUSEL';
  } else if (existing === 'VIDEO' || hasValidVideoSignal(pin) || rawMethod === 'video') {
    provenance = 'VIDEO';
  } else if ((existing === 'IDEA_PIN' || pin.is_idea_pin || /idea_pin|story_pin/.test(rawMethod)) && isTrueIdeaPin(pin)) {
    provenance = 'IDEA_PIN';
  } else if (existing === 'PINTEREST_PLATFORM' || /scraped|rss|api|pinterest_platform/.test(rawMethod)) {
    provenance = 'PINTEREST_PLATFORM';
  }

  const isLinkless = deriveIsLinkless({
    domain: pin.clean_domain || pin.domain,
    destination_url: pin.destination_url || pin.link
  });

  const hasAiDisclosure = Boolean(
    pin.has_ai_disclosure ||
    pin.is_ai_generated ||
    /ai[\s_-]*generated|modified[\s_-]*by[\s_-]*ai/i.test(String(pin.ai_disclosure_label || ''))
  );

  return { upload_provenance: provenance, has_ai_disclosure: hasAiDisclosure, is_linkless: isLinkless };
}

/**
 * Computes age, daily repin/save velocities, effective origin creator attribution,
 * and `outlier_ratio = saves / GREATEST(follower_count, 50)`.
 */
export function computeCandidateMetrics(candidate = {}, nowMs = Date.now()) {
  let ageDays = (candidate.age_days !== null && candidate.age_days !== undefined && Number.isFinite(Number(candidate.age_days)))
    ? Math.max(0.05, Number(candidate.age_days))
    : null;

  if (candidate.created_at_pinterest) {
    const createdMs = Date.parse(candidate.created_at_pinterest);
    if (Number.isFinite(createdMs)) {
      ageDays = Math.max(0.05, round2((nowMs - createdMs) / 86_400_000));
    }
  }

  const repinCount = (candidate.repin_count !== null && candidate.repin_count !== undefined && Number.isFinite(Number(candidate.repin_count)))
    ? Math.max(0, Math.round(Number(candidate.repin_count)))
    : null;

  const saveCount = (candidate.save_count !== null && candidate.save_count !== undefined && Number.isFinite(Number(candidate.save_count)))
    ? Math.max(0, Math.round(Number(candidate.save_count)))
    : null;

  const denomDays = ageDays !== null ? Math.max(0.5, ageDays) : null;
  const repinPerDay = (repinCount !== null && denomDays !== null)
    ? round2(repinCount / denomDays)
    : (candidate.repin_per_day != null && Number.isFinite(Number(candidate.repin_per_day)) ? round2(candidate.repin_per_day) : null);

  const savePerDay = (saveCount !== null && denomDays !== null)
    ? round2(saveCount / denomDays)
    : (candidate.save_per_day != null && Number.isFinite(Number(candidate.save_per_day)) ? round2(candidate.save_per_day) : null);

  const originUsername = String(candidate.origin_creator_username || '').trim().toLowerCase() || null;
  const pinnerUsername = String(candidate.pinner_username || '').trim().toLowerCase() || null;
  const effectiveUsername = originUsername || pinnerUsername || String(candidate.effective_creator_username || '').trim().toLowerCase() || null;

  let effectiveFollowers = null;
  if (originUsername && candidate.origin_creator_followers !== null && candidate.origin_creator_followers !== undefined) {
    effectiveFollowers = Number(candidate.origin_creator_followers);
  } else if (candidate.effective_creator_followers !== null && candidate.effective_creator_followers !== undefined) {
    effectiveFollowers = Number(candidate.effective_creator_followers);
  } else if (candidate.pinner_followers !== null && candidate.pinner_followers !== undefined) {
    effectiveFollowers = Number(candidate.pinner_followers);
  }

  const primaryVolume = repinCount !== null ? repinCount : (saveCount !== null ? saveCount : null);
  const primaryVelocity = repinPerDay !== null ? repinPerDay : (savePerDay !== null ? savePerDay : null);

  const outlierSavesBase = saveCount !== null ? saveCount : repinCount;
  const followerForRatio = effectiveFollowers ?? (candidate.pinner_followers != null ? Number(candidate.pinner_followers) : null);
  const outlierRatio = (followerForRatio !== null && Number.isFinite(followerForRatio) && outlierSavesBase !== null)
    ? round2(outlierSavesBase / Math.max(50, followerForRatio))
    : null;

  return {
    age_days: ageDays,
    repin_count: repinCount,
    save_count: saveCount,
    repin_per_day: repinPerDay,
    save_per_day: savePerDay,
    primary_engagement: primaryVolume,
    primary_velocity: primaryVelocity,
    effective_creator_username: effectiveUsername,
    effective_creator_followers: effectiveFollowers,
    is_repin: Boolean(candidate.is_repin || (originUsername && pinnerUsername && originUsername !== pinnerUsername)),
    outlier_ratio: outlierRatio
  };
}

/**
 * Evaluates a Newborn candidate pin against dynamic Qualification & Provenance settings.
 */
export function evaluateCandidateQualification(candidate = {}, rawSettings = DEFAULT_NEWBORN_SETTINGS, { nowMs = Date.now() } = {}) {
  const settings = rawSettings?.qualification ? rawSettings : normalizeNewbornSettings(rawSettings);
  const qual = settings.qualification;
  const provCfg = qual.provenance || DEFAULT_NEWBORN_SETTINGS.qualification.provenance;
  const vacuumCfg = qual.linkless_vacuum || DEFAULT_NEWBORN_SETTINGS.qualification.linkless_vacuum;

  const prov = classifyPinProvenance(candidate);
  const metrics = computeCandidateMetrics(candidate, nowMs);
  const reasons = [];

  if (candidate.root_age_verified === false || candidate.repin_root_unverified === true) {
    reasons.push('unverified_repin_root_age');
  }
  if (metrics.age_days === null) {
    reasons.push('missing_creation_date');
  } else if (metrics.age_days < qual.min_age_days || metrics.age_days > qual.max_age_days) {
    reasons.push('age_out_of_window');
  }

  if (qual.min_repin_count > 0 && (metrics.repin_count === null || metrics.repin_count < qual.min_repin_count)) {
    reasons.push('below_min_repins');
  }
  if (qual.min_save_count > 0 && (metrics.save_count === null || metrics.save_count < qual.min_save_count)) {
    reasons.push('below_min_saves');
  }
  if (qual.min_repin_per_day > 0 && metrics.age_days !== null && (metrics.repin_per_day === null || metrics.repin_per_day < qual.min_repin_per_day)) {
    reasons.push('below_min_repin_velocity');
  }
  if (qual.min_save_per_day > 0 && metrics.age_days !== null && (metrics.save_per_day === null || metrics.save_per_day < qual.min_save_per_day)) {
    reasons.push('below_min_save_velocity');
  }
  if (qual.min_shares > 0 && (candidate.share_count == null || Number(candidate.share_count) < qual.min_shares)) {
    reasons.push('below_min_shares');
  }
  if (qual.min_comments > 0 && (candidate.comment_count == null || Number(candidate.comment_count) < qual.min_comments)) {
    reasons.push('below_min_comments');
  }
  if (qual.min_reactions > 0 && (candidate.reaction_count == null || Number(candidate.reaction_count) < qual.min_reactions)) {
    reasons.push('below_min_reactions');
  }

  const effectiveVelocity = Math.max(metrics.repin_per_day ?? 0, metrics.save_per_day ?? 0);
  const outlierVelFloor = Math.max(1, qual.min_repin_per_day ?? 0, qual.min_save_per_day ?? 0);
  const isOutlierPin = Boolean(
    metrics.effective_creator_followers !== null &&
    metrics.effective_creator_followers <= qual.max_creator_followers &&
    (effectiveVelocity >= outlierVelFloor || (metrics.outlier_ratio ?? 0) >= 0.05)
  );

  if (
    qual.enforce_max_followers_filter &&
    metrics.effective_creator_followers !== null &&
    metrics.effective_creator_followers > qual.max_creator_followers
  ) {
    reasons.push('exceeds_max_creator_followers');
  }

  if (provCfg.exclude_products && candidate.is_product) reasons.push('excluded_product_pin');
  if (provCfg.exclude_videos && hasValidVideoSignal(candidate)) reasons.push('excluded_video_pin');
  if (Array.isArray(provCfg.excluded_sources) && provCfg.excluded_sources.includes(prov.upload_provenance)) {
    reasons.push('excluded_provenance');
  }
  if (Array.isArray(provCfg.allowed_sources) && provCfg.allowed_sources.length > 0 && !provCfg.allowed_sources.includes(prov.upload_provenance)) {
    reasons.push('disallowed_provenance');
  }
  if (provCfg.ai_disclosure_policy === 'exclude' && prov.has_ai_disclosure) reasons.push('excluded_ai_disclosure');
  else if (provCfg.ai_disclosure_policy === 'only' && !prov.has_ai_disclosure) reasons.push('requires_ai_disclosure');

  if ((vacuumCfg.mode === 'only' || vacuumCfg.linkless_vacuum_only) && !prov.is_linkless) {
    reasons.push('requires_linkless_vacuum');
  }

  return {
    qualified: reasons.length === 0,
    reasons,
    upload_provenance: prov.upload_provenance,
    has_ai_disclosure: prov.has_ai_disclosure,
    is_linkless: prov.is_linkless,
    is_rookie_outlier: isOutlierPin,
    metrics
  };
}

/**
 * Computes the 0-100 Golden Pin Breakout Score (`golden_score`) and enriches the candidate.
 */
export function scoreNewbornCandidate(candidate = {}, rawSettings = DEFAULT_NEWBORN_SETTINGS, { nowMs = Date.now() } = {}) {
  const settings = rawSettings?.qualification ? rawSettings : normalizeNewbornSettings(rawSettings);
  const evalRes = evaluateCandidateQualification(candidate, settings, { nowMs });
  const { metrics } = evalRes;
  const qual = settings.qualification;
  const vacuumCfg = qual.linkless_vacuum || DEFAULT_NEWBORN_SETTINGS.qualification.linkless_vacuum;

  const effectiveVel = (metrics.repin_per_day !== null && metrics.repin_per_day > 0)
    ? metrics.repin_per_day
    : Math.max(metrics.repin_per_day ?? 0, metrics.save_per_day ?? 0);
  const effectiveRepins = metrics.repin_count ?? 0;
  const velocityScore = Math.min(30, Math.log1p(Math.max(0, effectiveVel)) * 11.0) +
    Math.min(12, Math.log1p(Math.max(0, effectiveRepins)) * 2.2);

  let freshnessScore = 8;
  if (metrics.age_days !== null) {
    if (metrics.age_days <= 3) freshnessScore = 22;
    else if (metrics.age_days <= 7) freshnessScore = 20;
    else if (metrics.age_days <= 14) freshnessScore = 16;
    else if (metrics.age_days <= 30) freshnessScore = 12;
    else if (metrics.age_days <= 90) freshnessScore = 6;
    else freshnessScore = Math.max(0, 4 - (metrics.age_days - 90) / 60);
  }

  let outlierScore = 0;
  if (evalRes.is_rookie_outlier) outlierScore += 8;
  if (metrics.outlier_ratio !== null) outlierScore += Math.min(6, Math.log1p(metrics.outlier_ratio * 10) * 2.6);
  outlierScore = Math.min(14, outlierScore);

  const realSurfaces = Array.isArray(candidate.discovered_surfaces)
    ? candidate.discovered_surfaces.filter((s) => s && String(s).toLowerCase() !== 'pin_resource')
    : [];
  const surfaceCount = Math.max(1, realSurfaces.length);
  const annCount = Array.isArray(candidate.visual_annotations) ? candidate.visual_annotations.length : 0;
  const depthScore = Math.min(10, Math.min(5, (surfaceCount - 1) * 2.5) + Math.min(5, annCount * 1.0));

  const vacuumBoost = (evalRes.is_linkless && (vacuumCfg.mode === 'boost' || vacuumCfg.mode === 'only'))
    ? (Number(vacuumCfg.score_boost ?? 12) || 0)
    : 0;
  const nativeMobileBonus = ['SHARE_EXTENSION_IOS', 'SHARE_EXTENSION_ANDROID', 'UPLOADED'].includes(evalRes.upload_provenance) ? 3 : 0;

  let goldenScore = round2(Math.min(100, Math.max(0, velocityScore + freshnessScore + outlierScore + depthScore + vacuumBoost + nativeMobileBonus)));
  if (!evalRes.qualified) goldenScore = round2(Math.min(goldenScore * 0.55, 54.9));

  return {
    ...candidate,
    upload_provenance: evalRes.upload_provenance,
    has_ai_disclosure: evalRes.has_ai_disclosure,
    is_linkless: evalRes.is_linkless,
    effective_creator_username: metrics.effective_creator_username,
    effective_creator_followers: metrics.effective_creator_followers,
    is_repin: metrics.is_repin,
    age_days: metrics.age_days,
    repin_count: metrics.repin_count,
    save_count: metrics.save_count,
    repin_per_day: metrics.repin_per_day,
    save_per_day: metrics.save_per_day,
    outlier_ratio: metrics.outlier_ratio,
    golden_score: goldenScore,
    is_golden_pin: Boolean(evalRes.qualified),
    is_rookie_outlier: evalRes.is_rookie_outlier,
    qualified: evalRes.qualified,
    disqualification_reasons: evalRes.reasons
  };
}

/**
 * Evaluates automatic Watchlist staging & SSOT Promotion thresholds for a scored candidate pin.
 */
export function evaluatePinAutoRules(scoredCandidate = {}, rawSettings = DEFAULT_NEWBORN_SETTINGS) {
  const settings = rawSettings?.automation ? rawSettings : normalizeNewbornSettings(rawSettings);
  const auto = settings.automation;
  const watchT = auto.pin_promotion_rules.watchlist_thresholds;
  const promoT = auto.pin_promotion_rules.promote_thresholds;

  const repins = scoredCandidate.repin_count != null ? Number(scoredCandidate.repin_count) : 0;
  const saves = scoredCandidate.save_count != null ? Number(scoredCandidate.save_count) : null;
  const repinVel = Number(scoredCandidate.repin_per_day ?? 0);
  const saveVel = Number(scoredCandidate.save_per_day ?? 0);
  const ageDays = scoredCandidate.age_days != null ? Number(scoredCandidate.age_days) : null;
  const goldenScore = Number(scoredCandidate.golden_score ?? 0);
  const consecutiveDays = Math.max(0, Number(scoredCandidate.consecutive_qualifying_days ?? 0));

  const meetsThresholds = (t) => Boolean(
    scoredCandidate.qualified !== false &&
    ageDays !== null &&
    ageDays <= t.max_age_days &&
    (Number(t.min_repins ?? 0) === 0 || repins >= Number(t.min_repins)) &&
    (Number(t.min_saves ?? 0) === 0 || (saves !== null && saves >= Number(t.min_saves))) &&
    (Number(t.min_repin_per_day ?? 0) === 0 || repinVel >= Number(t.min_repin_per_day)) &&
    (Number(t.min_save_per_day ?? 0) === 0 || saveVel >= Number(t.min_save_per_day)) &&
    goldenScore >= t.min_golden_score
  );

  const meetsWatchlist = meetsThresholds(watchT);
  const meetsPromotionMetrics = meetsThresholds(promoT);

  return {
    auto_track_enabled: Boolean(auto.auto_track_enabled),
    meets_watchlist: meetsWatchlist,
    meets_promotion_metrics: meetsPromotionMetrics,
    meets_promotion: Boolean(meetsPromotionMetrics && consecutiveDays >= promoT.min_consecutive_days),
    required_consecutive_days: promoT.min_consecutive_days,
    current_consecutive_days: consecutiveDays,
    destinations: auto.pin_promotion_rules.destinations
  };
}
