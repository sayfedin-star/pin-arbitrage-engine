/**
 * src/modules/newborn/surface-pidgets-pretriage.mjs
 *
 * Layer L4b leaf for 50x Zero-Cookie Pidgets Pre-Triage (`<= 210 NL`).
 * Preserves 10M+ ceiling sentinels uncapped via `{ preserveCeiling: true, cap: 0 }`.
 */

import { Semaphore, chunkArray } from '../../utils.mjs';
import {
  safeString,
  sanitizeDestinationUrl,
  normalizeDomain
} from '../../core/pinterest/pins.mjs';
import {
  CircuitBreakerOpenError,
  globalPidgetsCircuitBreaker
} from '../../core/pinterest/index.mjs';
import {
  classifyPidgetsOpenBreaker,
  resolveOpenBreakerRetryAfterSec
} from '../../core/pinterest/pin-pidgets-cooldown.mjs';
import { parseOptionalPidgetsMetric } from '../../core/pinterest/pin-pidgets-parser.mjs';
import { buildPidgetsPinsInfoUrl } from '../../core/pinterest/urls.mjs';
import {
  extractRetryAfterHeader,
  isPinterestRateLimitedHeader,
  parseRetryAfterSeconds
} from '../../core/pinterest/client-transport.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import { extractUsernameFromProfileUrl } from './surface-normalizers-helpers.mjs';

function needsSerialRecoveryProbe(breaker) {
  if (!breaker || breaker.isOpen?.()) return false;
  const state = typeof breaker.getState === 'function' ? breaker.getState()?.state : breaker.state;
  return Boolean(state && state !== 'CLOSED');
}

/**
 * 50x Batch Pre-Triage via `widgets.pinterest.com/v3/pidgets/pins/info/` (STRICT ZERO-COOKIE,
 * parallelized with Semaphore(2)). Extracts `repin_count`, explicit `saves`, `pinner.{follower_count, pin_count}`,
 * `outlier_ratio`, and board context at zero extra requests.
 */
export async function pretriageCandidatesWithPidgets(
  pinIds,
  router,
  { concurrency = 2, onBatchProgress = null, signal = null } = {}
) {
  const uniqueIds = Array.from(new Set((pinIds || []).map((id) => String(id || '').trim()).filter(isValidPinId)));
  const enrichmentMap = new Map();
  enrichmentMap.rateLimited = false;
  enrichmentMap.breakerOpen = false;
  enrichmentMap.failedBatches = 0;
  enrichmentMap.lastStatus = null;
  enrichmentMap.retryAfter = null;
  if (uniqueIds.length === 0) return enrichmentMap;

  const activePidgetsBreaker = router?.pidgetsBreaker || globalPidgetsCircuitBreaker;
  const slices = chunkArray(uniqueIds, 50);
  const sem = new Semaphore(Math.max(1, Math.min(8, Number(concurrency) || 2)));
  let completedBatches = 0;
  let rateLimited = false;
  let breakerOpened = false;
  let failedBatches = 0;
  let lastStatus = null;
  let lastRetryAfter = null;

  const recordRetryAfterSec = (candidate) => {
    const sec = parseRetryAfterSeconds(candidate, null);
    if (sec !== null && (lastRetryAfter === null || sec > lastRetryAfter)) {
      lastRetryAfter = sec;
    }
  };
  const isBreakerOpenNow = () => Boolean(
    activePidgetsBreaker && (
      typeof activePidgetsBreaker.isOpen === 'function'
        ? activePidgetsBreaker.isOpen()
        : (activePidgetsBreaker.state === 'OPEN' && (activePidgetsBreaker.getRemainingCooldownMs?.() ?? 0) > 0)
    )
  );
  const resolveRateLimitRetryAfterSec = (rawRetryAfter) => (
    isBreakerOpenNow()
      ? (resolveOpenBreakerRetryAfterSec(activePidgetsBreaker) ?? parseRetryAfterSeconds(rawRetryAfter, null))
      : (parseRetryAfterSeconds(rawRetryAfter, null) ?? resolveOpenBreakerRetryAfterSec(activePidgetsBreaker))
  );
  const recordOpenBreakerState = (err = null) => {
    const cb = classifyPidgetsOpenBreaker(activePidgetsBreaker, err);
    breakerOpened = true;
    if (cb.isRateLimited) {
      rateLimited = true;
      recordRetryAfterSec(cb.retryAfter);
    }
    return cb;
  };

  const processSlice = async (slice) => {
      if (signal?.aborted || breakerOpened) return;
      if (isBreakerOpenNow()) {
        const cb = recordOpenBreakerState();
        failedBatches++;
        lastStatus = cb.status;
        return;
      }

      const requestedSliceSet = new Set(slice);
      const url = buildPidgetsPinsInfoUrl(slice);
      let res;
      try {
        res = await router.requestJson(url, { endpointKey: 'pidgets', referer: 'https://www.pinterest.com/', signal });
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') {
          const cb = recordOpenBreakerState(err);
          failedBatches++;
          lastStatus = cb.status;
          return;
        }
        throw err;
      }

      completedBatches++;
      const isRlHdr = isPinterestRateLimitedHeader(res);
      if (!res?.ok || !res?.data || isRlHdr) {
        failedBatches++;
        const rawStatus = Number(res?.status || 0);
        const isRateLimitedRes = rawStatus === 429 || res?.rateLimited === true || isRlHdr;
        const status = isRateLimitedRes ? 429 : rawStatus;
        const rawRetryAfter = res?.retryAfter ?? extractRetryAfterHeader(res);
        if (status > 0) lastStatus = status;
        if (status === 429 || status === 403 || status >= 500) {
          if (!res?.breakerRecorded) activePidgetsBreaker?.recordFailure?.(status, null, rawRetryAfter);
          if (status === 429) rateLimited = true;
          if (isBreakerOpenNow()) {
            const cb = recordOpenBreakerState();
            if (!status) lastStatus = cb.status;
          }
        }
        if (rateLimited) recordRetryAfterSec(resolveRateLimitRetryAfterSec(rawRetryAfter));
        if (typeof onBatchProgress === 'function' && (completedBatches % 5 === 0 || completedBatches === slices.length)) {
          await onBatchProgress({ completedBatches, totalBatches: slices.length, enrichedCount: enrichmentMap.size });
        }
        return;
      }

      const rawList = Array.isArray(res.data?.data) ? res.data.data : (res.data?.data?.pins || []);

      for (const p of rawList) {
        const pid = String(p?.id || '').trim();
        if (!isValidPinId(pid) || !requestedSliceSet.has(pid)) continue;

        const pinnerUsername = extractUsernameFromProfileUrl(p.pinner?.profile_url || '', p.pinner?.username || '');
        const nativeCreatorUsername = extractUsernameFromProfileUrl(p.native_creator?.profile_url || '', p.native_creator?.username || '');
        const rawSaves = p.aggregated_pin_data?.aggregated_stats?.saves ?? p.aggregated_stats?.saves ?? p.save_count ?? null;
        const saveCount = parseOptionalPidgetsMetric(rawSaves);
        const rawRepins = p.repin_count ?? p.repins ?? null;
        const repinCount = parseOptionalPidgetsMetric(rawRepins);

        const pinnerFollowers = parseOptionalPidgetsMetric(p.pinner?.follower_count);
        const pinnerPinCount = parseOptionalPidgetsMetric(p.pinner?.pin_count);
        const effectiveCreator = nativeCreatorUsername || pinnerUsername || null;
        const sameCreator = !nativeCreatorUsername || nativeCreatorUsername.toLowerCase() === (pinnerUsername || '').toLowerCase();
        const effectiveFollowers = sameCreator ? pinnerFollowers : null;
        const outlierSavesBase = saveCount !== null ? saveCount : repinCount;
        const outlierRatio = (pinnerFollowers !== null && outlierSavesBase !== null)
          ? Math.round((outlierSavesBase / Math.max(50, pinnerFollowers)) * 100) / 100
          : null;

        const rawLink = safeString(p.link || p.rich_metadata?.url || '');
        const destUrl = sanitizeDestinationUrl(rawLink) || null;
        const dom = normalizeDomain(p.domain || '', destUrl);
        const isLinkless = Boolean(
          !destUrl || !dom || ['uploaded by user', 'uploaded by pinner', 'pinterest.com', 'www.pinterest.com', 'pin.it'].includes(dom.toLowerCase())
        );
        const standardImg = p.images?.['736x']?.url || p.images?.['564x']?.url || p.images?.['236x']?.url || '';
        const originPinRaw = String(p.origin_pin?.id ?? p.originPin?.id ?? '').trim();
        const originPinId = isValidPinId(originPinRaw) ? originPinRaw : null;
        const domainOfficialUser = extractDomainOfficialUser(p);

        enrichmentMap.set(pid, {
          pin_id: pid,
          origin_pin_id: originPinId,
          title: decodeHtmlEntities(safeString(p.title || p.rich_metadata?.title || '')),
          description: decodeHtmlEntities(safeString(p.description || '')),
          alt_text: decodeHtmlEntities(safeString(p.auto_alt_text || p.alt_text || '')) || null,
          image_url: standardImg,
          dominant_color: p.dominant_color || '#888888',
          destination_url: destUrl,
          clean_domain: isLinkless ? null : dom,
          is_linkless: isLinkless,
          domain_official_user: domainOfficialUser,
          pinner_username: pinnerUsername || null,
          pinner_full_name: decodeHtmlEntities(safeString(p.pinner?.full_name || '')) || null,
          pinner_followers: pinnerFollowers,
          pinner_pin_count: pinnerPinCount,
          creator_pin_count: pinnerPinCount,
          origin_creator_username: nativeCreatorUsername || null,
          origin_creator_full_name: decodeHtmlEntities(safeString(p.native_creator?.full_name || p.origin_pinner?.full_name || '')) || null,
          effective_creator_username: effectiveCreator,
          effective_creator_followers: effectiveFollowers,
          outlier_ratio: outlierRatio,
          is_repin: Boolean((originPinId && originPinId !== pid) || (nativeCreatorUsername && pinnerUsername && nativeCreatorUsername !== pinnerUsername)),
          board_id: safeString(p.board?.id || '') || null,
          board_name: decodeHtmlEntities(safeString(p.board?.name || '')) || null,
          board_url: formatPinterestBoardUrl(p.board?.url || '') || null,
          pin_board_name: decodeHtmlEntities(safeString(p.board?.name || '')) || null,
          pin_board_url: formatPinterestBoardUrl(p.board?.url || '') || null,
          board_pin_count: parseOptionalPidgetsMetric(p.board?.pin_count),
          board_follower_count: parseOptionalPidgetsMetric(p.board?.follower_count),
          save_count: saveCount,
          has_explicit_saves: saveCount !== null,
          repin_count: repinCount,
          has_explicit_repins: repinCount !== null,
          has_pidgets_repins: repinCount !== null,
          is_video: Boolean(p.is_video || p.videos),
          is_hydrated: false
        });
      }

      if (typeof onBatchProgress === 'function' && (completedBatches % 5 === 0 || completedBatches === slices.length)) {
        await onBatchProgress({ completedBatches, totalBatches: slices.length, enrichedCount: enrichmentMap.size });
      }
  };

  if (slices.length > 1 && needsSerialRecoveryProbe(activePidgetsBreaker)) {
    await processSlice(slices[0]);
    await Promise.all(slices.slice(1).map((slice) => sem.run(() => processSlice(slice))));
  } else {
    await Promise.all(slices.map((slice) => sem.run(() => processSlice(slice))));
  }

  enrichmentMap.rateLimited = rateLimited;
  enrichmentMap.breakerOpen = breakerOpened;
  enrichmentMap.failedBatches = failedBatches;
  enrichmentMap.lastStatus = lastStatus;
  enrichmentMap.retryAfter = lastRetryAfter;
  return enrichmentMap;
}
