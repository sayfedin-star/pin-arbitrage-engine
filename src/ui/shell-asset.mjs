/**
 * Shared Static Shell Asset Leaf (`src/ui/shell-asset.mjs`)
 *
 * Layer-1 leaf concatenating the decomposed `/pae-shell.js` browser modules in strict
 * dependency order into an in-memory buffer with SHA-256 hash, weak ETag, version token,
 * and Brotli/Gzip precompression cache.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { precompressStaticBuffer } from '../http/compression.mjs';

const SHELL_MODULE_PATHS = [
  fileURLToPath(new URL('../../public/shell/pae-sanitize.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-formatters.js', import.meta.url)),
  fileURLToPath(new URL('../../public/pae-shell.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-feedback.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-table-mixin.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-dom-runtime.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-nav.js', import.meta.url)),
  fileURLToPath(new URL('../../public/shell/pae-studio-base.js', import.meta.url))
];

const COMBINED_SHELL_TEXT = `${SHELL_MODULE_PATHS
  .map((filePath) => fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').trimEnd())
  .join('\n\n')}\n`;

export const PAE_SHELL_TEXT = COMBINED_SHELL_TEXT;
export const PAE_SHELL_BUF = Buffer.from(PAE_SHELL_TEXT, 'utf8');
export const PAE_SHELL_HASH = crypto.createHash('sha256').update(PAE_SHELL_BUF).digest('hex');
export const PAE_SHELL_ETAG = `W/"${PAE_SHELL_HASH}"`;
export const PAE_SHELL_VERSION = PAE_SHELL_HASH.slice(0, 12);

precompressStaticBuffer(PAE_SHELL_BUF);
