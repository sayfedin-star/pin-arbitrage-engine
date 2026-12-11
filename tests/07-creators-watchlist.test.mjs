/**
 * tests/07-creators-watchlist.test.mjs
 *
 * Pure behavioral test entrypoint (< 100 LOC) orchestrating:
 * - Immediate Zero-Tolerance 0/0 & 1/1 Dead-Account Purge & Ingest Gate
 * - 250x Incremental 7d Fast-Sync, Weekly Board Intelligence & Account Studio Tracked Pins
 * - Top Destination URLs (+ drilldown & post-LIMIT LATERAL ranked_keywords)
 * - Non-blocking 202 Accepted Full Sweep, retired legacy routes (404), and tenant IDOR isolation
 * - Phase 4A.1–4A.6 tenant isolation, WS1 preservation, and wire-JSON URL sanitization sweeps
 */

import { describe, it } from 'node:test';

import {
  runDeadCreatorPurgeTests,
  runIngestGateTests,
  runMetadataAndEntityGuardsTests,
  runSeedsAndHelpersTests
} from './helpers/creators-core-purge-tests.mjs';
import {
  runIncrementalPullAndBoardsTests,
  runTrackedPinsAndTopUrlsTests
} from './helpers/creators-incremental-boards-tests.mjs';
import {
  runRoutesIdorAndRetirementsTests,
  runWatchlistSweepModeTests
} from './helpers/creators-routes-idor-tests.mjs';
import { runPhase4A1GuardsTests } from './helpers/creators-phase4a1-tests.mjs';
import { runPhase4A2GuardsTests } from './helpers/creators-phase4a2-tests.mjs';
import { runPhase4A3GuardsTests } from './helpers/creators-phase4a3-tests.mjs';
import { runPhase4A4GuardsTests } from './helpers/creators-phase4a4-tests.mjs';
import {
  runPhase4A5GuardsTests,
  runPhase4A6BulkAndAutoDiscoverTests
} from './helpers/creators-phase4a5-and-bulk-tests.mjs';
import { runPhase4A6WireSweepTests } from './helpers/creators-phase4a6-wire-tests.mjs';
import { runWave2CCreatorsBehavioralTests } from './helpers/creators-w2c-tests.mjs';

describe('07. Immediate 0/0 & 1/1 Purge, Ingest Gate, Metadata Guards & Core Helpers', () => {
  it('prunes 0/0 & 1/1 dead creators unconditionally when scoped by competitorIds, protects unsynced UI-added creators on unscoped sweeps, and cascades workspace_creator_tracked_pins', async () => {
    await runDeadCreatorPurgeTests();
  });

  it('enforces immediate 0/0 & 1/1 Ingest Gate in syncCompetitorProfile, trackCompetitor, and syncCompetitorPins (zero INSERT on dead telemetry)', async () => {
    await runIngestGateTests();
  });

  it('guards competitor_profiles metadata || merges with jsonb_typeof(...) = object and decodes HTML entities on profile fields', async () => {
    await runMetadataAndEntityGuardsTests();
  });

  it('scopes addCompetitorSeeds by workspace_id, computes brand preview aliases, pin lifecycle stages, explicit 0 velocity, and decoded detail deltas', async () => {
    await runSeedsAndHelpersTests();
  });
});

describe('07. 250x Incremental Creator Pull, Weekly Board Intelligence & Account Studio Tracked Pins', () => {
  it('stops /_created/ paging early during Incremental 7d Fast-Sync and orchestrates Semaphore(8) zero-cookie board Pidgets + RSS + atomic gains', async () => {
    await runIncrementalPullAndBoardsTests();
  });

  it('enrolls, queries, bulk-enrolls (ids + server-side filter), and removes workspace_creator_tracked_pins + upgrades top-urls & top-urls/pins', async () => {
    await runTrackedPinsAndTopUrlsTests();
  });
});

describe('07. Retired Routes, 202 Full Sweep, Tenant IDOR Isolation & Clean Watchlist Sweep Mode', () => {
  it('enforces WS2=404 across sync/full-sweep/tracked-pins routes with 0 outbound fetches, returns 202 on full-sweep, and retires legacy creator endpoints (404)', async () => {
    await runRoutesIdorAndRetirementsTests({ rulesShimRetired: true });
  });

  it('uses workspace-scoped sweep_mode on workspace_watchlist with zero cross-tenant competitor_profiles mutation', async () => {
    await runWatchlistSweepModeTests();
  });

  it('enforces Phase 4A.1 P0-1 repo tenant scope, P0-2 URL sanitization, P1-1 asymmetric INSERT binding, P1-4 board rate-limit/semaphore guards, P2-7 error propagation & tx, and P3-3 Snowflake seed regex', async () => {
    await runPhase4A1GuardsTests();
  });

  it('enforces Phase 4A.2 P0-1 POST /api/creators whitelist, P1-2 Zero-VPS-Egress on all sibling sync routes, P1-3 complete ownership + redacted 404 + WS1<->WS2 isolation + batch pre-validation, P2-1 website_domain sanitization, and P2-4 Stage 2 feed_error guard', async () => {
    await runPhase4A2GuardsTests();
  });

  it('enforces Phase 4A.3 P1-1 ON CONFLICT guard & 409 CREATOR_SHARED, P1-2 bidirectional pins/hub/tracked-pins isolation & alias parity, and P1-3/P2-3 workflow workspace_id, allowPat, and crawl_mode validation', async () => {
    await runPhase4A3GuardsTests();
  });

  it('enforces Phase 4A.4 P1-1 exact handle & unconditional scopeWid on GET /api/creators/pins, P1-2 atomic POST /api/creators workspace enrollment, and P2-4 creator/board wire URL XSS sanitizers', async () => {
    await runPhase4A4GuardsTests();
  });

  it('enforces Phase 4A.5 P2-3 WS1 folder-linked creator protection on GET /api/creators/pins, P2-4(A) stale source_folder_id cleanup, and P2-4(B) unowned default WS1 preservation on wid>1 co-enrollment', async () => {
    await runPhase4A5GuardsTests();
  });

  it('enforces Phase 4A.6 retired bulk creator routes (405), autoDiscover WS1 symmetry, plus P2-4/P2-5/P3-3 wire-JSON URL sanitization across all 9 creator/workspace serializers', async () => {
    await runPhase4A6BulkAndAutoDiscoverTests();
    await runPhase4A6WireSweepTests();
  });

  it('enforces Wave 2C Creator Intelligence contracts: zero-cookie Sync Boards, decoupled is_paused, campaign-scoped Remove, honest declines, unswept suppression, all external Website Links, Tracked Daily pagination, scoped pruning, cookie validation & cache registry', async () => {
    await runWave2CCreatorsBehavioralTests();
  });
});
