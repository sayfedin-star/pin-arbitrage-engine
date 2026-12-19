/**
 * src/ui/newborn/catalogs-client.mjs
 *
 * Immutable content-hashed 11th client JS asset (`/assets/js/catalogs.js`) serving
 * static Discovery Studio catalogs (`l1_interests_catalog`, `supported_countries`,
 * `surfaces_catalog`, `supported_trend_types`, `upload_provenance`) out-of-band so
 * inline `window.__PAE_SSR_BOOTSTRAP__` stays strictly lean on `/discover*` (SP-2).
 */

import {
  SURFACES_CATALOG,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES
} from '../../modules/newborn/settings-catalogs.mjs';

export function getDiscoverCatalogsClientJs() {
  const payload = {
    l1_interests_catalog: OFFICIAL_L1_INTERESTS,
    supported_countries: SUPPORTED_TREND_COUNTRIES,
    supported_trend_types: SUPPORTED_TREND_TYPES,
    surfaces_catalog: SURFACES_CATALOG,
    upload_provenance: VALID_UPLOAD_PROVENANCE
  };
  const safeJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return `(function initPaeDiscoverCatalogs(globalScope) {
  'use strict';
  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;
  var catalogs = Object.freeze(${safeJson});
  win.PAE_DISCOVER_CATALOGS = catalogs;
  win.PAE = Object.assign({}, win.PAE || {}, { catalogs: catalogs });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));`;
}
