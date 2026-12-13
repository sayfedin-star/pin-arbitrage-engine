/**
 * tests/82-phase3b-domains-backend.test.mjs
 *
 * Phase 3B Backend Domain Intelligence Entrypoint (`< 40 LOC`):
 * - Pillar 3B-1: Executive KPIs, linkless bucket, sticky displaced clearance, authentic Ex-<Network>
 * - Pillar 3B-2: Verified official ownership, cold-cache self-warming, zero-404 creator flags across all 6 surfaces
 * - Pillar 3B-3: Zero-DDL velocity sentinel (-1 -> null across all 5 readers), independent Saves/Velocity filters, 10k limit
 */

import { describe, it } from 'node:test';
import {
  runPillar3B1KpisLinklessAndSwitchesTests,
  runPillar3B2OwnershipColdWarmAndSixSurfacesTests,
  runPillar3B3SentinelFiltersAnd10kLimitTests
} from './helpers/phase3b-domains-backend-tests.mjs';

describe('82. Phase 3B Backend Domain Intelligence (Verified Ownership, Velocity Sentinel, Independent Filters & 10k Export)', () => {
  it('82.1 Pillar 3B-1: enforces external-only KPIs, passive multiAccountDomains passthrough, linkless upload-board dossier, sticky displaced clearance & authentic Ex-<Network>', async () => {
    await runPillar3B1KpisLinklessAndSwitchesTests();
  });

  it('82.2 Pillar 3B-2: retires brand-guessing heuristics, self-warms cold ws_domain_owners cache across all 3 paths, projects all 6 zero-404 creator surfaces & reconciles Dossier KPIs 1:1', async () => {
    await runPillar3B2OwnershipColdWarmAndSixSurfacesTests();
  });

  it('82.3 Pillar 3B-3: normalizes -1 velocity sentinel to null across all 5 rollup readers, wires independent Saves & Daily Velocity AND/OR filters + legacy compat, and enforces 10k limit with >200 cache bypass', async () => {
    await runPillar3B3SentinelFiltersAnd10kLimitTests();
  });
});
