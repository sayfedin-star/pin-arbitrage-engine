/**
 * scripts/lib/creator-board-matcher.mjs
 *
 * Thin compatibility wrapper re-exporting canonical Pinterest board matching helpers
 * from L0 `src/domain/board-matcher.mjs`.
 */

export {
  parseTargetBoardsTokens,
  matchesTargetBoard
} from '../../src/domain/board-matcher.mjs';
