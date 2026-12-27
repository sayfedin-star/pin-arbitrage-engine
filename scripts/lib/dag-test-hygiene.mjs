/**
 * scripts/lib/dag-test-hygiene.mjs
 *
 * Acorn AST test-file behavioral hygiene inspector extracted from `dag-ast-hygiene.mjs`
 * (R2-GT-P1-06): blocks `node:fs` reads, `globalThis['process']`, computed/concatenated
 * `getBuiltinModule` / `createRequire` / `Reflect.get` / `.bind` / `ChainExpression` /
 * `process.binding` bypasses, and hardcoded public IPv4 dials inside `tests/**`.
 */

import net from 'node:net';

const ALLOWED_TEST_FS_PROMISES_IMPORTS = new Set(['mkdtemp', 'writeFile', 'rm']);
const FORBIDDEN_TEST_FS_IDENTIFIERS = new Set(['readFileSync', 'readFile', 'createReadStream', 'openSync']);
const FORBIDDEN_TEST_FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'module', 'node:module']);
const FORBIDDEN_TEST_DYNAMIC_IMPORT_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'module', 'node:module']);
const GLOBAL_ROOT_IDENTIFIERS = new Set(['globalThis', 'global', 'self']);
const FORBIDDEN_PROCESS_BINDING_FNS = new Set(['binding', '_linkedBinding']);
const FORBIDDEN_PROCESS_LOADER_FNS = new Set(['getBuiltinModule', 'binding', '_linkedBinding']);

const NON_PUBLIC_IPV4_BLOCKLIST = (() => {
  const bl = new net.BlockList();
  for (const [ip, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
  ]) bl.addSubnet(ip, prefix, 'ipv4');
  return bl;
})();

function isPublicIpv4(candidate) {
  if (!net.isIPv4(candidate)) return false;
  return !NON_PUBLIC_IPV4_BLOCKLIST.check(candidate, 'ipv4');
}

function containsPublicIpv4Url(str) {
  if (!str || typeof str !== 'string') return false;
  const re = /[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]+@)?(\d{1,3}(?:\.\d{1,3}){3})(?=[:/?#\s'"]|$)/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (isPublicIpv4(m[1])) return true;
  }
  return false;
}

function unwrapNode(node) {
  let cur = node;
  while (cur && typeof cur === 'object') {
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue; }
    if (cur.type === 'SequenceExpression' && cur.expressions?.length > 0) {
      cur = cur.expressions[cur.expressions.length - 1];
      continue;
    }
    break;
  }
  return cur;
}

export function resolveStaticString(node, stringVars = null, arrays = null, depth = 0) {
  const n = unwrapNode(node);
  if (!n || typeof n !== 'object' || depth > 10) return null;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'Identifier' && stringVars?.has(n.name)) return stringVars.get(n.name);
  if (n.type === 'TemplateLiteral' && Array.isArray(n.quasis)) {
    let out = '';
    for (let i = 0; i < n.quasis.length; i++) {
      out += String(n.quasis[i]?.value?.cooked ?? n.quasis[i]?.value?.raw ?? '');
      if (i < (n.expressions?.length || 0)) {
        const sub = resolveStaticString(n.expressions[i], stringVars, arrays, depth + 1);
        if (sub === null) return null;
        out += sub;
      }
    }
    return out;
  }
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const l = resolveStaticString(n.left, stringVars, arrays, depth + 1);
    const r = resolveStaticString(n.right, stringVars, arrays, depth + 1);
    return (l !== null && r !== null) ? `${l}${r}` : null;
  }
  if (
    n.type === 'CallExpression' &&
    n.callee?.type === 'MemberExpression' &&
    getMemberPropertyName(n.callee, stringVars) === 'join'
  ) {
    const obj = unwrapNode(n.callee.object);
    const arrParts = obj?.type === 'ArrayExpression'
      ? obj.elements.map((el) => resolveStaticString(el, stringVars, arrays, depth + 1))
      : (obj?.type === 'Identifier' && arrays?.has(obj.name) ? arrays.get(obj.name) : null);
    if (!arrParts || arrParts.some((s) => s === null)) return null;
    const sep = n.arguments?.length > 0 ? resolveStaticString(n.arguments[0], stringVars, arrays, depth + 1) : ',';
    return sep !== null ? arrParts.join(sep) : null;
  }
  return null;
}

export function getMemberPropertyName(memberNode, stringVars = null) {
  const n = unwrapNode(memberNode);
  if (!n || n.type !== 'MemberExpression') return '';
  if (!n.computed && n.property?.type === 'Identifier') return n.property.name;
  if (n.computed) return resolveStaticString(n.property, stringVars) || '';
  return '';
}

function getPropertyKeyName(propNode, stringVars = null) {
  if (!propNode || propNode.type !== 'Property') return '';
  if (!propNode.computed && propNode.key?.type === 'Identifier') return propNode.key.name;
  return resolveStaticString(propNode.key, stringVars) || '';
}

function isReflectCall(node, methodName, stringVars) {
  const n = unwrapNode(node);
  return Boolean(
    n?.type === 'CallExpression' &&
    n.callee?.type === 'MemberExpression' &&
    unwrapNode(n.callee.object)?.type === 'Identifier' &&
    unwrapNode(n.callee.object).name === 'Reflect' &&
    getMemberPropertyName(n.callee, stringVars) === methodName
  );
}

function walkAst(node, parent, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  for (const key in node) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) { const child = val[i]; if (child && typeof child === 'object' && child.type) walkAst(child, node, fn); }
    } else if (val && typeof val === 'object' && val.type) walkAst(val, node, fn);
  }
}

export function inspectTestFileAstHygiene(ast, code, { isMockHarness = false } = {}) {
  let hasFsReadViolation = false;
  let hasPublicIpViolation = false;

  if (/\breadFileSync\b/.test(code)) hasFsReadViolation = true;
  if (code.includes('93.184.216.34')) hasPublicIpViolation = true;

  const stringVars = new Map();
  const globalAliases = new Set();
  const createRequireBindings = new Set();
  const requireBindings = new Set();
  const processAliases = new Set();
  const builtinModuleBindings = new Set();

  const isGlobalObj = (node) => {
    const n = unwrapNode(node);
    return Boolean(n?.type === 'Identifier' && (GLOBAL_ROOT_IDENTIFIERS.has(n.name) || globalAliases.has(n.name)));
  };

  const isProcessObject = (node) => {
    const n = unwrapNode(node);
    if (!n) return false;
    if (n.type === 'Identifier' && (n.name === 'process' || processAliases.has(n.name))) return true;
    if (n.type === 'MemberExpression' && getMemberPropertyName(n, stringVars) === 'process') return true;
    if (isReflectCall(n, 'get', stringVars) && isGlobalObj(n.arguments?.[0]) && resolveStaticString(n.arguments?.[1], stringVars) === 'process') {
      return true;
    }
    return false;
  };

  const isModuleImportExpr = (node) => {
    const n = unwrapNode(node);
    const inner = n?.type === 'AwaitExpression' ? unwrapNode(n.argument) : n;
    if (inner?.type !== 'ImportExpression') return false;
    const src = resolveStaticString(inner.source, stringVars);
    return src === 'module' || src === 'node:module';
  };

  const isCreateRequireRef = (node) => {
    const n = unwrapNode(node);
    if (!n) return false;
    if (n.type === 'Identifier' && (n.name === 'createRequire' || createRequireBindings.has(n.name))) return true;
    if (n.type === 'MemberExpression' && getMemberPropertyName(n, stringVars) === 'createRequire') return true;
    if (isReflectCall(n, 'get', stringVars) && resolveStaticString(n.arguments?.[1], stringVars) === 'createRequire') return true;
    return false;
  };

  const isCreateRequireCall = (callNode) => {
    const n = unwrapNode(callNode);
    return Boolean(n?.type === 'CallExpression' && isCreateRequireRef(n.callee));
  };

  const isBuiltinModuleRef = (node) => {
    const n = unwrapNode(node);
    if (!n) return false;
    if (n.type === 'Identifier' && builtinModuleBindings.has(n.name)) return true;
    if (n.type === 'MemberExpression' && FORBIDDEN_PROCESS_LOADER_FNS.has(getMemberPropertyName(n, stringVars)) && isProcessObject(n.object)) {
      return true;
    }
    if (isReflectCall(n, 'get', stringVars) && isProcessObject(n.arguments?.[0]) && FORBIDDEN_PROCESS_LOADER_FNS.has(resolveStaticString(n.arguments?.[1], stringVars) || '')) {
      return true;
    }
    if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && getMemberPropertyName(n.callee, stringVars) === 'bind') {
      return isBuiltinModuleRef(n.callee.object) || isCreateRequireRef(n.callee.object) || isCreateRequireCall(n.callee.object) ||
        (unwrapNode(n.callee.object)?.type === 'Identifier' && requireBindings.has(unwrapNode(n.callee.object).name));
    }
    return false;
  };

  const recordBindingInit = (lhs, rhs) => {
    if (!lhs || !rhs) return;
    const r = unwrapNode(rhs);
    if (lhs.type === 'Identifier') {
      const s = resolveStaticString(r, stringVars);
      if (s !== null) stringVars.set(lhs.name, s);
      if (isGlobalObj(r)) globalAliases.add(lhs.name);
      if (isProcessObject(r)) processAliases.add(lhs.name);
      if (isBuiltinModuleRef(r)) builtinModuleBindings.add(lhs.name);
      if (isCreateRequireRef(r)) createRequireBindings.add(lhs.name);
      if (isCreateRequireCall(r)) requireBindings.add(lhs.name);
    } else if (lhs.type === 'ObjectPattern') {
      for (const prop of (lhs.properties || [])) {
        if (prop.type !== 'Property') continue;
        const k = getPropertyKeyName(prop, stringVars);
        const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
        if (k === 'process') {
          if (target?.type === 'ObjectPattern') recordBindingInit(target, { type: 'Identifier', name: 'process' });
          else if (target?.type === 'Identifier') processAliases.add(target.name);
          continue;
        }
        if (target?.type !== 'Identifier') continue;
        if (FORBIDDEN_PROCESS_LOADER_FNS.has(k) && isProcessObject(r)) builtinModuleBindings.add(target.name);
        if (k === 'createRequire' && (isModuleImportExpr(r) || r?.type === 'Identifier' || isGlobalObj(r))) createRequireBindings.add(target.name);
      }
    } else if (lhs.type === 'ArrayPattern' && r?.type === 'ArrayExpression') {
      const len = Math.min(lhs.elements?.length || 0, r.elements?.length || 0);
      for (let i = 0; i < len; i++) {
        if (lhs.elements[i] && r.elements[i]) recordBindingInit(lhs.elements[i], r.elements[i]);
      }
    }
  };

  const needsAliasPasses = !isMockHarness && /(?:process|createRequire|getBuiltinModule|binding|globalThis|global|self|Reflect|module|import\s*\()/.test(code);
  const mayHaveIpv4 = /\d+\.\d+\.\d+\.\d+/.test(code);
  if (needsAliasPasses) {
    const bindingPairs = [];
    walkAst(ast, null, (node) => {
      if (node.type === 'ImportDeclaration') {
        const src = String(node.source?.value || '');
        if (src === 'module' || src === 'node:module') {
          for (const spec of (node.specifiers || [])) {
            if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'createRequire' && spec.local?.name) {
              createRequireBindings.add(spec.local.name);
            }
          }
        }
      } else if (node.type === 'VariableDeclarator' && node.init) {
        bindingPairs.push([node.id, node.init]);
      } else if (node.type === 'AssignmentExpression' && node.operator === '=') {
        bindingPairs.push([node.left, node.right]);
      }
    });
    for (let pass = 0; pass < 3; pass++) {
      const before = stringVars.size + globalAliases.size + createRequireBindings.size +
        requireBindings.size + processAliases.size + builtinModuleBindings.size;
      for (let i = 0; i < bindingPairs.length; i++) recordBindingInit(bindingPairs[i][0], bindingPairs[i][1]);
      const after = stringVars.size + globalAliases.size + createRequireBindings.size +
        requireBindings.size + processAliases.size + builtinModuleBindings.size;
      if (after === before) break;
    }
  }

  const checkModArgForbidden = (argNode, isBinding = false) => {
    const val = resolveStaticString(argNode, stringVars);
    if (val === null) return true;
    return isBinding ? (val === 'fs' || FORBIDDEN_TEST_FS_MODULES.has(val)) : FORBIDDEN_TEST_FS_MODULES.has(val);
  };

  walkAst(ast, null, (node, parent) => {
    if (!isMockHarness) {
      if (node.type === 'ImportDeclaration') {
        const src = String(node.source?.value || '');
        if (src === 'node:fs' || src === 'fs') hasFsReadViolation = true;
        else if (src === 'node:fs/promises' || src === 'fs/promises') {
          for (const spec of (node.specifiers || [])) {
            if (spec.type !== 'ImportSpecifier' || !ALLOWED_TEST_FS_PROMISES_IMPORTS.has(spec.imported?.name)) {
              hasFsReadViolation = true;
            }
          }
        }
      } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source?.type === 'Literal') {
        if (FORBIDDEN_TEST_FS_MODULES.has(String(node.source.value || ''))) hasFsReadViolation = true;
      } else if (node.type === 'ImportExpression') {
        const src = resolveStaticString(node.source, stringVars);
        if (src && FORBIDDEN_TEST_DYNAMIC_IMPORT_MODULES.has(src)) hasFsReadViolation = true;
      } else if (node.type === 'CallExpression') {
        const callee = unwrapNode(node.callee);
        const isDirectBinding = callee?.type === 'MemberExpression' && FORBIDDEN_PROCESS_BINDING_FNS.has(getMemberPropertyName(callee, stringVars)) && isProcessObject(callee.object);
        if (
          isCreateRequireCall(node) ||
          isCreateRequireCall(callee) ||
          (callee?.type === 'Identifier' && requireBindings.has(callee.name)) ||
          isBuiltinModuleRef(callee)
        ) {
          if (checkModArgForbidden(node.arguments?.[0], isDirectBinding)) hasFsReadViolation = true;
        } else if (callee?.type === 'MemberExpression') {
          const prop = getMemberPropertyName(callee, stringVars);
          const fnObj = unwrapNode(callee.object);
          if ((prop === 'call' || prop === 'apply') && (isBuiltinModuleRef(fnObj) || isCreateRequireRef(fnObj) || isCreateRequireCall(fnObj) || (fnObj?.type === 'Identifier' && requireBindings.has(fnObj.name)))) {
            const modArg = prop === 'call' ? node.arguments?.[1] : (node.arguments?.[1]?.type === 'ArrayExpression' ? node.arguments[1].elements?.[0] : null);
            if (checkModArgForbidden(modArg, true)) hasFsReadViolation = true;
          } else if (prop === 'apply' && fnObj?.type === 'Identifier' && fnObj.name === 'Reflect') {
            const targetFn = unwrapNode(node.arguments?.[0]);
            if (isBuiltinModuleRef(targetFn) || isCreateRequireRef(targetFn) || isCreateRequireCall(targetFn) || (targetFn?.type === 'Identifier' && requireBindings.has(targetFn.name))) {
              const argsArr = node.arguments?.[2];
              const modArg = argsArr?.type === 'ArrayExpression' ? argsArr.elements?.[0] : null;
              if (checkModArgForbidden(modArg, true)) hasFsReadViolation = true;
            }
          }
        }
      } else if (node.type === 'Identifier' && FORBIDDEN_TEST_FS_IDENTIFIERS.has(node.name)) {
        const isObjPropKey = parent?.type === 'Property' && parent.key === node && !parent.computed;
        if (!isObjPropKey) hasFsReadViolation = true;
      }
    }

    if (mayHaveIpv4) {
      if (node.type === 'Literal' && typeof node.value === 'string') {
        if (containsPublicIpv4Url(node.value)) hasPublicIpViolation = true;
        if (parent?.type === 'Property' && parent.value === node && (parent.key?.name === 'host' || parent.key?.name === 'hostname') && isPublicIpv4(node.value.trim())) {
          hasPublicIpViolation = true;
        }
      } else if (node.type === 'TemplateElement' && typeof node.value?.raw === 'string') {
        if (containsPublicIpv4Url(node.value.raw)) hasPublicIpViolation = true;
      }
    }
  });
  return { hasFsReadViolation, hasPublicIpViolation };
}
