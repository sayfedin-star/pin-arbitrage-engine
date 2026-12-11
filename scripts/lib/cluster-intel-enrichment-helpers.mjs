/**
 * scripts/lib/cluster-intel-enrichment-helpers.mjs
 *
 * Extracted title evaluation, PinResource fallback fetcher, and candidate record builder
 * for `scripts/lib/cluster-intel-enrichment.mjs` (`< 200 LOC`, 0 SCCs).
 */

import { fetchPinFromPinResource } from '../../src/core/pinterest/index.mjs';
import { normalizeCleanDomain } from '../../src/domain/pin-intelligence.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../src/domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl } from '../../src/domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { buildStage1DeepDnaMetaPatch } from '../../src/modules/workspaces/settings-helpers.mjs';
import { normalizePinResourceDetails } from './reconcile-v6-hydration.mjs';

function resolveEnrichedTitle(candidate, enriched) {
  const existingEval = extractAuthenticPinTitle(
    { pin_id: candidate?.candidate_pin_id, title: candidate?.title || '' },
    { allowSlugFallback: false, allowTagFallback: false, decodeEntities: true }
  );
  const rawOcr = typeof candidate?.ocr_text === 'string' ? candidate.ocr_text.trim() : '';
  const cleanOcr = rawOcr && !isAiVisionCaptionTitle(rawOcr) ? rawOcr : '';
  const incomingEval = extractAuthenticPinTitle(
    {
      ...(enriched && typeof enriched === 'object' ? enriched : {}),
      pin_id: candidate?.candidate_pin_id,
      ocr_text: cleanOcr,
      destination_url: enriched?.destination_url || enriched?.link || candidate?.destination_url || ''
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );
  if (incomingEval.title && incomingEval.title_tier > existingEval.title_tier) {
    return incomingEval.title;
  }
  return null;
}

export function isConfirmedDeletedPinResponse(res, err = null) {
  const resStatus = Number(res?.status ?? res?.http_status ?? res?.statusCode ?? 0);
  const errStatus = Number(err?.status ?? err?.http_status ?? err?.statusCode ?? 0);
  const isRateLimited = Boolean(
    res?.rate_limited === true ||
    err?.rate_limited === true ||
    resStatus === 429 ||
    errStatus === 429 ||
    err?.code === 'CIRCUIT_BREAKER_OPEN'
  );
  const isTransient = Boolean(
    res?.is_transient_error === true ||
    err?.is_transient_error === true ||
    (resStatus >= 500 && resStatus <= 599) ||
    (errStatus >= 500 && errStatus <= 599)
  );
  if (isRateLimited || isTransient) return false;
  return Boolean(
    res?.notFound === true ||
    resStatus === 404 ||
    resStatus === 410 ||
    res?.confirmed_deleted === true ||
    res?.is_deleted === true ||
    res?.deleted_status === 'archived_404' ||
    res?.status === 'archived_404' ||
    res?.metadata?.is_deleted === true ||
    res?.metadata?.deleted_status === 'archived_404' ||
    res?.metadata?.status === 'archived_404' ||
    err?.notFound === true ||
    err?.confirmed_deleted === true ||
    errStatus === 404 ||
    errStatus === 410
  );
}

export async function fetchPinDetails(pinId, _baseHeaders, options = {}) {
  const fetchPinResourceFn = typeof options.fetchPinFromPinResource === 'function'
    ? options.fetchPinFromPinResource
    : fetchPinFromPinResource;
  try {
    const rawRes = await fetchPinResourceFn(pinId, {
      returnEnvelope: true,
      ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (isConfirmedDeletedPinResponse(rawRes)) {
      const deadStatus = Number(rawRes?.status ?? rawRes?.http_status ?? rawRes?.statusCode) === 410 ? 410 : 404;
      return {
        pin_id: String(pinId),
        notFound: true,
        status: deadStatus,
        confirmed_deleted: true,
        is_deleted: true,
        deleted_status: 'archived_404',
        pin_resource_checked: true
      };
    }
    const formatted = (rawRes && typeof rawRes === 'object' && 'ok' in rawRes)
      ? (rawRes.ok === true ? (rawRes.pin || rawRes.data || null) : null)
      : rawRes;
    if (formatted) {
      const normalized = normalizePinResourceDetails(formatted);
      if (normalized) {
        return { ...normalized, pin_resource_checked: true };
      }
    }
  } catch (err) {
    if (isConfirmedDeletedPinResponse(null, err)) {
      const deadStatus = Number(err?.status ?? err?.http_status ?? err?.statusCode) === 410 ? 410 : 404;
      return {
        pin_id: String(pinId),
        notFound: true,
        status: deadStatus,
        confirmed_deleted: true,
        is_deleted: true,
        deleted_status: 'archived_404',
        pin_resource_checked: true
      };
    }
    console.warn(`[!] fetchPinDetails(${pinId}) warning: ${redactSecrets(err?.message || String(err))}`);
  }
  return null;
}

export function lacksAuthenticHumanTitle(candidate, pidgetsPin = null) {
  const titleEval = extractAuthenticPinTitle(
    { pin_id: candidate?.candidate_pin_id, title: pidgetsPin?.title || candidate?.title || '' },
    { allowSlugFallback: false, allowTagFallback: false, decodeEntities: true }
  );
  return !titleEval.title || titleEval.title_tier < 3;
}

export function buildEnrichedCandidateRecords({
  seedPinId,
  candidate,
  repinsVal,
  savesVal,
  sourceObj = null,
  pinResourceChecked = false
}) {
  const hasRepinsVal = repinsVal !== null && repinsVal !== undefined && Number.isFinite(Number(repinsVal));
  const repins = hasRepinsVal
    ? Math.max(0, Math.round(Number(repinsVal)))
    : (candidate.repins !== null && candidate.repins !== undefined && Number.isFinite(Number(candidate.repins))
      ? Math.max(0, Math.round(Number(candidate.repins)))
      : null);
  const currentSaves = (savesVal !== null && savesVal !== undefined && Number.isFinite(Number(savesVal)) && Number(savesVal) >= 0)
    ? Number(savesVal)
    : (candidate.saves !== null && candidate.saves !== undefined && Number.isFinite(Number(candidate.saves)) ? Number(candidate.saves) : null);
  const saveRate = (currentSaves !== null && currentSaves > 0 && repins !== null)
    ? Number(((repins / currentSaves) * 100).toFixed(2))
    : 0.00;
  const rawCreatedAt = candidate.pin_created_at || sourceObj?.pin_created_at || sourceObj?.created_at_pinterest || sourceObj?.created_at || null;
  let resolvedCreatedAt = null;
  let createdMs = NaN;
  if (rawCreatedAt) {
    const parsedMs = rawCreatedAt instanceof Date ? rawCreatedAt.getTime() : Date.parse(String(rawCreatedAt));
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      createdMs = parsedMs;
      resolvedCreatedAt = new Date(parsedMs).toISOString();
    }
  }
  const hasVerifiedAge = !('pin_created_at' in candidate) || Boolean(resolvedCreatedAt);
  let explicitAgeDays = (hasVerifiedAge && candidate.age_days !== null && candidate.age_days !== undefined && Number.isFinite(Number(candidate.age_days)) && Number(candidate.age_days) > 0)
    ? Number(Number(candidate.age_days).toFixed(2))
    : null;
  if (explicitAgeDays === null && Number.isFinite(createdMs)) {
    explicitAgeDays = Math.max(0.05, Number(((Date.now() - createdMs) / 86_400_000).toFixed(2)));
  }
  const velocityAgeDays = explicitAgeDays !== null ? Math.max(1, explicitAgeDays) : null;
  const updatedVelocity = (currentSaves !== null && currentSaves > 0 && velocityAgeDays !== null)
    ? Math.min(1000.0, Number((currentSaves / velocityAgeDays).toFixed(2)) || Number(candidate.daily_velocity || 0))
    : Number(candidate.daily_velocity || 0);
  const healedTitle = resolveEnrichedTitle(candidate, sourceObj);
  const destinationUrl = sanitizeDestinationUrl(sourceObj?.destination_url || sourceObj?.link || candidate.destination_url || '') || '';
  const cleanDomain = normalizeCleanDomain(sourceObj?.clean_domain || sourceObj?.domain || candidate.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destinationUrl
  }) || '';
  const isLinkless = Boolean(
    !cleanDomain && (
      !destinationUrl ||
      /^https?:\/\/(?:[a-z0-9-]+\.)*(?:pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)(?:\/|$)/i.test(destinationUrl)
    )
  );
  const isStage1Verified = Boolean(pinResourceChecked || sourceObj?.pin_resource_checked === true);
  const anns = Array.isArray(sourceObj?.visual_annotations)
    ? sourceObj.visual_annotations
    : (Array.isArray(sourceObj?.annotations) ? sourceObj.annotations : []);

  const enrichedRow = {
    seed_pin_id: String(seedPinId),
    candidate_pin_id: String(candidate.candidate_pin_id),
    repins,
    saves: currentSaves,
    save_rate: saveRate,
    daily_velocity: updatedVelocity,
    pin_created_at: resolvedCreatedAt,
    age_days: explicitAgeDays,
    destination_url: destinationUrl,
    domain: cleanDomain,
    clean_domain: cleanDomain || null,
    is_linkless: isLinkless,
    title: healedTitle,
    pin_resource_checked: isStage1Verified
  };

  const catalogRow = {
    ...(sourceObj && typeof sourceObj === 'object' ? sourceObj : {}),
    pin_id: String(candidate.candidate_pin_id),
    title: healedTitle || (candidate.title && !isAiVisionCaptionTitle(candidate.title) ? candidate.title : null),
    destination_url: destinationUrl || null,
    domain: cleanDomain || null,
    clean_domain: cleanDomain || null,
    is_linkless: isLinkless,
    save_count: currentSaves,
    repin_count: repins,
    created_at_pinterest: resolvedCreatedAt || null,
    image_url: sourceObj?.image_url || candidate.image_url || null,
    dominant_color: sourceObj?.dominant_color || candidate.dominant_color || '#888888',
    creator_username: sourceObj?.creator_username || candidate.creator_username || null,
    is_product: Boolean(sourceObj?.is_product ?? candidate.is_product),
    is_video: Boolean(sourceObj?.is_video ?? candidate.is_video),
    is_hydrated: Boolean(isStage1Verified)
  };

  let stage1Patch = null;
  if (isStage1Verified) {
    const umpMeta = candidate.ump_metadata && typeof candidate.ump_metadata === 'object' ? candidate.ump_metadata : {};
    const patch = buildStage1DeepDnaMetaPatch({
      pinResourceChecked: true,
      hadAnnotations: anns.length > 0,
      prevDeepDnaCheckedAt: umpMeta.deep_dna_checked_at ?? null,
      prevEmptyAnnotationRetriedAt: umpMeta.empty_annotation_retried_at ?? null
    });
    if (Object.keys(patch).length > 0) {
      stage1Patch = { pin_id: String(candidate.candidate_pin_id), meta_patch: patch };
    }
  }

  return { enrichedRow, catalogRow, stage1Patch };
}
