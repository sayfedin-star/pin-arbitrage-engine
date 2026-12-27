/**
 * scripts/lib/dag-layer-gate.mjs
 *
 * Iron Gate G1 (`<= 418 NL`, 0 third-party deps):
 *   1. Enforces strictly `0` upward L0..L6 architectural DAG edges across all runtime `.mjs` files:
 *      - L0: `src/lib/**`, `src/domain/**`, `src/utils.mjs`
 *      - L1: `src/db/**`, `src/http/**`
 *      - L2: `src/core/**`
 *      - L3: `src/modules/workspaces/**`
 *      - L4: all other `src/modules/**`
 *      - L5: `src/routes/**`, `src/ui/**`, `src/plugins/**`
 *      - L6: `src/server.mjs`, `scripts/**`, `.github/actions/**`, `workers/**`
 *   2. Strictly locks `package.json` runtime `dependencies` to `["fastify", "postgres", "undici"]`.
 */

import fs from 'node:fs';
import path from 'node:path';

const EXPECTED_RUNTIME_DEPENDENCIES = Object.freeze(['fastify', 'postgres', 'undici']);

function classifyModuleLayer(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (rel === 'src/utils.mjs' || rel.startsWith('src/lib/') || rel.startsWith('src/domain/')) return 0;
  if (rel.startsWith('src/db/') || rel.startsWith('src/http/')) return 1;
  if (rel.startsWith('src/core/')) return 2;
  if (rel.startsWith('src/modules/workspaces/')) return 3;
  if (rel.startsWith('src/modules/')) return 4;
  if (rel.startsWith('src/routes/') || rel.startsWith('src/ui/') || rel.startsWith('src/plugins/')) return 5;
  if (
    rel === 'src/server.mjs' ||
    rel.startsWith('scripts/') ||
    rel.startsWith('.github/actions/') ||
    rel.startsWith('workers/')
  ) {
    return 6;
  }
  return null;
}

export function classifyModuleLayerForTest(relPath) {
  return classifyModuleLayer(relPath);
}

/**
 * Inspects every resolved runtime dependency edge (static import/export + literal dynamic import)
 * and reports any upward L0..L6 violation (`targetLayer > sourceLayer`).
 */
export function inspectModuleLayerEdges(absRoot, runtimeParsedByFile) {
  const violations = [];
  const entries = [...runtimeParsedByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  for (const [filePath, info] of entries) {
    const fromRel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    const fromLayer = classifyModuleLayer(fromRel);
    if (fromLayer === null) continue;

    for (const depPath of (info?.deps || [])) {
      const toRel = path.relative(absRoot, depPath).replace(/\\/g, '/');
      const toLayer = classifyModuleLayer(toRel);
      if (toLayer !== null && toLayer > fromLayer) {
        violations.push(`${fromRel} (L${fromLayer}) -> ${toRel} (L${toLayer})`);
      }
    }
  }
  return violations;
}

/**
 * Verifies that `package.json` runtime `dependencies` is strictly locked to
 * `["fastify", "postgres", "undici"]` with non-empty string version specifiers.
 */
export function inspectRuntimeDependenciesLock(absRoot, { requirePackageJson = false } = {}) {
  const pkgPath = path.join(path.resolve(absRoot), 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return requirePackageJson
      ? ['package.json: missing required package.json for runtime dependency lock verification']
      : [];
  }

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return [`package.json: invalid JSON (${err?.message || String(err)})`];
  }

  const deps = pkg?.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    return [
      `package.json: dependencies must be an object locked to [${EXPECTED_RUNTIME_DEPENDENCIES.join(', ')}]`
    ];
  }

  const violations = [];
  const actualKeys = Object.keys(deps).sort();
  const expectedSet = new Set(EXPECTED_RUNTIME_DEPENDENCIES);
  const actualSet = new Set(actualKeys);

  const unexpected = actualKeys.filter((k) => !expectedSet.has(k));
  const missing = EXPECTED_RUNTIME_DEPENDENCIES.filter((k) => !actualSet.has(k));
  if (unexpected.length > 0) {
    violations.push(`package.json: forbidden runtime dependencies [${unexpected.join(', ')}] (allowed: [${EXPECTED_RUNTIME_DEPENDENCIES.join(', ')}])`);
  }
  if (missing.length > 0) {
    violations.push(`package.json: missing required runtime dependencies [${missing.join(', ')}]`);
  }
  for (const key of actualKeys) {
    if (expectedSet.has(key) && (typeof deps[key] !== 'string' || deps[key].trim() === '')) {
      violations.push(`package.json: runtime dependency "${key}" must have a non-empty version specifier`);
    }
  }
  return violations;
}
