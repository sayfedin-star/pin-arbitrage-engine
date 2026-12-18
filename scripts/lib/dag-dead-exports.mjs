import path from 'node:path';

function isDeadExportExemptFile(absRoot, filePath) {
  const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
  if (rel === 'src/server.mjs') return true;
  if (rel === 'scripts/instabox/cli.mjs') return true;
  return /^scripts\/[^/]+\.mjs$/.test(rel);
}

function isForTestExportSymbol(name) {
  return typeof name === 'string' && name.endsWith('ForTest');
}

/**
 * Computes prod-dead exports across runtime files ONLY (`src/`, `scripts/`, `workers/`, `.github/actions/`).
 * - `tests/**` imports are intentionally excluded so test imports NEVER keep dead runtime exports alive.
 * - `workers/` acts as a reachability source (keeping referenced `src/` and `scripts/` exports live),
 *   while dead-export reporting targets strictly `src/`, `scripts/`, and `.github/actions/`.
 * - Exemptions within reporting scope are strictly restricted to:
 *     1. `src/server.mjs`
 *     2. Direct top-level CLI scripts `scripts/*.mjs` plus `scripts/instabox/cli.mjs`
 *     3. Exported symbols matching `/ForTest$/`
 */
export function computeDeadExports({ absRoot, runtimeParsedByFile }) {
  const exportsByFile = new Map();
  const ownExportsByFile = new Map();
  const usedByTarget = new Map();
  const reExportAllByFile = new Map();

  const markUsed = (target, name) => {
    if (!usedByTarget.has(target)) usedByTarget.set(target, new Set());
    usedByTarget.get(target).add(name);
  };

  for (const [filePath, info] of runtimeParsedByFile.entries()) {
    exportsByFile.set(filePath, new Set(info.declaredExports));
    ownExportsByFile.set(filePath, new Set(info.declaredExports));
    if (info.reExportAllTargets?.length > 0) {
      reExportAllByFile.set(filePath, info.reExportAllTargets);
    }
    for (const ref of info.usedImports) {
      markUsed(ref.target, ref.name);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [barrelFile, targets] of reExportAllByFile.entries()) {
      const barrelExports = exportsByFile.get(barrelFile);
      for (const target of targets) {
        const targetExports = exportsByFile.get(target);
        if (!targetExports || !barrelExports) continue;
        for (const sym of targetExports) {
          if (sym !== 'default' && !barrelExports.has(sym)) {
            barrelExports.add(sym);
            changed = true;
          }
        }
      }
    }
  }

  changed = true;
  while (changed) {
    changed = false;
    for (const [barrelFile, targets] of reExportAllByFile.entries()) {
      const barrelUsed = usedByTarget.get(barrelFile);
      if (!barrelUsed || barrelUsed.size === 0) continue;
      const barrelHasStar = barrelUsed.has('*');
      const barrelOwn = ownExportsByFile.get(barrelFile) || new Set();
      for (const target of targets) {
        const targetExports = exportsByFile.get(target);
        if (!targetExports) continue;
        if (!usedByTarget.has(target)) usedByTarget.set(target, new Set());
        const targetUsed = usedByTarget.get(target);
        for (const sym of targetExports) {
          if (sym === 'default' || barrelOwn.has(sym)) continue;
          if ((barrelHasStar || barrelUsed.has(sym)) && !targetUsed.has(sym)) {
            targetUsed.add(sym);
            changed = true;
          }
        }
      }
    }
  }

  const srcPrefix = path.resolve(absRoot, 'src') + path.sep;
  const scriptsPrefix = path.resolve(absRoot, 'scripts') + path.sep;
  const actionsPrefix = path.resolve(absRoot, '.github', 'actions') + path.sep;
  const deadExports = [];

  for (const [filePath, declared] of [...ownExportsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!filePath.startsWith(srcPrefix) && !filePath.startsWith(scriptsPrefix) && !filePath.startsWith(actionsPrefix)) {
      continue;
    }
    if (isDeadExportExemptFile(absRoot, filePath)) continue;

    const used = usedByTarget.get(filePath) || new Set();
    if (used.has('*')) continue;

    const unreferenced = [...declared].filter((name) => !used.has(name) && !isForTestExportSymbol(name));
    if (unreferenced.length === 0 && declared.size === 0 && reExportAllByFile.has(filePath) && used.size === 0) {
      unreferenced.push('*');
    }
    if (unreferenced.length > 0) {
      deadExports.push({
        file: path.relative(absRoot, filePath).replace(/\\/g, '/'),
        exports: unreferenced
      });
    }
  }

  return deadExports;
}
