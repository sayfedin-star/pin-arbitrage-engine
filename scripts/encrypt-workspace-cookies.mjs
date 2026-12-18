#!/usr/bin/env node
/**
 * scripts/encrypt-workspace-cookies.mjs
 *
 * Idempotent transactional backfill encrypting all plaintext rows in
 * `workspace_settings.pinterest_cookie_enc` using AES-256-GCM with AAD
 * `workspace:${workspaceId}:pinterest_cookie`.
 *
 * Also supports zero-downtime key rotation: any existing ciphertext encrypted
 * under `COOKIE_ENCRYPTION_KEY_PREV` is re-encrypted under `COOKIE_ENCRYPTION_KEY`.
 *
 * Usage:
 *   node scripts/encrypt-workspace-cookies.mjs [--dry-run]
 */

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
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
 * Idempotently encrypts plaintext workspace cookies and rotates any `COOKIE_ENCRYPTION_KEY_PREV`
 * ciphertexts inside a single transaction. Fails closed if `COOKIE_ENCRYPTION_KEY` is absent.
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
        to_regclass('public.workspace_settings') AS reg,
        to_regclass('public.schema_migrations') AS sm_reg,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_settings'
            AND column_name = 'workspace_id'
        ) AS has_workspace_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_settings'
            AND column_name = 'pinterest_cookie_enc'
        ) AS has_cookie_col,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'workspace_settings'
            AND column_name = 'updated_at'
        ) AS has_updated_at_col;
    `;
    const meta = metaRows?.[0] || null;
    const makeSkipResult = (flagKey) => ({
      total: 0,
      encrypted: 0,
      reencrypted: 0,
      alreadyEncrypted: 0,
      duplicateWorkspaceGroups: [],
      dryRun: Boolean(dryRun),
      [flagKey]: true
    });
    if (!meta?.reg) {
      return makeSkipResult('skippedMissingTable');
    }
    if (
      meta.has_workspace_col === false ||
      meta.has_cookie_col === false ||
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
          ) AS has_v5,
          EXISTS (
            SELECT 1 FROM public.schema_migrations
            WHERE NOT ((version || ':' || name) = ANY(${canonicalKeys}::text[]))
          ) AS has_legacy_v4;
      `;
      const sm = smRows?.[0] || null;
      if (sm?.has_legacy_v4 === true || sm?.has_v5 === false) {
        return makeSkipResult('skippedLegacySchema');
      }
    }

    const rows = await tx`
      SELECT workspace_id, pinterest_cookie_enc
      FROM workspace_settings
      WHERE pinterest_cookie_enc IS NOT NULL
        AND BTRIM(pinterest_cookie_enc) <> ''
      ORDER BY workspace_id ASC
      FOR UPDATE;
    `;

    let encrypted = 0;
    let reencrypted = 0;
    let alreadyEncrypted = 0;
    const digestToWorkspaceIds = new Map();

    for (const row of (rows || [])) {
      const wid = Number(row.workspace_id);
      const rawVal = String(row.pinterest_cookie_enc || '').trim();
      if (!rawVal) continue;

      const aad = buildWorkspaceCookieAad(wid);
      let plaintext = '';

      if (isEncryptedSecret(rawVal)) {
        const meta = decryptSecretWithMeta(rawVal, { aad, env });
        plaintext = meta.plaintext;
        if (meta.usedPrevKey && reencryptPrevKey) {
          const rotated = encryptSecret(meta.plaintext, { aad, env });
          if (!dryRun) {
            await tx`
              UPDATE workspace_settings
              SET pinterest_cookie_enc = ${rotated}, updated_at = NOW()
              WHERE workspace_id = ${wid};
            `;
          }
          reencrypted++;
        } else {
          alreadyEncrypted++;
        }
      } else {
        plaintext = rawVal;
        const ciphertext = encryptSecret(rawVal, { aad, env });
        if (!dryRun) {
          await tx`
            UPDATE workspace_settings
            SET pinterest_cookie_enc = ${ciphertext}, updated_at = NOW()
            WHERE workspace_id = ${wid};
          `;
        }
        encrypted++;
      }

      if (plaintext) {
        // Compute in-memory SHA-256 digest solely to detect cross-workspace cookie reuse (never log or return digest)
        const digest = createHash('sha256').update(plaintext, 'utf8').digest('hex');
        const group = digestToWorkspaceIds.get(digest);
        if (group) {
          group.push(wid);
        } else {
          digestToWorkspaceIds.set(digest, [wid]);
        }
      }
    }

    const duplicateWorkspaceGroups = Array.from(digestToWorkspaceIds.values())
      .filter((wids) => wids.length > 1)
      .map((wids) => [...wids].sort((a, b) => a - b));

    return {
      total: (rows || []).length,
      encrypted,
      reencrypted,
      alreadyEncrypted,
      duplicateWorkspaceGroups,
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
      `[encrypt-workspace-cookies] Done (dryRun=${summary.dryRun}): total=${summary.total}, encrypted=${summary.encrypted}, reencrypted=${summary.reencrypted}, alreadyEncrypted=${summary.alreadyEncrypted}, duplicateGroups=${summary.duplicateWorkspaceGroups.length}`
    );
    if (summary.duplicateWorkspaceGroups.length > 0) {
      const groupList = summary.duplicateWorkspaceGroups.map((g) => `[${g.join(', ')}]`).join(', ');
      console.warn(
        `[encrypt-workspace-cookies] ⚠️ Duplicate Pinterest session cookies detected across workspaces: ${groupList}. Rotate credentials so each workspace uses a distinct session (or pass --allow-duplicates to ignore).`
      );
      if (!allowDuplicates) {
        process.exitCode = 2;
      }
    }
  } catch (err) {
    console.error('[encrypt-workspace-cookies] Failed:', err?.message || String(err));
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => {});
  }
}
