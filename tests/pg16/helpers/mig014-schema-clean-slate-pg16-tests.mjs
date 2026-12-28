/**
 * tests/pg16/helpers/mig014-schema-clean-slate-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-08 Migration 014 (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  (a) Simulated pre-014 `extraction_targets` JSONB backfill (valid `0`/`7`/`14`/`30` + boolean
 *      `true`/`false` AND corrupt string/out-of-enum/non-boolean/non-object fallback to `7`/`TRUE`)
 *      plus pre-014 `newborn_runs.run_type` (`'watchlist_poll'`/`'snowball'` -> `'discovery'`) normalization.
 *  (b) `45` canonical public base tables & `0` of the 15 dropped table/columns remaining in
 *      `information_schema` / `pg_catalog`, plus live `/api/workspaces/settings` wire rejection.
 *  (c) Full `001..014 --force` double replay (`0` `42703` errors & `0` `pg_attribute` `attnum`
 *      churn on `workspace_settings` from guarded Migration `003`).
 *  (d) Non-force superseded-checksum allowlist skip on `003`/`004`/`010` (read-only skip with 0
 *      mutation of `schema_migrations.checksum` or `applied_at`, clean `014` apply, and fail-closed
 *      abort on tampered or cross-version digests).
 *  (e) Tightened `chk_nr_run_type` (`23514` on `'watchlist_poll'`/`'snowball'`; allows
 *      `'discovery'`/`'auto_cycle'`/`'scheduled_rehunt'`) & `chk_ws_taxonomy_refresh_days`
 *      (`0,7,14,30` succeed; `5`/`-1`/`60` fail with `23514`).
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import {
  CANONICAL_V6_MIGRATIONS,
  SUPERSEDED_MIGRATION_CHECKSUMS
} from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig014_rollback__');

const DROPPED_COLUMNS_014 = Object.freeze([
  ['workspace_settings', 'min_save_count'],
  ['workspace_settings', 'watchlist_pins_related_limit'],
  ['workspace_settings', 'newborn_max_daily_campaigns'],
  ['workspace_settings', 'extraction_targets'],
  ['newborn_runs', 'rookie_creators_count'],
  ['newborn_runs', 'auto_watchlisted_count'],
  ['newborn_runs', 'auto_promoted_count'],
  ['newborn_runs', 'snowball_hops_executed'],
  ['workspace_newborn_pins', 'snowball_parent_pin_id'],
  ['workspace_newborn_pins', 'snowball_hop'],
  ['candidate_graph_nodes', 'individual_prod_score'],
  ['candidate_graph_nodes', 'recgpt_transition_score'],
  ['candidate_graph_nodes', 'sequence_role'],
  ['workspaces', 'owner_user_id']
]);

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
    VALUES (${`Mig014 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function assertCheck23514(tx, spName, expectedConstraint, fn) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== '23514') return false;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return !seen || seen === expectedConstraint;
    },
    `${spName}: expected SQLSTATE 23514 (${expectedConstraint})`
  );
}

async function provePre014BackfillAndRunTypeNormalization(sql) {
  const sfx = Date.now().toString(36);
  const cases = [
    { key: 'valid0', payload: { taxonomy_refresh_days: 0, taxonomy_scope_include_related: false }, expDays: 0, expRel: false },
    { key: 'valid7', payload: { taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }, expDays: 7, expRel: true },
    { key: 'valid14', payload: { taxonomy_refresh_days: 14, taxonomy_scope_include_related: false }, expDays: 14, expRel: false },
    { key: 'valid30', payload: { taxonomy_refresh_days: 30, taxonomy_scope_include_related: true }, expDays: 30, expRel: true },
    { key: 'strValid7', payload: { taxonomy_refresh_days: '7', taxonomy_scope_include_related: false }, expDays: 7, expRel: false },
    { key: 'strBoolTrue', payload: { taxonomy_refresh_days: 14, taxonomy_scope_include_related: 'true' }, expDays: 14, expRel: true },
    { key: 'corruptStr', payload: { taxonomy_refresh_days: 'abc', taxonomy_scope_include_related: 'false' }, expDays: 7, expRel: true },
    { key: 'outOfEnum', payload: { taxonomy_refresh_days: 5, taxonomy_scope_include_related: 0 }, expDays: 7, expRel: true },
    { key: 'huge9999', payload: { taxonomy_refresh_days: 9999, taxonomy_scope_include_related: false }, expDays: 7, expRel: false },
    { key: 'jsonNullProps', payload: { taxonomy_refresh_days: null, taxonomy_scope_include_related: null }, expDays: 7, expRel: true },
    { key: 'emptyObj', payload: {}, expDays: 7, expRel: true },
    { key: 'nonObj', payload: ['not-an-object'], expDays: 7, expRel: true },
    { key: 'sqlNullJsonb', payload: null, expDays: 7, expRel: true }
  ];
  const wsIds = [];
  const wsByKey = new Map();

  try {
    for (const c of cases) {
      const wid = await createIsolatedWs(sql, `bf-${c.key}-${sfx}`);
      wsIds.push(wid);
      wsByKey.set(c.key, wid);
    }

    // Temporarily simulate pre-014 state: re-add nullable extraction_targets JSONB and relax chk_nr_run_type
    await sql`ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS extraction_targets JSONB DEFAULT '{}'::jsonb;`;
    await sql`
      UPDATE public.workspace_settings
      SET extraction_targets = jsonb_build_object(
        'taxonomy_refresh_days', taxonomy_refresh_days,
        'taxonomy_scope_include_related', taxonomy_scope_include_related
      );
    `;
    // Pre-seed each test workspace to the opposite values so proof confirms 014 actively overwrote both columns
    for (const c of cases) {
      const wid = wsByKey.get(c.key);
      const seedDays = c.expDays === 30 ? 14 : 30;
      const seedRel = !c.expRel;
      if (c.payload === null) {
        await sql`
          UPDATE public.workspace_settings
          SET taxonomy_refresh_days = ${seedDays},
              taxonomy_scope_include_related = ${seedRel},
              extraction_targets = NULL
          WHERE workspace_id = ${wid};
        `;
      } else {
        await sql`
          UPDATE public.workspace_settings
          SET taxonomy_refresh_days = ${seedDays},
              taxonomy_scope_include_related = ${seedRel},
              extraction_targets = ${jsonbParam(sql, c.payload)}
          WHERE workspace_id = ${wid};
        `;
      }
    }

    const hostWs = wsByKey.get('valid0');
    await sql`ALTER TABLE public.newborn_runs DROP CONSTRAINT IF EXISTS chk_nr_run_type;`;
    const seededRuns = await sql`
      INSERT INTO public.newborn_runs (workspace_id, run_type, status, shards_total, shards_completed)
      VALUES
        (${hostWs}, 'watchlist_poll', 'completed', 1, 1),
        (${hostWs}, 'snowball', 'completed', 1, 1),
        (${hostWs}, 'auto_cycle', 'completed', 1, 1),
        (${hostWs}, 'scheduled_rehunt', 'completed', 1, 1)
      RETURNING id, run_type;
    `;
    const runIdByOrig = new Map(seededRuns.map((r) => [r.run_type, Number(r.id)]));

    // Execute Migration 014 against simulated pre-014 schema
    const migRes = await runMigrations({ sqlClient: sql, singleFile: '014', force: true });
    assert.equal(migRes.applied, 1, 'Migration 014 single-file --force apply must succeed');

    // Verify all 7 workspace backfill + corrupt-fallback outcomes
    const afterRows = await sql`
      SELECT workspace_id, taxonomy_refresh_days, taxonomy_scope_include_related
      FROM public.workspace_settings
      WHERE workspace_id = ANY(${wsIds}::int[]);
    `;
    const byWid = new Map(afterRows.map((r) => [Number(r.workspace_id), r]));
    for (const c of cases) {
      const row = byWid.get(wsByKey.get(c.key));
      assert.deepEqual(
        [Number(row?.taxonomy_refresh_days), row?.taxonomy_scope_include_related],
        [c.expDays, c.expRel],
        `014 backfill mismatch for case '${c.key}'`
      );
    }

    // Verify legacy run_type normalization & canonical preservation
    const runRows = await sql`
      SELECT id, run_type FROM public.newborn_runs
      WHERE id = ANY(${[...runIdByOrig.values()]}::bigint[]);
    `;
    const afterRunById = new Map(runRows.map((r) => [Number(r.id), r.run_type]));
    assert.equal(afterRunById.get(runIdByOrig.get('watchlist_poll')), 'discovery');
    assert.equal(afterRunById.get(runIdByOrig.get('snowball')), 'discovery');
    assert.equal(afterRunById.get(runIdByOrig.get('auto_cycle')), 'auto_cycle');
    assert.equal(afterRunById.get(runIdByOrig.get('scheduled_rehunt')), 'scheduled_rehunt');
  } finally {
    await sql`ALTER TABLE public.workspace_settings DROP COLUMN IF EXISTS extraction_targets;`.catch(() => {});
    if (wsIds.length > 0) {
      await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]) AND is_default = FALSE;`.catch(() => {});
      for (const wid of wsIds) invalidateWorkspaceCaches(wid);
    }
    invalidateWorkspaceCaches(1);
    await runMigrations({ sqlClient: sql, singleFile: '014', force: true }).catch(() => {});
  }
}

async function provePost014SchemaInventoryAndWireContract(sql) {
  const migCount = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(migCount >= 14, `Expected at least 14 canonical migrations (got ${migCount})`);
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '014'), {
    version: '014',
    name: 'schema_clean_slate_mirror'
  });

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS pg_tables_cnt,
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS info_tables_cnt,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_views v JOIN pg_class c ON c.relname = v.viewname JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
        WHERE v.schemaname = 'public' AND c.relkind = 'v'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS user_views,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      to_regclass('public.cluster_arbitrage_metrics') AS dropped_cam;
  `;
  assert.deepEqual(
    [inv.pg_tables_cnt, inv.info_tables_cnt, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations, inv.dropped_cam],
    [EXPECTED_V6_BASE_TABLE_COUNT, EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, migCount, null],
    `Migration 014+ must yield strictly ${EXPECTED_V6_BASE_TABLE_COUNT} base tables, 0 matviews, 0 non-ext views, 4 functions, 4 triggers, ${migCount} migrations & 0 cluster_arbitrage_metrics`
  );

  // Verify 0 of the 14 dropped columns exist in information_schema.columns
  const tbls = DROPPED_COLUMNS_014.map(([t]) => t);
  const cols = DROPPED_COLUMNS_014.map(([, c]) => c);
  const remainingDroppedCols = await sql`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN UNNEST(${tbls}::text[], ${cols}::text[]) AS target(t, col)
      ON c.table_name = target.t AND c.column_name = target.col
    WHERE c.table_schema = 'public';
  `;
  assert.deepEqual([...remainingDroppedCols], [], `0 of the 14 Migration 014 dropped columns may remain: ${JSON.stringify(remainingDroppedCols)}`);

  // Verify promoted typed taxonomy columns on workspace_settings
  const promotedCols = await sql`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'workspace_settings'
      AND column_name IN ('taxonomy_refresh_days', 'taxonomy_scope_include_related')
    ORDER BY column_name ASC;
  `;
  assert.equal(promotedCols.length, 2);
  assert.deepEqual(
    promotedCols.map((r) => [r.column_name, r.data_type, r.is_nullable]),
    [
      ['taxonomy_refresh_days', 'smallint', 'NO'],
      ['taxonomy_scope_include_related', 'boolean', 'NO']
    ]
  );

  // Verify live /api/workspaces/settings omits all 4 dropped DB columns and rejects them with HTTP 400
  await withRolledBackTx(sql, async (tx) => {
    const app = makeTestApp({ sql: tx });
    try {
      const hdr = makeWsHeaders(1);
      const gRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: hdr });
      assert.equal(gRes.statusCode, 200);
      const settings = gRes.json().settings;
      for (const [k, badVal] of [
        ['min_save_count', 50],
        ['watchlist_pins_related_limit', 25],
        ['newborn_max_daily_campaigns', 5],
        ['extraction_targets', { search: { enabled: true } }]
      ]) {
        assert.equal(k in settings, false, `GET /api/workspaces/settings must omit dropped column wire key '${k}'`);
        const pRes = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { [k]: badVal } });
        assert.equal(pRes.statusCode, 400, `PATCH /api/workspaces/settings must reject retired key '${k}' with HTTP 400`);
      }
    } finally {
      await app.close();
      invalidateWorkspaceCaches(1);
    }
  });
}

async function proveForceReplayZeroAttnumChurn(sql) {
  const readWsAttnumStats = async () => {
    const [row] = await sql`
      SELECT
        MAX(attnum)::int AS max_attnum,
        COUNT(*)::int AS total_attrs,
        COUNT(*) FILTER (WHERE attisdropped)::int AS dropped_attrs,
        COUNT(*) FILTER (WHERE NOT attisdropped)::int AS live_attrs
      FROM pg_attribute
      WHERE attrelid = 'public.workspace_settings'::regclass
        AND attnum > 0;
    `;
    return {
      max_attnum: Number(row.max_attnum),
      total_attrs: Number(row.total_attrs),
      dropped_attrs: Number(row.dropped_attrs),
      live_attrs: Number(row.live_attrs)
    };
  };

  const before = await readWsAttnumStats();
  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const noop = await runMigrations({ sqlClient: sql });
  const after = await readWsAttnumStats();

  const migCount = CANONICAL_V6_MIGRATIONS.length;
  assert.deepEqual(
    [force1.applied, force2.applied, noop.applied, noop.skipped],
    [migCount, migCount, 0, migCount],
    'Full canonical double --force replay and subsequent no-op pass must succeed with 0 SQLSTATE 42703 errors'
  );
  assert.deepEqual(
    after,
    before,
    `Full 001..014 --force replay must produce 0 pg_attribute attnum churn on workspace_settings (before=${JSON.stringify(before)}, after=${JSON.stringify(after)})`
  );
}

async function proveSupersededChecksumAllowlistAndFailClosed(sql) {
  const trackedVersions = ['003', '004', '010', '014'];
  const origRows = await sql`
    SELECT version, name, checksum, applied_at
    FROM public.schema_migrations
    WHERE version = ANY(${trackedVersions}::text[])
    ORDER BY version ASC;
  `;
  assert.equal(origRows.length, 4, 'Expected schema_migrations rows for 003, 004, 010, and 014');

  const preDigests = {
    '003': [...SUPERSEDED_MIGRATION_CHECKSUMS['003']][0],
    '004': [...SUPERSEDED_MIGRATION_CHECKSUMS['004']][0],
    '010': [...SUPERSEDED_MIGRATION_CHECKSUMS['010']][0]
  };

  try {
    // 1. Simulate live pre-PR-08 production DB: pre-PR-08 digests recorded for 003/004/010 and 014 not yet applied
    for (const [ver, preHex] of Object.entries(preDigests)) {
      await sql`UPDATE public.schema_migrations SET checksum = ${preHex} WHERE version = ${ver};`;
    }
    await sql`DELETE FROM public.schema_migrations WHERE version = '014';`;

    const beforeUpgrade = (await sql`
      SELECT version, checksum, applied_at::text AS applied_at
      FROM public.schema_migrations
      WHERE version IN ('003', '004', '010')
      ORDER BY version ASC;
    `).map((r) => ({ version: r.version, checksum: r.checksum, applied_at: r.applied_at }));

    // Non-force runMigrations() must skip all other canonical versions read-only (0 checksum mutation!) and apply ONLY 014
    const migCount = CANONICAL_V6_MIGRATIONS.length;
    const upRes = await runMigrations({ sqlClient: sql });
    assert.deepEqual([upRes.skipped, upRes.applied, upRes.total], [migCount - 1, 1, migCount]);
    for (const ver of ['003', '004', '010']) {
      assert.deepEqual(upRes.details.find((d) => d.version === ver), { version: ver, status: 'skipped' });
    }
    assert.equal(upRes.details.find((d) => d.version === '014')?.status, 'applied');

    const afterUpgrade = (await sql`
      SELECT version, checksum, applied_at::text AS applied_at
      FROM public.schema_migrations
      WHERE version IN ('003', '004', '010')
      ORDER BY version ASC;
    `).map((r) => ({ version: r.version, checksum: r.checksum, applied_at: r.applied_at }));
    assert.deepEqual(afterUpgrade, beforeUpgrade, 'Superseded allowlist skip must be strictly read-only (0 mutation of schema_migrations.checksum or applied_at)');

    // 2. Fail-closed on tampered checksum
    await sql`UPDATE public.schema_migrations SET checksum = ${'f'.repeat(64)} WHERE version = '003';`;
    await assert.rejects(
      () => runMigrations({ sqlClient: sql }),
      /Checksum mismatch for applied migration 003/
    );

    // 3. Fail-closed on cross-version digest swap (003 pre-PR-08 digest recorded on 004)
    await sql`UPDATE public.schema_migrations SET checksum = ${preDigests['003']} WHERE version = '003';`;
    await sql`UPDATE public.schema_migrations SET checksum = ${preDigests['003']} WHERE version = '004';`;
    await assert.rejects(
      () => runMigrations({ sqlClient: sql }),
      /Checksum mismatch for applied migration 004/
    );
  } finally {
    for (const r of origRows) {
      await sql`
        INSERT INTO public.schema_migrations (version, name, checksum, applied_at)
        VALUES (${r.version}, ${r.name}, ${r.checksum}, ${r.applied_at})
        ON CONFLICT (version) DO UPDATE SET
          name = EXCLUDED.name,
          checksum = EXCLUDED.checksum,
          applied_at = EXCLUDED.applied_at;
      `;
    }
    const migCount = CANONICAL_V6_MIGRATIONS.length;
    const cleanPass = await runMigrations({ sqlClient: sql });
    assert.deepEqual([cleanPass.applied, cleanPass.skipped], [0, migCount], 'DB must be restored to clean canonical checksums');
  }
}

async function proveTightenedCheckConstraints(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWs(tx, `chk-${Date.now().toString(36)}`);

    // Tightened chk_nr_run_type: rejects retired 'watchlist_poll'/'snowball' & bogus values; accepts 3 canonical run types
    for (const [idx, badType] of ['watchlist_poll', 'snowball', 'legacy_unknown'].entries()) {
      await assertCheck23514(tx, `sp_nr_bad_${idx}`, 'chk_nr_run_type', (sp) => sp`
        INSERT INTO public.newborn_runs (workspace_id, run_type, status)
        VALUES (${wid}, ${badType}, 'queued');
      `);
    }
    for (const okType of ['discovery', 'auto_cycle', 'scheduled_rehunt']) {
      const [row] = await tx`
        INSERT INTO public.newborn_runs (workspace_id, run_type, status)
        VALUES (${wid}, ${okType}, 'queued')
        RETURNING run_type;
      `;
      assert.equal(row?.run_type, okType);
    }

    // chk_ws_taxonomy_refresh_days: accepts (0, 7, 14, 30); rejects 5, -1, 60 with 23514
    for (const okDays of [0, 7, 14, 30]) {
      const [row] = await tx`
        UPDATE public.workspace_settings
        SET taxonomy_refresh_days = ${okDays}
        WHERE workspace_id = ${wid}
        RETURNING taxonomy_refresh_days;
      `;
      assert.equal(Number(row?.taxonomy_refresh_days), okDays);
    }
    for (const [idx, badDays] of [5, -1, 60].entries()) {
      await assertCheck23514(tx, `sp_ws_tax_${idx}`, 'chk_ws_taxonomy_refresh_days', (sp) => sp`
        UPDATE public.workspace_settings
        SET taxonomy_refresh_days = ${badDays}
        WHERE workspace_id = ${wid};
      `);
    }
  });
}

export async function runMig014SchemaCleanSlatePg16Tests(sql) {
  await provePre014BackfillAndRunTypeNormalization(sql);
  await provePost014SchemaInventoryAndWireContract(sql);
  await proveForceReplayZeroAttnumChurn(sql);
  await proveSupersededChecksumAllowlistAndFailClosed(sql);
  await proveTightenedCheckConstraints(sql);
}
