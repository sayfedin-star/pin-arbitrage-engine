/**
 * tests/pg16/helpers/wave3-track-b-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Proof Suite for Wave 3 Track B (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. `S-02` Single-pass `listFolderPromotedPins` on real PG16 (pagination, empty filtered
 *     page with exact `unfiltered_total`, `has_dossier`, and JSONB/text stored-XSS sanitization).
 *  2. Strict workspace ownership isolation on `POST /api/keywords/dispatch-workflow` &
 *     `POST /api/folders/:id/dispatch-audit` across two real workspaces (`WS1` vs `WS2`).
 *  3. Real PG16 Campaign Room pagination (`<= 50`, small `?limit=2`), `< 65 KiB` wire caps,
 *     and `getTopDestinationUrls` XSS slug/domain neutralization.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { WIRE_BUDGET_BYTES } from '../../../src/lib/wire-budget.mjs';
import { listFolderPromotedPins } from '../../../src/modules/keywords/serp-promoted-queries.mjs';
import { getTopDestinationUrls } from '../../../src/modules/creators/creator-top-urls.mjs';
import {
  makeTestApp,
  makeWsHeaders,
  withMockedGlobalFetch
} from '../../helpers/mock-harness.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave3_track_b_rollback__');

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

async function createWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 W3B ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  invalidateWorkspaceCaches(ws.id);
  return ws;
}

async function testSinglePassPromotedAdsAndXss(tx) {
  const ws = await createWs(tx, 'w3b-promo-s02');
  const [folder] = await tx`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id)
    VALUES ('W3B Promo Folder', ${ws.id}, 'default')
    RETURNING id, workspace_id, name, metadata;
  `;
  const [kw] = await tx`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('w3b boho lamp', 'w3b-boho-lamp')
    RETURNING id, keyword;
  `;
  await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
  await tx`INSERT INTO public.keyword_folder_items (folder_id, keyword_id, workspace_id, is_active) VALUES (${folder.id}, ${kw.id}, ${ws.id}, TRUE);`;

  const pinId = '998700000000000101';
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, destination_url, save_count, is_hydrated)
    VALUES (${pinId}, 'Boho Lamp Pin', 'boholamp.com', 'boholamp.com', 'https://boholamp.com/lamp-1', 420, TRUE);
  `;
  await tx`
    INSERT INTO public.keyword_serp_promoted_pins (
      workspace_id, keyword_id, ad_identity_key, pin_id, title, advertiser_name,
      promoter_username, ad_match_reason, domain, clean_domain, destination_url,
      image_url, dominant_color, metadata, best_slot, ad_seen_count, is_active_latest
    ) VALUES
      (
        ${ws.id}, ${kw.id}, 'ad_w3b_1', ${pinId},
        '<script>alert(1)</script> Warm Lamp', '<img src=x onerror=alert(1)>BohoCo',
        'boho_brand', 'promoted', 'boholamp.com', 'boholamp.com',
        'javascript:alert(1)', 'https://i.pinimg.com/736x/w3b1.jpg',
        'red;expression(1)', ${jsonbParam(tx, { bad_uri: 'javascript:alert(2)', html: '<svg onload=x>', keep: ['campaign_folder:10', 'javascript:no'] })},
        1, 5, TRUE
      ),
      (
        ${ws.id}, ${kw.id}, 'ad_w3b_2', NULL,
        'Second Safe Ad', 'SafeBrand',
        'safe_brand', 'sponsored', 'secondad.com', 'secondad.com',
        'https://secondad.com/p2', 'https://i.pinimg.com/736x/w3b2.jpg',
        '#112233', ${jsonbParam(tx, { note: 'clean' })},
        2, 2, TRUE
      );
  `;

  const page1 = await listFolderPromotedPins(tx, folder.id, { workspaceId: ws.id, page: 1, pageSize: 1, verifiedFolder: folder });
  assert.equal(page1.unfiltered_total, 2);
  assert.equal(page1.total, 2);
  assert.equal(page1.pagination.total_pages, 2);
  assert.equal(page1.promoted_pins.length, 1);
  const first = page1.promoted_pins[0];
  assert.equal(first.pin_id, pinId);
  assert.equal(first.has_dossier, false, 'Wave 1 decouples promoted-only pins from organic dossier links (0 404s)');
  assert.equal(first.internal_pin_href, null);
  assert.equal(first.destination_url, '');
  assert.equal(first.dominant_color, null);
  assert.ok(!first.title.includes('<script>'));
  assert.ok(!first.advertiser_name.includes('<img'));
  assert.equal(first.metadata.bad_uri, undefined);
  assert.equal(first.metadata.html, '&lt;svg onload=x&gt;');
  assert.deepEqual(first.metadata.keep, ['campaign_folder:10']);

  // Filtered-to-zero must still return 0 rows with exact unfiltered_total & options
  const emptyFiltered = await listFolderPromotedPins(tx, folder.id, {
    workspaceId: ws.id, page: 1, pageSize: 10, domain: 'nonexistent-domain.com', verifiedFolder: folder
  });
  assert.equal(emptyFiltered.unfiltered_total, 2);
  assert.equal(emptyFiltered.total, 0);
  assert.equal(emptyFiltered.promoted_pins.length, 0);
  assert.deepEqual(emptyFiltered.domain_options, ['boholamp.com', 'secondad.com']);
}

async function testDispatchOwnershipAndRoomCaps(tx) {
  const ws1 = await createWs(tx, 'w3b-own-1');
  const ws2 = await createWs(tx, 'w3b-own-2');
  const wsEmpty = await createWs(tx, 'w3b-own-empty');

  const [f1] = await tx`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_crawl_enabled, velocity_tracking_enabled)
    VALUES ('WS1 Campaign', ${ws1.id}, 'default', TRUE, TRUE)
    RETURNING id;
  `;
  const [f2] = await tx`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_crawl_enabled, velocity_tracking_enabled)
    VALUES ('WS2 Campaign', ${ws2.id}, 'default', TRUE, TRUE)
    RETURNING id;
  `;
  const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3b ws1 rug', 'w3b-ws1-rug') RETURNING id;`;
  const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3b ws2 lamp', 'w3b-ws2-lamp') RETURNING id;`;
  const batchId1 = `intake_ws_${ws1.id}_pg16ok1`;
  await tx`
    INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata)
    VALUES
      (${ws1.id}, ${kw1.id}, TRUE, ${jsonbParam(tx, { intake_batch_id: batchId1 })}),
      (${ws2.id}, ${kw2.id}, FALSE, '{}'::jsonb);
  `;
  await tx`
    INSERT INTO public.keyword_folder_items (folder_id, keyword_id, workspace_id, is_active)
    VALUES (${f1.id}, ${kw1.id}, ${ws1.id}, TRUE), (${f2.id}, ${kw2.id}, ${ws2.id}, FALSE);
  `;

  // Seed 5 pinned domains & 5 pin graph seeds in WS1 folder for real pagination + wire cap check
  for (let i = 1; i <= 5; i++) {
    const seedPinId = `99870000000000020${i}`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, destination_url, save_count, is_hydrated)
      VALUES (${seedPinId}, ${`W3B Seed Pin ${i}`}, ${`pg16-dom-${i}.com`}, ${`pg16-dom-${i}.com`}, ${`https://pg16-dom-${i}.com/p/${i}`}, 100, TRUE);
    `;
    await tx`
      INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain, notes)
      VALUES (${f1.id}, ${ws1.id}, ${`pg16-dom-${i}.com`}, 'note');
    `;
    await tx`
      INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status)
      VALUES (${f1.id}, ${ws1.id}, ${seedPinId}, 'manual', 'queued');
    `;
  }

  let ghCalls = 0;
  const app = makeTestApp({ sql: tx, env: { GITHUB_TOKEN: 'ghp_pg16test12345678901234567890', GITHUB_REPO: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      ghCalls++;
      return new Response(null, { status: 204 });
    }, async () => {
      // Cross-WS dispatch-audit -> 404
      const auditForeign = await app.inject({ method: 'POST', url: `/api/folders/${f2.id}/dispatch-audit`, headers: makeWsHeaders(ws1.id), payload: '{}' });
      assert.equal(auditForeign.statusCode, 404);

      // Cross-WS dispatch-workflow folder / mixed batch / foreign batch / empty WS / paused WS
      const rForeignFolder = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws1.id), payload: JSON.stringify({ folder_id: f2.id }) });
      assert.equal(rForeignFolder.statusCode, 404);

      const rFolderForeignKw = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws1.id),
        payload: JSON.stringify({ folder_id: f1.id, target_keyword: 'w3b ws1 rug, w3b ws2 lamp' })
      });
      assert.equal(rFolderForeignKw.statusCode, 404);

      const rMixedKw = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws1.id),
        payload: JSON.stringify({ target_keyword: 'w3b ws1 rug, w3b ws2 lamp' })
      });
      assert.equal(rMixedKw.statusCode, 404);

      const rMissingBatch = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws1.id),
        payload: JSON.stringify({ intake_batch_id: `intake_ws_${ws1.id}_nope00` })
      });
      assert.equal(rMissingBatch.statusCode, 404);

      const rEmptyGlobal = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(wsEmpty.id),
        payload: JSON.stringify({ target_keyword: 'all' })
      });
      assert.equal(rEmptyGlobal.statusCode, 404);

      const rPausedGlobal = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws2.id),
        payload: JSON.stringify({ target_keyword: 'all' })
      });
      assert.equal(rPausedGlobal.statusCode, 409);
      assert.equal(rPausedGlobal.json().error, 'FOLDER_CRAWLING_PAUSED');
      assert.equal(ghCalls, 0);

      // Valid owned batch & owned folder+keyword -> 200
      const rValidBatch = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(ws1.id),
        payload: JSON.stringify({ intake_batch_id: batchId1 })
      });
      assert.equal(rValidBatch.statusCode, 200);
      assert.equal(ghCalls, 1);

      // Real PG16 room pagination & < 65 KiB checks
      const pd = await app.inject({ method: 'GET', url: `/api/folders/${f1.id}/domains?limit=2`, headers: makeWsHeaders(ws1.id) });
      assert.equal(pd.statusCode, 200);
      assert.ok(Buffer.byteLength(pd.body, 'utf8') < WIRE_BUDGET_BYTES);
      assert.equal(pd.json().domains.length, 2);
      assert.equal(pd.json().pinned_domain_count, 5);

      const seeds = await app.inject({ method: 'GET', url: `/api/folders/${f1.id}/pin-graph-seeds?limit=2`, headers: makeWsHeaders(ws1.id) });
      assert.equal(seeds.statusCode, 200);
      assert.ok(Buffer.byteLength(seeds.body, 'utf8') < WIRE_BUDGET_BYTES);
      assert.equal(seeds.json().seeds.length, 2);
      assert.equal(seeds.json().total, 5);
    });
  } finally {
    await app.close();
  }
}

async function testCreatorTopUrlsXss(tx) {
  const ws = await createWs(tx, 'w3b-topurls-xss');
  const [comp] = await tx`
    INSERT INTO public.competitor_profiles (username, display_name, website_url, profile_status)
    VALUES ('w3b_xss_creator', 'XSS Creator', 'https://creator-safe.com/', 'active')
    RETURNING id;
  `;
  const pinId = '998700000000000301';
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, creator_username, domain, clean_domain, destination_url, save_count, is_hydrated)
    VALUES (${pinId}, 'Slug XSS Pin', 'w3b_xss_creator', 'creator-safe.com', 'creator-safe.com', 'https://creator-safe.com/recipes/<script>alert(1)</script>', 250, TRUE);
  `;
  await tx`
    INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
    VALUES (${ws.id}, 'pin', ${pinId}), (${ws.id}, 'creator', 'w3b_xss_creator');
  `;
  const topRes = await getTopDestinationUrls(tx, comp.id, { workspaceId: ws.id, limit: 10, page: 1 });
  assert.ok(Array.isArray(topRes.urls) && topRes.urls.length >= 1);
  for (const u of topRes.urls) {
    assert.ok(!String(u.clean_slug || '').includes('<script>'), `clean_slug must escape raw HTML: ${u.clean_slug}`);
    assert.ok(!/^javascript:/i.test(String(u.clean_slug || '')));
  }
}

export async function runWave3TrackBPg16Tests(sql) {
  await withRolledBackTx(sql, async (tx) => {
    await testSinglePassPromotedAdsAndXss(tx);
    await testDispatchOwnershipAndRoomCaps(tx);
    await testCreatorTopUrlsXss(tx);
  });
}
