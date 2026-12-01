/**
 * Shared Static Shell Asset Leaf (`src/ui/shell-asset.mjs`)
 *
 * Layer-1 leaf owning the in-memory `/pae-shell.js` buffer, SHA-256 hash,
 * weak ETag, version token, and Brotli/Gzip precompression cache.
 * Imported downward by both `src/ui/shared-head.mjs` and `src/routes/pages.mjs`
 * to eliminate the `pages.mjs <-> shared-head.mjs` cycle (SCC #2).
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { precompressStaticBuffer } from '../http/compression.mjs';

const PAE_SHELL_PATH = fileURLToPath(new URL('../../public/pae-shell.js', import.meta.url));
export const PAE_SHELL_BUF = fs.readFileSync(PAE_SHELL_PATH);
export const PAE_SHELL_TEXT = PAE_SHELL_BUF.toString('utf8');
export const PAE_SHELL_HASH = crypto.createHash('sha256').update(PAE_SHELL_BUF).digest('hex');
export const PAE_SHELL_ETAG = `W/"${PAE_SHELL_HASH}"`;
export const PAE_SHELL_VERSION = PAE_SHELL_HASH.slice(0, 12);

precompressStaticBuffer(PAE_SHELL_BUF);
