/**
 * tests/05-keywords-campaigns-crossover.test.mjs
 *
 * Pure behavioral test entrypoint (< 250 LOC) orchestrating:
 * - Keyword quotas, SERP analytics, typeahead/visual-lens cache & Folder 13 crossover parity
 * - Shared-keyword 409 guards, SERP tombstones, cluster seed isolation & autocomplete/rate limits
 * - Phase 4A zero-cookie expansion, intake orchestrator, smart pin-graph rules & campaign controls
 * - Phase 4A.1–4A.6 forensic remediations, 3-switch parity, multi-workspace lifecycle & wire-URL sweeps
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pruneFolderPins } from '../src/modules/keywords/folders-pruning.mjs';
import {
  listFolderCreatorsWithDiscovery,
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  toggleFolderCreatorTracking
} from '../src/modules/keywords/folders-creators.mjs';
import {
  dismissCreatorInFolder,
  dismissCreatorInWorkspace,
  clearCreatorDismissal
} from '../src/modules/workspaces/creator-dismissals-sql.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

import {
  runKeywordQuotasAndAnalyticsTests,
  runTypeaheadAndVisualLensCacheTests,
  runFolderCrossoverAccountingParityTests,
  runCampaignTrackingWorkspaceIsolationTests,
  runSerpIgnoredTombstoneGuardTests,
  runClusterSeedWorkspaceIsolationTests,
  runMultiEntityAutocompleteTests,
  runBatchGlobalSavesRateLimitTests
} from './helpers/t05-quotas-crossover-tests.mjs';
import {
  runZeroCookieExpansionCapsulesTests,
  runCookieRouterZeroCookieHygieneTests,
  runSmartRelatedPinsRulesTests,
  runModularKeywordIntakeControlsTests
} from './helpers/t05-phase4a-expansion-rules-tests.mjs';
import {
  runPhase4A1XssUrlRejectionTests,
  runPhase4A1NullAgeAndHeadersTests,
  runPhase4A1SwitchesAndEgressTests
} from './helpers/t05-phase4a1-switches-egress-tests.mjs';
import {
  runPhase4A2ZeroEgressIntakeSyncTests,
  runPhase4A2SingleKeywordSwitchParityTests
} from './helpers/t05-phase4a2-egress-switches-tests.mjs';
import {
  runPhase4A2SerpDisplacedXssTests,
  runPhase4A3Stage0ExpansionTests,
  runPhase4A3ScopedModeCTests,
  runPhase4A3ModesABGatingTests
} from './helpers/t05-phase4a3-modes-tests.mjs';
import {
  runPhase4A4WorkspaceLifecycleTests,
  runPhase4A4CrossWorkspaceSwitchTests,
  runPhase4A4Stage2ConsolidationTests,
  runPhase4A4FleetIntakeFidelityTests
} from './helpers/t05-phase4a4-lifecycle-switch-tests.mjs';
import {
  runSharedKeyword409AndPruneTests,
  runPhase4A5UnifiedLifecycleTests,
  runPhase4A5ExplicitFolderLinkTests,
  runPhase4A5SyncPauseParityTests,
  runPhase4A5SerpDossierXssTests
} from './helpers/t05-phase4a5-closure-tests.mjs';
import {
  runPhase4A6FolderItemsIdorTests,
  runPhase4A6Ws1AdoptionSlugTests,
  runPhase4A6ImplicitSyncAndExpansionTests,
  runPhase4A6WireUrlSweepTests
} from './helpers/t05-phase4a6-idor-sync-tests.mjs';

describe('05. Keyword Quotas, SERP Analytics, Typeahead & Visual Lens Cache', () => {
  it('computes SERP quotas, median velocity, null-safe opportunity score, country allowlist, and vacuum scores', () => {
    runKeywordQuotasAndAnalyticsTests();
  });

  it('caches typeahead by term+count with cloned arrays and evicts visual-lens inflight on sync throw while retaining seed_pin', async () => {
    await runTypeaheadAndVisualLensCacheTests();
  });
});

describe('05. Campaign Folder Crossover Accounting Parity, Cache Isolation & Tracking Isolation', () => {
  it('preserves Folder 13 accounting parity (active + vault + tracked_only === total_unique_pins), rejects missing workspaceId with 400, and isolates folder cache eviction per workspace', async () => {
    await runFolderCrossoverAccountingParityTests();
  });

  it('enforces workspace isolation for campaign_tracked_pins and campaign_pin_graph_seeds (with real pinIds insert)', async () => {
    await runCampaignTrackingWorkspaceIsolationTests();
  });
});

describe('05. Shared-Keyword / SERP-Tombstone 409 Guards & Cluster Seed Tenant Isolation', () => {
  it('enforces B1 workspace-scoped resolveKeywordBySlug, B2 apply_to_all/409 KEYWORD_SHARED, pruneFolderPins workspaceId forwarding, and 409 SERP_TOMBSTONE_SHARED', async () => {
    await runSharedKeyword409AndPruneTests();
  });

  it('scopes keyword_ignored_pins with all-workspaces tombstone guard in crawlKeywordSERP and kip.workspace_id = kfi.workspace_id across all 4 folder consolidation queries in keyword-fleet (P1-2)', async () => {
    await runSerpIgnoredTombstoneGuardTests();
  });

  it('enforces bulkCreateClusterSeedsService workspace ownership guard, UMP stub ordering before campaign_pin_graph_seeds, and ascending-sorted deduplicated UNNEST', async () => {
    await runClusterSeedWorkspaceIsolationTests();
  });
});

describe('05. Multi-Entity Autocomplete & Batch Global Saves Rate Limiter', () => {
  it('validates autocomplete query parsing, URL resolvers, and workspace-scoped folder search', async () => {
    await runMultiEntityAutocompleteTests();
  });

  it('rejects forged API keys and buckets batch-global-saves rate limits on trusted request.ip / socket.remoteAddress ignoring spoofed cf-connecting-ip & X-Forwarded-For', () => {
    runBatchGlobalSavesRateLimitTests();
  });
});

describe('05. Phase 4A Zero-Cookie Expansion, Intake Orchestrator, Smart Pin-Graph Rules & Campaign Controls', () => {
  it('formats guided search capsules deterministically, persists all 4 expansion sources, caches trends, enforces ZERO_COOKIE typeahead & uncapped ideas_pivots', async () => {
    await runZeroCookieExpansionCapsulesTests();
  });

  it('enforces cookie-router ZERO_COOKIE hygiene (strips cookie + x-csrftoken) and maps all 5 zero-cookie endpoints', () => {
    runCookieRouterZeroCookieHygieneTests();
  });

  it('evaluates Smart Related Pins rules (age + saves + repins + match_mode + linkless) and reuses fresh seeds within 14d skipping HTTP', async () => {
    await runSmartRelatedPinsRulesTests();
  });

  it('supports nullable serp_top_n inheritance, campaign switches, and modular POST /api/keywords/intake with related_pins_status', async () => {
    await runModularKeywordIntakeControlsTests();
  });
});

describe('05. Phase 4A.1 Forensic Remediation (XSS URLs, 3-Switch Gates, Fleet Intake, Null Age, Cookie Hygiene, Capsules)', () => {
  it('P0-2 & P2-6: rejects entity-encoded javascript: URLs post-decode across SERP, graph-writer, trends, crossover; preserves null follower_count and clamps golden_score', async () => {
    await runPhase4A1XssUrlRejectionTests();
  });

  it('P1-2, P1-3 & Zero-VPS-Egress: coerces legacy source_type=creator, enforces 3-switch gates across routes/fleet/velocity crawler, and dispatches fleet from intake-orchestrator', async () => {
    await runPhase4A1SwitchesAndEgressTests();
  });

  it('P1-6, P2-1, P2-4 & P2-5: enforces NULL age_days guards, Headers normalization & strict ZERO_COOKIE URL routing, word-boundary/Unicode capsules, and 14d seed timestamp preservation', async () => {
    await runPhase4A1NullAgeAndHeadersTests();
  });
});

describe('05. Phase 4A.2 Surgical Closure (Zero-Egress Intake/Sync, Single-Keyword 3-Switch Parity, SERP/Displaced/Pulse XSS Read Mappers)', () => {
  it('P1-1 & P1-2: enforces 503 GITHUB_TOKEN_MISSING with 0 Pinterest calls on /api/keywords/intake & /api/keywords/sync, and dispatches fleet 202 on sync', async () => {
    await runPhase4A2ZeroEgressIntakeSyncTests();
  });

  it('P1-4: enforces single-keyword 3-switch parity across dispatch-workflow, keyword-velocity-mode-a, and keyword-fleet-dispatch', async () => {
    await runPhase4A2SingleKeywordSwitchParityTests();
  });

  it('P2-1: sanitizes entity-encoded XSS destination URLs and decodes HTML text across serp-dossier-service, displaced-and-tombstones, pulse-queries, pulse-normalizers, and pulse-payload-builder', async () => {
    await runPhase4A2SerpDisplacedXssTests();
  });
});

describe('05. Phase 4A.3 Closure (Stage 0 4-Source Expansion, Scoped Mode C, TT/TF/FT/FF + enable_serp_harvest=false, Mode A/B Barriers, workspace_id & crawl_scope 400)', () => {
  it('P1-4a: runs Stage 0 zero-cookie 4-source keyword expansion persisting keyword_expansions & trends_cache via runStage0KeywordExpansions and runKeywordFleetDispatch', async () => {
    await runPhase4A3Stage0ExpansionTests();
  });

  it('P1-4b & P2-2: scopes folder_id + target_keyword across Mode C dispatch & worker, and blocks TF + enable_serp_harvest=false across routes, Stage 0, Mode A & Mode B', async () => {
    await runPhase4A3ScopedModeCTests();
  });

  it('P1-5, P1-6, P1-3 & P2-3: enforces Mode B pre-Phase1A gating, Mode A WS1 ungrouped / WS2 FF / comma-dispatch 0s barrier, workspace_id forwarding & crawl_scope 400 validation', async () => {
    await runPhase4A3ModesABGatingTests();
  });
});

describe('05. Phase 4A.4 Closure (Multi-Workspace Keyword Lifecycle & Conflict Isolation, Cross-Workspace Switch/Dispatch Closure, Stage 2 Scoped Consolidation & Fleet Intake Fidelity)', () => {
  it('P1-2 & P2-4: isolates POST /api/keywords & batchRegisterKeywords across WS2 folders/400/404, preserves foreign paused tracked_keywords with 0 overwrites, keeps WS1 ungrouped parity, and sanitizes wire URLs', async () => {
    await runPhase4A4WorkspaceLifecycleTests();
  });

  it('P2-1a: closes WS2 -> WS1 FF cross-workspace target_keyword across dispatch-workflow (404), resolveKeywordCampaignSwitches, Stage 0 dispatch (0 tasks, 0 reactivations) & Mode C all_serp_keyword_ids', async () => {
    await runPhase4A4CrossWorkspaceSwitchTests();
  });

  it('P2-1b: scopes Stage 2 runKeywordFleetConsolidate to WORKSPACE_ID across global broadcast, single keyword & folder cluster and excludes keyword_ignored_pins', async () => {
    await runPhase4A4Stage2ConsolidationTests();
  });

  it('P3-1: preserves Fleet /intake country & run_expansion via intake_ws_${wid} metadata and gates metadata-paused folders cleanly', async () => {
    await runPhase4A4FleetIntakeFidelityTests();
  });
});

describe('05. Phase 4A.5 Closure (P1-1 Unified Keyword Lifecycle, P2-5 Folder Items Explicit Linking, P3-1 Sync Pause Parity & P2-2 SERP Pin Dossier XSS Sanitization)', () => {
  it('P1-1(A/B/C): unlocks ungrouped WS1 keywords in assertKeywordInWorkspace/updateKeywordSettings/resolveKeywordBySlug, preserves WS1 ownership on WS2 co-enrollment, rejects unlinked shared keywords, and omits private fields', async () => {
    await runPhase4A5UnifiedLifecycleTests();
  });

  it('P2-5: prevents POST /api/folders/:id/items & direct batchRegisterKeywords without folderId from polluting oldest WS2 folder #20', async () => {
    await runPhase4A5ExplicitFolderLinkTests();
  });

  it('P3-1: enforces POST /api/keywords/sync 409 pause parity across BOTH fleet & direct modes while permitting force=true', async () => {
    await runPhase4A5SyncPauseParityTests();
  });

  it('P2-2: sanitizes image_url, destination_url, creator_avatar_url (per-candidate fallback), board_url & creator_url on GET /api/keywords/pins/dossier & getPinDeepDossier', async () => {
    await runPhase4A5SerpDossierXssTests();
  });
});

describe('05. Phase 4A.6 Exhaustive Closure (P1-1 Folder Items IDOR, P1-2 Enrollment/Slug/WS1 Adoption, P3-1 Implicit Sync Pause, Expansion Route Siblings & Canonical Wire-JSON URL Sweep)', () => {
  it('P1-1: rejects cross-tenant & invalid keyword_id/keyword_ids on POST /api/folders/items and POST /api/folders/:id/items while allowing owned IDs', async () => {
    await runPhase4A6FolderItemsIdorTests();
  });

  it('P1-2: preserves ungrouped WS1 keywords in ensureFolderKeywordsLinkedTx, matches canonical_keyword slug in findKeywordOwnership, and adopts WS1 default folder on shared keyword', async () => {
    await runPhase4A6Ws1AdoptionSlugTests();
  });

  it('P3-1 & Expansion Siblings: gates implicit-folder POST /api/keywords/sync (fleet & direct), guards tracked_keyword_id on /expansions/route, and sanitizes cached trends popular_pins', async () => {
    await runPhase4A6ImplicitSyncAndExpansionTests();
  });

  it('P2-3/P2-4/P2-5/P3-3: enforces canonical protocol-relative & control-char URL sanitization across all 8 keyword/folder serializers', async () => {
    await runPhase4A6WireUrlSweepTests();
  });
});

describe('05. V6 [G1] 4-Control Pruning & Campaign Dismissed Creators', () => {
  it('enforces pure 4-control [G1] pruning validation, daily_save_velocity IS NOT NULL, Pidgets /50 savings, and campaign_dismissed_pins', async () => {
    const baseSql = createMockSql((q) => {
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'G1 Camp', metadata: {} }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH membership_union AS/i.test(q)) {
        return Array.from({ length: 51 }, (_, i) => ({
          keyword_id: 5, kw_ids: [5], pin_id: String(900000000001 + i), daily_save_velocity: 0, is_displaced: true
        }));
      }
      return [];
    });
    await assert.rejects(() => pruneFolderPins(baseSql, 10, { scope: 'active' }, { workspaceId: 2 }), (e) => e?.status === 400);
    await assert.rejects(() => pruneFolderPins(baseSql, 10, { scope: 'all' }, { workspaceId: 2 }), (e) => e?.status === 400);
    await assert.rejects(() => pruneFolderPins(baseSql, 10, { scope: 123 }, { workspaceId: 2 }), (e) => e?.status === 400);
    await assert.rejects(() => pruneFolderPins(baseSql, 10, { scope: 'displaced', min_pin_age_days: 15 }, { workspaceId: 2 }), (e) => e?.status === 400);

    const dry = await pruneFolderPins(baseSql, 10, { dry_run: true, scope: 'all_non_active' }, { workspaceId: 2 });
    assert.deepEqual([dry.pins_affected, dry.daily_pidgets_calls_saved, dry.summary.min_days_tracked], [51, 2, 3]);
    const candSql = baseSql.calls.find((c) => /WITH membership_union AS/i.test(c.sql)).sql;
    assert.match(candSql, /ws_vel\.daily_save_velocity IS NOT NULL/i);
    assert.match(candSql, /psf\.in_active_serp = FALSE/i);

    const exec = await pruneFolderPins(baseSql, 10, { dry_run: false, scope: 'newborn' }, { workspaceId: 2 });
    assert.deepEqual([exec.dry_run, exec.dismissed_pins, exec.daily_pidgets_calls_saved], [false, 51, 2]);
    assert.ok(baseSql.calls.some((c) => /INSERT INTO public\.campaign_dismissed_pins/i.test(c.sql)));
  });

  it('persists/clears relational workspace_dismissed_creators rows and anti-joins dismissed handles in listFolderCreatorsWithDiscovery SQL', async () => {
    const dismissed = [{ workspace_id: 2, folder_id: 10, username: 'blocked_one' }];
    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO workspace_dismissed_creators/i.test(q)) {
        const isWsGlobal = /VALUES\s*\(\s*\$1\s*,\s*NULL\s*,\s*\$2\s*\)/i.test(q);
        const row = isWsGlobal
          ? { workspace_id: Number(vals[0]), folder_id: null, username: String(vals[1]) }
          : { workspace_id: Number(vals[0]), folder_id: Number(vals[1]), username: String(vals[2]) };
        if (!dismissed.some((d) => d.workspace_id === row.workspace_id && d.folder_id === row.folder_id && d.username === row.username)) {
          dismissed.push(row);
        }
        return [];
      }
      if (/DELETE FROM workspace_dismissed_creators/i.test(q)) {
        const wid = Number(vals[0]);
        const uname = String(vals[1]);
        const fid = vals.length >= 3 ? Number(vals[2]) : null;
        for (let i = dismissed.length - 1; i >= 0; i -= 1) {
          const d = dismissed[i];
          if (d.workspace_id === wid && d.username === uname && (d.folder_id === null || (fid !== null && d.folder_id === fid))) {
            dismissed.splice(i, 1);
          }
        }
        return [];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Creators', auto_track_serp_creators: false, metadata: {} }];
      if (/FROM folder_creators_serp fcs/i.test(q)) {
        assert.match(q, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc WHERE wdc\.workspace_id =/i);
        assert.match(q, /wdc\.folder_id IS NULL OR wdc\.folder_id =/i);
        const rows = [
          { id: 'serp_blocked_one', competitor_id: null, username: 'blocked_one', pin_count: 4, is_linked: false, is_origin_creator: true, is_saved_by_pinner: true, is_domain_owner: false },
          { id: 'serp_keep_me', competitor_id: null, username: 'keep_me', pin_count: 4, is_linked: false, is_origin_creator: true, is_saved_by_pinner: false, is_domain_owner: false }
        ];
        return rows.filter((r) => !dismissed.some((d) => d.workspace_id === 2 && d.username === r.username && (d.folder_id === null || d.folder_id === 10)));
      }
      return [];
    });

    assert.equal(await dismissCreatorInFolder(sql, 2, 10, '@New_Skip'), true);
    assert.equal(await dismissCreatorInWorkspace(sql, 2, '@Global_Skip'), true);
    assert.deepEqual(dismissed.map((d) => [d.folder_id, d.username]), [[10, 'blocked_one'], [10, 'new_skip'], [null, 'global_skip']]);

    assert.equal(await clearCreatorDismissal(sql, 2, 'new_skip', { folderId: 10 }), true);
    assert.deepEqual(dismissed.map((d) => [d.folder_id, d.username]), [[10, 'blocked_one'], [null, 'global_skip']]);

    const fc = await listFolderCreatorsWithDiscovery(sql, 10, { workspaceId: 2 });
    assert.deepEqual(fc.creators.map((c) => c.username), ['keep_me']);
    assert.deepEqual([fc.creators[0].campaign_pins_count, fc.creators[0].creator_role, fc.creators[0].total_pins], [4, 'origin', null]);
  });

  it('persists relational workspace_dismissed_creators on unlinkCreatorFromFolder & tracked:false, and emits auto_track_serp_creators + role/surface forwarding on GET /api/folders/:id/creators', async () => {
    const dismissed = [];
    let linkedActive = true;
    const isDismissed = (wid, fid, uname) => dismissed.some(
      (d) => d.workspace_id === wid && d.username === uname && (d.folder_id === null || d.folder_id === fid)
    );
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) {
        return [{ id: 1, name: 'Default', slug: 'default', is_default: true }, { id: 2, name: 'WS2', slug: 'ws-2', is_default: false }];
      }
      if (/INSERT INTO workspace_dismissed_creators/i.test(q)) {
        const isWsGlobal = /VALUES\s*\(\s*\$1\s*,\s*NULL\s*,\s*\$2\s*\)/i.test(q);
        const row = isWsGlobal
          ? { workspace_id: Number(vals[0]), folder_id: null, username: String(vals[1]) }
          : { workspace_id: Number(vals[0]), folder_id: Number(vals[1]), username: String(vals[2]) };
        if (!dismissed.some((d) => d.workspace_id === row.workspace_id && d.folder_id === row.folder_id && d.username === row.username)) {
          dismissed.push(row);
        }
        return [];
      }
      if (/DELETE FROM workspace_dismissed_creators/i.test(q)) {
        const wid = Number(vals[0]);
        const uname = String(vals[1]);
        const fid = vals.length >= 3 ? Number(vals[2]) : null;
        for (let i = dismissed.length - 1; i >= 0; i -= 1) {
          const d = dismissed[i];
          if (d.workspace_id === wid && d.username === uname && (d.folder_id === null || (fid !== null && d.folder_id === fid))) {
            dismissed.splice(i, 1);
          }
        }
        return [];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 2, name: 'Creators', auto_track_serp_creators: false, metadata: {} }];
      if (/UPDATE folder_competitor_items[\s\S]*SET is_active = FALSE/i.test(q)) {
        linkedActive = false;
        return [{ id: 91, competitor_id: 501 }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        linkedActive = true;
        return [{ id: 91, folder_id: 10, competitor_id: 501, is_active: true }];
      }
      if (/SELECT username FROM competitor_profiles WHERE id =/i.test(q)) return [{ username: 'baker_one' }];
      if (/SELECT id, profile_status FROM competitor_profiles/i.test(q)) return [];
      if (/AS has_active_folder[\s\S]*AS has_watchlist/i.test(q)) return [{ has_active_folder: true, has_watchlist: false }];
      if (/FROM folder_creators_serp fcs/i.test(q)) {
        const rows = [
          { id: 'serp_baker_one', competitor_id: null, username: 'baker_one', pin_count: 3, campaign_pins_count: 3, is_linked: false, is_origin_creator: true, is_saved_by_pinner: false, is_domain_owner: false },
          { id: 'serp_saver_two', competitor_id: null, username: 'saver_two', pin_count: 2, campaign_pins_count: 2, is_linked: false, is_origin_creator: false, is_saved_by_pinner: true, is_domain_owner: false }
        ];
        return rows.filter((r) => !isDismissed(2, 10, r.username));
      }
      if (/FROM folder_competitor_items fci/i.test(q)) return [];
      return [];
    });

    await unlinkCreatorFromFolder(sql, 10, 501, { workspaceId: 2 });
    assert.equal(linkedActive, false);
    assert.deepEqual(dismissed, [{ workspace_id: 2, folder_id: 10, username: 'baker_one' }], 'unlinkCreatorFromFolder must persist folder dismissal in workspace_dismissed_creators');

    const afterUnlink = await listFolderCreatorsWithDiscovery(sql, 10, { workspaceId: 2 });
    assert.deepEqual(afterUnlink.creators.map((c) => c.username), ['saver_two'], 'Dismissed creator must not resurface via auto-discovery');

    await linkCreatorToFolder(sql, 10, 501, { workspaceId: 2 });
    assert.deepEqual(dismissed, [], 'linkCreatorToFolder must clear relational dismissal');

    await toggleFolderCreatorTracking(sql, 10, 'auto_skip_user', { tracked: false, workspaceId: 2 });
    assert.deepEqual(dismissed, [{ workspace_id: 2, folder_id: 10, username: 'auto_skip_user' }], 'tracked:false must persist folder dismissal in workspace_dismissed_creators');

    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/folders/10/creators?discovery=true&role=saved_by&surface=newborn',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal('all_creators' in body, false);
      assert.equal('auto_discover_creators' in body, false);
      assert.equal(body.auto_track_serp_creators, false, 'GET /api/folders/:id/creators must emit typed auto_track_serp_creators');
      assert.deepEqual(body.creators.map((c) => c.username), ['saver_two']);
      const aggCall = sql.calls.find((c) => /FROM folder_creators_serp fcs/i.test(c.sql) && /FROM workspace_newborn_pins\b/i.test(c.sql));
      assert.ok(aggCall, 'GET /api/folders/:id/creators must forward surface=newborn filter to SQL');
      assert.equal(/FROM keyword_serp_positions\b/i.test(aggCall.sql), false, 'surface=newborn must exclude non-newborn SERP union branch');

      const skipRes = await app.inject({
        method: 'DELETE',
        url: '/api/folders/10/creators/unowned_handle',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(skipRes.statusCode, 200);
      assert.equal(skipRes.json().skipped, true);
    } finally {
      await app.close();
    }
  });
});
