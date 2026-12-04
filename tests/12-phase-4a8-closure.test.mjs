/**
 * tests/12-phase-4a8-closure.test.mjs
 *
 * Phase 4A.8 Zero-Trust Audit Closure entrypoint (< 100 LOC).
 * Orchestrates modular helper suites under `tests/helpers/t12-*.mjs`.
 */

import { describe, it } from 'node:test';

import {
  runPhase4A8PinDeleteReapTests,
  runPhase4A8FolderCreatorTrackingTests,
  runPhase4A8ExpansionsAndGuardOrderTests,
  runPhase4A8WireFuzzAndSinglePassTests,
  runPhase4A8OutboundReturningSweepTests
} from './helpers/t12-lifecycle-wire-tests.mjs';
import {
  runPhase4A8CircuitBreakerAndWorkflowTests,
  runPhase4A8RuleProfileAndOwnershipTests,
  runPhase4A8AstGateTests,
  runPhase4A8BoardMatcherAndTransportTests
} from './helpers/t12-cb-ownership-ast-tests.mjs';

describe('12. Phase 4A.8 Suite 1 — Multi-Workspace Lifecycle, Isolation & Guard Order (P1-1..P1-3, P2-5, P3-14)', () => {
  it('P1-1: DELETE /api/pins/:pin_id in WS2 reaps orphaned WS2-only creators unlinked from workspace_creator_tracked_pins while preserving shared WS1 creators', async () => {
    await runPhase4A8PinDeleteReapTests();
  });

  it('P1-2 & P2-5: toggleFolderCreatorTracking & bulkPulseTrackFolderCreators never overwrite WS1 creator fields, never leak unlinked IDs on tracked:false, and reject invalid tracking_mode (400)', async () => {
    await runPhase4A8FolderCreatorTrackingTests();
  });

  it('P1-3 & P3-14: keyword_expansions deletes stay workspace-scoped, deleteWorkspaceWithOrphanReap guards before mutations, and non-sole-owner deleteCompetitor cleans WS2 seed pins only', async () => {
    await runPhase4A8ExpansionsAndGuardOrderTests();
  });
});

describe('12. Phase 4A.8 Suite 2 — L0 Wire Sanitizer, Prototype/DoS Fuzz, Single-Pass Decode & Outbound Sweep (P1-4..P1-6, P2-8, P3-2, P3-4)', () => {
  it('P1-4, P1-6 & P2-8: resists hostile toString/valueOf objects & prototype pollution, decodes HTML entities once, and enforces strict absolute image/destination URLs', () => {
    runPhase4A8WireFuzzAndSinglePassTests();
  });

  it('P1-5 & P3-2: sanitizes outbound RETURNING * and JSONB across creator status, watchlist, folder items, and popular_pins', async () => {
    await runPhase4A8OutboundReturningSweepTests();
  });
});

describe('12. Phase 4A.8 Suite 3 — Circuit Breaker Option A, Workflow 503, Rule Profiles, Ownership & Strict IDs (P2-1..P2-7, P3-1)', () => {
  it('P2-1 & P2-2: enforces Option A CB scoping (fleet & pure-DB GET non-blocking; direct mode 429 after validation) and returns 503 GITHUB_TOKEN_MISSING + ref forwarding', async () => {
    await runPhase4A8CircuitBreakerAndWorkflowTests();
  });

  it('P2-3, P2-4, P2-6, P2-7 & P3-1: validates Newborn rule_profile, cross-WS ownership on creators/pins/expansions, targeted DELETE /api/newborn/runs, read-only SERP 404, and strict scalar IDs', async () => {
    await runPhase4A8RuleProfileAndOwnershipTests();
  });
});

describe('12. Phase 4A.8 Suite 4 — AST Hygiene Gate, Board Matcher & L2 Transport (P2-9, P3-3, P3-4)', () => {
  it('P2-9: AST gate catches CAST/parenthesized ::json/::jsonb, workers/ casts, destructuring exports, export * dead exports, and createRequire/process.getBuiltinModule fs bypasses', async () => {
    await runPhase4A8AstGateTests();
  });

  it('P3-3 & P3-4: hardens matchesTargetBoard against non-HTTP schemes, IPv4/localhost/port/underscore hosts, %2f/%5c & reserved paths, and routes BaseSearchResource scope=boards to ZERO_COOKIE', () => {
    runPhase4A8BoardMatcherAndTransportTests();
  });
});
