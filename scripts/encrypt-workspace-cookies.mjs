#!/usr/bin/env node
/**
 * scripts/encrypt-workspace-cookies.mjs
 *
 * Idempotent transactional backfill & key rotation for `workspace_cookie_pool`:
 * - Encrypts any plaintext `cookie_enc` rows using AES-256-GCM (`enc:v1:`) with AAD
 *   `workspace:${workspaceId}:pinterest_cookie`.
 * - Rotates any ciphertext encrypted under `COOKIE_ENCRYPTION_KEY_PREV` to
 *   `COOKIE_ENCRYPTION_KEY`.
 * - Deterministically backfills `cookie_fingerprint = SHA-256(normalized_plaintext)`
 *   for every row where `cookie_fingerprint IS NULL` while handling intra-workspace
 *   duplicate collisions cleanly without triggering `uq_wcp_ws_fingerprint` (`23505`).
 *
 * Usage:
 *   node scripts/encrypt-workspace-cookies.mjs [--dry-run] [--allow-duplicates]
 */

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { normalizePinterestCookie } from '../src/utils.mjs';
import { loadDotEnvIfPresent } from './lib/fleet-runner.mjs';
import { CANONICAL_V6_MIGRATIONS } from './lib/migrate-cleanup.mjs';
import {
  buildWorkspaceCookieAad,
  isEncryptedSecret,
  resolveEncryptionKeys,
  encryptSecret,
  decryptSecretWithMeta
} from '../src/lib/secret-crypto.mjs';

/**
 * Canonicalizes a Pinterest cookie plaintext string for deterministic fingerprinting:
 * 1. Trims outer whitespace.
 * 2. Normalizes via `normalizePinterestCookie(trimmed, { authFlag: 1 })` (strips outer
 *    quotes, canonicalizes bare tokens & unquoted `_pinterest_sess=...` to
 *    `_pinterest_sess="..."`, strips any `_auth=*`, and normalizes to `_auth=1`).
 *    Falls back to `trimmed` only if normalization yields an empty string.
 * 3. Splits on `;`, trims segments, removes empties/duplicates, sorts by UTF-16 code units,
 *    and rejoins with `'; '`.
 */
export function normalizeCookiePlaintextForFingerprint(rawPlaintext) {
  const trimmed = typeof rawPlaintext === 'string' ? rawPlaintext.trim() : '';
  if (!trimmed) return '';
  const normalized = normalizePinterestCookie(trimmed, { authFlag: 1 });
  if (!normalized) return trimmed;
  const uniqueParts = Array.from(
    new Set(
      normalized
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  return uniqueParts.length > 0 ? uniqueParts.join('; ') : trimmed;
}

/**
 * Computes the 64-char lowercase hex SHA-256 fingerprint of a normalized Pinterest cookie.
 */
export function computeCookieFingerprint(rawPlaintext) {
  const canonical = normalizeCookiePlaintextForFingerprint(rawPlaintext);
  if (!canonical) return null;
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Idempotently encrypts/rotates `workspace_cookie_pool.cookie_enc` rows and backfills
 * NULL `cookie_fingerprint` digests inside a single transaction. Fails closed if
 * `COOKIE_ENCRYPTION_KEY` is absent.
 */
export async function encryptWorkspaceCookies(
  sql,
  { env = process.env, dryRun = false, reencryptPrevKey = true } = {}
) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('A valid PostgreSQL sql client is required.');
  }

  const { primaryKey } = resolveEncryptionKeys(env);
  if (!primaryKey) {
    const err = new Error('COOKIE_ENCRYPTION_KEY must be configured (32-byte hex or base64) to encrypt workspace cookies.');
    err.code = 'COOKIE_ENCRYPTION_KEY_MISSING';
    throw err;
  }

  const execute = async (tx) => {
    const metaRows = await tx`
      SELECT
        to_regclass('public.workspace_cookie_pool') AS reg,
        to_regclass('public.schema_migrations') AS sm_reg,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_cookie_pool'
            AND column_name = 'id'
        ) AS has_id_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_cookie_pool'
            AND column_name = 'workspace_id'
        ) AS has_workspace_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_cookie_pool'
            AND column_name = 'cookie_enc'
        ) AS has_cookie_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_cookie_pool'
            AND column_name = 'cookie_fingerprint'
        ) AS has_fingerprint_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_cookie_pool'
            AND column_name = 'updated_at'
        ) AS has_updated_at_col;
    `;
    const meta = metaRows?.[0] || null;
    const makeSkipResult = (flagKey) => ({
      total: 0,
      encrypted: 0,
      reencrypted: 0,
      alreadyEncrypted: 0,
      fingerprintsBackfilled: 0,
      duplicateWorkspaceGroups: [],
      duplicatePoolRows: [],
      dryRun: Boolean(dryRun),
      [flagKey]: true
    });
    if (!meta?.reg) {
      return makeSkipResult('skippedMissingTable');
    }
    if (
      meta.has_id_col === false ||
      meta.has_workspace_col === false ||
      meta.has_cookie_col === false ||
      meta.has_fingerprint_col === false ||
      meta.has_updated_at_col === false
    ) {
      return makeSkipResult('skippedMissingColumns');
    }
    if (meta.sm_reg) {
      const canonicalKeys = CANONICAL_V6_MIGRATIONS.map((m) => `${m.version}:${m.name}`);
      if (canonicalKeys.length === 0) {
        return makeSkipResult('skippedLegacySchema');
      }
      const smRows = await tx`
        SELECT
          EXISTS (
            SELECT 1 FROM public.schema_migrations
            WHERE version = '001' AND name = 'clean_schema'
          ) AS has_v6_baseline,
          EXISTS (
            SELECT 1 FROM public.schema_migrations
            WHERE NOT ((version || ':' || name) = ANY(${canonicalKeys}::text[]))
          ) AS has_legacy_migrations;
      `;
      const sm = smRows?.[0] || null;
      if (sm?.has_legacy_migrations === true || sm?.has_v6_baseline === false) {
        return makeSkipResult('skippedLegacySchema');
      }
    }

    const rows = await tx`
      SELECT id, workspace_id, cookie_enc, cookie_fingerprint
      FROM workspace_cookie_pool
      WHERE cookie_enc IS NOT NULL
        AND BTRIM(cookie_enc) <> ''
      ORDER BY workspace_id ASC, id ASC
      FOR UPDATE;
    `;

    // Pre-claim all already-populated fingerprints so NULL-fingerprint rows at lower IDs
    // never collide against higher-ID rows in uq_wcp_ws_fingerprint.
    const claimedFpByWorkspace = new Map();
    for (const row of (rows || [])) {
      const existingFp = row.cookie_fingerprint ? String(row.cookie_fingerprint).trim() : '';
      if (!existingFp) continue;
      const wid = Number(row.workspace_id);
      const rowId = Number(row.id);
      const wsFpKey = `${wid}:${existingFp}`;
      if (!claimedFpByWorkspace.has(wsFpKey)) {
        claimedFpByWorkspace.set(wsFpKey, rowId);
      }
    }

    let encrypted = 0;
    let reencrypted = 0;
    let alreadyEncrypted = 0;
    let fingerprintsBackfilled = 0;
    const digestToWorkspaceIds = new Map();
    const duplicatePoolRows = [];

    for (const row of (rows || [])) {
      const rowId = Number(row.id);
      const wid = Number(row.workspace_id);
      const rawVal = String(row.cookie_enc || '').trim();
      if (!rawVal) continue;

      const existingFp = row.cookie_fingerprint ? String(row.cookie_fingerprint).trim() : '';
      const aad = buildWorkspaceCookieAad(wid);
      let plaintext = '';
      let nextEnc = null;

      if (isEncryptedSecret(rawVal)) {
        const decMeta = decryptSecretWithMeta(rawVal, { aad, env });
        plaintext = decMeta.plaintext;
        if (decMeta.usedPrevKey && reencryptPrevKey) {
          nextEnc = encryptSecret(decMeta.plaintext, { aad, env });
          reencrypted++;
        } else {
          alreadyEncrypted++;
        }
      } else {
        plaintext = rawVal;
        nextEnc = encryptSecret(rawVal, { aad, env });
        encrypted++;
      }

      const computedFp = computeCookieFingerprint(plaintext);
      if (computedFp) {
        let wsSet = digestToWorkspaceIds.get(computedFp);
        if (!wsSet) {
          wsSet = new Set();
          digestToWorkspaceIds.set(computedFp, wsSet);
        }
        wsSet.add(wid);
      }

      let nextFp = null;
      if (!existingFp && computedFp) {
        const wsFpKey = `${wid}:${computedFp}`;
        if (!claimedFpByWorkspace.has(wsFpKey)) {
          claimedFpByWorkspace.set(wsFpKey, rowId);
          nextFp = computedFp;
          fingerprintsBackfilled++;
        } else {
          duplicatePoolRows.push({
            workspace_id: wid,
            id: rowId,
            duplicate_of_id: claimedFpByWorkspace.get(wsFpKey)
          });
        }
      }

      if (!dryRun) {
        if (nextEnc && nextFp) {
          await tx`
            UPDATE workspace_cookie_pool
            SET cookie_enc = ${nextEnc}, cookie_fingerprint = ${nextFp}, updated_at = NOW()
            WHERE id = ${rowId};
          `;
        } else if (nextEnc) {
          await tx`
            UPDATE workspace_cookie_pool
            SET cookie_enc = ${nextEnc}, updated_at = NOW()
            WHERE id = ${rowId};
          `;
        } else if (nextFp) {
          await tx`
            UPDATE workspace_cookie_pool
            SET cookie_fingerprint = ${nextFp}, updated_at = NOW()
            WHERE id = ${rowId};
          `;
        }
      }
    }

    const duplicateWorkspaceGroups = Array.from(digestToWorkspaceIds.values())
      .filter((wsSet) => wsSet.size > 1)
      .map((wsSet) => Array.from(wsSet).sort((a, b) => a - b))
      .sort((a, b) => {
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i++) {
          if (a[i] !== b[i]) return a[i] - b[i];
        }
        return a.length - b.length;
      });

    return {
      total: (rows || []).length,
      encrypted,
      reencrypted,
      alreadyEncrypted,
      fingerprintsBackfilled,
      duplicateWorkspaceGroups,
      duplicatePoolRows,
      dryRun: Boolean(dryRun)
    };
  };

  return typeof sql.begin === 'function' ? await sql.begin(execute) : await execute(sql);
}

const isDirectExecution = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  process.argv[1].endsWith('encrypt-workspace-cookies.mjs')
);

if (isDirectExecution) {
  loadDotEnvIfPresent();
  const dryRun = process.argv.includes('--dry-run');
  const allowDuplicates = process.argv.includes('--allow-duplicates');
  const dsn = process.env.DATABASE_URL || '';
  if (!dsn) {
    console.error('[encrypt-workspace-cookies] DATABASE_URL is required.');
    process.exit(1);
  }
  const sql = createSqlClient(dsn, { max: 2, applicationName: 'pae-encrypt-cookies' });
  try {
    const summary = await encryptWorkspaceCookies(sql, { env: process.env, dryRun });
    console.log(
      `[encrypt-workspace-cookies] Done (dryRun=${summary.dryRun}): total=${summary.total}, encrypted=${summary.encrypted}, reencrypted=${summary.reencrypted}, alreadyEncrypted=${summary.alreadyEncrypted}, fingerprintsBackfilled=${summary.fingerprintsBackfilled}, duplicateGroups=${summary.duplicateWorkspaceGroups.length}, duplicatePoolRows=${summary.duplicatePoolRows.length}`
    );
    if (summary.duplicateWorkspaceGroups.length > 0) {
      const groupList = summary.duplicateWorkspaceGroups.map((g) => `[${g.join(', ')}]`).join(', ');
      console.warn(
        `[encrypt-workspace-cookies] ⚠️ Duplicate Pinterest session cookies detected across workspaces: ${groupList}. Rotate credentials so each workspace uses a distinct session (or pass --allow-duplicates to ignore).`
      );
    }
    if (summary.duplicatePoolRows.length > 0) {
      const dupList = summary.duplicatePoolRows
        .map((d) => `ws=${d.workspace_id}:id=${d.id}(dup_of=${d.duplicate_of_id})`)
        .join(', ');
      console.warn(
        `[encrypt-workspace-cookies] ⚠️ Duplicate Pinterest session cookies detected within workspace_cookie_pool (${dupList}); cookie_fingerprint left NULL to preserve uq_wcp_ws_fingerprint.`
      );
    }
    if ((summary.duplicateWorkspaceGroups.length > 0 || summary.duplicatePoolRows.length > 0) && !allowDuplicates) {
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('[encrypt-workspace-cookies] Failed:', redactCredentialSecrets(err?.message || String(err)));
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => {});
  }
}
