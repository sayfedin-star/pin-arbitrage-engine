/**
 * src/modules/related-pins/live-preview.mjs
 *
 * Layer-4 SQL-Free Live Page-1 Related Pins Preview (`< 180 LOC`):
 * - Zero SQL queries & zero writes to `pin_visual_search_cache`
 * - Zone-A requests guarded by `withWorkspaceAuthSessionLease(..., { mode: 'interactive' })` (4s cap)
 * - Instant Zone-B Guest `RelatedModulesResource` fallback on `lease_busy` (`auth_busy_degraded: true`),
 *   unhealthy/missing cookie, `401`, or `412`
 */

import { formatPinterestAuthCookie, pinterestRequestJson, extractCanonicalNumericPinId } from '../../core/pinterest/index.mjs';
import { isContainer } from '../../core/pinterest/pin-formatter-annotations.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { normalizeRelatedPinEngineMode } from '../workspaces/settings-helpers.mjs';
import { withWorkspaceAuthSessionLease } from '../workspaces/auth-session-guard.mjs';
import {
  RELATED_ENGINE_KEYS, buildRelatedPinFeedUrl, buildRelatedModulesUrl,
  resolveRelatedEngineSequence, extractRelatedPinFeedItems
} from './engine-requests.mjs';

function unpackModulePins(items = []) {
  const out = [];
  for (const entity of (Array.isArray(items) ? items : [])) {
    if (!entity || typeof entity !== 'object') continue;
    if (Array.isArray(entity.pins)) out.push(...entity.pins);
    if (Array.isArray(entity.objects)) out.push(...entity.objects);
    if (Array.isArray(entity.items)) out.push(...entity.items);
    if (!isContainer(entity)) out.push(entity);
  }
  return out;
}

function toPreviewMatch(item, cleanPin, engineMode, sourceMode) {
  const pid = extractCanonicalNumericPinId(item);
  if (!pid || pid === cleanPin) return null;
  const img = sanitizeHttpUrl(String(item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || item.image_url || ''));
  if (!img) return null;
  let domain = String(item.domain || item.link_domain?.id || '').trim();
  if (/[\\/:<>"'\s&]/.test(domain)) domain = '';
  if (!domain && item.link) { try { domain = new URL(item.link).hostname; } catch (_) {} }
  const rawSaves = item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count ?? null;
  const saves = rawSaves !== null && Number.isFinite(Number(rawSaves)) ? Math.max(0, Math.round(Number(rawSaves))) : null;
  const isGuestFallback = sourceMode === 'related_modules_guest_fallback';
  return {
    pin_id: pid, title: decodeHtmlEntities(String(item.title || item.grid_title || item.seo_alt_text || '')).trim(),
    image_url: img, domain: String(domain || '').trim(), destination_url: sanitizeHttpUrl(String(item.link || '')),
    save_count: saves,
    provenance_engine: item._preview_provenance_engine || (engineMode === 'seo_pure' && !isGuestFallback ? 'P2P_SEO_PURE' : 'P2P_TWO_TOWER'),
    engine_mode: isGuestFallback ? 'personalized' : engineMode,
    ...(isGuestFallback ? { degraded_fallback: true } : {}),
    provenance: sourceMode
  };
}

export async function fetchLiveRelatedPinsPageOnePreview(pinId, options = {}) {
  const cleanPin = String(pinId || '').trim();
  const mode = normalizeRelatedPinEngineMode(options.engineMode, 'seo_pure');
  if (!cleanPin) {
    return {
      success: false, ok: false, pin_id: '', items: [], matches: [], sourceMode: 'invalid_pin_id',
      source_mode: 'invalid_pin_id', engineMode: mode, engine_mode: mode, enginesUsed: [],
      authRequiredSkipped: false, auth_busy_degraded: false, degraded_fallback: false
    };
  }

  const authCookie = formatPinterestAuthCookie(options.cookie || '');
  const hasCookie = Boolean(authCookie);
  const engines = resolveRelatedEngineSequence(mode);
  const seenIds = new Set([cleanPin]), mergedPins = [], enginesUsed = [];
  let authRequiredSkipped = false, authBusyDegraded = false;
  const baseReq = {
    sourceUrl: `/pin/${cleanPin}/`, handler: 'www/pin/[id].js', referer: `https://www.pinterest.com/pin/${cleanPin}/`,
    extraHeaders: { Origin: 'https://www.pinterest.com', 'Screen-Dpr': '1' },
    timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000,
    signal: options.signal || null, dispatcher: options.dispatcher, fetchImpl: options.fetchImpl
  };
  const appendPins = (rawList, provenanceEngine) => {
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const pid = extractCanonicalNumericPinId(item);
      if (!pid || seenIds.has(pid)) continue;
      seenIds.add(pid);
      mergedPins.push({ ...item, _preview_provenance_engine: provenanceEngine });
    }
  };
  const runModulesRequest = async ({ useAuth = false, authHooks = null, fallbackLabel = false } = {}) => {
    const res = await pinterestRequestJson(buildRelatedModulesUrl(cleanPin, { pageSize: 24 }), {
      ...baseReq, endpointKey: 'related_modules', zone: useAuth ? 'AUTH_COOKIE' : 'ZERO_COOKIE',
      cookie: useAuth ? authCookie : '', allowGuestRetry: true, authHooks
    });
    if (res.ok && Array.isArray(res.data?.resource_response?.data) && res.data.resource_response.data.length > 0) {
      enginesUsed.push(fallbackLabel ? 'related_modules_guest_fallback' : (res.usedAuthCookie ? 'related_modules_auth' : 'related_modules_guest'));
      appendPins(unpackModulePins(res.data.resource_response.data), 'P2P_TWO_TOWER');
      return true;
    }
    if (res.status === 401 || res.status === 412 || res.authRequired) authRequiredSkipped = true;
    return false;
  };
  const runZoneABurst = async (authHooks = null) => {
    for (const engineKey of engines) {
      if (engineKey === RELATED_ENGINE_KEYS.SEO_PURE) {
        const seoRes = await pinterestRequestJson(buildRelatedPinFeedUrl(cleanPin, { pageSize: 25 }), {
          ...baseReq, endpointKey: 'related_pin_feed', cookie: authCookie, allowGuestRetry: false, authHooks
        });
        if (seoRes.ok && seoRes.data) {
          const pins = extractRelatedPinFeedItems(seoRes.data, cleanPin);
          if (pins.length > 0) { enginesUsed.push('related_pin_feed'); appendPins(pins, 'P2P_SEO_PURE'); }
        } else if (seoRes.status === 401 || seoRes.status === 412 || seoRes.authRequired) authRequiredSkipped = true;
      } else await runModulesRequest({ useAuth: true, authHooks, fallbackLabel: false });
    }
  };

  if (hasCookie) {
    if (typeof options.sql === 'function') {
      const leaseRes = await withWorkspaceAuthSessionLease(options.sql, options.workspaceId || 1, async (leaseCtx) => {
        await runZoneABurst(leaseCtx.authHooks);
        return { bursted: true };
      }, {
        mode: 'interactive', maxWaitMs: options.maxWaitMs ?? 4_000, ttlSeconds: 15,
        cookieSource: options.cookieSource || `workspace:${options.workspaceId || 1}:pinterest_cookie_enc`,
        ...(options.pollMinMs != null ? { pollMinMs: options.pollMinMs } : {}),
        ...(options.pollMaxMs != null ? { pollMaxMs: options.pollMaxMs } : {}),
        ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
        signal: options.signal || null
      });
      if (!leaseRes?.acquired) { authRequiredSkipped = true; authBusyDegraded = Boolean(leaseRes?.auth_busy_degraded || leaseRes?.reason === 'lease_busy'); }
    } else await runZoneABurst(null);
  } else {
    if (engines.includes(RELATED_ENGINE_KEYS.SEO_PURE)) authRequiredSkipped = true;
    if (engines.includes(RELATED_ENGINE_KEYS.PERSONALIZED)) await runModulesRequest({ useAuth: false });
  }
  if (mergedPins.length === 0 && (authRequiredSkipped || mode === 'personalized')) {
    await runModulesRequest({ useAuth: false, fallbackLabel: mode === 'seo_pure' || authBusyDegraded });
  }

  const sourceMode = mode === 'both'
    ? (enginesUsed.length > 0 ? 'related_dual_merge_preview' : (authRequiredSkipped ? 'related_pin_feed_auth_required' : 'related_dual_merge_preview'))
    : (mode === 'seo_pure'
      ? (enginesUsed.includes('related_pin_feed') ? 'related_pin_feed_seo_preview' : (enginesUsed.includes('related_modules_guest_fallback') ? 'related_modules_guest_fallback' : (authRequiredSkipped ? 'related_pin_feed_auth_required' : 'related_pin_feed_seo_preview')))
      : (enginesUsed.includes('related_modules_auth') ? 'related_modules_auth_preview' : 'related_modules_guest_preview'));
  const isDegradedResult = authBusyDegraded || sourceMode === 'related_modules_guest_fallback' || sourceMode === 'related_pin_feed_auth_required';
  const sanitizedItems = mergedPins.map((item) => sanitizeWireMetadata(item, { parseJson: false, decodeText: false }));
  const matches = sanitizedItems.map((item) => toPreviewMatch(item, cleanPin, mode, sourceMode)).filter(Boolean);

  return {
    success: true, ok: true, pin_id: cleanPin, items: sanitizedItems, matches, sourceMode, source_mode: sourceMode,
    engineMode: mode, engine_mode: mode, enginesUsed, authRequiredSkipped, auth_busy_degraded: authBusyDegraded,
    degraded_fallback: isDegradedResult, seed_deep_launch_url: `/api/pins/${cleanPin}/related-pins/crawl`, related_pins_url: `/api/pins/${cleanPin}/related-pins`
  };
}
