/**
 * tests/11-phase-4a7-closure.test.mjs
 *
 * Phase 4A.7 Definitive Closure Behavioral Regression Suite entrypoint (< 100 LOC).
 * Orchestrates modular helper suites under `tests/helpers/t11-*.mjs`.
 */

import { describe, it } from 'node:test';

import { runPhase4A7OwnershipGuardsTests } from './helpers/t11-ownership-guards-tests.mjs';
import { runPhase4A7OrphanReapingTests } from './helpers/t11-orphan-reaping-tests.mjs';
import {
  runPhase4A7WireSanitizerInvariantsTests,
  runPhase4A7OutboundWireSweepTests,
  runPhase4A7BoardMatcherTests
} from './helpers/t11-wire-board-tests.mjs';

describe('11. Phase 4A.7 Multi-Workspace Ownership Guards & Side-Effect Ordering', () => {
  it('enforces upfront 400/404 validation across folder creators, trends, launchpad, sync, status, delete, creators, clusters & watchlist before side effects', async () => {
    await runPhase4A7OwnershipGuardsTests();
  });
});

describe('11. Phase 4A.7 Stateful Multi-Workspace Orphan-Reaping State Machine (WS1/WS2/WS3)', () => {
  it('atomically reaps WS2+ orphaned keywords & creators across all unlink/delete paths while never deleting genuine WS1 entities', async () => {
    await runPhase4A7OrphanReapingTests();
  });
});

describe('11. Phase 4A.7 Canonical L0 Wire-URL / Metadata SSOT, Outbound Sweep & Board Section Matcher', () => {
  it('enforces all L0 wire-sanitizer invariants (Date->ISO, booleans/numbers untouched, object & URL arrays, &amp; normalization, [:&] relative rejection)', () => {
    runPhase4A7WireSanitizerInvariantsTests();
  });

  it('sanitizes outbound wire payloads across resolve-shortlink, typeahead, cluster enrich, newborn_runs, candidates crossover_blueprint & formatFolderRow', async () => {
    await runPhase4A7OutboundWireSweepTests();
  });

  it('P2-4: resolves multi-segment Pinterest board-section slugs to segments[1] and rejects schemeless non-Pinterest hosts', () => {
    runPhase4A7BoardMatcherTests();
  });
});
