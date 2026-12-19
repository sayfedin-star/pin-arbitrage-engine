/**
 * src/lib/sql-fragments.mjs
 *
 * Layer-L1 Canonical Parameterized SQL Fragment Composer (`<= 110 NL`, 0 third-party imports).
 * Bare-Node clean SSOT unifying `sqlFrag`, `execComposedSql`, `fragSqlAdapter`, and `buildSqlOrFrag`
 * across live `postgres.js`, `fragSqlAdapter`, and offline mock SQL harnesses.
 */

import { sanitizeForJsonb } from '../utils.mjs';

const SQL_FRAG_SYMBOL = Symbol.for('pae.sqlFrag');
const SQL_JSONB_WRAPPER_SYMBOL = Symbol.for('pae.sqlJsonbParam');

function bindJsonbForSql(sql, value) {
  if (value === null || value === undefined) return null;
  const clean = sanitizeForJsonb(value);
  if (sql && typeof sql.json === 'function') {
    return sql.json(clean);
  }
  return JSON.stringify(clean);
}

/**
 * Pure parameterized SQL fragment container tagged with `SQL_FRAG_SYMBOL` that flattens cleanly into
 * a single `TemplateStringsArray` + bound `values` call on both `postgres.js` and unit-test SQL mocks.
 */
export function sqlFrag(strings, ...values) {
  return Object.freeze({
    [SQL_FRAG_SYMBOL]: true,
    strings: Object.freeze(Array.from(strings)),
    values: Object.freeze(values)
  });
}

/**
 * Flattens arbitrarily nested `sqlFrag` / `__sqlFrag` fragments and deferred `.json(...)` bindings
 * into a single parameterized `sql(tpl, ...outValues)` invocation.
 */
export function execComposedSql(sql, strings, ...values) {
  const outStrings = [''];
  const outValues = [];
  const appendPart = (strs, vals) => {
    outStrings[outStrings.length - 1] += strs[0] ?? '';
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && v[SQL_FRAG_SYMBOL] === true) {
        appendPart(v.strings, v.values);
        outStrings[outStrings.length - 1] += strs[i + 1] ?? '';
      } else if (v && typeof v === 'object' && v.__sqlFrag === true && Array.isArray(v.strings)) {
        appendPart(v.strings, Array.isArray(v.args) ? v.args : (Array.isArray(v.values) ? v.values : []));
        outStrings[outStrings.length - 1] += strs[i + 1] ?? '';
      } else if (v && typeof v === 'object' && v[SQL_JSONB_WRAPPER_SYMBOL] === true) {
        outValues.push(bindJsonbForSql(sql, v.value));
        outStrings.push(strs[i + 1] ?? '');
      } else {
        outValues.push(v);
        outStrings.push(strs[i + 1] ?? '');
      }
    }
  };
  appendPart(strings, values);
  const tpl = Object.freeze(Object.assign(outStrings, { raw: [...outStrings] }));
  return sql(tpl, ...outValues);
}

/**
 * Tagged-template adapter matching the `postgres.js` subset (`tag`, `.unsafe`, `.json`)
 * that emits pure `sqlFrag` trees for later execution via `execComposedSql`.
 */
export const fragSqlAdapter = Object.assign(
  (strings, ...values) => sqlFrag(strings, ...values),
  {
    unsafe: (text) => sqlFrag([String(text)]),
    json: (value) => Object.freeze({ [SQL_JSONB_WRAPPER_SYMBOL]: true, value })
  }
);

/**
 * Builds a parameterized SQL fragment using live `postgres.js` (or `fragSqlAdapter`) when
 * `.unsafe` is available, or a mock-compatible `{ __sqlFrag, strings, raw, args, toString }`
 * object for lightweight offline test SQL harnesses.
 */
export function buildSqlOrFrag(sql, buildTagged) {
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    return buildTagged(sql, (raw) => sql.unsafe(raw));
  }
  const fakeSql = (parts, ...vals) => {
    const outStrings = [''];
    const outArgs = [];
    const append = (pList, vList) => {
      outStrings[outStrings.length - 1] += pList[0] || '';
      for (let i = 0; i < vList.length; i++) {
        const v = vList[i];
        if (v && typeof v === 'object' && v.__rawExpr) {
          outStrings[outStrings.length - 1] += v.raw + (pList[i + 1] || '');
        } else if (v && typeof v === 'object' && v[SQL_FRAG_SYMBOL] === true) {
          append(v.strings, v.values);
          outStrings[outStrings.length - 1] += pList[i + 1] || '';
        } else if (v && typeof v === 'object' && v.__sqlFrag === true && Array.isArray(v.strings)) {
          append(v.strings, Array.isArray(v.args) ? v.args : (Array.isArray(v.values) ? v.values : []));
          outStrings[outStrings.length - 1] += pList[i + 1] || '';
        } else {
          outArgs.push(v);
          outStrings.push(pList[i + 1] || '');
        }
      }
    };
    append(parts, vals);
    return {
      __sqlFrag: true,
      strings: outStrings,
      raw: outStrings,
      args: outArgs,
      toString: () => outStrings.reduce((acc, p, i) => acc + p + (i < outArgs.length ? outArgs[i] : ''), '')
    };
  };
  return buildTagged(fakeSql, (raw) => ({ __rawExpr: true, raw }));
}
