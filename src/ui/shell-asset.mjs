/**
 * Shared Static Shell & Vendored UI Asset Registry (`src/ui/shell-asset.mjs`)
 *
 * Concatenates the decomposed `/pae-shell.js` browser modules in strict dependency order
 * and loads version-pinned vendored static UI dependencies (`tailwind.css`, `pae-icons.svg`,
 * `alpine.min.js`) from `public/vendor/` with weak SHA-256 ETags and Brotli/Gzip precompression.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { precompressStaticBuffer } from '../http/compression.mjs';

export const SHELL_MODULE_FILENAMES = Object.freeze([
  'shell/pae-sanitize.js',
  'shell/pae-formatters.js',
  'shell/pae-serp-badges.js',
  'shell/pae-dates.js',
  'pae-shell.js',
  'shell/pae-dialog.js',
  'shell/pae-feedback.js',
  'shell/pae-request.js',
  'shell/pae-table-mixin.js',
  'shell/pae-dom-runtime.js',
  'shell/pae-nav.js',
  'shell/pae-header-bus.js',
  'shell/pae-drawer-attribution.js',
  'shell/pae-watchlist-and-ads.js',
  'shell/pae-studio-base.js'
]);

const COMBINED_SHELL_TEXT = `${SHELL_MODULE_FILENAMES
  .map((relPath) => {
    const absPath = fileURLToPath(new URL(`../../public/${relPath}`, import.meta.url));
    return fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  })
  .join('\n\n')}\n`;

export const PAE_SHELL_TEXT = COMBINED_SHELL_TEXT;
export const PAE_SHELL_BUF = Buffer.from(PAE_SHELL_TEXT, 'utf8');
const PAE_SHELL_HASH = crypto.createHash('sha256').update(PAE_SHELL_BUF).digest('hex');
export const PAE_SHELL_ETAG = `W/"${PAE_SHELL_HASH}"`;
export const PAE_SHELL_VERSION = PAE_SHELL_HASH.slice(0, 12);

precompressStaticBuffer(PAE_SHELL_BUF);

const VENDOR_MANIFEST = [
  { fileName: 'tailwind.css', contentType: 'text/css; charset=utf-8' },
  { fileName: 'pae-icons.svg', contentType: 'image/svg+xml; charset=utf-8' },
  { fileName: 'alpine.min.js', contentType: 'application/javascript; charset=utf-8' }
];

const VENDOR_ASSETS_MAP = new Map();

function loadVendorAsset({ fileName, contentType }) {
  const filePath = fileURLToPath(new URL(`../../public/vendor/${fileName}`, import.meta.url));
  const rawBuf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const etag = `W/"${hash}"`;
  const version = hash.slice(0, 12);
  const precompressed = precompressStaticBuffer(rawBuf);
  return {
    fileName,
    contentType,
    buf: rawBuf,
    precompressed,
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

ensureVendorAssetsLoaded();

export function getVendorAsset(fileName) {
  ensureVendorAssetsLoaded();
  const clean = String(fileName || '').trim().toLowerCase();
  return VENDOR_ASSETS_MAP.get(clean) || null;
}

export function getVendorAssetUrl(fileName) {
  const asset = getVendorAsset(fileName);
  if (!asset) {
    throw new Error(`[shell-asset] Unknown vendored UI asset: "${fileName}"`);
  }
  return asset.url;
}

export function resolveStaticEncoding(precompressed, acceptEncodingHeader) {
  if (!precompressed || typeof acceptEncodingHeader !== 'string' || !acceptEncodingHeader) return null;
  let brQ = null;
  let gzQ = null;
  let wildQ = null;
  for (const rawPart of acceptEncodingHeader.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(';');
    const tok = segments[0].trim().toLowerCase();
    let q = 1.0;
    for (let i = 1; i < segments.length; i++) {
      const p = segments[i].trim().toLowerCase();
      if (p.startsWith('q=')) {
        const parsed = Number.parseFloat(p.slice(2));
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (tok === 'br') brQ = brQ === null ? q : Math.max(brQ, q);
    else if (tok === 'gzip' || tok === 'x-gzip') gzQ = gzQ === null ? q : Math.max(gzQ, q);
    else if (tok === '*') wildQ = wildQ === null ? q : Math.max(wildQ, q);
  }
  const effBr = brQ !== null ? brQ : 0;
  const effGz = gzQ !== null ? gzQ : (wildQ !== null ? wildQ : 0);
  if (effBr > 0 && effBr >= effGz && precompressed.br) return { encoding: 'br', buf: precompressed.br };
  if (effGz > 0 && precompressed.gzip) return { encoding: 'gzip', buf: precompressed.gzip };
  return null;
}
