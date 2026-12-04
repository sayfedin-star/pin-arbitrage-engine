/**
 * scripts/lib/ci-redaction.mjs
 *
 * Re-export facade over the canonical L0 SSOT in `src/lib/ci-redaction.mjs`.
 */

export {
  isCiRedactionEnabled,
  formatOpaqueIdList,
  formatOpaqueShardLabel,
  redactKeyword,
  redactCreator,
  redactFolder,
  redactDomain,
  redactText
} from '../../src/lib/ci-redaction.mjs';
