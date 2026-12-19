/**
 * scripts/lib/dag-ast-hygiene.mjs
 *
 * Acorn AST file collector, import/export parser, and DOM XSS hygiene inspector
 * (R2-GT-P1-04 & R2-GT-P1-06; split `<= 418 NL` alongside `dag-test-hygiene.mjs`
 * and `dag-jsonb-hygiene.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { inspectRuntimeRawJsonbHygiene } from './dag-jsonb-hygiene.mjs';
import { inspectTestFileAstHygiene } from './dag-test-hygiene.mjs';

export { inspectRuntimeRawJsonbHygiene, inspectTestFileAstHygiene };

const FORBIDDEN_DOM_XSS_PROPS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML']);
const FORBIDDEN_DOC_WRITE_PROPS = new Set(['write', 'writeln']);
const X_HTML_ATTR_RE = /(?:^|[\s<"'`])x-html(?:\s*=|\s|>|\/|$)/i;

function collectBindingNames(pattern, targetSet) {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.type === 'Identifier' && pattern.name) {
    targetSet.add(pattern.name);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of (pattern.properties || [])) {
      if (prop.type === 'RestElement') collectBindingNames(prop.argument, targetSet);
      else if (prop.type === 'Property') collectBindingNames(prop.value, targetSet);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of (pattern.elements || [])) {
      if (!elem) continue;
      if (elem.type === 'RestElement') collectBindingNames(elem.argument, targetSet);
      else collectBindingNames(elem, targetSet);
    }
  } else if (pattern.type === 'AssignmentPattern') {
    collectBindingNames(pattern.left, targetSet);
  }
}

export function collectMjsFiles(rootDir, relativeDirs) {
  const results = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'fixtures') continue;
        walk(fullPath);
      } else if (entry.name.endsWith('.mjs')) {
        results.push(path.resolve(fullPath));
      }
    }
  };
  for (const rel of relativeDirs) {
    walk(path.join(rootDir, rel));
  }
  return results.sort();
}

export function walkAllTestFiles(rootDir) {
  const results = [];
  const testsRoot = path.join(rootDir, 'tests');
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'fixtures' || entry.name === 'node_modules') continue;
        walk(fullPath);
      } else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) {
        results.push(path.resolve(fullPath));
      }
    }
  };
  walk(testsRoot);
  return results.sort();
}

function lineAtOffset(code, offset) {
  if (!Number.isInteger(offset) || offset <= 0) return 1;
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function parseModuleInfo(filePath, { sourceType = 'module', knownExistingFiles = null } = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType });
  const dir = path.dirname(filePath);

  const deps = new Set();
  const missingImports = [];
  const nonLiteralDynamicImports = [];
  const declaredExports = new Set();
  const usedImports = [];
  const reExportAllTargets = [];

  const recordDep = (specifier) => {
    if (!specifier || !specifier.startsWith('.')) return null;
    const resolved = path.resolve(dir, specifier);
    if (!(knownExistingFiles && knownExistingFiles.has(resolved)) && !fs.existsSync(resolved)) missingImports.push(specifier);
    deps.add(resolved);
    return resolved;
  };

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        for (const spec of (node.specifiers || [])) {
          if (spec.type === 'ImportNamespaceSpecifier') usedImports.push({ target, name: '*' });
          else if (spec.type === 'ImportDefaultSpecifier') usedImports.push({ target, name: 'default' });
          else if (spec.type === 'ImportSpecifier') usedImports.push({ target, name: spec.imported.name });
        }
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source?.value) {
        const target = recordDep(node.source.value);
        for (const spec of (node.specifiers || [])) {
          declaredExports.add(spec.exported.name);
          if (target) usedImports.push({ target, name: spec.local.name });
        }
      } else {
        if (node.declaration) {
          if (node.declaration.id?.name) declaredExports.add(node.declaration.id.name);
          if (Array.isArray(node.declaration.declarations)) {
            for (const decl of node.declaration.declarations) collectBindingNames(decl.id, declaredExports);
          }
        }
        for (const spec of (node.specifiers || [])) declaredExports.add(spec.exported.name);
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      declaredExports.add('default');
    } else if (node.type === 'ExportAllDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        if (node.exported?.name) {
          declaredExports.add(node.exported.name);
          usedImports.push({ target, name: '*' });
        } else {
          reExportAllTargets.push(target);
        }
      }
    }
  }

  const visit = (node, parent, grandParent) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportExpression') {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
        if (node.source.value.startsWith('.')) {
          const target = recordDep(node.source.value);
          if (target) {
            if (parent?.type === 'AwaitExpression' && grandParent?.type === 'VariableDeclarator' && grandParent.id?.type === 'ObjectPattern') {
              for (const prop of grandParent.id.properties) {
                usedImports.push({ target, name: (prop.type === 'Property' && prop.key?.name) ? prop.key.name : '*' });
              }
            } else {
              usedImports.push({ target, name: '*' });
            }
          }
        }
      } else {
        nonLiteralDynamicImports.push(`line ${node.loc?.start?.line ?? lineAtOffset(code, node.start)}`);
      }
    }
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) visit(child, node, parent); }
      } else if (val && typeof val === 'object' && val.type) visit(val, node, parent);
    }
  };
  if (/\bimport\s*\(/.test(code)) visit(ast, null, null);

  return { filePath, ast, deps: [...deps], missingImports, nonLiteralDynamicImports, declaredExports, usedImports, reExportAllTargets, code };
}

function resolveSimpleStaticString(node, stringVars, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && stringVars.has(node.name)) return stringVars.get(node.name);
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0) {
    return String(node.quasis?.[0]?.value?.cooked ?? '');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = resolveSimpleStaticString(node.left, stringVars, depth + 1);
    const r = resolveSimpleStaticString(node.right, stringVars, depth + 1);
    return (l !== null && r !== null) ? (l + r) : null;
  }
  return null;
}

function getXssMemberName(memberNode, stringVars) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return '';
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') return memberNode.property.name;
  if (memberNode.computed) return resolveSimpleStaticString(memberNode.property, stringVars) || '';
  return '';
}

function isDocumentRef(node, docAliases, stringVars) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier') return node.name === 'document' || docAliases.has(node.name);
  if (node.type === 'MemberExpression') return getXssMemberName(node, stringVars) === 'document';
  return false;
}

/**
 * Enforces R2-GT-P1-04 hard static ban on `x-html`, `innerHTML`, `outerHTML`,
 * `insertAdjacentHTML`, and `document.write`/`document.writeln` across UI `.mjs`
 * modules, `public/pae-shell.js`, `public/shell/*.js`, and extracted client bundles.
 */
export function inspectRuntimeDomXssHygiene(ast, rel, { checkHtmlAttr = true, code = '' } = {}) {
  const violations = [];
  const stringVars = new Map();
  const docAliases = new Set();

  const walk = (node, parent, fn) => {
    if (!node || typeof node !== 'object') return;
    fn(node, parent);
    for (const key in node) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) walk(child, node, fn); }
      } else if (val && typeof val === 'object' && val.type) walk(val, node, fn);
    }
  };

  walk(ast, null, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const s = resolveSimpleStaticString(node.init, stringVars);
      if (s !== null) stringVars.set(node.id.name, s);
      if (isDocumentRef(node.init, docAliases, stringVars)) docAliases.add(node.id.name);
    }
  });

  walk(ast, null, (node, parent) => {
    const line = node.loc?.start?.line ?? (code ? lineAtOffset(code, node.start) : 0);
    if (node.type === 'MemberExpression') {
      const prop = getXssMemberName(node, stringVars);
      if (FORBIDDEN_DOM_XSS_PROPS.has(prop)) {
        violations.push(`${rel}:${line} (forbidden DOM XSS sink .${prop})`);
      } else if (FORBIDDEN_DOC_WRITE_PROPS.has(prop) && isDocumentRef(node.object, docAliases, stringVars)) {
        violations.push(`${rel}:${line} (forbidden DOM XSS sink document.${prop})`);
      }
    } else if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const fnName = getXssMemberName(node.callee, stringVars);
      const objName = node.callee.object?.type === 'Identifier' ? node.callee.object.name : '';
      if ((objName === 'Reflect' && (fnName === 'set' || fnName === 'get')) || (objName === 'Object' && fnName === 'defineProperty')) {
        const keyStr = resolveSimpleStaticString(node.arguments?.[1], stringVars);
        if (keyStr && FORBIDDEN_DOM_XSS_PROPS.has(keyStr)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS sink ${objName}.${fnName}(..., '${keyStr}'))`);
        } else if (keyStr && FORBIDDEN_DOC_WRITE_PROPS.has(keyStr) && isDocumentRef(node.arguments?.[0], docAliases, stringVars)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS sink ${objName}.${fnName}(document, '${keyStr}'))`);
        }
      }
    } else if (node.type === 'ObjectPattern') {
      const rhsObj = parent?.type === 'VariableDeclarator' && parent.id === node
        ? parent.init
        : (parent?.type === 'AssignmentExpression' && parent.left === node ? parent.right : null);
      const isFromDoc = isDocumentRef(rhsObj, docAliases, stringVars);
      for (const prop of (node.properties || [])) {
        if (prop.type !== 'Property') continue;
        const k = (!prop.computed && prop.key?.type === 'Identifier')
          ? prop.key.name
          : (resolveSimpleStaticString(prop.key, stringVars) || '');
        if (FORBIDDEN_DOM_XSS_PROPS.has(k)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS destructuring { ${k} })`);
        } else if (isFromDoc && FORBIDDEN_DOC_WRITE_PROPS.has(k)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS destructuring document.{ ${k} })`);
        }
      }
    } else if (checkHtmlAttr) {
      const txt = node.type === 'TemplateElement'
        ? String(node.value?.raw || '')
        : (node.type === 'Literal' && typeof node.value === 'string' ? node.value : '');
      if (txt && X_HTML_ATTR_RE.test(txt)) {
        violations.push(`${rel}:${line} (forbidden Alpine x-html raw HTML injection directive)`);
      }
    }
  });

  return [...new Set(violations)];
}
