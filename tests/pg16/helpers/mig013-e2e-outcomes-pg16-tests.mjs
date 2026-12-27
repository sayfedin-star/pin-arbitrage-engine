/**
 * tests/pg16/helpers/mig013-e2e-outcomes-pg16-tests.mjs
 *
 * End-to-End Real PG16 Outcome Proofs for PR-05 (`<= 490 NL`, 0 `node:fs`):
 *  1. Zero TOAST rewrite on unchanged-metadata `ingestPinsBatch` (`executeUmpUpsertBatchSql`) refresh
 *     + inline `domain_official_username` maintenance without stripping `metadata->'domain_official_user'`.
 *  2. A2 zero-TOAST-buffer creator lookup in `campaign-creators-surface-sql.mjs` &
 *     `creator-verified-domains-sql.mjs` reading `ump.domain_official_username` with 0 `ump.metadata` reads.
 *  3. A3 anti-join elimination in `pulse-single-pass-sql.mjs` & `campaign-creators-surface-sql.mjs`
 *     (0 correlated `SubPlan` on `keyword_ignored_pins`/`campaign_dismissed_pins` + `idx_ksp_ws_kw_displaced_cov`).
 *  4. Promoted retention unsticking (`settings-store.mjs` `capture_promoted_ads: true -> false` atomic flip
 *     + `retention-pruner-class-a-queries.mjs` 2-branch prune of inactive & disabled-workspace promoted rows).
 *  5. `workspace_creator_tracked_pins` `IS DISTINCT FROM` guard (`tracked-pins-repo.mjs`: 0 heap updates on
 *     identical re-enrollment).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import {
  buildPinCreatorProjectedColsSql,
  buildPinCreatorRawHandlesLateralSql,
  buildPinCreatorHandlesLateralSql,
  buildActiveNonDismissedDiscoveryHandlesSql
} from '../../../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../../../src/modules/creators/creator-verified-domains-sql.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds
} from '../../../src/modules/creators/tracked-pins-repo.mjs';
import { updateWorkspaceSettings } from '../../../src/modules/workspaces/settings-store.mjs';
import { deleteInactivePromotedPinsBatch } from '../../../src/modules/system/retention-pruner-class-a-queries.mjs';
import {
  createExplainRecorder,
  runWarmedCapturedExplain,
  runWarmedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig013_e2e_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(db, slug, { capturePromotedAds = false } = {}) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`M013 E2E ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, capture_promoted_ads) VALUES (${ws.id}, ${capturePromotedAds});`;
  return Number(ws.id);
}

function makeIncompressibleBlob(seed, chunks = 220) {
  let out = '';
  for (let i = 0; i < chunks; i += 1) out += crypto.createHash('sha256').update(`${seed}:${i}`).digest('hex');
  return out;
}

function flattenCapturedSql(entry) {
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.strings)) return;
    parts.push(node.strings[0] || '');
    const vals = node.values || [];
    for (let i = 0; i < vals.length; i += 1) {
      const v = vals[i];
      if (v && typeof v === 'object' && Array.isArray(v.strings)) walk(v);
      parts.push(node.strings[i + 1] || '');
    }
  };
  walk(entry);
  return parts.join(' ');
}

function collectCorrelatedSubPlanRelations(planRoot, targetRelations) {
  const targetSet = new Set(targetRelations);
  const hits = [];
  const walkRels = (node, rels) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node['Relation Name'] === 'string') rels.add(node['Relation Name']);
    if (typeof node['CTE Name'] === 'string') rels.add(node['CTE Name']);
    if (Array.isArray(node.Plans)) for (const c of node.Plans) walkRels(c, rels);
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node['Parent Relationship'] === 'SubPlan' && /^SubPlan \d+/.test(String(node['Subplan Name'] || ''))) {
      const rels = new Set();
      walkRels(node, rels);
      for (const r of rels) {
        if (targetSet.has(r)) hits.push({ subplan: node['Subplan Name'], relation: r, nodeType: node['Node Type'] });
      }
    }
    if (Array.isArray(node.Plans)) for (const c of node.Plans) walk(c);
  };
  walk(planRoot);
  return hits;
}

async function proveZeroToastRewriteOnUnchangedUmpRefresh(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const pinId = '991320000000000001';
    const officialUser = { username: 'toast_official_013', full_name: 'Toast Official Brand', follower_count: 2500, is_verified_merchant: true };
    const pinBase = {
      pin_id: pinId, title: 'Mig013 TOAST Guard Pin', domain: 'toast013.com',
      destination_url: 'https://toast013.com/article', creator_username: 'toast_creator_013',
      save_count: 500, repin_count: 50, comment_count: 5, is_hydrated: true,
      metadata: { domain_official_user: officialUser, reactions: { '1': 12 }, title_tier: 3, toast_probe_blob: makeIncompressibleBlob(`ump-toast-${sfx}`, 220) }
    };
    const [toastMeta] = await tx`SELECT reltoastrelid::oid AS toast_oid FROM pg_class WHERE oid = 'public.universal_master_pins'::regclass;`;
    assert.ok(toastMeta?.toast_oid, 'universal_master_pins must have a TOAST relation');

    await ingestPinsBatch(tx, [pinBase], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true, skipGuestPromotion: true });
    await tx`UPDATE public.universal_master_pins SET last_scraped_at = NOW() - INTERVAL '2 hours' WHERE pin_id = ${pinId};`;

    const [sizeCheck] = await tx`SELECT pg_column_size(metadata) AS meta_bytes, domain_official_username, metadata->'domain_official_user' AS official_obj FROM public.universal_master_pins WHERE pin_id = ${pinId};`;
    assert.ok(Number(sizeCheck.meta_bytes) > 2000, `Expected TOASTed metadata >2000B, got ${sizeCheck.meta_bytes}`);
    assert.equal(sizeCheck.domain_official_username, 'toast_official_013');
    assert.deepEqual(sizeCheck.official_obj, officialUser);

    const [beforeToast] = await tx`
      SELECT pg_stat_get_xact_tuples_inserted(${toastMeta.toast_oid}::oid)::bigint AS ins,
             pg_stat_get_xact_tuples_deleted(${toastMeta.toast_oid}::oid)::bigint AS del;
    `;
    await ingestPinsBatch(tx, [{ ...pinBase, comment_count: 6 }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true, skipGuestPromotion: true });
    const [afterToast] = await tx`
      SELECT pg_stat_get_xact_tuples_inserted(${toastMeta.toast_oid}::oid)::bigint AS ins,
             pg_stat_get_xact_tuples_deleted(${toastMeta.toast_oid}::oid)::bigint AS del;
    `;
    const [afterPin] = await tx`SELECT comment_count, domain_official_username, metadata->'domain_official_user' AS official_obj FROM public.universal_master_pins WHERE pin_id = ${pinId};`;
    assert.equal(Number(afterPin.comment_count), 6, 'Scalar column update must commit to heap');
    assert.equal(afterPin.domain_official_username, 'toast_official_013');
    assert.deepEqual(afterPin.official_obj, officialUser);
    assert.equal(Number(afterToast.ins) - Number(beforeToast.ins), 0, 'Unchanged-metadata UMP refresh must perform 0 TOAST inserts');
    assert.equal(Number(afterToast.del) - Number(beforeToast.del), 0, 'Unchanged-metadata UMP refresh must perform 0 TOAST deletes');
  });
}

async function proveA2ZeroToastCreatorLookup(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wid = await createWs(tx, `a2-${sfx}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`m013 a2 kw ${sfx}`}, ${`m013-a2-kw-${sfx}`}) RETURNING id;`;
    const pinId = '991330000000000001';
    const boardPinId = '991330000000000002';
    const officialHandle = `a2_brand_${sfx}`;
    const [comp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${officialHandle}, 'A2 Brand', 'active') RETURNING id;`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, creator_username, pin_status, save_count, is_hydrated, metadata)
      VALUES
        (${pinId}, 'A2 Zero Toast Pin', 'a2-brand.com', 'a2-brand.com', ${officialHandle}, 'live', 300, TRUE,
          ${jsonbParam(tx, { domain_official_user: { username: officialHandle, full_name: 'A2 Brand', follower_count: 900, is_verified_merchant: true }, toast_probe_blob: makeIncompressibleBlob(`a2-toast-${sfx}`, 220) })}),
        (${boardPinId}, 'A2 Board-Only Pin', 'a2-board-brand.com', 'a2-board-brand.com', 'a2_other_pinner', 'live', 250, TRUE,
          ${jsonbParam(tx, { domain_official_user: { username: officialHandle, full_name: 'A2 Brand', follower_count: 900, is_verified_merchant: true }, toast_probe_blob: makeIncompressibleBlob(`a2-board-toast-${sfx}`, 220) })});
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pinId}, 1, FALSE);`;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id) VALUES (${comp.id}, 'b013_1', ${boardPinId});`;

    for (const [name, frag] of [
      ['projected', buildPinCreatorProjectedColsSql(null, 'ump')],
      ['rawLateral', buildPinCreatorRawHandlesLateralSql(null, { umpAlias: 'ump', lateralAlias: 'h' })],
      ['roleLateral', buildPinCreatorHandlesLateralSql(null, { umpAlias: 'ump', lateralAlias: 'h' })]
    ]) {
      const txt = String(frag?.text ?? frag);
      assert.match(txt, /domain_official_username/i, `${name} must read domain_official_username`);
      assert.equal(/\.metadata\b/i.test(txt), false, `${name} must NOT dereference ump.metadata`);
    }

    const roleRows = await tx`
      SELECT h.raw_username, h.is_domain_owner FROM public.universal_master_pins ump
      ${buildPinCreatorHandlesLateralSql(tx, { umpAlias: 'ump', lateralAlias: 'h' })}
      WHERE ump.pin_id = ${pinId} AND h.is_domain_owner = TRUE;
    `;
    assert.deepEqual(roleRows.map((r) => [r.raw_username, r.is_domain_owner]), [[officialHandle, true]]);

    const cap = [];
    const resolved = await resolveCreatorVerifiedDomainsFromDb(createExplainRecorder(tx, cap), { compId: Number(comp.id), username: officialHandle, wid, effectiveFullSweep: false });
    assert.ok(resolved.verifiedDomains.includes('a2-brand.com'), `Expected a2-brand.com in ${JSON.stringify(resolved.verifiedDomains)}`);
    assert.equal(resolved.verifiedDomains.includes('a2-board-brand.com'), false, 'Non-full-sweep lookup must not include board-only pin domain');
    const pinClaimQuery = cap.find((q) => /FROM\s+(?:public\.)?universal_master_pins\s+(?:AS\s+)?ump/i.test(flattenCapturedSql(q)));
    assert.ok(pinClaimQuery, 'resolveCreatorVerifiedDomainsFromDb must execute pin-claim query');
    const pinClaimSql = flattenCapturedSql(pinClaimQuery);
    assert.match(pinClaimSql, /ump\.domain_official_username/i, 'resolveCreatorVerifiedDomainsFromDb must read ump.domain_official_username');
    assert.equal(/ump\.metadata/i.test(pinClaimSql), false, 'resolveCreatorVerifiedDomainsFromDb must NOT read ump.metadata');

    // Exercise effectiveFullSweep: true (board_only_claimed branch reading ump.domain_official_username with 0 ump.metadata)
    const capFull = [];
    const resolvedFull = await resolveCreatorVerifiedDomainsFromDb(createExplainRecorder(tx, capFull), { compId: Number(comp.id), username: officialHandle, wid, effectiveFullSweep: true });
    assert.ok(resolvedFull.verifiedDomains.includes('a2-brand.com'), `Full-sweep must keep a2-brand.com in ${JSON.stringify(resolvedFull.verifiedDomains)}`);
    assert.ok(resolvedFull.verifiedDomains.includes('a2-board-brand.com'), `Full-sweep must resolve board_only_claimed a2-board-brand.com in ${JSON.stringify(resolvedFull.verifiedDomains)}`);
    const pinClaimFullQuery = capFull.find((q) => /FROM\s+(?:public\.)?universal_master_pins\s+(?:AS\s+)?ump/i.test(flattenCapturedSql(q)));
    assert.ok(pinClaimFullQuery, 'effectiveFullSweep resolveCreatorVerifiedDomainsFromDb must execute pin-claim query');
    const pinClaimFullSql = flattenCapturedSql(pinClaimFullQuery);
    assert.match(pinClaimFullSql, /ump\.domain_official_username/i, 'effectiveFullSweep pin-claim must read ump.domain_official_username');
    assert.equal(/ump\.metadata/i.test(pinClaimFullSql), false, 'effectiveFullSweep pin-claim must NOT read ump.metadata');
  });
}

async function proveA3AntiJoinElimination(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wid = await createWs(tx, `a3-${sfx}`);
    const otherWid = await createWs(tx, `a3-oth-${sfx}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'M013 A3 Camp', 'default') RETURNING id;`;
    const [kw, kwNoise] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`m013 a3 kw ${sfx}`}, ${`m013-a3-kw-${sfx}`}), (${`m013 a3 noise ${sfx}`}, ${`m013-a3-noise-${sfx}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, daily_save_velocity, delta_saves_24h, is_hydrated, pin_status, first_discovered_at, last_scraped_at)
      SELECT '991340000000' || LPAD(g::text, 6, '0'), 'A3 Pin ' || g::text, 'a3d' || (g % 5) || '.com', 'a3_cr_' || LPAD(g::text, 4, '0'), 500 + g, 25, 25, TRUE, 'live', NOW() - INTERVAL '5 days', NOW()
      FROM generate_series(1, 1200) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, is_displaced, first_seen_at)
      SELECT CASE WHEN g <= 180 THEN ${wid}::int ELSE ${otherWid}::int END, CASE WHEN g <= 480 THEN ${kw.id}::int ELSE ${kwNoise.id}::int END,
             '991340000000' || LPAD(g::text, 6, '0'), CASE WHEN g <= 20 THEN g::int ELSE NULL::int END,
             CASE WHEN g <= 20 THEN g::int ELSE NULL::int END, g::int, (g > 20), NOW() - INTERVAL '5 days'
      FROM generate_series(1, 1200) AS g;
    `;
    const [ignoredPin, keptActivePin, dismissedDisplacedPin, keptDisplacedPin] = [
      '991340000000000001', '991340000000000002', '991340000000000025', '991340000000000026'
    ];
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid}, ${kw.id}, ${ignoredPin});`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid}, ${folder.id}, ${dismissedDisplacedPin});`;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.keyword_ignored_pins, public.campaign_dismissed_pins, public.keyword_folders, public.keyword_folder_items;`;
    await tx`SET LOCAL jit = off;`;

    const subPlanTargets = ['keyword_ignored_pins', 'campaign_dismissed_pins', 'ws_ignored_pins', 'ws_dismissed_pins', 'ws_dismissed_kw_pins', 'active_campaigns'];

    // 1. pulse-single-pass-sql (folder-scoped): non-empty positive inclusions + exclusions + 0 correlated SubPlans + idx_ksp_ws_kw_displaced_cov
    const pulseCap = [];
    const pulseOut = await querySinglePassBreakoutRadar(createExplainRecorder(tx, pulseCap), { wid, folderIdNum: Number(folder.id), windowParam: '24h' });
    assert.ok(pulseOut.winningPins.length > 0, 'Pulse winningPins must be non-empty when ksp.first_seen_at aligns with ump.first_discovered_at');
    assert.equal(pulseOut.winningPins.some((p) => p.pin_id === keptActivePin), true, 'Pulse must include non-ignored active pin');
    assert.equal(pulseOut.winningPins.some((p) => p.pin_id === keptDisplacedPin), true, 'Pulse must include non-dismissed displaced pin');
    assert.equal(pulseOut.winningPins.some((p) => p.pin_id === ignoredPin), false, 'Pulse must exclude ignored pin');
    assert.equal(pulseOut.winningPins.some((p) => p.pin_id === dismissedDisplacedPin), false, 'Pulse must exclude dismissed displaced pin');
    assert.equal(pulseCap.length, 1);
    const pulseExp = await runWarmedCapturedExplain(tx, pulseCap[0], { warmup: 1, samples: 3 });
    assertExplainPerfLock(pulseExp, { label: 'Mig013 A3 pulse-single-pass', requiredIndex: 'idx_ksp_ws_kw_displaced_cov' });
    assert.deepEqual(collectCorrelatedSubPlanRelations(pulseExp.bestPlan.Plan, subPlanTargets), [], 'Pulse A3 must have 0 correlated kip/cdp/wnp SubPlans');

    // 2. campaign-creators-surface-sql: 0 correlated SubPlans on kip/cdp + accurate handle exclusion
    const handlesRows = await tx`${buildActiveNonDismissedDiscoveryHandlesSql(tx, { workspaceId: wid, folderId: Number(folder.id) })}`;
    const handles = new Set(handlesRows.map((r) => r.username));
    assert.deepEqual([handles.has('a3_cr_0001'), handles.has('a3_cr_0025'), handles.has('a3_cr_0002')], [false, false, true]);

    const surfExp = await runWarmedExplain(
      () => tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${buildActiveNonDismissedDiscoveryHandlesSql(tx, { workspaceId: wid, folderId: Number(folder.id) })}`,
      { warmup: 1, samples: 3 }
    );
    assertExplainPerfLock(surfExp, { label: 'Mig013 A3 campaign-creators-surface', requiredIndex: 'idx_ksp_ws_kw_displaced_cov' });
    assert.deepEqual(collectCorrelatedSubPlanRelations(surfExp.bestPlan.Plan, ['keyword_ignored_pins', 'campaign_dismissed_pins', 'ws_ignored_pins', 'ws_dismissed_pins', 'ws_dismissed_kw_pins']), [], 'Surface A3 must have 0 correlated kip/cdp SubPlans');

    // 3. pulse-single-pass-sql (folderIdNum: null, workspace-wide) with seeded workspace_newborn_pins + campaign_dismissed_pins -> 0 correlated SubPlans
    const [nbKeptPin, nbDismissedPin, nbUnfolderedPin] = ['991340000000009001', '991340000000009002', '991340000000009003'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, daily_save_velocity, delta_saves_24h, is_hydrated, pin_status, first_discovered_at, last_scraped_at)
      VALUES
        (${nbKeptPin}, 'A3 Newborn Kept', 'a3nb.com', 'a3_nb_kept', 700, 30, 30, TRUE, 'live', NOW() - INTERVAL '5 days', NOW()),
        (${nbDismissedPin}, 'A3 Newborn Dismissed', 'a3nb.com', 'a3_nb_dism', 710, 30, 30, TRUE, 'live', NOW() - INTERVAL '5 days', NOW()),
        (${nbUnfolderedPin}, 'A3 Newborn Unfoldered', 'a3nb.com', 'a3_nb_unfold', 720, 30, 30, TRUE, 'live', NOW() - INTERVAL '5 days', NOW());
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, first_seen_at)
      VALUES
        (${wid}, ${folder.id}, ${nbKeptPin}, 'discovered', TRUE, NOW() - INTERVAL '5 days'),
        (${wid}, ${folder.id}, ${nbDismissedPin}, 'discovered', TRUE, NOW() - INTERVAL '5 days'),
        (${wid}, NULL, ${nbUnfolderedPin}, 'discovered', TRUE, NOW() - INTERVAL '5 days');
    `;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid}, ${folder.id}, ${nbDismissedPin});`;
    await tx`ANALYZE public.universal_master_pins, public.workspace_newborn_pins, public.campaign_dismissed_pins;`;

    const pulseNullCap = [];
    const pulseNullOut = await querySinglePassBreakoutRadar(createExplainRecorder(tx, pulseNullCap), { wid, folderIdNum: null, windowParam: '24h' });
    assert.ok(pulseNullOut.winningPins.length > 0, 'Workspace-wide Pulse winningPins must be non-empty');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === keptActivePin), true, 'Workspace-wide Pulse must include non-ignored active pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === keptDisplacedPin), true, 'Workspace-wide Pulse must include non-dismissed displaced pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === nbKeptPin), true, 'Workspace-wide Pulse must include non-dismissed foldered newborn pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === nbUnfolderedPin), true, 'Workspace-wide Pulse must include unfoldered newborn pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === ignoredPin), false, 'Workspace-wide Pulse must exclude ignored pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === dismissedDisplacedPin), false, 'Workspace-wide Pulse must exclude dismissed displaced pin');
    assert.equal(pulseNullOut.winningPins.some((p) => p.pin_id === nbDismissedPin), false, 'Workspace-wide Pulse must exclude dismissed newborn pin');
    assert.equal(pulseNullCap.length, 1);
    const pulseNullExp = await runWarmedCapturedExplain(tx, pulseNullCap[0], { warmup: 1, samples: 3 });
    assertExplainPerfLock(pulseNullExp, { label: 'Mig013 A3 pulse-single-pass (ws-wide)', requiredIndex: 'idx_ksp_ws_kw_displaced_cov' });
    assert.deepEqual(collectCorrelatedSubPlanRelations(pulseNullExp.bestPlan.Plan, subPlanTargets), [], 'Workspace-wide Pulse A3 must have 0 correlated kip/cdp/wnp SubPlans');
  });
}

async function provePromotedRetentionUnstickingAndWctpDistinctGuard(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsA = await createWs(tx, `pr-a-${sfx}`, { capturePromotedAds: true });
    const wsB = await createWs(tx, `pr-b-${sfx}`, { capturePromotedAds: true });
    try {
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`m013 pr kw ${sfx}`}, ${`m013-pr-kw-${sfx}`}) RETURNING id;`;
      const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'M013 WCTP Camp', 'default') RETURNING id;`;
      await tx`
        INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at)
        VALUES (${wsA}, ${kw.id}, 'm013_old_a', TRUE, NOW() - INTERVAL '45 days'), (${wsA}, ${kw.id}, 'm013_fresh_a', TRUE, NOW() - INTERVAL '5 days'), (${wsB}, ${kw.id}, 'm013_old_b', TRUE, NOW() - INTERVAL '45 days');
      `;

      // Turning capture_promoted_ads true -> false flips wsA promoted rows to is_active_latest = FALSE atomically
      await updateWorkspaceSettings(tx, wsA, { capture_promoted_ads: false });
      const postFlip = await tx`SELECT ad_identity_key, is_active_latest FROM public.keyword_serp_promoted_pins WHERE workspace_id IN (${wsA}, ${wsB}) AND keyword_id = ${kw.id};`;
      const flipMap = new Map(postFlip.map((r) => [r.ad_identity_key, r.is_active_latest]));
      assert.deepEqual([flipMap.get('m013_old_a'), flipMap.get('m013_fresh_a'), flipMap.get('m013_old_b')], [false, false, true]);

      // Insert stuck is_active_latest=TRUE >30d row under disabled wsA -> 2-branch prune deletes BOTH old rows
      await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at) VALUES (${wsA}, ${kw.id}, 'm013_stuck_true_a', TRUE, NOW() - INTERVAL '40 days');`;
      const deleted = await deleteInactivePromotedPinsBatch(tx, { workspaceId: wsA, ttlDays: 30, lim: 100, dryRun: false });
      assert.equal(deleted.length, 2, `Expected 2 old wsA promoted rows pruned, got ${deleted.length}`);
      const remainingAds = await tx`SELECT ad_identity_key FROM public.keyword_serp_promoted_pins WHERE workspace_id IN (${wsA}, ${wsB}) AND keyword_id = ${kw.id} ORDER BY ad_identity_key ASC;`;
      assert.deepEqual(remainingAds.map((r) => r.ad_identity_key), ['m013_fresh_a', 'm013_old_b']);

      // wctp distinctness guard: identical re-enrollment performs 0 heap updates
      const [comp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`m013_wctp_${sfx}`}, 'WCTP Creator', 'active') RETURNING id, username;`;
      const pinId = '991350000000000001';
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status) VALUES (${pinId}, 'WCTP Guard Pin', ${comp.username}, 'live');`;
      await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${folder.id}, ${wsA}, ${comp.id}, TRUE);`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsA}, ${kw.id}, ${pinId}, 1, FALSE);`;

      const readWctpStat = async () => (await tx`
        SELECT (SELECT ctid::text FROM public.workspace_creator_tracked_pins WHERE workspace_id = ${wsA} AND competitor_id = ${comp.id} AND pin_id = ${pinId}) AS ctid,
               pg_stat_get_xact_tuples_updated('public.workspace_creator_tracked_pins'::regclass)::bigint AS upd;
      `)[0];

      const autoOpts = { workspaceId: wsA, items: [{ pin_id: pinId, competitor_id: Number(comp.id), creator_username: comp.username }], enrollmentSource: 'auto_serp', sourceFolderId: Number(folder.id) };
      await autoEnrollCreatorTrackedPinsBatch(tx, autoOpts);
      const w1 = await readWctpStat();
      await autoEnrollCreatorTrackedPinsBatch(tx, autoOpts);
      const w2 = await readWctpStat();
      assert.deepEqual([Number(w2.upd) - Number(w1.upd), w2.ctid], [0, w1.ctid], 'Identical autoEnrollCreatorTrackedPinsBatch must perform 0 heap updates');

      const manualOpts = { workspaceId: wsA, competitorId: Number(comp.id), pinIds: [pinId], enrollmentSource: 'manual_filter', sourceFolderId: Number(folder.id) };
      await enrollCreatorTrackedPinsByIds(tx, manualOpts);
      const m1 = await readWctpStat();
      await enrollCreatorTrackedPinsByIds(tx, manualOpts);
      const m2 = await readWctpStat();
      assert.deepEqual([Number(m2.upd) - Number(m1.upd), m2.ctid], [0, m1.ctid], 'Identical enrollCreatorTrackedPinsByIds must perform 0 heap updates');
    } finally {
      invalidateWorkspaceCaches(wsA);
      invalidateWorkspaceCaches(wsB);
    }
  });
}

export async function runMig013E2eOutcomesPg16Tests(sql) {
  await proveZeroToastRewriteOnUnchangedUmpRefresh(sql);
  await proveA2ZeroToastCreatorLookup(sql);
  await proveA3AntiJoinElimination(sql);
  await provePromotedRetentionUnstickingAndWctpDistinctGuard(sql);
}
