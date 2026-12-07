/**
 * tests/13-phase-4a9-closure.test.mjs
 *
 * Phase 4A.9 Root-Cause Engineering Closure entrypoint (< 100 LOC).
 * Orchestrates modular helper suites under `tests/helpers/t13-*.mjs`.
 */

import { describe, it } from 'node:test';

import {
  runPhase4A9CircuitBreakerTests,
  runPhase4A9WireHostileObjectTests,
  runPhase4A9OutboundJsonbSweepTests
} from './helpers/t13-cb-and-wire-tests.mjs';
import { runPhase4A9SingleDecodeE2eTests } from './helpers/t13-single-decode-e2e-tests.mjs';
import {
  runPhase4A9Ws1UnownedSymmetryTests,
  runPhase4A9TargetedRunDeleteTests,
  runPhase4A9StrictIdsAndFailClosedTests,
  runPhase4A9AstGateTests,
  runPhase4A9BoardMatcherAndTransportTests,
  runPhase4A9ShardAndDrainTests
} from './helpers/t13-ws-ast-parity-tests.mjs';

describe('13. Phase 4A.9 Suite 1 — Direct-Mode Circuit Breaker Zero-Fallthrough & Option A Completeness (NEW-P1-1, NEW-P2-2, NEW-P3-3)', () => {
  it('NEW-P1-1 & NEW-P2-2: direct creator routes, urls/batch-global-saves, and direct keywords/intake return 429 with 0 outbound calls and 0 post-429 fallthrough (retired bulk-pulse-track returns 405)', async () => {
    await runPhase4A9CircuitBreakerTests();
  });
});

describe('13. Phase 4A.9 Suite 2 — L0 Hostile Objects, URL Key Hardening, True 1x Decode & Outbound JSONB Sweep (NEW-P1-2..4, NEW-P2-3, NEW-P2-5, NEW-P3-11)', () => {
  it('NEW-P1-2, NEW-P2-3 & NEW-P2-5: neutralizes hostile toString/valueOf objects, enforces case-insensitive URL & relative-URL rules, and expands TEXT_KEY_RE', () => {
    runPhase4A9WireHostileObjectTests();
  });

  it('NEW-P1-2, NEW-P1-3, NEW-P2-5 & NEW-P3-11: proves exact 1x HTML decoding end-to-end across Pin Dossier, Keyword Pin Dossier, SERP Compare, Domain Dossier/Blueprint, Pulse 24h, Cluster Build, Folder Domains & Creator Detail', async () => {
    await runPhase4A9SingleDecodeE2eTests();
  });

  it('NEW-P1-4: sanitizes outbound JSONB/SELECT * across /folders/:id/crossover, /newborn/candidates & /:pinId, /newborn-inbox, /workspaces/settings rule_profiles, and /newborn/rules', async () => {
    await runPhase4A9OutboundJsonbSweepTests();
  });
});

describe('13. Phase 4A.9 Suite 3 — Multi-Workspace Symmetries, Targeted Run Deletion & Strict Validation (NEW-P1-5, NEW-P2-1, NEW-P2-4, NEW-P3-2, NEW-P3-4, NEW-P3-10)', () => {
  it('NEW-P2-1: restores unowned WS1 creator enrollment symmetry in tracked-pins-repo while preserving WS2+ isolation', async () => {
    await runPhase4A9Ws1UnownedSymmetryTests();
  });

  it('NEW-P1-5: DELETE /api/newborn/runs honors query-string run_ids/ids and rejects malformed or empty explicit targets with 400 (0 workspace-wipe fallthrough)', async () => {
    await runPhase4A9TargetedRunDeleteTests();
  });

  it('NEW-P2-4, NEW-P3-2, NEW-P3-4 & NEW-P3-10: enforces strict IDs on /folders & creators, dual profile validation + fleet-dispatch slug forwarding, workspace-scoped folder creator unlink, and WS1 503 fail-closed', async () => {
    await runPhase4A9StrictIdsAndFailClosedTests();
  });
});

describe('13. Phase 4A.9 Suite 4 — Static Gate Hardening, Board Matcher, Transport Priority & SQL Parity (NEW-P3-5..NEW-P3-9)', () => {
  it('NEW-P3-5: catches pg_catalog/quoted/COALESCE JSONB casts, advanced fs bypasses, and avoids barrel false-positive dead exports', async () => {
    await runPhase4A9AstGateTests();
  });

  it('NEW-P3-6 & NEW-P3-7: hardens matchesTargetBoard (%252f, .., IPv6, tel/urn, plain "About: ..." titles) and prioritizes BaseSearchResource scope=boards over endpointHint', () => {
    runPhase4A9BoardMatcherAndTransportTests();
  });

  it('NEW-P3-8 & NEW-P3-9: uses shardModSql (% 20) in pollNewbornWatchlist and ::bigint[] in run-queue-state drain', async () => {
    await runPhase4A9ShardAndDrainTests();
  });
});
