/**
 * tests/pg16/helpers/fk-ingest-cascade-tests.mjs
 *
 * Extracted PG16 integration tests Part 2:
 * Multi-workspace composite FKs, ON DELETE SET NULL on workspace_newborn_pins &
 * workspace_creator_tracked_pins, WS-scoped tombstones, ingestPinsBatch,
 * domain rollup policy, and workspace cascade delete.
 */

import assert from 'node:assert/strict';

import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';

export async function runPg16FkIngestAndCascadeTests(sql) {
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
    VALUES ('WS1 Campaign', 1, 'default')
    RETURNING id;
  `;
  const [f2] = await sql`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id)
    VALUES ('WS2 Campaign', ${ws2.id}, 'default')
    RETURNING id;
  `;
  const [f2Temp] = await sql`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id)
    VALUES ('WS2 Disposable Folder', ${ws2.id}, 'default')
    RETURNING id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled;
  `;
  assert.equal(f2Temp.serp_top_n, null, 'keyword_folders.serp_top_n must default to NULL');
  assert.equal(f2Temp.serp_crawl_enabled, true);
  assert.equal(f2Temp.newborn_crawl_enabled, true);
  assert.equal(f2Temp.velocity_tracking_enabled, true);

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
    { pin_id: '900000000000000004', title: 'Internal Pin', clean_domain: 'pinterest.com', domain: 'pinterest.com', save_count: 900, repin_count: 90, is_hydrated: true },
    { pin_id: '900000000000000005', title: 'Unlinked Global Pin', clean_domain: 'unlinked-orphan.example', domain: 'unlinked-orphan.example', save_count: 450, repin_count: 55, is_hydrated: true }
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

  // Cross-workspace composite FK violations (WS2 inserting into WS1's folder_id)
  await assert.rejects(
    () => sql`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
      VALUES (${f1.id}, ${ws2.id}, '900000000000000001', 'newborn');
    `,
    (err) => String(err?.code || '') === '23503'
  );
  await assert.rejects(
    () => sql`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, folder_id)
      VALUES (${ws2.id}, '900000000000000001', 'discovered', ${f1.id});
    `,
    (err) => String(err?.code || '') === '23503'
  );
  await assert.rejects(
    () => sql`
      INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_term, expanded_term, source_type)
      VALUES (${ws2.id}, ${f1.id}, 'spring decor', 'spring porch decor', 'serp_capsule');
    `,
    (err) => String(err?.code || '') === '23503'
  );

  // campaign_tracked_pins rejects retired source_type='creator' (23514)
  await assert.rejects(
    () => sql`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
      VALUES (${f2.id}, ${ws2.id}, '900000000000000001', 'creator');
    `,
    (err) => String(err?.code || '') === '23514'
  );

  // workspace_watchlist enforces sweep_mode CHECK ('metrics_only' | 'full_sweep')
  await assert.rejects(
    () => sql`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode)
      VALUES (${ws2.id}, 'creator', 'bad_mode_creator', 'metrics_full_catalog');
    `,
    (err) => String(err?.code || '') === '23514'
  );

  // Verify PG16 column-specific ON DELETE SET NULL (folder_id / source_folder_id) on workspace_newborn_pins & workspace_creator_tracked_pins
  const [comp] = await sql`
    INSERT INTO public.competitor_profiles (username, display_name)
    VALUES ('pg16_studio_creator', 'PG16 Studio Creator')
    ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_creator_tracked_pins (
      workspace_id, competitor_id, pin_id, enrollment_source, source_folder_id
    )
    VALUES (${ws2.id}, ${comp.id}, '900000000000000002', 'auto_serp', ${f2Temp.id});
  `;
  await sql`
    INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, folder_id, seed_query)
    VALUES (${ws2.id}, '900000000000000002', 'watchlist', ${f2Temp.id}, 'amazon organizer');
  `;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${f2Temp.id};`;
  const [wctpAfterFolderDelete] = await sql`
    SELECT workspace_id, competitor_id, pin_id, source_folder_id
    FROM public.workspace_creator_tracked_pins
    WHERE workspace_id = ${ws2.id} AND competitor_id = ${comp.id} AND pin_id = '900000000000000002';
  `;
  assert.ok(wctpAfterFolderDelete, 'workspace_creator_tracked_pins row must survive folder deletion');
  assert.equal(wctpAfterFolderDelete.source_folder_id, null, 'ON DELETE SET NULL (source_folder_id) must null only source_folder_id');
  const [wnpAfterFolderDelete] = await sql`
    SELECT workspace_id, pin_id, folder_id, stage
    FROM public.workspace_newborn_pins
    WHERE workspace_id = ${ws2.id} AND pin_id = '900000000000000002';
  `;
  assert.ok(wnpAfterFolderDelete, 'workspace_newborn_pins row must survive folder deletion');
  assert.equal(Number(wnpAfterFolderDelete.workspace_id), Number(ws2.id), 'workspace_id must remain intact');
  assert.equal(wnpAfterFolderDelete.folder_id, null, 'ON DELETE SET NULL (folder_id) must null only folder_id');

  // Verify keyword_ignored_pins allows WS1 and WS2 to ignore the same (keyword_id, pin_id) without conflict
  const [kw] = await sql`
    INSERT INTO public.tracked_keywords (keyword)
    VALUES ('pg16 dual tombstone keyword')
    ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason)
    VALUES (1, ${kw.id}, '900000000000000001', 'ws1_ignore')
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id, ignored_reason)
    VALUES (${ws2.id}, ${kw.id}, '900000000000000001', 'ws2_ignore');
  `;
  const [kipDual] = await sql`
    SELECT COUNT(*)::int AS cnt
    FROM public.keyword_ignored_pins
    WHERE keyword_id = ${kw.id} AND pin_id = '900000000000000001';
  `;
  assert.equal(kipDual.cnt, 2, 'WS1 and WS2 must be able to ignore the same (keyword_id, pin_id) independently');

  // Link workspace-owned campaign pins so domain rollup enforces strict WS1 vs WS2 isolation
  // (Pin 900000000000000005 / unlinked-orphan.example intentionally stays unlinked to any workspace)
  await sql`
    INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type)
    VALUES
      (${f1.id}, 1, '900000000000000001', 'newborn'),
      (${f1.id}, 1, '900000000000000003', 'newborn'),
      (${f1.id}, 1, '900000000000000004', 'newborn'),
      (${f2.id}, ${ws2.id}, '900000000000000002', 'newborn'),
      (${f2.id}, ${ws2.id}, '900000000000000004', 'newborn')
    ON CONFLICT (folder_id, pin_id, source_type) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key)
    VALUES (${ws2.id}, 'domain', 'amazon.com')
    ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_term, expanded_term, source_type)
    VALUES (${ws2.id}, ${f2.id}, 'spring decor', 'spring living room decor', 'serp_capsule');
  `;

  // Domain rollup must retain workspace-owned external sites, enforce WS1 vs WS2 isolation,
  // and exclude both unlinked global pins and Pinterest internal domains
  const rollup = await refreshDomainIntelligenceRollup(sql);
  assert.equal(rollup.success, true);
  const rollupRows = await sql`SELECT workspace_id, domain FROM public.domain_intelligence_rollup;`;
  const ws1Domains = new Set(rollupRows.filter((r) => Number(r.workspace_id) === 1).map((r) => r.domain));
  const ws2Domains = new Set(rollupRows.filter((r) => Number(r.workspace_id) === Number(ws2.id)).map((r) => r.domain));
  const allDomains = new Set(rollupRows.map((r) => r.domain));

  assert.ok(ws1Domains.has('youtube.com'), 'WS1 rollup must include WS1-linked youtube.com');
  assert.ok(ws1Domains.has('bit.ly'), 'WS1 rollup must include WS1-linked bit.ly');
  assert.ok(!ws1Domains.has('amazon.com'), 'WS1 rollup must not leak WS2-only amazon.com');
  assert.ok(!ws1Domains.has('pinterest.com'), 'WS1 rollup must exclude pinterest.com');
  assert.ok(!ws1Domains.has('unlinked-orphan.example'), 'WS1 rollup must exclude unlinked global pins');

  assert.ok(ws2Domains.has('amazon.com'), 'WS2 rollup must include WS2-linked amazon.com');
  assert.ok(!ws2Domains.has('youtube.com'), 'WS2 rollup must not leak WS1-only youtube.com');
  assert.ok(!ws2Domains.has('bit.ly'), 'WS2 rollup must not leak WS1-only bit.ly');
  assert.ok(!ws2Domains.has('pinterest.com'), 'WS2 rollup must exclude pinterest.com');
  assert.ok(!ws2Domains.has('unlinked-orphan.example'), 'WS2 rollup must exclude unlinked global pins');

  assert.ok(!allDomains.has('pinterest.com'), 'No workspace rollup may contain pinterest.com');
  assert.ok(!allDomains.has('unlinked-orphan.example'), 'No workspace rollup may contain unlinked global pins');

  // Cascade delete WS2 and verify all tenant-owned child rows are removed while WS1 data survives
  await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
  const [cascadeCounts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM public.workspace_settings WHERE workspace_id = ${ws2.id}) AS ws_settings_cnt,
      (SELECT COUNT(*)::int FROM public.keyword_folders WHERE workspace_id = ${ws2.id}) AS folders_cnt,
      (SELECT COUNT(*)::int FROM public.campaign_tracked_pins WHERE workspace_id = ${ws2.id}) AS tracked_cnt,
      (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE workspace_id = ${ws2.id}) AS watchlist_cnt,
      (SELECT COUNT(*)::int FROM public.workspace_newborn_pins WHERE workspace_id = ${ws2.id}) AS wnp_cnt,
      (SELECT COUNT(*)::int FROM public.workspace_creator_tracked_pins WHERE workspace_id = ${ws2.id}) AS wctp_cnt,
      (SELECT COUNT(*)::int FROM public.keyword_expansions WHERE workspace_id = ${ws2.id}) AS ke_cnt,
      (SELECT COUNT(*)::int FROM public.domain_intelligence_rollup WHERE workspace_id = ${ws2.id}) AS rollup_ws2_cnt,
      (SELECT COUNT(*)::int FROM public.domain_intelligence_rollup WHERE workspace_id = 1 AND domain IN ('youtube.com', 'bit.ly')) AS rollup_ws1_cnt,
      (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = ${ws2.id}) AS kip_ws2_cnt,
      (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE workspace_id = 1 AND keyword_id = ${kw.id} AND pin_id = '900000000000000001') AS kip_ws1_cnt;
  `;
  assert.equal(cascadeCounts.ws_settings_cnt, 0);
  assert.equal(cascadeCounts.folders_cnt, 0);
  assert.equal(cascadeCounts.tracked_cnt, 0);
  assert.equal(cascadeCounts.watchlist_cnt, 0);
  assert.equal(cascadeCounts.wnp_cnt, 0);
  assert.equal(cascadeCounts.wctp_cnt, 0);
  assert.equal(cascadeCounts.ke_cnt, 0);
  assert.equal(cascadeCounts.rollup_ws2_cnt, 0, 'WS2 domain rollup rows must cascade delete');
  assert.equal(cascadeCounts.rollup_ws1_cnt, 2, 'WS1 domain rollup rows must remain intact after WS2 cascade delete');
  assert.equal(cascadeCounts.kip_ws2_cnt, 0);
  assert.equal(cascadeCounts.kip_ws1_cnt, 1, 'WS1 tombstone must remain intact after WS2 cascade delete');
}
