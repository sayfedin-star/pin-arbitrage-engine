/**
 * Vendored Local UI Asset Registry (`src/ui/vendor-assets.mjs`)
 *
 * Loads version-pinned static UI dependencies (`tailwind.css`, `lucide.min.js`,
 * `alpine.min.js`) from `public/vendor/` into pre-warmed in-memory Buffers with
 * weak SHA-256 ETags, 12-char cache-busting versions, and Brotli/Gzip precompression.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { precompressStaticBuffer } from '../http/compression.mjs';

const VENDOR_MANIFEST = [
  { fileName: 'tailwind.css', contentType: 'text/css; charset=utf-8' },
  { fileName: 'lucide.min.js', contentType: 'application/javascript; charset=utf-8' },
  { fileName: 'alpine.min.js', contentType: 'application/javascript; charset=utf-8' }
];

const VENDOR_ASSETS_MAP = new Map();

function loadVendorAsset({ fileName, contentType }) {
  const filePath = fileURLToPath(new URL(`../../public/vendor/${fileName}`, import.meta.url));
  const rawBuf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const etag = `W/"${hash}"`;
  const version = hash.slice(0, 12);
  precompressStaticBuffer(rawBuf);
  return {
    fileName,
    contentType,
    buf: rawBuf,
    byteLength: rawBuf.length,
    hash,
    etag,
    version,
    url: `/vendor/${fileName}?v=${version}`
  };
}

function ensureVendorAssetsLoaded() {
  if (VENDOR_ASSETS_MAP.size > 0) return;
  for (const spec of VENDOR_MANIFEST) {
    VENDOR_ASSETS_MAP.set(spec.fileName, loadVendorAsset(spec));
  }
}

export function getVendorAsset(fileName) {
  ensureVendorAssetsLoaded();
  const clean = String(fileName || '').trim().toLowerCase();
  return VENDOR_ASSETS_MAP.get(clean) || null;
}

export function getVendorAssetUrl(fileName) {
  const asset = getVendorAsset(fileName);
  if (!asset) {
    throw new Error(`[vendor-assets] Unknown vendored UI asset: "${fileName}"`);
  }
  return asset.url;
}
