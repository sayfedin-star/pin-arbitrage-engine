/**
 * tests/87-phase4-serp-gate-fresh-workspace.test.mjs
 *
 * PAE V6 Phase 4 — Pillar 4-1.4 (Zero-Cookie SERP Creator Gate-Before-Insert),
 * Section 1.2 Legacy Settings & Creator-Seed Contract Preservation, and
 * Pillar 4-4.1 (Fresh-Workspace Cold-Start 5-Keyword Intake Readiness).
 */

import { describe, it } from 'node:test';
import {
  runZeroCookieSerpCreatorGateTests,
  runQuickPeekAndTrackGateTests,
  runFreshWorkspaceColdStartAndLegacyContractTests
} from './helpers/phase4-serp-gate-tests.mjs';

describe('Suite 87: Phase 4 Zero-Cookie SERP Creator Gate & Fresh-Workspace Cold-Start', () => {
  it('enforces Zero-Cookie SERP Creator Gate-Before-Insert, 30d GL caching, CB/429 safety, and 0 Watchlist writes', async () => {
    await runZeroCookieSerpCreatorGateTests();
  });

  it('aligns Quick Peek (1,1) dead-shell/CB classification and blocks unverified inserts on live trackCompetitor transient errors', async () => {
    await runQuickPeekAndTrackGateTests();
  });

  it('verifies transactional fresh-workspace cold-start defaults, 5-keyword Guest/Dual-SERP intake, 0% secret leak, and Section 1.2 contracts', async () => {
    await runFreshWorkspaceColdStartAndLegacyContractTests();
  });
});
