/**
 * src/core/pinterest/pin-ssr-tree.mjs
 *
 * Layer-2 Pure SSR __PWS_INITIAL_PROPS__ / __PWS_DATA__ / Relay Payload Extractors
 * and Pin Tree Collector (`< 100 LOC`, zero SQL / zero src/modules imports).
 */

import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { extractRelayCompletedPayloads } from './pin-html-extractor.mjs';
import { extractScriptBlocks, getTagAttributeValue } from './html-scan-helpers.mjs';

export function extractPwsInitialProps(rawHtml) {
  if (!rawHtml || typeof rawHtml !== 'string') return null;
  const html = rawHtml.length > 4_000_000 ? rawHtml.slice(0, 4_000_000) : rawHtml;
  const scriptBlocks = extractScriptBlocks(html);

  for (const block of scriptBlocks) {
    if ((getTagAttributeValue(block.openTag, 'id') || '').toLowerCase() === '__pws_initial_props__' && block.body) {
      try { return JSON.parse(block.body); } catch (_) {}
    }
  }

  for (const block of scriptBlocks) {
    if ((getTagAttributeValue(block.openTag, 'id') || '').toLowerCase() === '__pws_data__' && block.body) {
      try { return JSON.parse(block.body); } catch (_) {}
    }
  }

  const relayPayloads = extractRelayCompletedPayloads(html);
  if (relayPayloads.length > 0) {
    return { relayPayloads };
  }
  return null;
}

export function collectPinsFromSsrTree(rootNode, maxPins = 200) {
  const collected = new Map();
  if (!rootNode || typeof rootNode !== 'object') return [];

  const visit = (node, depth) => {
    if (depth > 18 || !node || typeof node !== 'object' || collected.size >= maxPins) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
        if (collected.size >= maxPins) break;
      }
      return;
    }

    const rawId = node.id ?? node.entityId ?? node.pin_id ?? null;
    const idStr = rawId !== null && rawId !== undefined ? String(rawId).trim() : '';
    const hasValidPinStructure = Boolean(
      (node.images && typeof node.images === 'object') ||
      node.imageSpec_736x ||
      node.image_large_url ||
      node.repin_count !== undefined ||
      node.aggregated_pin_data ||
      node.pinner ||
      node.pin_join ||
      node.created_at
    );
    const looksLikePin = Boolean(
      /^\d{10,25}$/.test(idStr) &&
      node.type === 'pin' &&
      !isCommercialOrAdPin(node) &&
      hasValidPinStructure
    );

    if (looksLikePin && !collected.has(idStr)) {
      collected.set(idStr, { ...node, id: idStr });
    }

    for (const key of Object.keys(node)) {
      if (key === 'story_pin_data' || key === 'carousel_data') continue;
      visit(node[key], depth + 1);
      if (collected.size >= maxPins) break;
    }
  };

  visit(rootNode, 0);
  return Array.from(collected.values());
}
