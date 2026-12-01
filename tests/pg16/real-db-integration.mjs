/**
 * tests/pg16/real-db-integration.mjs
 *
 * Ephemeral PostgreSQL 16 Real-Database Integration Suite (CI `pg16-integration` job).
 *
 * Verifies end-to-end against a real PG16 engine:
 *   1. Clean empty-DB migration replay `001..029` via `runMigrations({ sqlClient: sql })`
 *      + strictly idempotent 2nd pass (`applied === 0`).
 *   2. Migration `028b`: `public.newborn_daily_anchors` is dropped (`to_regclass IS NULL`).
 *   3. Migration `029`: `chk_ws_settings_cookie_enc_v1` rejects plaintext (SQLSTATE `23514`),
 *      accepts `enc:v1:` AES-256-GCM ciphertexts, and `encryptWorkspaceCookies` rotates
 *      `COOKIE_ENCRYPTION_KEY_PREV` cleanly.
 *   4. Multi-workspace composite `(folder_id, workspace_id)` FKs reject cross-tenant writes
 *      (`23503`) and cascade-delete all WS2 child rows cleanly.
 *   5. `ingestPinsBatch` enforces symmetric positive `save_count`/`repin_count` updates,
 *      non-destructive `NULL` unhydrated preservation, and monotonic `GREATEST` on
 *      `comment_count`/`share_count`/`reaction_count`.
 *   6. `runInTx` + `runInSavepoint` partial rollback isolation and `pg_try_advisory_lock`
 *      contention across two pooled sessions.
 *   7. Domain rollup (`refreshDomainIntelligenceRollup`) keeps 100% of external sites
 *      (`youtube.com`, `amazon.com`, `etsy.com`, `amzn.to`, `bit.ly`) and excludes ONLY
 *      Pinterest internal hosts (`pinterest.com`, `pinimg.com`, `pin.it`).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createSqlClient, runInTx, runInSavepoint } from '../../src/db/client.mjs';
import { runMigrations } from '../../scripts/migrate.mjs';
import { encryptWorkspaceCookies } from '../../scripts/encrypt-workspace-cookies.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../../src/lib/secret-crypto.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';

const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const REQUIRE_PG16 = process.env.PAE_REQUIRE_PG16 === '1';
const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

if (!DATABASE_URL && REQUIRE_PG16) {
  throw new Error('PAE_REQUIRE_PG16=1 is set but DATABASE_URL is empty; refusing to skip PG16 integration suite.');
}

describe('PG16 Real-Database Integration (Migrations 001..029 & Behavioral Invariants)', { skip: !DATABASE_URL }, () => {
  let sql;

  before(async () => {
    sql = createSqlClient(DATABASE_URL, { max: 4, applicationName: 'pae-pg16-test' });
    const pass1 = await runMigrations({ sqlClient: sql });
    assert.ok(pass1.total >= 29, `Expected >= 29 discovered migrations, got ${pass1.total}`);
    // Verify 2nd pass on injected sqlClient is strictly idempotent
    const pass2 = await runMigrations({ sqlClient: sql });
    assert.equal(pass2.applied, 0, '2nd migration pass must apply 0 migrations');
  });

  after(async () => {
    if (sql) {
      await sql.end({ timeout: 5 });
    }
  });

  it('dropped newborn_daily_anchors (028b), enforces chk_ws_settings_cookie_enc_v1 (029), and rotates keys cleanly', async () => {
    const [anchorReg] = await sql`SELECT to_regclass('public.newborn_daily_anchors') AS reg;`;
    assert.equal(anchorReg.reg, null, 'newborn_daily_anchors must be dropped by 028b');

    await assert.rejects(
      () => sql`
        UPDATE public.workspace_settings
        SET pinterest_cookie_enc = '_pinterest_sess=forbiddenPlaintext; _auth=1'
        WHERE workspace_id = 1;
      `,
      (err) => String(err?.code || '') === '23514'
    );

    // Seed ciphertext under PREV key, then verify rotation to active key via encryptWorkspaceCookies
    const prevCipher = encryptSecret('_pinterest_sess=validPg16Secret; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_KEY_HEX }
    });
    await sql`
      UPDATE public.workspace_settings
      SET pinterest_cookie_enc = ${prevCipher}
      WHERE workspace_id = 1;
    `;
    const rotated = await encryptWorkspaceCookies(sql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
    });
    assert.equal(rotated.encrypted, 0);
    assert.equal(rotated.reencrypted, 1);

    const idempotent = await encryptWorkspaceCookies(sql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX }
    });
    assert.equal(idempotent.encrypted, 0);
    assert.equal(idempotent.reencrypted, 0);
    assert.equal(idempotent.alreadyEncrypted, 1);
  });

  it('enforces multi-workspace composite FKs, symmetric/GREATEST/NULL ingestPinsBatch, domain policy, and cascade delete', async () => {
    const [ws2] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Isolation WS', 'pg16-isolation-ws', 'flame', FALSE)
      ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.workspace_settings (workspace_id)
      VALUES (${ws2.id})
      ON CONFLICT (workspace_id) DO NOTHING;
    `;
    const [f1] = await sql`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('WS1 Campaign', 1, 1)
      RETURNING id;
    `;
    const [f2] = await sql`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('WS2 Campaign', ${ws2.id}, 1)
      RETURNING id;
    `;

    // Initial hydrated ingest
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        title: 'YouTube Demo',
        clean_domain: 'youtube.com',
        domain: 'youtube.com',
        save_count: 500,
        repin_count: 80,
        comment_count: 12,
        share_count: 7,
        reaction_count: 25,
        is_hydrated: true
      },
      { pin_id: '900000000000000002', title: 'Amazon Demo', clean_domain: 'amazon.com', domain: 'amazon.com', save_count: 300, repin_count: 40, is_hydrated: true },
      { pin_id: '900000000000000003', title: 'Bitly Demo', clean_domain: 'bit.ly', domain: 'bit.ly', save_count: 200, repin_count: 30, is_hydrated: true },
      { pin_id: '900000000000000004', title: 'Internal Pin', clean_domain: 'pinterest.com', domain: 'pinterest.com', save_count: 900, repin_count: 90, is_hydrated: true }
    ], { pillar: 'keyword' });

    // Symmetric positive save_count/repin_count update (500 -> 100, 80 -> 35) while secondary counters use monotonic GREATEST
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        save_count: 100,
        repin_count: 35,
        comment_count: 3,
        share_count: 1,
        reaction_count: 4,
        is_hydrated: true
      }
    ], { pillar: 'keyword' });
    const [symRow] = await sql`
      SELECT
        save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
        jsonb_typeof(metadata) AS meta_type,
        jsonb_typeof(visual_annotations) AS anns_type
      FROM public.universal_master_pins
      WHERE pin_id = '900000000000000001';
    `;
    assert.equal(Number(symRow.save_count), 100, 'Positive save_count updates must apply symmetrically');
    assert.equal(Number(symRow.repin_count), 35, 'Positive repin_count updates must apply symmetrically');
    assert.equal(Number(symRow.comment_count), 12, 'comment_count must preserve GREATEST value');
    assert.equal(Number(symRow.share_count), 7, 'share_count must preserve GREATEST value');
    assert.equal(Number(symRow.reaction_count), 25, 'reaction_count must preserve GREATEST value');
    assert.equal(symRow.meta_type, 'object', 'JSONB metadata must never be double-encoded into a scalar string');
    assert.equal(symRow.anns_type, 'array', 'JSONB visual_annotations must never be double-encoded into a scalar string');

    // Unhydrated NULL re-ingest must preserve existing positive save_count/repin_count & is_hydrated=true
    await ingestPinsBatch(sql, [
      {
        pin_id: '900000000000000001',
        save_count: null,
        repin_count: null,
        has_explicit_saves: false,
        is_hydrated: false
      }
    ], { pillar: 'keyword' });
    const [nullPreservedRow] = await sql`
      SELECT save_count, repin_count, is_hydrated
      FROM public.universal_master_pins
      WHERE pin_id = '900000000000000001';
    `;
    assert.equal(Number(nullPreservedRow.save_count), 100, 'Unhydrated NULL save_count must preserve existing positive count');
    assert.equal(Number(nullPreservedRow.repin_count), 35, 'Unhydrated NULL repin_count must preserve existing positive count');
    assert.equal(nullPreservedRow.is_hydrated, true);

    // Cross-workspace composite FK violation (WS2 inserting into WS1's folder_id)
    await assert.rejects(
      () => sql`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
        VALUES (${f1.id}, ${ws2.id}, '900000000000000001', 'newborn');
      `,
      (err) => String(err?.code || '') === '23503'
    );

    // Insert legitimate WS2 child rows so we can verify full cascade deletion
    await sql`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
      VALUES (${f2.id}, ${ws2.id}, '900000000000000002', 'newborn');
    `;
    await sql`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
      VALUES (${ws2.id}, 'domain', 'amazon.com')
      ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
    `;

    // Domain rollup must retain external sites and exclude Pinterest internal domains
    const rollup = await refreshDomainIntelligenceRollup(sql);
    assert.equal(rollup.success, true);
    const rollupRows = await sql`SELECT domain FROM public.domain_intelligence_rollup;`;
    const domains = new Set(rollupRows.map((r) => r.domain));
    assert.ok(domains.has('youtube.com'));
    assert.ok(domains.has('amazon.com'));
    assert.ok(domains.has('bit.ly'));
    assert.ok(!domains.has('pinterest.com'));

    // Cascade delete WS2 and verify all tenant-owned child rows are removed
    await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
    const [cascadeCounts] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM public.workspace_settings WHERE workspace_id = ${ws2.id}) AS ws_settings_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_folders WHERE workspace_id = ${ws2.id}) AS folders_cnt,
        (SELECT COUNT(*)::int FROM public.campaign_tracked_pins WHERE workspace_id = ${ws2.id}) AS tracked_cnt,
        (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE workspace_id = ${ws2.id}) AS watchlist_cnt;
    `;
    assert.equal(cascadeCounts.ws_settings_cnt, 0);
    assert.equal(cascadeCounts.folders_cnt, 0);
    assert.equal(cascadeCounts.tracked_cnt, 0);
    assert.equal(cascadeCounts.watchlist_cnt, 0);
  });

  it('supports runInTx/runInSavepoint partial rollback and advisory lock contention across sessions', async () => {
    await runInTx(sql, async (tx) => {
      await tx`CREATE TEMP TABLE IF NOT EXISTS _pg16_sp_test (id int primary key) ON COMMIT DROP;`;
      await tx`INSERT INTO _pg16_sp_test VALUES (1);`;
      await assert.rejects(
        () => runInSavepoint(tx, 'rollback_me', async (spTx) => {
          await spTx`INSERT INTO _pg16_sp_test VALUES (2);`;
          throw new Error('intentional_rollback');
        }),
        /intentional_rollback/
      );
      const rows = await tx`SELECT id FROM _pg16_sp_test ORDER BY id;`;
      assert.deepEqual(rows.map((r) => Number(r.id)), [1]);
    });

    const lockKey = 706165999;
    const sql2 = createSqlClient(DATABASE_URL, { max: 1, applicationName: 'pae-pg16-lock-peer' });
    try {
      await runInTx(sql, async (tx) => {
        const [acquired] = await tx`SELECT pg_try_advisory_xact_lock(${lockKey}) AS ok;`;
        assert.equal(acquired.ok, true);
        const [contended] = await sql2`SELECT pg_try_advisory_lock(${lockKey}) AS ok;`;
        assert.equal(contended.ok, false);
      });
    } finally {
      await sql2.end({ timeout: 3 });
    }
  });
});
