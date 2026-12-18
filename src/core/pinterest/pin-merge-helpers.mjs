/**
 * src/core/pinterest/pin-merge-helpers.mjs
 *
 * Pure pin flag attachment and Stage-1 PinResource + SSR HTML fallback merge helpers.
 */

import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';

export function attachPinExplicitFlagsAndStructure(formattedPin, rawPin = null) {
  if (!formattedPin || typeof formattedPin !== 'object') return formattedPin;
  formattedPin._has_explicit_saves = Boolean(formattedPin.has_explicit_saves);
  formattedPin._has_explicit_repins = Boolean(formattedPin.has_explicit_repins);

  if (formattedPin.pinner_username === undefined) {
    formattedPin.pinner_username = formattedPin.pinner?.username || formattedPin.creator_username || null;
  }
  if (formattedPin.origin_creator_username === undefined) {
    formattedPin.origin_creator_username = formattedPin.origin_pinner?.username || null;
  }
  if (formattedPin.is_linkless === undefined) {
    formattedPin.is_linkless = Boolean(formattedPin.is_go_linkless || !formattedPin.link);
  }
  if (rawPin && typeof rawPin === 'object') {
    const rawRootId = rawPin.root_pin_id || rawPin.origin_pin?.id || rawPin.originPin?.id || null;
    const selfPinId = formattedPin.pin_id || rawPin.pin_id || rawPin.id || null;
    const resolvedExistingRoot = resolveNonSelfRootPinId(formattedPin.root_pin_id, selfPinId);
    formattedPin.root_pin_id = resolvedExistingRoot || (rawRootId ? resolveNonSelfRootPinId(rawRootId, selfPinId) : null);
    if (!formattedPin.upload_provenance && rawPin.upload_provenance) {
      formattedPin.upload_provenance = String(rawPin.upload_provenance);
    }
    if (formattedPin.has_ai_disclosure === undefined) {
      formattedPin.has_ai_disclosure = Boolean(
        rawPin.has_ai_disclosure ||
        rawPin.hasAiDisclosure ||
        rawPin.is_ai_generated ||
        rawPin.ai_generated ||
        rawPin.pin_join?.ai_generated ||
        rawPin.pinJoin?.aiGenerated
      );
    }
  } else if (formattedPin.has_ai_disclosure === undefined) {
    formattedPin.has_ai_disclosure = false;
  }

  return formattedPin;
}

export function mergeStage1StructuralWithSsrMetrics(stage1Pin, ssrPin) {
  if (!stage1Pin) return ssrPin;
  if (!ssrPin) return stage1Pin;

  const pickSaves = () => {
    const s1 = stage1Pin.saves ?? stage1Pin.save_count;
    const s2 = ssrPin.saves ?? ssrPin.save_count;
    if (s1 !== null && s1 !== undefined && s2 !== null && s2 !== undefined) {
      return Math.max(Number(s1), Number(s2));
    }
    if (s2 !== null && s2 !== undefined) return Number(s2);
    if (s1 !== null && s1 !== undefined) return Number(s1);
    return null;
  };

  const pickRepins = () => {
    const r1 = stage1Pin.repins ?? stage1Pin.repin_count;
    const r2 = ssrPin.repins ?? ssrPin.repin_count;
    if (r1 !== null && r1 !== undefined && r2 !== null && r2 !== undefined) {
      return Math.max(Number(r1), Number(r2));
    }
    if (r2 !== null && r2 !== undefined) return Number(r2);
    if (r1 !== null && r1 !== undefined) return Number(r1);
    return null;
  };

  const mergedSaves = pickSaves();
  const mergedRepins = pickRepins();
  const hasExplicitSaves = Boolean(
    stage1Pin.has_explicit_saves ||
    stage1Pin._has_explicit_saves ||
    ssrPin.has_explicit_saves ||
    ssrPin._has_explicit_saves ||
    mergedSaves !== null
  );
  const hasExplicitRepins = Boolean(
    stage1Pin.has_explicit_repins ||
    stage1Pin._has_explicit_repins ||
    ssrPin.has_explicit_repins ||
    ssrPin._has_explicit_repins ||
    mergedRepins !== null
  );

  const stage1HasLinkedAnns = Boolean(
    stage1Pin.has_linked_annotations ||
    (Array.isArray(stage1Pin.annotations_with_links) && stage1Pin.annotations_with_links.length > 0)
  );
  const useStage1Annotations = Boolean(
    Array.isArray(stage1Pin.annotations) &&
    stage1Pin.annotations.length > 0 &&
    (stage1HasLinkedAnns || !Array.isArray(ssrPin.annotations) || ssrPin.annotations.length === 0)
  );
  const annotations = useStage1Annotations ? stage1Pin.annotations : (ssrPin.annotations || stage1Pin.annotations || []);
  const annotationsWithLinks = useStage1Annotations
    ? (stage1Pin.annotations_with_links || [])
    : (ssrPin.annotations_with_links?.length ? ssrPin.annotations_with_links : (stage1Pin.annotations_with_links || []));

  const genericMethods = new Set(['unhydrated_stub', 'pinterest_platform', '']);
  const stage1Method = String(stage1Pin.creation_method || stage1Pin.method || '');
  const ssrMethod = String(ssrPin.creation_method || ssrPin.method || '');
  const creationMethod = !genericMethods.has(stage1Method)
    ? stage1Method
    : (!genericMethods.has(ssrMethod) ? ssrMethod : (stage1Method || ssrMethod || 'pinterest_platform'));

  const isLinkless = Boolean(
    stage1Pin.is_linkless ?? stage1Pin.is_go_linkless ?? ssrPin.is_linkless ?? ssrPin.is_go_linkless ?? false
  );
  const mergedIsRepin = Boolean(stage1Pin.is_repin || ssrPin.is_repin);
  const mergedHasExplicitRepinFlag = Boolean(
    stage1Pin.has_explicit_repin_flag ||
    ssrPin.has_explicit_repin_flag ||
    mergedIsRepin
  );
  const selfPinId = stage1Pin.pin_id || ssrPin.pin_id || stage1Pin.id || ssrPin.id || null;
  const mergedRootPinId = resolveNonSelfRootPinId(stage1Pin.root_pin_id, selfPinId)
    || resolveNonSelfRootPinId(ssrPin.root_pin_id, selfPinId)
    || null;
  const mergedRootAgeVerified = mergedIsRepin
    ? Boolean((stage1Pin.root_age_verified === true || ssrPin.root_age_verified === true) && mergedRootPinId)
    : Boolean(stage1Pin.root_age_verified === true || ssrPin.root_age_verified === true);

  return {
    ...stage1Pin,
    ...ssrPin,
    annotations,
    annotations_with_links: annotationsWithLinks,
    has_linked_annotations: Boolean(stage1HasLinkedAnns || ssrPin.has_linked_annotations || annotationsWithLinks.length > 0),
    tags: annotations.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean),
    canonical_pin_id: resolveNonSelfRootPinId(stage1Pin.canonical_pin_id, selfPinId)
      || resolveNonSelfRootPinId(ssrPin.canonical_pin_id, selfPinId)
      || null,
    root_pin_id: mergedRootPinId,
    root_age_verified: mergedRootAgeVerified,
    upload_provenance: stage1Pin.upload_provenance || ssrPin.upload_provenance || undefined,
    creation_method: creationMethod,
    method: creationMethod,
    seo_noindex_reason: stage1Pin.seo_noindex_reason ?? ssrPin.seo_noindex_reason ?? null,
    pinner_username: stage1Pin.pinner_username || stage1Pin.pinner?.username || ssrPin.pinner_username || ssrPin.pinner?.username || null,
    origin_creator_username: stage1Pin.origin_creator_username || stage1Pin.origin_pinner?.username || ssrPin.origin_creator_username || ssrPin.origin_pinner?.username || null,
    board_url: stage1Pin.board_url || ssrPin.board_url || null,
    board_order_modified_at: stage1Pin.board_order_modified_at || ssrPin.board_order_modified_at || null,
    is_repin: mergedIsRepin,
    has_explicit_repin_flag: mergedHasExplicitRepinFlag,
    is_linkless: isLinkless,
    is_go_linkless: Boolean(stage1Pin.is_go_linkless || ssrPin.is_go_linkless || isLinkless),
    is_carousel: Boolean(stage1Pin.is_carousel || ssrPin.is_carousel),
    has_ai_disclosure: Boolean(stage1Pin.has_ai_disclosure || ssrPin.has_ai_disclosure),
    created_at: stage1Pin.created_at || ssrPin.created_at || null,
    created_at_pinterest: stage1Pin.created_at_pinterest || ssrPin.created_at_pinterest || null,
    saves: mergedSaves,
    save_count: mergedSaves,
    has_explicit_saves: hasExplicitSaves,
    _has_explicit_saves: hasExplicitSaves,
    repins: mergedRepins,
    repin_count: mergedRepins,
    has_explicit_repins: hasExplicitRepins,
    _has_explicit_repins: hasExplicitRepins,
    comments: Math.max(Number(ssrPin.comments || 0), Number(stage1Pin.comments || 0)),
    comment_count: Math.max(Number(ssrPin.comment_count || ssrPin.comments || 0), Number(stage1Pin.comment_count || stage1Pin.comments || 0)),
    share_count: Math.max(Number(ssrPin.share_count || 0), Number(stage1Pin.share_count || 0)),
    reaction_count: Math.max(Number(ssrPin.reaction_count || 0), Number(stage1Pin.reaction_count || 0))
  };
}
