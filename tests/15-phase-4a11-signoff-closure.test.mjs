/**
 * tests/15-phase-4a11-signoff-closure.test.mjs
 *
 * Phase 4A.11 Final Sign-Off Closure entrypoint (< 150 LOC).
 * Orchestrates modular helper suites under `tests/helpers/t15-*.mjs`.
 */

import { describe, it } from 'node:test';

import {
  runPhase4A11BodyGuardTests,
  runPhase4A11CreatorFolderAliasTests,
  runPhase4A11NewbornAliasAndRulesTests
} from './helpers/t15-body-and-targets-tests.mjs';
import {
  runPhase4A11ScalarImmunityAndProtoTests,
  runPhase4A11StoreRawAndDecodeTests,
  runPhase4A11TwoZoneUndiciTests,
  runPhase4A11WhatwgBoardMatcherTests,
  runPhase4A11Suite5AstGateTests
} from './helpers/t15-scalar-raw-and-transport-tests.mjs';
import {
  runPhase4A11Stage2BProtoKeysTests,
  runPhase4A11Stage2BParserScalarTests,
  runPhase4A11Stage2BRuleProfileAndAstTests,
  runPhase4A11Stage2CTupleAndCastTests,
  runPhase4A11Stage2CRouteHostileTests
} from './helpers/t15-stage2b-and-2c-tests.mjs';
import {
  runPhase4A11BodySanitizerUnitTests,
  runPhase4A11NewP21All24RoutesTests,
  runPhase4A11CommentCastAndSurrogateTests,
  runPhase4A11Stage2EZeroCoercionTests,
  runPhase4A11Stage2EEmojiAndNestedCommentTests,
  runPhase4A11Stage2FIngestNormalizerTests
} from './helpers/t15-stage2d-to-2f-tests.mjs';

describe('15. Phase 4A.11 Suite 1 — Global Non-Plain-Object JSON Body Guard', () => {
  it('rejects non-plain-object JSON bodies ([201], null, "", "{}", "str", 123, true) across Creator, Folder & Newborn routes with 400 and 0 writes/dispatches', async () => {
    await runPhase4A11BodyGuardTests();
  });
});

describe('15. Phase 4A.11 Suite 2 — Creator & Folder Target/Alias Closure (REM-P1-1, REM-P2-2)', () => {
  it('closes query-param forwarding, WS1 unowned creator symmetry, batch+single mixing, empty/null usernames, handle aliases, folder_id: null, and seed/pin-snapshot checks', async () => {
    await runPhase4A11CreatorFolderAliasTests();
  });
});

describe('15. Phase 4A.11 Suite 3 — Newborn Target/Alias & Rule Profile Closure (REM-P2-1, REM-P3-1)', () => {
  it('rejects conflicting run aliases, empty/foreign folder aliases on sibling routes, non-object settings, and bad/conflicting rule profile aliases inside body.settings across all 5 execution routes', async () => {
    await runPhase4A11NewbornAliasAndRulesTests();
  });
});

describe('15. Phase 4A.11 Suite 4 — Scalar Immunity, __proto__ Rebuilders & Store-Raw / Decode-1x', () => {
  it('survives hostile JSONB objects in creator detail/boards/board-detail & pin intraday_snapshots, drops arrays on scalar keys, and blocks __proto__ in annotation maps', async () => {
    await runPhase4A11ScalarImmunityAndProtoTests();
  });

  it('enforces Store-Raw / Decode-1x across sync-boards, harvest-live -> intersections, Visual Search HTML fallback, Clusters, Trends popular_pins filter & Keyword tags', async () => {
    await runPhase4A11StoreRawAndDecodeTests();
  });
});

describe('15. Phase 4A.11 Suite 5 — Two-Zone UndiciHeaders & Double-Slash, WHATWG Board Matcher & AST Gate', () => {
  it('strips Cookie/X-CSRFToken from UndiciHeaders and plain __proto__ objects, and catches /resource// & partial %XX/\\uXXXX scope=boards', () => {
    runPhase4A11TwoZoneUndiciTests();
  });

  it('blocks WHATWG [\\t\\n\\r] dot-segment/scheme differentials, ?/#-delimited hosts, and non-primitive tokens in matchesTargetBoard', () => {
    runPhase4A11WhatwgBoardMatcherTests();
  });

  it('catches CASE/chained raw ::jsonb casts, template-literal/indirect fs bypasses, .js test files, and unreferenced pure export * barrels', async () => {
    await runPhase4A11Suite5AstGateTests();
  });
});

describe('15. Phase 4A.11 Suite 6 — Stage 2B Closure (HTML-Entity __proto__, Parser/Route Scalar Immunity & P3-1..4)', () => {
  it('P2-1: blocks HTML-entity-encoded __proto__/constructor/prototype keys in sanitizeAnnotationLinkMap and rich_metadata', () => {
    runPhase4A11Stage2BProtoKeysTests();
  });

  it('P2-2: survives hostile non-primitive objects across Pidgets, SERP enrich, pin-intelligence, pin-formatter, and creator POST routes (400 not 500)', async () => {
    await runPhase4A11Stage2BParserScalarTests();
  });

  it('P3-1..4: enforces rule-profile conflict 400 before 404, cookie-router-ssr proto strip & /pin//, non-primitive board matcher, and multi-interpolation CASE/COALESCE ::jsonb', async () => {
    await runPhase4A11Stage2BRuleProfileAndAstTests();
  });
});

describe('15. Phase 4A.11 Suite 7 — Stage 2C Closure (Tuple Headers Zero-Cookie, NUL/Entity Proto, Route 500s & CAST Expr)', () => {
  it('P2-A & P2-B & P3-A..B: strips tuple Cookie/CSRF on ZONE_ZERO_COOKIE, blocks NUL/&#0; proto keys, strips seo_related_interests proto, and catches CAST(x || y AS jsonb)', async () => {
    await runPhase4A11Stage2CTupleAndCastTests();
  });

  it('P2-C: rejects hostile { toString: 1, valueOf: 1 } objects across Creator, Folder & Newborn routes with 400 (0 HTTP 500s, 0 choice bypasses)', async () => {
    await runPhase4A11Stage2CRouteHostileTests();
  });
});

describe('15. Phase 4A.11 Suite 8 — Stage 2D Class-Wide Body Sanitizer, All 24 NEW-P2-1 Routes, NEW-P3-1 & NEW-P3-2', () => {
  it('sanitizeParsedJsonBody strips own proto and non-function coercion keys while preserving plain-object shape', () => {
    runPhase4A11BodySanitizerUnitTests();
  });

  it('NEW-P2-1: enforces 0 HTTP 500s and 0 [object Object] across all 24 mutating route/field pairs', async () => {
    await runPhase4A11NewP21All24RoutesTests();
  });

  it('NEW-P3-1 & NEW-P3-2: catches parenthesized/commented ::jsonb casts and strips lone-surrogate/NUL proto keys', () => {
    runPhase4A11CommentCastAndSurrogateTests();
  });
});

describe('15. Phase 4A.11 Suite 9 — Stage 2E Closure (Zero [object Object] SQL/Fetch/Response Coercion, Emoji Keys & Nested SQL Comments)', () => {
  it('NEW-3D-P2-1: rejects non-primitive objects across watchlist, cluster/build, keywords/intake, and newborn/promote with 0 [object Object] in SQL, fetch, or response', async () => {
    await runPhase4A11Stage2EZeroCoercionTests();
  });

  it('NEW-3D-P3-1: preserves valid UTF-16 emoji keys while stripping lone-surrogate proto keys, and catches nested PostgreSQL block-comment ::jsonb', () => {
    runPhase4A11Stage2EEmojiAndNestedCommentTests();
  });
});

describe('15. Phase 4A.11 Suite 10 — Stage 2F Closure (POST /api/internal/ingest & Pin Batch Normalizer Immunity)', () => {
  it('NEW-3E-P2-1: eliminates [object Object] UMP persistence and batch crashes across Probes A-D and /api/internal/ingest', async () => {
    await runPhase4A11Stage2FIngestNormalizerTests();
  });
});
