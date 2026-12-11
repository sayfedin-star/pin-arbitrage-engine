/**
 * tests/06-newborn-discover-cluster.test.mjs
 *
 * Pure behavioral test entrypoint (< 120 LOC) orchestrating Phase 4A Newborn Discovery:
 * - Settings, deadlock-free default surfaces, outlier_ratio scoring & rookie removal
 * - Run queue dedupe/drain/cancel, non-Cartesian fleet sharding & cluster builder
 * - Workspace isolation on `workspace_newborn_pins`, promotions & campaign inbox
 * - Harvester UMP-first ordering, Cookie Router zero-cookie/vault health & AIMD gating
 * - Phase 4A.1-4A.6 forensic remediations, campaign switch gates & wire URL sanitization
 */

import { describe, it } from 'node:test';

import {
  runNewbornSettingsAndScoringTests,
  runNewbornIdeaPageAndLaunchpadTests,
  runNewbornQueueShardsAndClusterTests
} from './helpers/t06-settings-and-queue-tests.mjs';
import {
  runNewbornWorkspaceIsolationAndInboxTests,
  runNewbornHarvesterUmpFirstTests
} from './helpers/t06-isolation-and-harvester-tests.mjs';
import {
  runNewbornCookieRouterAndAimdTests,
  runNewbornPhase4A1XssTests,
  runNewbornPhase4A1SwitchGateTests
} from './helpers/t06-router-and-phase4a1-tests.mjs';
import {
  runNewbornPhase4A2FleetDefaultTests,
  runNewbornPhase4A3FolderGateTests
} from './helpers/t06-phase4a2-4a3-tests.mjs';
import {
  runNewbornMetadataPausedFolderTests,
  runNewbornPhase4A5WireSanitizerTests
} from './helpers/t06-paused-and-phase4a5-tests.mjs';
import { runNewbornPhase4A6SanitizerAndPromoteTests } from './helpers/t06-phase4a6-wire-tests.mjs';
import { runWave2BDiscoverTrendsAndClusterTests } from './helpers/t06-wave2b-discover-trends-tests.mjs';

describe('06. Newborn Settings, Surface Deadlock Fix, Qualification & Outlier Ratio', () => {
  it('enforces deadlock-free default surfaces, workspace_settings persistence, schedule evaluation, outlier_ratio formula, and rookie removal', async () => {
    await runNewbornSettingsAndScoringTests();
  });

  it('parses smart hunt inputs, preserves snowball_hop >= 1, guards prototype pollution, and extracts uncapped Idea Page pivots & related interests', async () => {
    await runNewbornIdeaPageAndLaunchpadTests();
  });
});

describe('06. Newborn Run Queue, Non-Cartesian Fleet Sharding & Cluster Builder', () => {
  it('canonicalizes nested dedupe keys, aborts active runs on drain, cancels queued runs, and shards without Cartesian duplication', async () => {
    await runNewbornQueueShardsAndClusterTests();
  });
});

describe('06. Workspace Isolation, Promotions, Campaign Inbox & Route Contracts', () => {
  it('binds workspace_id=2 on EVERY workspace_newborn_pins query, enforces sweep_mode & autoEnrollCreatorTrackedPinsBatch, tests inbox-service, and executes 0 retired table queries', async () => {
    await runNewbornWorkspaceIsolationAndInboxTests();
  });
});

describe('06. Harvester UMP-First Ordering, Auto-Trigger, Ranked Guides, Cookie Router & Pidgets', () => {
  it('enforces UMP-first ordering (ingestPinsBatch BEFORE workspace_newborn_pins BEFORE newborn_run_candidates), persists rankedGuides, keeps Related Pins manual-only, and computes outlier_ratio from Pidgets pinner', async () => {
    await runNewbornHarvesterUmpFirstTests();
  });

  it('strips x-csrftoken & cookie on ZERO_COOKIE endpoints, persists vault cookie health on 401/412/200, propagates Pidgets 429 Retry-After, and enforces live AIMD gating', async () => {
    await runNewbornCookieRouterAndAimdTests();
  });
});

describe('06. Phase 4A.1 Forensic Remediation (Newborn XSS URLs, Newborn Campaign Switch Gates, Fail-Closed Fleet Dispatch)', () => {
  it('P0-2: rejects entity-encoded javascript:/data: URLs post-decode and decodes HTML entities across normalizers, hydrators, inbox, and queries', async () => {
    await runNewbornPhase4A1XssTests();
  });

  it('P1-3 & P2-7: blocks newborn_crawl_enabled=false across enqueueNewbornRun, createFleetBackedNewbornRun & pollNewbornWatchlist, gates watchlist SQL, and fails closed in fleet dispatch', async () => {
    await runNewbornPhase4A1SwitchGateTests();
  });
});

describe('06. Phase 4A.2 Surgical Closure (Zero-Egress Fleet Default, auto-run Fleet Dispatch & Cluster Folder 409 Gate)', () => {
  it('P1-2 & P2-3: enforces 503 GITHUB_TOKEN_MISSING without downgrade on resolveExecutionMode / discover / auto-run, dispatches auto-run via GHA fleet, and blocks cluster/hunt tied to disabled folder with 409', async () => {
    await runNewbornPhase4A2FleetDefaultTests();
  });
});

describe('06. Phase 4A.3 Closure (Newborn Folder 409 Before Token/Payload Checks, Cluster Folder Inheritance, Stage 0 Cluster Block & Mode 400 Validation)', () => {
  it('P2-1 & P2-3: enforces 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED upfront across all Newborn routes, run-queue, fleet-dispatch & Stage 0, plus mode 400 validation', async () => {
    await runNewbornPhase4A3FolderGateTests();
  });

  it('blocks metadata-paused Newborn folders (status paused/archived, pause_crawlers, block_fleet, pause_newborn) with 409 FOLDER_CRAWLING_PAUSED, 0 DB inserts, 0 outbound dials, and cancels pre-queued Stage 0 db_run rows', async () => {
    await runNewbornMetadataPausedFolderTests();
  });

  it('Phase 4A.5 P2-2: sanitizes javascript:, &#106;avascript:, and control-char URLs across GET /api/newborn/candidates, /api/newborn/candidates/:pin_id, and folder inbox while preserving valid https://i.pinimg.com and /chef/board/ URLs', async () => {
    await runNewbornPhase4A5WireSanitizerTests();
  });

  it('Phase 4A.6: enforces canonical // protocol-relative allowlist, sanitizes Newborn clusters/launchpad/intraday_checkpoints, and returns 400 on folder-less WS2 promote', async () => {
    await runNewbornPhase4A6SanitizerAndPromoteTests();
  });

  it('Wave 2B: enforces uncapped Pinterest Trends, deterministic live-over-cache merge, zero row[0] sparkline stealing, top Basket bar, retired Modes/routes, and 500-keyword cap', async () => {
    await runWave2BDiscoverTrendsAndClusterTests();
  });
});
