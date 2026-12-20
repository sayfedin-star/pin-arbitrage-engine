/**
 * tests/59-v6-phase1-stage1-lifecycle-and-100tags.test.mjs
 *
 * Behavioral offline tests locking Phase 1C (Stage-1 Lifecycle, 404/Null-Save Guards,
 * 7-Day Empty-Annotation Cooldowns, 100-Tag Caps & Bidirectional Settings SSOT).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  MAX_CANONICAL_ANNOTATIONS,
  sanitizeVisualAnnotations
} from '../src/domain/pin-intelligence-titles.mjs';
import { buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import {
  slimVisualObjects, slimAnnotationsWithLinks, slimSeoRelatedInterests
} from '../src/domain/pin-intelligence-slim.mjs';
import {
  DEFAULT_PIN_GRAPH_RULES, normalizePinGraphRules, isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch
} from '../src/modules/workspaces/settings-stage1-helpers.mjs';
import {
  mergeCampaignPinGraphRules, evaluatePinGraphCandidateRules
} from '../src/modules/related-pins/rule-evaluator.mjs';
import { sanitizeFolderPinGraphRules } from '../src/modules/keywords/folders-crud-helpers.mjs';
import { normalizeCandidateForMasterIngest } from '../src/modules/keywords/campaign-enrollment.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import {
  prepareFourPillarSyncInput, applyExistingStage1MetaPatch
} from '../src/modules/pins/four-pillar-sync-helpers.mjs';
import { buildPinCategoryRows } from '../src/modules/pins/dossier-taxonomy.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { normalizeNewbornSettings } from '../src/modules/newborn/settings.mjs';
import { getFoldersClientSettingsMembers } from '../src/ui/folders/folders-client-settings.mjs';
import { getSettingsClientConstantsAndDefaultsJs } from '../src/ui/settings/settings-client-helpers.mjs';
import { getPinDetailsIntelligenceHtml } from '../src/ui/pin-details/view-intelligence.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import {
  applyEnrichedRowsToCandidates, reloadPostEnrichmentCandidates, loadShardedCandidatesForSeed
} from '../scripts/lib/cluster-intel-candidate-merge.mjs';
import {
  classifyInspectPinOutcome, evaluateHydrationGuard, buildUnifiedSyncList,
  buildPidgetsEnrichedPin, buildCachedCarryoverRecord
} from '../scripts/lib/keyword-velocity-guard.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { processCreatorCatalogPin } from '../scripts/lib/creator-velocity-pin-refresh.mjs';
import { normalizePinResourceDetails } from '../src/modules/pins/catalog-hydration.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const DAY_MS = 86_400_000;

describe('59. V6 Phase 1C (Stage-1 Lifecycle, 404/Null Guards, 7d Cooldowns, 100-Tag Caps & Settings SSOT)', () => {
  it('1. persists & hydrates Stage-1 Related Pins fields before AND/linkless rules and defaults match_mode="all"', async () => {
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
    const freshIso = new Date(nowMs - 5 * DAY_MS).toISOString();

    const enrichSql = createMockSql(() => []);
    const rawCandidates = [
      { candidate_pin_id: '100000000001', title: 'Pin 100000000001', saves: null, repins: null, pin_created_at: null, destination_url: null, domain: null },
      { candidate_pin_id: '100000000002', title: 'Pin 100000000002', saves: null, repins: null, pin_created_at: null, destination_url: null, domain: null },
      { candidate_pin_id: '100000000003', title: 'Pin 100000000003', saves: null, repins: null, pin_created_at: null, destination_url: null, domain: null }
    ];
    const detailMap = new Map([
      ['100000000001', { pin_id: '100000000001', title: 'Handmade Ceramic Mug', saves: 220, repins: 1800, created_at_pinterest: freshIso, destination_url: '', domain: '', annotations: ['Ceramic Mug'], pin_resource_checked: true }],
      ['100000000002', { pin_id: '100000000002', title: 'Shop Linen Throw', saves: 220, repins: 1800, created_at_pinterest: freshIso, destination_url: 'https://www.shop-example.com/linen', domain: 'www.shop-example.com', annotations: ['Linen Throw'], pin_resource_checked: true }],
      ['100000000003', { pin_id: '100000000003', title: 'Low Repin Linkless', saves: 300, repins: 400, created_at_pinterest: freshIso, destination_url: 'https://www.pinterest.com/pin/100000000003/', domain: 'pinterest.com', annotations: ['Decor'], pin_resource_checked: true }]
    ]);

    const enrichOut = await enrichCandidatesWithPinMetrics('999000000001', {}, rawCandidates, {
      sql: enrichSql,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (id) => detailMap.get(String(id)) || null
    });
    assert.equal(enrichOut.enrichedRows.length, 3);
    const cgnUpdate = enrichSql.calls.find((c) => /UPDATE\s+candidate_graph_nodes/i.test(c.sql));
    assert.ok(cgnUpdate && /pin_created_at/i.test(cgnUpdate.sql) && /age_days/i.test(cgnUpdate.sql) && /destination_url/i.test(cgnUpdate.sql) && /domain/i.test(cgnUpdate.sql) && /title/i.test(cgnUpdate.sql));

    const rules = mergeCampaignPinGraphRules({}, {}, { min_saves: 100, min_repins: 1500, max_pin_age_days: 30, linkless_only: true });
    assert.equal(rules.match_mode, 'all');
    // Before hydration, candidate 1 fails max_pin_age_days (null created_at) and thresholds
    const memCandidates = rawCandidates.map((c) => ({ ...c }));
    assert.equal(evaluatePinGraphCandidateRules(memCandidates[0], rules, { nowMs }), false);

    // Hydrate in-memory BEFORE evaluating AND + linkless_only
    applyEnrichedRowsToCandidates(memCandidates, enrichOut.enrichedRows);
    assert.deepEqual([memCandidates[0].is_linkless, memCandidates[0].clean_domain, memCandidates[0].title], [true, null, 'Handmade Ceramic Mug']);
    assert.deepEqual([memCandidates[1].is_linkless, memCandidates[1].clean_domain, memCandidates[1].destination_url], [false, 'shop-example.com', 'https://www.shop-example.com/linen']);
    assert.ok(memCandidates[0].pin_created_at && Number.isFinite(memCandidates[0].age_days));

    assert.equal(evaluatePinGraphCandidateRules(memCandidates[0], rules, { nowMs }), true, 'Fresh linkless pin meeting saves AND repins passes');
    assert.equal(evaluatePinGraphCandidateRules(memCandidates[1], rules, { nowMs }), false, 'External clean_domain fails linkless_only');
    assert.equal(evaluatePinGraphCandidateRules(memCandidates[2], rules, { nowMs }), false, 'Saves-only without repins fails match_mode="all"');
    assert.equal(evaluatePinGraphCandidateRules(memCandidates[2], { ...rules, match_mode: 'any' }, { nowMs }), true, 'Saves-only passes match_mode="any"');

    // Post-enrichment DB reload & Job-2 sharded loader hydrate the same normalized Stage-1 fields
    const reloadTargets = [{ candidate_pin_id: '100000000002' }];
    const reloadSql = createMockSql(() => [{ candidate_pin_id: '100000000002', title: 'Shop Linen Throw', saves: 220, repins: 1800, domain: 'www.shop-example.com', destination_url: 'https://www.shop-example.com/linen', pin_created_at: freshIso, age_days: 5 }]);
    await reloadPostEnrichmentCandidates(reloadSql, { pinId: '999000000001', allCandidates: reloadTargets, fallbackHighSaveTokens: [] });
    assert.deepEqual([reloadTargets[0].clean_domain, reloadTargets[0].is_linkless, reloadTargets[0].age_days], ['shop-example.com', false, 5]);
    const sharded = await loadShardedCandidatesForSeed(reloadSql, { pinId: '999000000001', workerIndex: 1, workerTotal: 20 });
    assert.deepEqual([sharded[0].clean_domain, sharded[0].is_linkless], ['shop-example.com', false]);

    // Backend + UI campaign pin-graph default match_mode === 'all'
    assert.deepEqual([DEFAULT_PIN_GRAPH_RULES.match_mode, normalizePinGraphRules({}).match_mode, mergeCampaignPinGraphRules({}, {}, {}).match_mode], ['all', 'all', 'all']);
    const folderUi = vm.runInNewContext(`({ ${getFoldersClientSettingsMembers()} })`, {});
    assert.deepEqual([
      folderUi.workspaceSettingsDefaults.pin_graph_rules.match_mode,
      folderUi.folderSettings.pin_graph_rules.match_mode,
      folderUi._normalizePinGraphRules({}, {}).match_mode
    ], ['all', 'all', 'all']);
    const settingsForm = vm.runInNewContext(`${getSettingsClientConstantsAndDefaultsJs()}; buildDefaultForm();`, {});
    assert.equal(settingsForm.pin_graph_rules.match_mode, 'all');
  });

  it('2. marks confirmed 404/410 pins archived_404 (0 carry-forward metrics) and blocks Day-1 NULL save stubs', async () => {
    assert.deepEqual([
      classifyInspectPinOutcome({ status: 404 }).isConfirmed404,
      classifyInspectPinOutcome({ status: 410 }).isConfirmed404,
      classifyInspectPinOutcome({ confirmed_deleted: true }).isConfirmed404,
      classifyInspectPinOutcome({ status: 429 }).isConfirmed404,
      classifyInspectPinOutcome({ status: 500 }).isConfirmed404
    ], [true, true, true, false, false]);

    const archivedGuard = evaluateHydrationGuard({ pin_id: '200000000001', metadata: { deleted_status: 'archived_404' } });
    assert.deepEqual([archivedGuard.shouldFetch, archivedGuard.lane, archivedGuard.reason], [false, 'deleted', 'confirmed_deleted_archived_404']);

    // buildUnifiedSyncList + flushToUnifiedPostgres: 404/410 marks archived_404 with was_live_scraped=false and 0 pins_daily_metrics writes
    const cand = [{ pin_id: '200000000001', title: 'Dead Pin', save_count: 90, repin_count: 20 }];
    const enrichedDead = [{ pin_id: '200000000001', is_deleted: true, extra_meta: { deleted_status: 'archived_404', deleted_at: '2026-12-11T00:00:00.000Z' } }];
    const syncList = buildUnifiedSyncList(cand, enrichedDead);
    assert.equal(syncList.length, 1);
    assert.deepEqual([syncList[0].is_deleted, syncList[0].was_live_scraped, syncList[0].save_count, syncList[0].extra_meta.deleted_status], [true, false, null, 'archived_404']);

    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres(syncList, null, null, { sql: flushSql, workspaceId: 1 });
    assert.ok(flushSql.calls.some((c) => /UPDATE\s+universal_master_pins/i.test(c.sql) && /archived_404/i.test(`${c.sql} ${JSON.stringify(c.values)}`)));
    assert.equal(flushSql.calls.filter((c) => /INSERT\s+INTO\s+pins_daily_metrics/i.test(c.sql)).length, 0, '0 carry-forward daily metric rows for 404/410 pins');

    // Creator catalog refresh skips archived_404 pins cleanly
    const creatorOut = await processCreatorCatalogPin(
      { pin_id: '200000000001', metadata: { deleted_status: 'archived_404' }, save_count: 50 },
      { nowMs: Date.now() },
      { refreshedPins: [], metricSnapshots: [], masterPinsToSync: [] }
    );
    assert.deepEqual([creatorOut.refreshed, creatorOut.isDeleted], [false, true]);

    // Ingest normalizer + repository SQL guard: blocks confirmed 404/410 AND Day-1 NULL save-count stub rows
    const norm = prepareBatchIngestionPayload([
      { pin_id: '200000000001', is_deleted: true, status: 410, save_count: 77, was_live_scraped: true, metadata: { deleted_status: 'archived_404' } },
      { pin_id: '200000000002', title: 'Unhydrated Day-1 Stub', is_hydrated: false, save_count: null, repin_count: null, was_live_scraped: false }
    ]);
    const deadRow = norm.rows.find((p) => p.pin_id === '200000000001');
    const stubRow = norm.rows.find((p) => p.pin_id === '200000000002');
    assert.deepEqual([deadRow.was_live_scraped, deadRow.save_count, deadRow.metadata.deleted_status, deadRow.metadata.is_deleted], [false, null, 'deleted_410', true]);
    assert.deepEqual([stubRow.was_live_scraped, stubRow.save_count, stubRow.is_hydrated], [false, null, false]);

    const ingestSql = createMockSql(() => []);
    await ingestPinsBatch(ingestSql, [
      { pin_id: '200000000002', title: 'Unhydrated Stub', is_hydrated: false, save_count: null, was_live_scraped: false }
    ], { pillar: 'keyword' });
    const upsertDaily = ingestSql.calls.find((c) => /INSERT\s+INTO\s+pins_daily_metrics/i.test(c.sql));
    assert.ok(upsertDaily);
    assert.match(upsertDaily.sql, /WHERE\s+cb\.save_count\s+IS\s+NOT\s+NULL/i);
    assert.match(upsertDaily.sql, /COALESCE\(cb\.is_confirmed_deleted,\s*FALSE\)\s*=\s*FALSE/i);
    assert.match(upsertDaily.sql, /cb\.pin_status\s*=\s*'live'/i);
  });

  it('3. enforces 7-day empty-annotation retry cooldown and preserves empty_annotation_retried_at across pipelines', async () => {
    const day0Ms = Date.UTC(2026, 11, 1, 0, 0, 0);
    const day0Iso = new Date(day0Ms).toISOString();
    const day2Ms = day0Ms + 2 * DAY_MS;
    const day8Ms = day0Ms + 8 * DAY_MS;
    const day8Iso = new Date(day8Ms).toISOString();
    const day38Ms = day0Ms + 38 * DAY_MS;

    const basePin = {
      pin_id: '300000000001', created_at_pinterest: '2026-11-20T00:00:00.000Z', creation_method: 'pinterest_platform',
      is_hydrated: true, save_count: 40, last_scraped_at: new Date(day0Ms - DAY_MS).toISOString(), visual_annotations: []
    };

    // Never checked -> false (Stage-1 deep); Day 2 -> true (7d cooldown, pidgets); Day 8 -> false (one-time deep retry)
    assert.equal(isStage1AnnotationCheckSatisfied({ ...basePin, metadata: {} }, { nowMs: day0Ms }), false);
    assert.equal(evaluateHydrationGuard({ ...basePin, metadata: {} }, day0Ms).lane, 'deep');

    const checkedOnce = { ...basePin, metadata: { deep_dna_checked_at: day0Iso } };
    assert.equal(isStage1AnnotationCheckSatisfied(checkedOnce, { nowMs: day2Ms }), true);
    assert.equal(evaluateHydrationGuard(checkedOnce, day2Ms).lane, 'pidgets');
    assert.equal(isStage1AnnotationCheckSatisfied(checkedOnce, { nowMs: day8Ms }), false);
    assert.equal(evaluateHydrationGuard(checkedOnce, day8Ms).lane, 'deep');
    assert.equal(isStage1AnnotationCheckSatisfied(checkedOnce, { nowMs: day8Ms, retryEnabled: false }), true);

    // Retry stamps BOTH deep_dna_checked_at and empty_annotation_retried_at -> satisfied forever after (Day 38 stays pidgets)
    const retryPatch = buildStage1DeepDnaMetaPatch({ pinResourceChecked: true, hadAnnotations: false, prevDeepDnaCheckedAt: day0Iso, nowIso: day8Iso });
    assert.deepEqual(retryPatch, { deep_dna_checked_at: day8Iso, empty_annotation_retried_at: day8Iso });
    const retriedPin = { ...basePin, metadata: retryPatch };
    assert.equal(isStage1AnnotationCheckSatisfied(retriedPin, { nowMs: day38Ms }), true);
    assert.equal(evaluateHydrationGuard(retriedPin, day38Ms).lane, 'pidgets');

    // Preservation across buildRichPinMetadataPayload, ingest-normalizer/dedup, campaign-enrollment, four-pillar-sync, recheck & dossier
    const richMeta = buildRichPinMetadataPayload({ pin_id: '300000000001' }, retryPatch);
    assert.deepEqual([richMeta.deep_dna_checked_at, richMeta.empty_annotation_retried_at], [day8Iso, day8Iso]);

    const deduped = prepareBatchIngestionPayload([
      { pin_id: '300000000001', save_count: 40, metadata: retryPatch },
      { pin_id: '300000000001', save_count: 45, metadata: { description: 'updated' } }
    ]);
    assert.equal(deduped.rows[0].metadata.empty_annotation_retried_at, day8Iso);

    const candMaster = normalizeCandidateForMasterIngest({ pin_id: '300000000001', save_count: 40, metadata: retryPatch });
    assert.equal(candMaster.metadata.empty_annotation_retried_at, day8Iso);

    const fpPrep = prepareFourPillarSyncInput({ pin_id: '300000000001', save_count: 45, pin_resource_checked: true, metadata: { deep_dna_checked_at: day0Iso } }, '300000000001');
    const fpMerged = applyExistingStage1MetaPatch(fpPrep.metaToStore, { existingMeta: { deep_dna_checked_at: day0Iso }, isVerifiedPinResource: true, hasAnnotations: false, nowIso: day8Iso });
    assert.deepEqual([fpMerged.deep_dna_checked_at, fpMerged.empty_annotation_retried_at], [day8Iso, day8Iso]);

    const recheckSql = createMockSql((q) => (/SELECT\s+visual_annotations/i.test(q) ? [{ visual_annotations: [], metadata: { deep_dna_checked_at: day0Iso } }] : []));
    const recheckRes = await recheckPinAnnotationsZeroCookie({
      sql: recheckSql, pinId: '300000000001', workspaceId: 1,
      fetchPinResourceFn: async () => ({ ok: true, pin: { pin_id: '300000000001', annotations: [] } })
    });
    assert.equal(recheckRes.ok, true);
    assert.equal(recheckSql.calls.filter((c) => /pins_daily_metrics/i.test(c.sql)).length, 0, '0 pins_daily_metrics writes on annotation recheck');
    const recheckUpdate = recheckSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql));
    assert.ok(recheckUpdate && JSON.stringify(recheckUpdate.values).includes('empty_annotation_retried_at'));

    const dossier = buildUnifiedDossier({
      cleanPinId: '300000000001',
      pin: { pin_id: '300000000001', title: 'Minimal Vase', save_count: 45, visual_annotations: [], metadata: retryPatch }
    });
    assert.equal(dossier.creative.empty_annotation_retried_at, day8Iso);
  });

  it('4. enforces MAX_VISUAL_ANNOTATION_TAGS=9 (Write-Once, exact PinResource order, 0 stopword deletion) across all pipelines', () => {
    assert.deepEqual([MAX_VISUAL_ANNOTATION_TAGS, MAX_CANONICAL_ANNOTATIONS], [9, 9]);
    const tags20 = Array.from({ length: 20 }, (_, i) => `Style Tag ${String(i + 1).padStart(3, '0')}`);
    const linked20 = tags20.map((name, i) => ({ name, idea_id: String(900000 + i), url: `https://www.pinterest.com/ideas/tag-${i + 1}/${900000 + i}/` }));
    const objs20 = tags20.map((label) => ({ label }));

    assert.equal(sanitizeVisualAnnotations(tags20).length, 9);
    assert.equal(slimVisualObjects(objs20).length, 9);
    assert.equal(slimAnnotationsWithLinks(linked20).length, 9);
    assert.equal(slimSeoRelatedInterests(tags20).length, 9);

    const richMeta = buildRichPinMetadataPayload({
      pin_id: '400000000001', visual_annotations: tags20, visual_objects: objs20,
      annotations_with_links: linked20, seo_related_interests: tags20
    });
    assert.deepEqual([
      richMeta.visual_objects.length, richMeta.annotations_with_links.length, richMeta.seo_related_interests.length
    ], [9, 9, 9]);

    // Write-Once: once visual_annotations are populated, incoming updates preserve original 9 in exact order
    const normBatch = prepareBatchIngestionPayload([
      { pin_id: '400000000001', save_count: 50, visual_annotations: tags20.slice(0, 9) },
      { pin_id: '400000000001', save_count: 55, visual_annotations: tags20.slice(9) }
    ]);
    assert.equal(normBatch.rows[0].visual_annotations.length, 9);
    assert.deepEqual(normBatch.rows[0].visual_annotations, tags20.slice(0, 9));

    assert.equal(normalizeCandidateForMasterIngest({ pin_id: '400000000001', save_count: 50, visual_annotations: tags20 }).visual_annotations.length, 9);
    assert.equal(normalizePinResourceDetails({ pin_id: '400000000001', visual_annotations: tags20, save_count: 50 }).annotations.length, 9);
    assert.equal(prepareFourPillarSyncInput({ pin_id: '400000000001', save_count: 50, visual_annotations: tags20, annotations_with_links: linked20 }, '400000000001').syncAnnotations.length, 9);

    const catRows = buildPinCategoryRows({ visualAnnotations: tags20, detailedAnnotations: linked20 });
    assert.equal(catRows.length, 9);

    const dossier = buildUnifiedDossier({
      cleanPinId: '400000000001',
      pin: { pin_id: '400000000001', title: 'Tagged Pin', save_count: 50, visual_annotations: tags20, metadata: { annotations_with_links: linked20 } }
    });
    assert.equal(dossier.creative.visual_annotations.length, 9);

    const pidgetsPin = buildPidgetsEnrichedPin({ pin_id: '400000000001', visual_annotations: tags20, metadata: {} }, { save_count: 60 });
    const carryoverPin = buildCachedCarryoverRecord({ pin_id: '400000000001', visual_annotations: tags20, metadata: {} }, null, { save_count: 60, repin_count: 10, comment_count: 0, share_count: 0 });
    assert.deepEqual([pidgetsPin.visual_annotations.length, carryoverPin.visual_annotations.length], [9, 9]);

    // Phase 4 removed legacy .slice(0, 8) badge truncation on related_interests & visual_objects
    const intelHtml = getPinDetailsIntelligenceHtml();
    const pageHtml = getPinDetailPageHtml('400000000001');
    assert.ok(intelHtml.includes('dossier?.seo?.related_interests || []'));
    assert.ok(intelHtml.includes('dossier?.seo?.visual_objects || []'));
    assert.equal(intelHtml.includes('.slice(0, 8)'), false, 'Pin Dossier SEO section must not cap related_interests or visual_objects at 8');
    assert.equal(pageHtml.includes('.slice(0, 8)'), false, 'Pin Dossier SSR page must not contain legacy .slice(0, 8) truncation');
  });

  it('5. enforces 10,000,000 / 1..3,650 Settings SSOT bounds on canonical GET/PATCH /api/workspaces/settings without clobbering or secret leakage', async () => {
    // Direct normalizer upper bounds & dead-control elimination
    const nbNorm = normalizeNewbornSettings({
      discovery: { max_queries_per_run: 12, hydration: { max_pin_hydrations_per_run: 90 }, surfaces: { fresh_boards: { max_boards_per_keyword: 88 }, ideas_feeds: { max_interests_per_run: 4 } } },
      qualification: {
        max_age_days: 9999, min_repin_count: 12_000_000, min_save_count: 9_500_000,
        min_repin_per_day: 11_000_000, min_save_per_day: 10_000_000, min_shares: 15_000_000,
        min_comments: 15_000_000, min_reactions: 15_000_000, max_creator_followers: 15_000_000
      }
    });
    assert.deepEqual([
      'max_queries_per_run' in nbNorm.discovery,
      'max_pin_hydrations_per_run' in nbNorm.discovery.hydration,
      'max_interests_per_run' in nbNorm.discovery.surfaces.ideas_feeds,
      nbNorm.discovery.surfaces.fresh_boards.max_boards_per_keyword
    ], [false, false, false, 50]);
    assert.deepEqual([
      nbNorm.qualification.max_age_days, nbNorm.qualification.min_repin_count, nbNorm.qualification.min_save_count,
      nbNorm.qualification.min_repin_per_day, nbNorm.qualification.min_save_per_day,
      nbNorm.qualification.min_shares, nbNorm.qualification.min_comments, nbNorm.qualification.min_reactions,
      nbNorm.qualification.max_creator_followers
    ], [3650, 10_000_000, 9_500_000, 10_000_000, 10_000_000, 10_000_000, 10_000_000, 10_000_000, 10_000_000]);
    assert.equal(normalizeNewbornSettings({ qualification: { max_age_days: 0 } }).qualification.max_age_days, 1);

    const pgrBounds = normalizePinGraphRules({ min_saves: 12_000_000, min_repins: 9_999_999, max_pin_age_days: 5000 });
    assert.deepEqual([pgrBounds.min_saves, pgrBounds.min_repins, pgrBounds.max_pin_age_days], [10_000_000, 9_999_999, 3650]);
    const folderPgr = sanitizeFolderPinGraphRules({ min_saves: 15_000_000, min_repins: 10_000_000, max_pin_age_days: 3650 });
    assert.deepEqual([folderPgr.min_saves, folderPgr.min_repins, folderPgr.max_pin_age_days], [10_000_000, 10_000_000, 3650]);

    const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rawCookieSecret = '_pinterest_sess=SuperSecretVaultSess777; _auth=1';
    const encCookie = encryptSecret(rawCookieSecret, {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: encKey }
    });

    // Stateful mock DB verifying canonical /api/workspaces/settings partial updates, catalogs & zero secret leakage
    const dbRow = {
      workspace_id: 1, max_pin_age_days: 30, min_repin_count: 1500, min_save_count: 100, default_serp_top_n: 25,
      auto_track_serp_creators: true, guest_only_discovery: false, default_newborn_cadence_days: 10,
      watchlist_daily_metrics_enabled: true, watchlist_full_sweep_enabled: true, watchlist_sweep_interval_days: 7,
      watchlist_pins_auto_related_enabled: false, watchlist_pins_related_limit: 30, execution_mode: 'fleet',
      auth_max_concurrent_shards_per_cookie: 4,
      extraction_targets: {
        taxonomy_refresh_days: 14, empty_annotation_retry_days: 10, default_capsule_mode: 'raw_capsule',
        search: { enabled: true, target_pins: 400 }, boards: { enabled: true, max_boards_per_keyword: 8, target_pins_per_board: 75 },
        idea_page: { enabled: true, target_pins: 250 }, home_feed: { enabled: false, target_pins: 250 }, related_pins: { target_pins: 300 }
      },
      pin_graph_rules: {
        min_saves: 500, min_repins: 2500, max_pin_age_days: 45,
        match_mode: 'all', linkless_only: true, max_pages: 45, seed_dedup_days: 21, engine_mode: 'seo_pure'
      },
      last_discovery_run_at: null,
      last_watchlist_poll_at: null,
      updated_at: '2026-12-11T00:00:00.000Z'
    };

    const unwrapJsonArg = (v) => {
      if (v && typeof v === 'object' && v.value !== undefined) {
        return typeof v.value === 'string' ? JSON.parse(v.value) : v.value;
      }
      if (typeof v === 'string' && v.trim().startsWith('{')) return JSON.parse(v);
      return null;
    };

    const settingsSql = createMockSql((q, vals) => {
      if (/FROM\s+workspaces\b/i.test(q)) return [{ id: 1, name: 'Default' }];
      if (/FROM\s+workspace_cookie_pool\b/i.test(q)) {
        return [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-11', auth_daily_requests: 0 }];
      }
      if (/INSERT\s+INTO\s+workspace_settings/i.test(q)) {
        const jsonObjs = vals.map(unwrapJsonArg).filter(Boolean);
        dbRow.max_pin_age_days = Number(vals[1]);
        dbRow.min_repin_count = Number(vals[2]);
        dbRow.min_save_count = Number(vals[3]);
        dbRow.default_serp_top_n = Number(vals[4]);
        if (jsonObjs[0]) dbRow.extraction_targets = jsonObjs[0];
        if (jsonObjs[1]) dbRow.pin_graph_rules = jsonObjs[1];
        return [{ ...dbRow, has_cookie: true }];
      }
      if (/FROM\s+workspace_settings\b/i.test(q)) return [{ ...dbRow, has_cookie: true }];
      return [];
    });

    const app = makeTestApp({ sql: settingsSql, env: { COOKIE_ENCRYPTION_KEY: encKey } });
    try {
      const assertNoSecretLeak = (rawBody) => {
        assert.equal(rawBody.includes('"pinterest_cookie_enc"'), false, 'pinterest_cookie_enc property must never leak');
        assert.equal(rawBody.includes('SuperSecretVaultSess777'), false, 'raw cookie value must never leak');
        assert.equal(rawBody.includes(encCookie), false, 'encrypted cookie blob must never leak');
        assert.equal(rawBody.includes('"newborn_settings"'), false, 'raw newborn_settings column must never leak');
      };

      // 1a) Strict uniform HTTP 400 on ANY out-of-bounds / off-enum PATCH (zero silent clamping)
      for (const badPayload of [
        { max_pin_age_days: 9999 },
        { min_repin_count: 12_000_000 },
        { min_save_count: -1 },
        { default_serp_top_n: 51 },
        { watchlist_pins_related_limit: 9 },
        { default_newborn_cadence_days: 99 },
        { watchlist_sweep_interval_days: 15 },
        { extraction_targets: { search: { enabled: true, target_pins: 9999 } } },
        { pin_graph_rules: { max_pages: 999 } },
        { qualification: { max_age_days: 0 } }
      ]) {
        const badRes = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: AUTH_HDR, payload: badPayload });
        assert.equal(badRes.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}, got ${badRes.statusCode}: ${badRes.body}`);
      }
      const stripLegacyRel = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: AUTH_HDR, payload: { extraction_targets: { related_pins: { enabled: true, target_pins: 300 } } } });
      assert.equal(stripLegacyRel.statusCode, 200);
      assert.equal('related_pins' in stripLegacyRel.json().settings.extraction_targets, false);

      // 1b) Valid-boundary PATCH /api/workspaces/settings -> updates bounds & search target WITHOUT clobbering extra extraction_targets or pin_graph_rules
      const rWs = await app.inject({
        method: 'PATCH', url: '/api/workspaces/settings', headers: AUTH_HDR,
        payload: { max_pin_age_days: 3650, min_repin_count: 10_000_000, min_save_count: 8_500_000, extraction_targets: { search: { enabled: true, target_pins: 600 } } }
      });
      assert.equal(rWs.statusCode, 200, rWs.body);
      assertNoSecretLeak(rWs.body);
      assert.deepEqual([dbRow.max_pin_age_days, dbRow.min_repin_count, dbRow.min_save_count], [3650, 10_000_000, 8_500_000]);
      assert.deepEqual([dbRow.extraction_targets.taxonomy_refresh_days, dbRow.extraction_targets.empty_annotation_retry_days, dbRow.extraction_targets.default_capsule_mode, dbRow.extraction_targets.search.target_pins, dbRow.extraction_targets.boards.max_boards_per_keyword], [14, 10, 'raw_capsule', 600, 8]);
      assert.deepEqual([dbRow.pin_graph_rules.min_saves, dbRow.pin_graph_rules.min_repins, dbRow.pin_graph_rules.linkless_only, dbRow.pin_graph_rules.max_pages, dbRow.pin_graph_rules.match_mode], [500, 2500, true, 45, 'all']);

      // 2) Partial PATCH /api/workspaces/settings with qualification + discovery aliases -> updates without clobbering sibling nested objects
      const rAlias = await app.inject({
        method: 'PATCH', url: '/api/workspaces/settings', headers: AUTH_HDR,
        payload: { qualification: { max_age_days: 180, min_save_count: 9_250_000 }, discovery: { related_engine_mode: 'both' } }
      });
      assert.equal(rAlias.statusCode, 200, rAlias.body);
      assertNoSecretLeak(rAlias.body);
      assert.deepEqual([dbRow.max_pin_age_days, dbRow.min_save_count, dbRow.pin_graph_rules.engine_mode], [180, 9_250_000, 'both']);
      assert.deepEqual([dbRow.extraction_targets.taxonomy_refresh_days, dbRow.extraction_targets.empty_annotation_retry_days, dbRow.extraction_targets.default_capsule_mode], [14, 10, 'raw_capsule']);
      assert.deepEqual([dbRow.pin_graph_rules.min_saves, dbRow.pin_graph_rules.min_repins, dbRow.pin_graph_rules.linkless_only, 'auto_trigger_enabled' in dbRow.pin_graph_rules, dbRow.pin_graph_rules.max_pages, dbRow.pin_graph_rules.seed_dedup_days], [500, 2500, true, false, 45, 21]);

      // 3) Canonical GET /api/workspaces/settings omits duplicate static catalogs, returns schedule, cookie_status & zero secrets
      const rGet = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH_HDR });
      assert.equal(rGet.statusCode, 200, rGet.body);
      assertNoSecretLeak(rGet.body);
      const body = rGet.json();
      assert.deepEqual([body.settings.max_pin_age_days, body.settings.min_save_count, body.pin_graph_rules.engine_mode, body.pin_graph_rules.min_saves], [180, 9_250_000, 'both', 500]);
      assert.ok(body.schedule && typeof body.schedule.auto_track_enabled === 'boolean' && typeof body.schedule.cadence === 'string');
      assert.deepEqual([body.cookie_status.has_cookie, body.cookie_status.preview, body.cookie_status.cookie_health], [true, '[CONFIGURED]', 'valid']);
      for (const dropped of ['surfaces_catalog', 'valid_upload_provenance', 'l1_interests_catalog', 'supported_trend_types', 'supported_countries']) {
        assert.equal(dropped in body, false, `Static catalog ${dropped} must be served from /assets/js/catalogs.js only`);
      }

      // 4) Retired /api/newborn/settings returns uniform 404 NOT_FOUND
      for (const method of ['GET', 'PATCH']) {
        const retiredRes = await app.inject({ method, url: '/api/newborn/settings', headers: AUTH_HDR, ...(method === 'PATCH' ? { payload: {} } : {}) });
        assert.equal(retiredRes.statusCode, 404);
        assert.deepEqual({ success: retiredRes.json().success, error: retiredRes.json().error }, { success: false, error: 'NOT_FOUND' });
      }
    } finally {
      await app.close();
    }
  });
});
