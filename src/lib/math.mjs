/**
 * Mathematical & Algorithmic Telemetry Utilities
 * Single Source of Truth (SSOT) barrel for Pin Arbitrage Engine (PAE)
 */

export {
  evaluateCanonicalHydrationRules,
  detectHydrationJump,
  isMultiStageHydrationJump,
  isRepinHydrationJump
} from './math-hydration.mjs';

export {
  calculateDailyVelocity,
  computeAnscombeInflectionScore,
  computeCrossPillarConvictionScore
} from './math-scoring.mjs';

export { sanitizeDossierTrajectory } from './math-trajectory.mjs';
export { calculateRollingGainsFromSnapshots } from './math-rolling-gains.mjs';
