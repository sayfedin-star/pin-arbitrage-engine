/**
 * tests/pg16/helpers/pr40-domain-backoff-and-age-ssot-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #40 Pillar 4 (<= 490 NL, 0 node:fs):
 *  1. Migration 006 `--force` idempotency + no-op replay, 45/0/4/4/7 sacred schema counts,
 *     strictly PK-only `domain_facts` (`fillfactor=80`, 0 secondary indexes), 4 backoff columns,
 *     `age_status` dropped, and `23514` CHECK proofs on `chk_df_whois_fail_count_nonneg` & `chk_df_ads_fail_count_nonneg`.
 *  2. Exponential backoff ladder (`1->24h`, `2->72h`, `3->7d`, `>=4->30d`) for WHOIS (`failed`) and
 *     ads.txt (`failed` + `protected`), batched upserts, due-query & fast-path suppression.
 *  3. Sacred Non-Overwrite Law resets backoff (`0 / NULL`) on resolved WHOIS, resolved ads display network,
 *     and `not_found` (`affiliate_only`).
 *  4. Manual `forceRefresh: true` failure is non-escalating (new row -> `0 / NULL`; existing row -> preserves
 *     `fail_count` & `retry_after`), while manual `forceRefresh: true` success within 2 minutes clears backoff.
 *  5. 100% API wire parity for `age_status`: `lookup_status='pending'` projects wire `age_status='unchecked'`
 *     across leaderboard, pinned domains, pin dossier, and domain dossier fast-path.
 */

import assert from 'node:assert/strict';

import { runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { sqlFrag, execComposedSql } from '../../../src/lib/sql-fragments.mjs';
import { buildWorkspaceExternalDomainsCteSql, buildWhoisDueWhereFrag, buildAdsDueWhereFrag } from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';
import { fetchAndCacheDomainAge } from '../../../src/modules/domains/whois-resolver.mjs';
import { loadDomainFactsWhoisBatchSql, upsertDomainFactsWhoisBatchSql } from '../../../src/modules/domains/whois-batch-upsert.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../../src/modules/domains/ad-network-fetcher.mjs';
import { upsertDomainFactsAdsBatchSql } from '../../../src/modules/domains/domain-facts-batch-upsert.mjs';
import { fetchDomainRollupFastPath } from '../../../src/modules/domains/dossier-facts-enrich.mjs';
import { listDomainsIntelligenceFast, refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { pinDomainToFolder, listFolderPinnedDomains } from '../../../src/modules/keywords/folders-pruning.mjs';
import { loadPinMasterAndDomainSummary, buildDomainSummaryPayload } from '../../../src/modules/pins/dossier-domain-summary.mjs';
import { probeDomainsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { _resetManualEnrichCooldownForTest } from '../../../src/routes/domains-enrichment-routes.mjs';
import { TEST_API_KEY, makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr40_rollback__');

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

async function createIsolatedWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR40 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

function assertHoursBetween(actualHours, minH, maxH, label) {
  assert.ok(
    Number.isFinite(actualHours) && actualHours >= minH && actualHours <= maxH,
    `${label}: expected hours in [${minH}, ${maxH}], got ${actualHours}`
  );
}

async function countDue(tx, wid) {
  const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
  const wWhere = buildWhoisDueWhereFrag({ forceRefresh: false });
  const aWhere = buildAdsDueWhereFrag({ forceRefresh: false });
  const [wRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${wWhere};`);
  const [aRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${aWhere};`);
  return { whoisDue: Number(wRow?.cnt || 0), adsDue: Number(aRow?.cnt || 0) };
}

async function proveMigration006SchemaAndConstraints(sql) {
  const forcePass = await runMigrations({ sqlClient: sql, force: true });
  assert.equal(forcePass.applied, CANONICAL_V6_MIGRATIONS.length);
  const noopPass = await runMigrations({ sqlClient: sql });
  assert.equal(noopPass.applied, 0);

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      (SELECT ARRAY_AGG(indexname ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'domain_facts') AS df_indexes,
      (SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'domain_facts') AS df_reloptions;
  `;
  assert.deepEqual([inv.tables, inv.matviews, inv.migrations], [EXPECTED_V6_BASE_TABLE_COUNT, 0, CANONICAL_V6_MIGRATIONS.length]);
  assert.deepEqual(inv.df_indexes, ['domain_facts_pkey'], 'domain_facts must remain strictly PK-only (0 secondary indexes)');
  assert.ok((inv.df_reloptions || []).includes('fillfactor=80'), 'domain_facts must keep fillfactor=80');

  const cols = await sql`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'domain_facts'
      AND column_name IN ('whois_fail_count', 'ads_fail_count', 'whois_retry_after', 'ads_retry_after', 'age_status')
    ORDER BY column_name ASC;
  `;
  const byCol = Object.fromEntries(cols.map((c) => [c.column_name, c]));
  assert.equal(byCol.age_status, undefined, 'domain_facts.age_status must be dropped by Migration 006');
  assert.equal(byCol.whois_fail_count?.data_type, 'smallint');
  assert.equal(byCol.whois_fail_count?.is_nullable, 'NO');
  assert.equal(byCol.ads_fail_count?.data_type, 'smallint');
  assert.equal(byCol.ads_fail_count?.is_nullable, 'NO');
  assert.equal(byCol.whois_retry_after?.data_type, 'timestamp with time zone');
  assert.equal(byCol.ads_retry_after?.data_type, 'timestamp with time zone');

  const chkRows = await sql`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.domain_facts'::regclass
      AND conname IN ('chk_df_whois_fail_count_nonneg', 'chk_df_ads_fail_count_nonneg')
    ORDER BY conname ASC;
  `;
  assert.deepEqual(chkRows.map((r) => r.conname), ['chk_df_ads_fail_count_nonneg', 'chk_df_whois_fail_count_nonneg']);

  await withRolledBackTx(sql, async (tx) => {
    await assert.rejects(
      () => runInSavepoint(tx, 'sp_pr40_wneg', (sp) => sp`INSERT INTO public.domain_facts (domain, whois_fail_count) VALUES ('pr40-neg-w.com', -1);`),
      (err) => String(err?.code || '') === '23514'
    );
    await assert.rejects(
      () => runInSavepoint(tx, 'sp_pr40_aneg', (sp) => sp`INSERT INTO public.domain_facts (domain, ads_fail_count) VALUES ('pr40-neg-a.com', -1);`),
      (err) => String(err?.code || '') === '23514'
    );
  });
}

async function proveExponentialLadderSacredAndForceRefresh(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `backoff-${suffix}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'PR40 Camp', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr40 kw ${suffix}`}, ${`pr40-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;

    const doms = [
      'pr40-whois-ladder.com',
      'pr40-ads-ladder.com',
      'pr40-force-new.com',
      'pr40-sacred-whois.com',
      'pr40-sacred-ads.com',
      'pr40-pending-wire.com'
    ];
    for (let i = 0; i < doms.length; i += 1) {
      const pid = `99984000000000000${i + 1}`;
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES (${pid}, 'PR40 Pin', ${doms[i]}, ${doms[i]}, ${`https://${doms[i]}/p`}, 300, TRUE, FALSE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pid}, ${i + 1}, FALSE);`;
    }

    // 1. WHOIS exponential backoff ladder: 1->24h, 2->72h, 3->7d (168h), 4->30d (720h), 5->30d (720h)
    const whoisSteps = [[1, 23.5, 24.5], [2, 71.5, 72.5], [3, 167.5, 168.5], [4, 719.5, 720.5], [5, 719.5, 720.5]];
    for (const [expectedCount, minH, maxH] of whoisSteps) {
      if (expectedCount > 1) await tx`UPDATE public.domain_facts SET whois_retry_after = NOW() - INTERVAL '1 minute' WHERE domain = 'pr40-whois-ladder.com';`;
      await fetchAndCacheDomainAge(tx, 'pr40-whois-ladder.com', { workspaceId: wid, throwOnDbError: true, resolveDatesFn: async () => ({ created: null }) });
      const [row] = await tx`SELECT lookup_status, whois_fail_count, EXTRACT(EPOCH FROM (whois_retry_after - NOW())) / 3600.0 AS retry_hours FROM public.domain_facts WHERE domain = 'pr40-whois-ladder.com';`;
      assert.equal(row.lookup_status, 'failed');
      assert.equal(Number(row.whois_fail_count), expectedCount);
      assertHoursBetween(Number(row.retry_hours), minH, maxH, `WHOIS fail #${expectedCount}`);
    }

    // Manual forceRefresh: true failure on existing row preserves fail_count=5 & original retry_after
    const [beforeForceW] = await tx`SELECT whois_fail_count, whois_retry_after FROM public.domain_facts WHERE domain = 'pr40-whois-ladder.com';`;
    await fetchAndCacheDomainAge(tx, 'pr40-whois-ladder.com', { workspaceId: wid, forceRefresh: true, throwOnDbError: true, resolveDatesFn: async () => ({ created: null }) });
    const [afterForceW] = await tx`SELECT whois_fail_count, whois_retry_after FROM public.domain_facts WHERE domain = 'pr40-whois-ladder.com';`;
    assert.equal(Number(afterForceW.whois_fail_count), Number(beforeForceW.whois_fail_count));
    assert.equal(new Date(afterForceW.whois_retry_after).toISOString(), new Date(beforeForceW.whois_retry_after).toISOString());

    // Batched WHOIS pre-load respects whois_retry_after > NOW()
    const batchMap = await loadDomainFactsWhoisBatchSql(tx, ['pr40-whois-ladder.com']);
    assert.equal(batchMap.get('pr40-whois-ladder.com')?.whois_is_fresh, true);
    assert.equal(Number(batchMap.get('pr40-whois-ladder.com')?.whois_fail_count), 5);

    // Manual forceRefresh: true SUCCESS within 2 minutes immediately clears whois_fail_count=0 & whois_retry_after=NULL
    await fetchAndCacheDomainAge(tx, 'pr40-whois-ladder.com', { workspaceId: wid, forceRefresh: true, throwOnDbError: true, resolveDatesFn: async () => ({ created: '2018-04-01T00:00:00.000Z', source: 'verisign' }) });
    const [clearedW] = await tx`SELECT lookup_status, whois_fail_count, whois_retry_after FROM public.domain_facts WHERE domain = 'pr40-whois-ladder.com';`;
    assert.deepEqual([clearedW.lookup_status, Number(clearedW.whois_fail_count), clearedW.whois_retry_after], ['resolved', 0, null]);

    // 2. ads.txt exponential backoff ladder alternating failed & protected: 1->24h, 2->72h, 3->7d, 4->30d
    const adsSteps = [[1, 'failed', 23.5, 24.5], [2, 'protected', 71.5, 72.5], [3, 'failed', 167.5, 168.5], [4, 'protected', 719.5, 720.5]];
    for (const [expectedCount, outcomeStatus, minH, maxH] of adsSteps) {
      if (expectedCount > 1) await tx`UPDATE public.domain_facts SET ads_retry_after = NOW() - INTERVAL '1 minute' WHERE domain = 'pr40-ads-ladder.com';`;
      await fetchAndCacheDomainAdNetwork(tx, 'pr40-ads-ladder.com', { workspaceId: wid, throwOnDbError: true, fetchAdsTxtFn: async () => ({ ok: false, status: outcomeStatus, content: '' }) });
      const [row] = await tx`SELECT ad_network, ads_fail_count, EXTRACT(EPOCH FROM (ads_retry_after - NOW())) / 3600.0 AS retry_hours FROM public.domain_facts WHERE domain = 'pr40-ads-ladder.com';`;
      assert.equal(row.ad_network, outcomeStatus);
      assert.equal(Number(row.ads_fail_count), expectedCount);
      assertHoursBetween(Number(row.retry_hours), minH, maxH, `ads ${outcomeStatus} #${expectedCount}`);
    }

    // Dossier fast-path respects 30d ads_retry_after even if ads_checked_at is 48h old
    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '48 hours' WHERE domain = 'pr40-ads-ladder.com';`;
    const fpBackoff = await fetchDomainRollupFastPath(tx, 'pr40-ads-ladder.com');
    assert.equal(fpBackoff.adInfo.needs_enrichment, undefined, 'Fast-path must suppress needs_enrichment during 30d ads backoff');

    // Manual forceRefresh: true protected failure preserves ads_fail_count=4 & retry_after
    const [beforeForceA] = await tx`SELECT ads_fail_count, ads_retry_after FROM public.domain_facts WHERE domain = 'pr40-ads-ladder.com';`;
    await fetchAndCacheDomainAdNetwork(tx, 'pr40-ads-ladder.com', { workspaceId: wid, forceRefresh: true, throwOnDbError: true, fetchAdsTxtFn: async () => ({ ok: false, status: 'protected', content: '' }) });
    const [afterForceA] = await tx`SELECT ads_fail_count, ads_retry_after FROM public.domain_facts WHERE domain = 'pr40-ads-ladder.com';`;
    assert.equal(Number(afterForceA.ads_fail_count), Number(beforeForceA.ads_fail_count));
    assert.equal(new Date(afterForceA.ads_retry_after).toISOString(), new Date(beforeForceA.ads_retry_after).toISOString());

    // Manual forceRefresh: true not_found (affiliate_only) within 2 minutes resets ads_fail_count=0, ads_retry_after=NULL
    await fetchAndCacheDomainAdNetwork(tx, 'pr40-ads-ladder.com', { workspaceId: wid, forceRefresh: true, throwOnDbError: true, fetchAdsTxtFn: async () => ({ ok: true, status: 'not_found', httpStatus: 404, content: '' }) });
    const [clearedA] = await tx`SELECT ad_network, ads_fail_count, ads_retry_after FROM public.domain_facts WHERE domain = 'pr40-ads-ladder.com';`;
    assert.deepEqual([clearedA.ad_network, Number(clearedA.ads_fail_count), clearedA.ads_retry_after], ['affiliate_only', 0, null]);

    // 3. Brand-new row with forceRefresh: true failure inserts fail_count=0, retry_after=NULL
    await fetchAndCacheDomainAge(tx, 'pr40-force-new.com', {
      workspaceId: wid, forceRefresh: true, throwOnDbError: true, resolveDatesFn: async () => ({ created: null })
    });
    await fetchAndCacheDomainAdNetwork(tx, 'pr40-force-new.com', {
      workspaceId: wid, forceRefresh: true, throwOnDbError: true, fetchAdsTxtFn: async () => ({ ok: false, status: 'protected', content: '' })
    });
    const [forceNewRow] = await tx`SELECT whois_fail_count, whois_retry_after, ads_fail_count, ads_retry_after FROM public.domain_facts WHERE domain = 'pr40-force-new.com';`;
    assert.deepEqual([Number(forceNewRow.whois_fail_count), forceNewRow.whois_retry_after, Number(forceNewRow.ads_fail_count), forceNewRow.ads_retry_after], [0, null, 0, null]);

    // 4. Sacred Non-Overwrite via batched upserts preserves resolved WHOIS & ads and resets backoff to 0/NULL
    await fetchAndCacheDomainAge(tx, 'pr40-sacred-whois.com', {
      workspaceId: wid, throwOnDbError: true, resolveDatesFn: async () => ({ created: '2016-01-01T00:00:00.000Z', source: 'verisign' })
    });
    await upsertDomainFactsWhoisBatchSql(tx, [{ domain: 'pr40-sacred-whois.com', lookup_status: 'failed' }], { forceRefresh: false });
    const [sacredW] = await tx`SELECT lookup_status, whois_fail_count, whois_retry_after FROM public.domain_facts WHERE domain = 'pr40-sacred-whois.com';`;
    assert.deepEqual([sacredW.lookup_status, Number(sacredW.whois_fail_count), sacredW.whois_retry_after], ['resolved', 0, null]);

    await fetchAndCacheDomainAdNetwork(tx, 'pr40-sacred-ads.com', {
      workspaceId: wid, throwOnDbError: true,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'managerdomain=mediavine.com\ngoogle.com, pub-1111111111111111, DIRECT\n' })
    });
    await upsertDomainFactsAdsBatchSql(tx, [{ domain: 'pr40-sacred-ads.com', ad_network: 'protected', ads_txt_status: 'protected' }], { forceRefresh: false });
    const [sacredA] = await tx`SELECT ad_network, ads_fail_count, ads_retry_after FROM public.domain_facts WHERE domain = 'pr40-sacred-ads.com';`;
    assert.deepEqual([sacredA.ad_network, Number(sacredA.ads_fail_count), sacredA.ads_retry_after], ['mediavine', 0, null]);

    // 5. Wire parity for lookup_status='pending' -> age_status='unchecked' across all readers + due-probe parity
    await tx`
      INSERT INTO public.domain_facts (domain, lookup_status, ad_network, ads_txt_status, whois_checked_at, ads_checked_at)
      VALUES ('pr40-pending-wire.com', 'pending', 'mediavine', 'resolved', NOW(), NOW())
      ON CONFLICT (domain) DO UPDATE SET lookup_status = 'pending', ad_network = 'mediavine', whois_checked_at = NOW(), ads_checked_at = NOW();
    `;
    await refreshDomainIntelligenceRollup(tx, { workspaceId: wid, throwOnError: true });
    const lb = await listDomainsIntelligenceFast(tx, { workspaceId: wid, allowBackgroundRefresh: false, limit: 20 });
    const pendRow = lb.domains.find((d) => d.domain === 'pr40-pending-wire.com');
    assert.equal(pendRow?.age_status, 'unchecked', 'Leaderboard must project lookup_status=pending as age_status=unchecked');
    assert.ok(lb.missing_age_domains.includes('pr40-pending-wire.com'));

    await pinDomainToFolder(tx, folder.id, 'pr40-pending-wire.com', '', { workspaceId: wid });
    const pinned = await listFolderPinnedDomains(tx, folder.id, { workspaceId: wid });
    assert.equal(pinned.find((d) => d.domain === 'pr40-pending-wire.com')?.age_status, 'unchecked');

    const { pin: pinRow } = await loadPinMasterAndDomainSummary(tx, '999840000000000006', wid);
    const domSummary = buildDomainSummaryPayload({ pin: pinRow });
    assert.deepEqual([domSummary.facts?.lookup_status, domSummary.facts?.age_status], ['pending', 'unchecked']);

    const fpPend = await fetchDomainRollupFastPath(tx, 'pr40-pending-wire.com');
    assert.deepEqual([fpPend.ageInfo.lookup_status, fpPend.ageInfo.age_status], ['pending', 'unchecked']);

    // Verify due queries respect backoff window (mark all remaining domains resolved/backed-off and assert 0 due)
    await tx`UPDATE public.domain_facts SET whois_retry_after = CASE WHEN lookup_status = 'failed' THEN NOW() + INTERVAL '72 hours' ELSE NULL END, ads_retry_after = CASE WHEN ad_network IN ('failed', 'protected') THEN NOW() + INTERVAL '72 hours' ELSE NULL END, whois_checked_at = NOW(), ads_checked_at = NOW() WHERE domain = ANY(${doms}::text[]);`;
    await tx`UPDATE public.domain_facts SET lookup_status = 'failed', whois_fail_count = 2, whois_retry_after = NOW() + INTERVAL '72 hours', whois_checked_at = NOW() - INTERVAL '48 hours' WHERE domain = 'pr40-pending-wire.com';`;
    await tx`UPDATE public.domain_facts SET ad_network = 'mediavine', ads_txt_status = 'resolved', ads_checked_at = NOW() WHERE domain IN ('pr40-whois-ladder.com', 'pr40-sacred-whois.com');`;
    await tx`UPDATE public.domain_facts SET lookup_status = 'resolved', age_days = 500, domain_created_at = NOW() - INTERVAL '500 days', whois_checked_at = NOW() WHERE domain IN ('pr40-ads-ladder.com', 'pr40-sacred-ads.com');`;
    assert.deepEqual(await countDue(tx, wid), { whoisDue: 0, adsDue: 0 }, '72h backoff must hold due=0 past 48h checked_at');
    assert.equal((await probeDomainsDue(tx, { workspaceId: wid })).has_due, false);
  });
}

async function provePinAuthorizedEnrichBackoffInvariants(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `pin-auth-${suffix}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr40 pin ${suffix}`}, ${`pr40-pin-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    const pinId = '999840000000000099';
    const domain = 'pr40-pin-enrich-guard.com';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless)
      VALUES (${pinId}, 'PR40 Pin Enrich', ${domain}, ${domain}, ${`https://${domain}/p`}, 400, TRUE, FALSE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      VALUES (${wid}, ${kw.id}, ${pinId}, 1, FALSE);
    `;

    let whoisCalls = 0;
    let adsCalls = 0;
    let whoisRes = { created: null };
    let adsRes = { ok: false, status: 'protected', content: '' };
    const app = makeTestApp({
      sql: tx,
      env: {
        RESOLVE_DOMAIN_DATES: async () => { whoisCalls += 1; return whoisRes; },
        FETCH_ADS_TXT: async () => { adsCalls += 1; return adsRes; }
      }
    });
    const headers = makeWsHeaders(wid, { 'x-api-key': TEST_API_KEY });
    const readRow = async () => {
      const [r] = await tx`
        SELECT ctid::text AS ctid, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at,
               ad_network, ads_fail_count, ads_retry_after, ads_checked_at, updated_at,
               EXTRACT(EPOCH FROM (whois_retry_after - NOW())) / 3600.0 AS whois_h,
               EXTRACT(EPOCH FROM (ads_retry_after - NOW())) / 3600.0 AS ads_h
        FROM public.domain_facts WHERE domain = ${domain};
      `;
      return r;
    };
    const iso = (v) => (v ? new Date(v).toISOString() : null);

    _resetManualEnrichCooldownForTest();
    try {
      // 1. First failure on eligible pin domain via pin_id + force:false -> exactly fail_count=1 (~24h), NOT 2 (~72h)
      const r1 = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: false } });
      assert.equal(r1.statusCode, 200);
      assert.equal('_persistRow' in r1.json().age_info, false);
      assert.equal('_persistRow' in r1.json().ad_info, false);
      assert.deepEqual([whoisCalls, adsCalls], [1, 1]);
      const snap1 = await readRow();
      assert.deepEqual([Number(snap1.whois_fail_count), Number(snap1.ads_fail_count)], [1, 1]);
      assertHoursBetween(Number(snap1.whois_h), 23.5, 24.5, 'pin_id first WHOIS fail');
      assertHoursBetween(Number(snap1.ads_h), 23.5, 24.5, 'pin_id first ads fail');

      // 2. 3 repeated cache-hit pin_id + force:false calls -> 0 external calls, 0 escalation, 0 ctid/timestamp churn
      for (let i = 0; i < 3; i += 1) {
        const rRep = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: false } });
        assert.equal(rRep.statusCode, 200);
      }
      assert.deepEqual([whoisCalls, adsCalls], [1, 1], 'Cached pin_id enrich must not dial external providers');
      const snapCached = await readRow();
      assert.deepEqual(
        [snapCached.ctid, Number(snapCached.whois_fail_count), Number(snapCached.ads_fail_count), iso(snapCached.whois_retry_after), iso(snapCached.ads_retry_after), iso(snapCached.whois_checked_at), iso(snapCached.ads_checked_at), iso(snapCached.updated_at)],
        [snap1.ctid, 1, 1, iso(snap1.whois_retry_after), iso(snap1.ads_retry_after), iso(snap1.whois_checked_at), iso(snap1.ads_checked_at), iso(snap1.updated_at)]
      );

      // 3. Mixed cached/fresh: expire ONLY ads_retry_after -> WHOIS stays 1/unchanged, ads escalates 1->2 (~72h)
      await tx`UPDATE public.domain_facts SET ads_retry_after = NOW() - INTERVAL '1 minute' WHERE domain = ${domain};`;
      const rMixAds = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: false } });
      assert.equal(rMixAds.statusCode, 200);
      assert.deepEqual([whoisCalls, adsCalls], [1, 2]);
      const snapMixAds = await readRow();
      assert.deepEqual(
        [Number(snapMixAds.whois_fail_count), iso(snapMixAds.whois_retry_after), iso(snapMixAds.whois_checked_at), Number(snapMixAds.ads_fail_count)],
        [1, iso(snap1.whois_retry_after), iso(snap1.whois_checked_at), 2]
      );
      assertHoursBetween(Number(snapMixAds.ads_h), 71.5, 72.5, 'pin_id mixed ads fail #2');

      // 4. Reverse mixed: expire ONLY whois_retry_after -> ads stays 2/unchanged, WHOIS escalates 1->2 (~72h)
      await tx`UPDATE public.domain_facts SET whois_retry_after = NOW() - INTERVAL '1 minute' WHERE domain = ${domain};`;
      const rMixWhois = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: false } });
      assert.equal(rMixWhois.statusCode, 200);
      assert.deepEqual([whoisCalls, adsCalls], [2, 2]);
      const snapMixWhois = await readRow();
      assert.deepEqual(
        [Number(snapMixWhois.whois_fail_count), Number(snapMixWhois.ads_fail_count), iso(snapMixWhois.ads_retry_after), iso(snapMixWhois.ads_checked_at)],
        [2, 2, iso(snapMixAds.ads_retry_after), iso(snapMixAds.ads_checked_at)]
      );
      assertHoursBetween(Number(snapMixWhois.whois_h), 71.5, 72.5, 'pin_id mixed WHOIS fail #2');

      // 5. Manual pin_id + force:true failure is non-escalating; subsequent force:true success clears both to 0/NULL
      const rForceFail = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: true } });
      assert.equal(rForceFail.statusCode, 200);
      assert.deepEqual([whoisCalls, adsCalls], [3, 3]);
      const snapForceFail = await readRow();
      assert.deepEqual(
        [Number(snapForceFail.whois_fail_count), iso(snapForceFail.whois_retry_after), Number(snapForceFail.ads_fail_count), iso(snapForceFail.ads_retry_after)],
        [2, iso(snapMixWhois.whois_retry_after), 2, iso(snapMixAds.ads_retry_after)]
      );

      whoisRes = { created: '2017-05-01T00:00:00.000Z', source: 'verisign' };
      adsRes = { ok: true, status: 'resolved', content: 'managerdomain=mediavine.com\ngoogle.com, pub-1111111111111111, DIRECT\n' };
      const rForceOk = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain, pin_id: pinId, force: true } });
      assert.equal(rForceOk.statusCode, 200);
      const snapCleared = await readRow();
      assert.deepEqual(
        [snapCleared.lookup_status, Number(snapCleared.whois_fail_count), snapCleared.whois_retry_after, snapCleared.ad_network, Number(snapCleared.ads_fail_count), snapCleared.ads_retry_after],
        ['resolved', 0, null, 'mediavine', 0, null]
      );
    } finally {
      _resetManualEnrichCooldownForTest();
      await app.close();
    }
  });
}

async function proveP2FromCacheFreezeAndHotConcurrencyGuard(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `p2-conc-${suffix}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr40 p2 ${suffix}`}, ${`pr40-p2-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    const specs = [
      ['999840000000000101', 'pr40-p2-freeze-w.com'],
      ['999840000000000102', 'pr40-p2-freeze-a.com'],
      ['999840000000000103', 'pr40-p2-hot-wres.com'],
      ['999840000000000104', 'pr40-p2-hot-ares.com']
    ];
    for (let i = 0; i < specs.length; i += 1) {
      const [pid, dom] = specs[i];
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES (${pid}, 'PR40 P2 Pin', ${dom}, ${dom}, ${`https://${dom}/p`}, 350, TRUE, FALSE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pid}, ${i + 1}, FALSE);`;
    }
    const iso = (v) => (v ? new Date(v).toISOString() : null);
    let resolveHook = async () => ({ created: null });
    let adsHook = async () => ({ ok: false, status: 'protected', content: '' });
    const app = makeTestApp({ sql: tx, env: { RESOLVE_DOMAIN_DATES: (...a) => resolveHook(...a), FETCH_ADS_TXT: (...a) => adsHook(...a) } });
    const headers = makeWsHeaders(wid, { 'x-api-key': TEST_API_KEY });
    _resetManualEnrichCooldownForTest();
    try {
      // P2 #1a: Mixed cached WHOIS + uncached ads.txt must NOT overwrite concurrent DB update on ANY WHOIS column
      const [pidW, domW] = specs[0];
      await tx`INSERT INTO public.domain_facts (domain, domain_created_at, updated_at_whois, domain_expires_at, age_days, age_years, lookup_source, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at, ad_network, ads_txt_status, ads_fail_count, ads_retry_after, ads_checked_at) VALUES (${domW}, '2020-01-01T00:00:00Z', '2024-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 2000, 5.48, 'rdap', 'resolved', 0, NULL, NOW(), 'failed', 'failed', 1, NOW() - INTERVAL '1 minute', NOW() - INTERVAL '25 hours');`;
      let concW = null;
      adsHook = async () => {
        [concW] = await tx`UPDATE public.domain_facts SET domain_created_at = '2012-06-15T00:00:00Z', updated_at_whois = '2026-06-01T00:00:00Z', domain_expires_at = '2032-06-15T00:00:00Z', age_days = 5200, age_years = 14.24, lookup_source = 'verisign', lookup_status = 'resolved', whois_fail_count = 0, whois_retry_after = NULL, whois_checked_at = NOW() + INTERVAL '5 seconds' WHERE domain = ${domW} RETURNING domain_created_at, updated_at_whois, domain_expires_at, age_days, age_years, lookup_source, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at;`;
        return { ok: true, status: 'resolved', content: 'managerdomain=mediavine.com\ngoogle.com, pub-1111111111111111, DIRECT\n' };
      };
      const rFreezeW = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain: domW, pin_id: pidW, force: false } });
      assert.equal(rFreezeW.statusCode, 200);
      const [afterW] = await tx`SELECT * FROM public.domain_facts WHERE domain = ${domW};`;
      assert.deepEqual(
        [iso(afterW.domain_created_at), iso(afterW.updated_at_whois), iso(afterW.domain_expires_at), Number(afterW.age_days), Number(afterW.age_years), afterW.lookup_source, afterW.lookup_status, Number(afterW.whois_fail_count), afterW.whois_retry_after, iso(afterW.whois_checked_at), afterW.ad_network],
        [iso(concW.domain_created_at), iso(concW.updated_at_whois), iso(concW.domain_expires_at), 5200, 14.24, 'verisign', 'resolved', 0, null, iso(concW.whois_checked_at), 'mediavine']
      );

      // P2 #1b: Mixed cached ads.txt + uncached WHOIS must NOT overwrite concurrent DB update on ANY ads column
      const [pidA, domA] = specs[1];
      await tx`INSERT INTO public.domain_facts (domain, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at, ad_network, ad_manager_domain, primary_pub_id, ads_txt_status, raw_header_snippet, ads_fail_count, ads_retry_after, ads_checked_at) VALUES (${domA}, 'failed', 1, NOW() - INTERVAL '1 minute', NOW() - INTERVAL '25 hours', 'mediavine', 'mediavine.com', 'pub-1111', 'resolved', 'old-mv', 0, NULL, NOW());`;
      let concA = null;
      resolveHook = async () => {
        [concA] = await tx`UPDATE public.domain_facts SET ad_network = 'raptive', ad_manager_domain = 'cafemedia.com', primary_pub_id = 'pub-9999', previous_ad_network = 'mediavine', ad_switched_at = '2026-11-01T00:00:00Z', ad_network_history = '[{"from_network":"mediavine","to_network":"raptive"}]'::jsonb, ads_txt_status = 'resolved', raw_header_snippet = 'raptive-live', ads_fail_count = 0, ads_retry_after = NULL, ads_checked_at = NOW() + INTERVAL '5 seconds' WHERE domain = ${domA} RETURNING ad_network, ad_manager_domain, primary_pub_id, previous_ad_network, ad_switched_at, ad_network_history, ads_txt_status, raw_header_snippet, ads_fail_count, ads_retry_after, ads_checked_at;`;
        return { created: '2015-03-01T00:00:00.000Z', source: 'verisign' };
      };
      const rFreezeA = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain: domA, pin_id: pidA, force: false } });
      assert.equal(rFreezeA.statusCode, 200);
      const [afterA] = await tx`SELECT * FROM public.domain_facts WHERE domain = ${domA};`;
      assert.deepEqual(
        [afterA.ad_network, afterA.ad_manager_domain, afterA.primary_pub_id, afterA.previous_ad_network, iso(afterA.ad_switched_at), afterA.ad_network_history, afterA.ads_txt_status, afterA.raw_header_snippet, Number(afterA.ads_fail_count), afterA.ads_retry_after, iso(afterA.ads_checked_at), afterA.lookup_status],
        ['raptive', 'cafemedia.com', 'pub-9999', 'mediavine', iso(concA.ad_switched_at), concA.ad_network_history, 'resolved', 'raptive-live', 0, null, iso(concA.ads_checked_at), 'resolved']
      );

      // P2 #2a: Asymmetric concurrent 2m HOT guard — Req A failed both (fail=1), Req B resolves WHOIS & fails ads -> ads stays fail=1 (~24h)
      const [pidHw, domHw] = specs[2];
      let reqA1 = null;
      resolveHook = async () => {
        [reqA1] = await tx`INSERT INTO public.domain_facts (domain, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at, ad_network, ads_txt_status, ads_fail_count, ads_retry_after, ads_checked_at) VALUES (${domHw}, 'failed', 1, NOW() + INTERVAL '24 hours', NOW(), 'protected', 'protected', 1, NOW() + INTERVAL '24 hours', NOW()) RETURNING ads_retry_after, ads_checked_at;`;
        return { created: '2018-04-01T00:00:00.000Z', source: 'verisign' };
      };
      adsHook = async () => ({ ok: false, status: 'protected', content: '' });
      const rHotW = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain: domHw, pin_id: pidHw, force: false } });
      assert.equal(rHotW.statusCode, 200);
      const [afterHw] = await tx`SELECT lookup_status, whois_fail_count, whois_retry_after, ads_fail_count, ads_retry_after, ads_checked_at, EXTRACT(EPOCH FROM (ads_retry_after - NOW())) / 3600.0 AS ads_h FROM public.domain_facts WHERE domain = ${domHw};`;
      assert.deepEqual([afterHw.lookup_status, Number(afterHw.whois_fail_count), afterHw.whois_retry_after, Number(afterHw.ads_fail_count), iso(afterHw.ads_retry_after), iso(afterHw.ads_checked_at)], ['resolved', 0, null, 1, iso(reqA1.ads_retry_after), iso(reqA1.ads_checked_at)]);
      assertHoursBetween(Number(afterHw.ads_h), 23.5, 24.5, 'P2 #2a concurrent ads stays ~24h');

      // P2 #2c: Single-pillar column diff inside 2m HOT window ('protected'->'failed') ALSO keeps ads_fail_count=1 (~24h)
      await upsertDomainFactsAdsBatchSql(tx, [{ domain: domHw, ad_network: 'failed', ads_txt_status: 'failed' }], { forceRefresh: false });
      const [afterDiff] = await tx`SELECT ad_network, ads_fail_count, ads_retry_after, ads_checked_at FROM public.domain_facts WHERE domain = ${domHw};`;
      assert.deepEqual([afterDiff.ad_network, Number(afterDiff.ads_fail_count), iso(afterDiff.ads_retry_after), iso(afterDiff.ads_checked_at)], ['failed', 1, iso(reqA1.ads_retry_after), iso(reqA1.ads_checked_at)]);

      // P2 #2b: Reverse asymmetric 2m HOT guard — Req A failed both (fail=1), Req B resolves ads & fails WHOIS -> WHOIS stays fail=1 (~24h)
      const [pidHa, domHa] = specs[3];
      let reqA2 = null;
      resolveHook = async () => ({ created: null });
      adsHook = async () => {
        [reqA2] = await tx`INSERT INTO public.domain_facts (domain, lookup_status, whois_fail_count, whois_retry_after, whois_checked_at, ad_network, ads_txt_status, ads_fail_count, ads_retry_after, ads_checked_at) VALUES (${domHa}, 'failed', 1, NOW() + INTERVAL '24 hours', NOW(), 'failed', 'failed', 1, NOW() + INTERVAL '24 hours', NOW()) RETURNING whois_retry_after, whois_checked_at;`;
        return { ok: true, status: 'resolved', content: 'managerdomain=mediavine.com\ngoogle.com, pub-1111111111111111, DIRECT\n' };
      };
      const rHotA = await app.inject({ method: 'POST', url: '/api/domains/enrich', headers, payload: { domain: domHa, pin_id: pidHa, force: false } });
      assert.equal(rHotA.statusCode, 200);
      const [afterHa] = await tx`SELECT ad_network, ads_fail_count, ads_retry_after, whois_fail_count, whois_retry_after, whois_checked_at, EXTRACT(EPOCH FROM (whois_retry_after - NOW())) / 3600.0 AS whois_h FROM public.domain_facts WHERE domain = ${domHa};`;
      assert.deepEqual([afterHa.ad_network, Number(afterHa.ads_fail_count), afterHa.ads_retry_after, Number(afterHa.whois_fail_count), iso(afterHa.whois_retry_after), iso(afterHa.whois_checked_at)], ['mediavine', 0, null, 1, iso(reqA2.whois_retry_after), iso(reqA2.whois_checked_at)]);
      assertHoursBetween(Number(afterHa.whois_h), 23.5, 24.5, 'P2 #2b concurrent WHOIS stays ~24h');
    } finally {
      _resetManualEnrichCooldownForTest();
      await app.close();
    }
  });
}

export async function runPr40DomainBackoffAndAgeSsotPg16Tests(sql) {
  await proveMigration006SchemaAndConstraints(sql);
  await proveExponentialLadderSacredAndForceRefresh(sql);
  await provePinAuthorizedEnrichBackoffInvariants(sql);
  await proveP2FromCacheFreezeAndHotConcurrencyGuard(sql);
}
