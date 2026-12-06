/**
 * Canonical Pinterest Commercial & Sponsored Ad Classifier (`src/domain/ad-classifier.mjs`)
 *
 * Layer-0 pure leaf (zero internal imports) shared across L2 pin formatting (`pin-formatter.mjs`)
 * and L3 SERP promoted-pin archival (`ad-filter.mjs`, `serp-crawler-fetch.mjs`).
 */

const TRACKING_AD_STRING_RE = /"(?:ad_id|campaign_id|ad_group_id|promoted_pin_id)"|(?:\bad_id\b|\bcampaign_id\b|\bpromoted_pin\b)/i;

function hasAdTrackingParams(trackingParams) {
  if (!trackingParams) return false;
  if (typeof trackingParams === 'object') {
    return Boolean(
      trackingParams.ad_id ||
      trackingParams.campaign_id ||
      trackingParams.ad_group_id ||
      trackingParams.promoted_pin_id
    );
  }
  if (typeof trackingParams === 'string') {
    const trimmed = trackingParams.trim();
    if (!trimmed) return false;
    if (TRACKING_AD_STRING_RE.test(trimmed)) return true;
    // Check compact base64-encoded JSON tracking blobs emitted by Pinterest search feeds
    if (/^[A-Za-z0-9+/=_-]{16,1024}$/.test(trimmed)) {
      try {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
        if (TRACKING_AD_STRING_RE.test(decoded)) return true;
      } catch (_) {}
    }
  }
  return false;
}

/**
 * Comprehensive Pinterest Ad & Commercial Post Detector.
 * Exhaustively checks nested attributes, advertiser flags, type markers, and tracking params
 * to prevent sponsored/shopping ad leakage into organic SERPs or formatted pin outputs.
 */
export function isCommercialOrAdPin(it) {
  if (!it || typeof it !== 'object') return false;
  const itemType = typeof it.type === 'string' ? it.type.trim().toLowerCase() : '';
  return Boolean(
    it.is_promoted ||
    it.isPromoted ||
    it.promoted ||
    it.is_sponsored ||
    it.isSponsored ||
    it.is_ad ||
    it.ad ||
    it.shopping_ad ||
    it.promoted_is_removable ||
    it.promoted_lead_form ||
    it.sponsorship ||
    it.ad_match_reason ||
    it.adMatchReason ||
    it.ad_destination_url ||
    it.advertiser_name ||
    it.advertiserName ||
    it.promoter ||
    it.pinner?.is_advertiser ||
    it.pinner?.isAdvertiser ||
    hasAdTrackingParams(it.tracking_params ?? it.trackingParams) ||
    it.attribution?.provider_name === 'ad' ||
    itemType === 'ad' ||
    itemType === 'promoted_pin'
  );
}
