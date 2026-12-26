/**
 * tests/pg16/helpers/pr-b-auth-cap-mig012-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR-B (P1) Migration `012_auth_shard_cap_safe_bounds.sql`:
 *  1. Seeds legacy pre-012 values (`WS1 = 20`, `WS2 = 0`, `WS3 = 3`), runs double migration replay
 *     (`runMigrations --force` x 2 + idempotent no-op), and proves `WS1 -> 4`, `WS2 -> 4`, `WS3 -> 3`.
 *  2. Verifies `NOT NULL`, `DEFAULT 4`, `chk_ws_settings_auth_max_shards` (`BETWEEN 1 AND 6`),
 *     SQLSTATE `23514` on `0`/`-1`/`7`/`20`, and valid persistence for `1..6`.
 *  3. Verifies symmetric `WS1 === WSN` `/api/workspaces/settings` HTTP `400` rejection on `0`/`7`
 *     and HTTP `200` persistence for `[1..6]`.
 */

import assert from 'node:assert/strict';

import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { getWorkspaceSettings } from '../../../src/modules/workspaces/settings-store.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr_b_mig012_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createIsolatedWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PRB012 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

export async function runPrBAuthCapMig012Pg16Tests(sql) {
  assert.ok(CANONICAL_V6_MIGRATIONS.length >= 12, 'Expected at least 12 canonical migrations (001..012+)');
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '012'), {
    version: '012',
    name: 'auth_shard_cap_safe_bounds'
  });

  const suffix = Date.now().toString(36);
  const ws2 = await createIsolatedWs(sql, `mig012-ws2-${suffix}`);
  const ws3 = await createIsolatedWs(sql, `mig012-ws3-${suffix}`);
  let constraintRelaxed = false;
  try {
    // Temporarily restore pre-012 [0..20] constraint to seed legacy WS1=20, WS2=0, WS3=3
    await sql.unsafe(`
      ALTER TABLE public.workspace_settings DROP CONSTRAINT IF EXISTS chk_ws_settings_auth_max_shards;
      ALTER TABLE public.workspace_settings
        ADD CONSTRAINT chk_ws_settings_auth_max_shards
        CHECK (auth_max_concurrent_shards_per_cookie BETWEEN 0 AND 20);
    `);
    constraintRelaxed = true;

    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 20 WHERE workspace_id = 1;`;
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 0 WHERE workspace_id = ${ws2};`;
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 3 WHERE workspace_id = ${ws3};`;

    const preRows = await sql`
      SELECT workspace_id, auth_max_concurrent_shards_per_cookie
      FROM public.workspace_settings
      WHERE workspace_id = ANY(${[1, ws2, ws3]}::int[])
      ORDER BY workspace_id ASC;
    `;
    const preById = new Map(preRows.map((r) => [Number(r.workspace_id), Number(r.auth_max_concurrent_shards_per_cookie)]));
    assert.deepEqual([preById.get(1), preById.get(ws2), preById.get(ws3)], [20, 0, 3]);

    // Double migration replay (--force x2) + idempotent no-op pass
    const force1 = await runMigrations({ sqlClient: sql, force: true });
    constraintRelaxed = false;
    const force2 = await runMigrations({ sqlClient: sql, force: true });
    const noop = await runMigrations({ sqlClient: sql });
    const expectedMigs = CANONICAL_V6_MIGRATIONS.length;
    assert.deepEqual([force1.applied, force2.applied, noop.applied, noop.skipped], [expectedMigs, expectedMigs, 0, expectedMigs]);

    // WS1=20 -> 4, WS2=0 -> 4, WS3=3 preserved across double replay
    const postRows = await sql`
      SELECT workspace_id, auth_max_concurrent_shards_per_cookie
      FROM public.workspace_settings
      WHERE workspace_id = ANY(${[1, ws2, ws3]}::int[])
      ORDER BY workspace_id ASC;
    `;
    const postById = new Map(postRows.map((r) => [Number(r.workspace_id), Number(r.auth_max_concurrent_shards_per_cookie)]));
    assert.deepEqual(
      [postById.get(1), postById.get(ws2), postById.get(ws3)],
      [4, 4, 3],
      'Migration 012 must normalize WS1=20 & WS2=0 to 4 while preserving WS3=3 across double replay'
    );

    // Column DEFAULT 4, NOT NULL & chk_ws_settings_auth_max_shards definition
    const [colMeta] = await sql`
      SELECT is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'workspace_settings'
        AND column_name = 'auth_max_concurrent_shards_per_cookie';
    `;
    assert.equal(colMeta?.is_nullable, 'NO', 'auth_max_concurrent_shards_per_cookie must be NOT NULL');
    assert.match(String(colMeta?.column_default || ''), /^4(?:::[a-z0-9_ ]+)?$/i, 'DEFAULT must be 4');

    const [chkMeta] = await sql`
      SELECT pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conname = 'chk_ws_settings_auth_max_shards'
        AND conrelid = 'public.workspace_settings'::regclass;
    `;
    assert.ok(chkMeta?.def, 'chk_ws_settings_auth_max_shards must exist');

    // Direct SQL CHECK enforcement (0, -1, 7, 20 fail 23514; 1..6 succeed)
    await withRolledBackTx(sql, async (tx) => {
      for (const bad of [-1, 0, 7, 20]) {
        await tx.unsafe('SAVEPOINT sp_bad_cap;');
        let caught = null;
        try {
          await tx`
            UPDATE public.workspace_settings
            SET auth_max_concurrent_shards_per_cookie = ${bad}
            WHERE workspace_id = ${ws2};
          `;
        } catch (err) {
          caught = err;
        }
        await tx.unsafe('ROLLBACK TO SAVEPOINT sp_bad_cap; RELEASE SAVEPOINT sp_bad_cap;');
        if (caught && String(caught.code || '') !== '23514') throw caught;
        assert.equal(String(caught?.code || ''), '23514', `Expected SQLSTATE 23514 for cap=${bad}`);
      }

      for (const good of [1, 2, 3, 4, 5, 6]) {
        const [saved] = await tx`
          UPDATE public.workspace_settings
          SET auth_max_concurrent_shards_per_cookie = ${good}
          WHERE workspace_id = ${ws2}
          RETURNING auth_max_concurrent_shards_per_cookie;
        `;
        assert.equal(Number(saved?.auth_max_concurrent_shards_per_cookie), good);
      }

      // Symmetric HTTP PATCH/GET bounds enforcement (WS1 === WSN)
      const app = makeTestApp({ sql: tx });
      try {
        for (const wid of [1, ws2]) {
          const hdr = makeWsHeaders(wid);
          const bad0 = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { auth_max_concurrent_shards_per_cookie: 0 } });
          const bad7 = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { auth_max_concurrent_shards_per_cookie: 7 } });
          assert.deepEqual([bad0.statusCode, bad7.statusCode], [400, 400]);

          const ok6 = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { auth_max_concurrent_shards_per_cookie: 6 } });
          assert.equal(ok6.statusCode, 200, ok6.body);
          assert.equal(ok6.json().settings.auth_max_concurrent_shards_per_cookie, 6);

          const wsRead = await getWorkspaceSettings(tx, wid);
          assert.equal(wsRead.auth_max_concurrent_shards_per_cookie, 6);
        }
      } finally {
        await app.close();
      }
    });
  } finally {
    if (constraintRelaxed) {
      await runMigrations({ sqlClient: sql, singleFile: '012_auth_shard_cap_safe_bounds.sql', force: true });
    }
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 4 WHERE workspace_id = 1;`;
    await sql`DELETE FROM public.workspaces WHERE id = ANY(${[ws2, ws3]}::int[]);`;
    invalidateWorkspaceCaches(1);
    invalidateWorkspaceCaches(ws2);
    invalidateWorkspaceCaches(ws3);
  }
}
