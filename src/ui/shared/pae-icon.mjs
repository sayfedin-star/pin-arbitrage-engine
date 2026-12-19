/**
 * src/ui/shared/pae-icon.mjs
 *
 * SSR SVG sprite icon helpers backed by `/vendor/pae-icons.svg` (SP-1).
 * Replaces runtime icon DOM mutation scans with zero-JS SVG symbol references.
 */

import { getVendorAssetUrl } from '../shell-asset.mjs';

function normalizeIconName(name) {
  const cleaned = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  return cleaned || 'circle';
}

function escapeAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Renders a static `<svg><use href="...#icon-<name>"></use></svg>` icon referencing
 * the immutable content-hashed `/vendor/pae-icons.svg` sprite.
 */
export function renderIcon(name, className = 'w-4 h-4', extraAttrs = '') {
  const safeName = normalizeIconName(name);
  const cls = escapeAttr(`pae-ic ${String(className || 'w-4 h-4').trim()}`);
  const extra = String(extraAttrs || '').trim();
  const spriteUrl = getVendorAssetUrl('pae-icons.svg');
  return `<svg class="${cls}" aria-hidden="true"${extra ? ` ${extra}` : ''}><use href="${spriteUrl}#icon-${safeName}"/></svg>`;
}

/**
 * Renders an Alpine-bound `<svg><use :href="window.paeIconHref(...)"/></svg>` icon
 * for reactive client-side icon selection without DOM MutationObserver hydration.
 */
export function renderDynamicIcon(nameExpr, className = 'w-4 h-4', extraAttrs = '') {
  const expr = String(nameExpr || "'circle'").trim();
  const cls = escapeAttr(`pae-ic ${String(className || 'w-4 h-4').trim()}`);
  const extra = String(extraAttrs || '').trim();
  return `<svg class="${cls}" aria-hidden="true"${extra ? ` ${extra}` : ''}><use :href="window.paeIconHref(${escapeAttr(expr)})"/></svg>`;
}
