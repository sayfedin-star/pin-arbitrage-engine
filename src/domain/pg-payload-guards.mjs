/**
 * Canonical L0 PostgreSQL Payload & Type Coercion Guards (`src/domain/pg-payload-guards.mjs`)
 * Pure Layer-0 leaf with ZERO internal imports.
 */

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NEEDS_PG_STRING_CLEAN_RE = /[\u0000\uD800-\uDFFF]|\\u0000/;
const NUMERIC_PIN_ID_RE = /^\d{10,30}$/;
const YMD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_8601_TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}|[+-]\d{2}))?)?$/i;
const RFC_2822_TS_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(GMT|UTC|UT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|[+-]\d{4})(?:\s+\([A-Za-z]{2,5}\))?)?)?$/i;
const JS_DATE_STR_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+)?([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(?:GMT|UTC)([+-]\d{4})?(?:\s+\([^)]*\))?)?)?$/i;
const SLASH_DATE_RE = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/;
const UNIX_EPOCH_10_RE = /^\d{10}$/;
const UNIX_EPOCH_13_RE = /^\d{13}$/;
const CANONICAL_4DIGIT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const PG_SMALLINT_MIN = -32768;
const PG_SMALLINT_MAX = 32767;
const PG_INT4_MIN = -2147483648;
const PG_INT4_MAX = 2147483647;
const PG_BIGINT_SAFE_MIN = -Number.MAX_SAFE_INTEGER;
const PG_BIGINT_SAFE_MAX = Number.MAX_SAFE_INTEGER;

const MONTH_NAME_MAP = Object.freeze(Object.assign(Object.create(null), {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
}));

const TZ_OFFSET_MIN = Object.freeze(Object.assign(Object.create(null), {
  gmt: 0, utc: 0, ut: 0,
  est: -300, edt: -240, cst: -360, cdt: -300,
  mst: -420, mdt: -360, pst: -480, pdt: -420
}));

function stripEscapedNulLinear(str) {
  const buf = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    buf.push(ch);
    const n = buf.length;
    if (
      ch === '0' && n >= 6 &&
      buf[n - 6] === '\\' && buf[n - 5] === 'u' &&
      buf[n - 4] === '0' && buf[n - 3] === '0' && buf[n - 2] === '0'
    ) {
      buf.length = n - 6;
    }
  }
  return buf.join('');
}

function exactUtcMs(year, month0, day, hour = 0, minute = 0, second = 0, ms = 0) {
  const dt = new Date(0);
  dt.setUTCFullYear(year, month0, day);
  dt.setUTCHours(hour, minute, second, ms);
  return dt.getTime();
}

export function isValidUtcCalendar(year, month1, day, hour = 0, minute = 0, second = 0) {
  if (year < 1 || year > 9999 || month1 < 1 || month1 > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  const check = new Date(0);
  check.setUTCFullYear(year, month1 - 1, day);
  check.setUTCHours(0, 0, 0, 0);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month1 - 1 && check.getUTCDate() === day;
}

export function parseTzOffsetMinutes(tz) {
  if (!tz || tz === 'Z' || tz === 'z') return 0;
  const named = TZ_OFFSET_MIN[tz.toLowerCase()];
  if (named !== undefined) return named;
  const sign = tz[0] === '-' ? -1 : (tz[0] === '+' ? 1 : 0);
  if (sign === 0) return null;
  const digits = tz.slice(1).replace(':', '');
  if (digits.length !== 2 && digits.length !== 4) return null;
  const hh = Number(digits.slice(0, 2));
  const mm = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh > 23 || mm > 59) return null;
  return sign * (hh * 60 + mm);
}

function clampYearBounds(minYear, maxYear) {
  const lo = Math.max(1, Math.min(9999, Math.trunc(Number.isFinite(Number(minYear)) ? Number(minYear) : 1970)));
  const hi = Math.max(lo, Math.min(9999, Math.trunc(Number.isFinite(Number(maxYear)) ? Number(maxYear) : 2100)));
  return [lo, hi];
}

function clampPgIntRange(value, hardMin, hardMax, { fallback = null, min = 0, max = hardMax } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'symbol') {
    return fallback;
  }
  if (typeof value === 'object' || typeof value === 'function') return fallback;
  const rawMin = (typeof min === 'number' || typeof min === 'string') ? Number(min) : hardMin;
  const rawMax = (typeof max === 'number' || typeof max === 'string') ? Number(max) : hardMax;
  const lo = Math.max(hardMin, Math.min(hardMax, Number.isFinite(rawMin) ? Math.trunc(rawMin) : hardMin));
  const hi = Math.max(lo, Math.min(hardMax, Number.isFinite(rawMax) ? Math.trunc(rawMax) : hardMax));

  if (typeof value === 'bigint') {
    if (value < BigInt(lo)) return lo;
    if (value > BigInt(hi)) return hi;
    return Number(value);
  }
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(lo, Math.min(hi, Math.trunc(n)));
  return clamped === 0 ? 0 : clamped;
}

/**
 * O(N) non-recursive removal of `\u0000` (NUL bytes) from strings.
 * Fast-paths clean strings with zero allocations; returns `''` for null/undefined.
 */
export function stripPgNulBytes(value) {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  return str.includes('\u0000') ? str.replace(/\u0000/g, '') : str;
}

/**
 * O(N) non-recursive, strictly idempotent removal of `\u0000`, literal `\u0000` escapes,
 * and unpaired UTF-16 surrogates (`\uD800-\uDFFF`), matching `sanitizeForJsonb`'s exact
 * string cleaning so JS dedup `Map` keys never collide inside `jsonb_to_recordset`.
 */
export function stripPgNulAndLoneSurrogates(value) {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  if (!NEEDS_PG_STRING_CLEAN_RE.test(str)) return str;
  let out = str.includes('\u0000') ? str.replace(/\u0000/g, '') : str;
  out = out.replace(LONE_SURROGATE_RE, '');
  if (out.includes('\\u0000')) out = stripEscapedNulLinear(out);
  return out;
}

/**
 * Cleans via `stripPgNulAndLoneSurrogates`, optionally trims, truncates to `maxLen`,
 * and trims back by 1 char if truncation splits a UTF-16 surrogate pair at `maxLen - 1`.
 */
export function clampPgVarchar(value, maxLen, { trim = false } = {}) {
  if (value === null || value === undefined) return '';
  let clean = stripPgNulAndLoneSurrogates(value);
  if (trim) clean = clean.trim();
  const cap = Number.isFinite(Number(maxLen)) ? Math.max(0, Math.trunc(Number(maxLen))) : 0;
  if (cap === 0) return '';
  if (clean.length <= cap) return clean;
  let end = cap;
  const lastCode = clean.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    end -= 1;
  }
  const sliced = clean.slice(0, end);
  return trim ? sliced.trimEnd() : sliced;
}

/**
 * Coerces to a PostgreSQL `SMALLINT` (`[-32768, 32767]` intersected with `[min, max]`).
 */
export function clampPgSmallInt(value, { fallback = null, min = 0, max = PG_SMALLINT_MAX } = {}) {
  return clampPgIntRange(value, PG_SMALLINT_MIN, PG_SMALLINT_MAX, { fallback, min, max });
}

/**
 * Coerces to a PostgreSQL `INTEGER` / `INT4` (`[-2147483648, 2147483647]` intersected with `[min, max]`).
 */
export function clampPgInt4(value, { fallback = null, min = 0, max = PG_INT4_MAX } = {}) {
  return clampPgIntRange(value, PG_INT4_MIN, PG_INT4_MAX, { fallback, min, max });
}

/**
 * Coerces to a PostgreSQL `BIGINT` safe integer (`[-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`).
 */
export function clampPgBigInt(value, { fallback = null, min = 0, max = PG_BIGINT_SAFE_MAX } = {}) {
  return clampPgIntRange(value, PG_BIGINT_SAFE_MIN, PG_BIGINT_SAFE_MAX, { fallback, min, max });
}

/**
 * Coerces to a finite number clamped inside `[min, max]`, returning `fallback` for
 * null/undefined/''/boolean/objects/NaN/Infinity.
 */
export function toFiniteNumberOr(value, fallback = 0, { min = -Infinity, max = Infinity } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'symbol') {
    return fallback;
  }
  if (typeof value === 'object' || typeof value === 'function') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const lo = typeof min === 'number' && !Number.isNaN(min) ? min : -Infinity;
  const hi = typeof max === 'number' && !Number.isNaN(max) ? Math.max(lo, max) : Infinity;
  const clamped = Math.max(lo, Math.min(hi, n));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Strictly parses `Date`, finite epoch ms/sec, or valid ISO/RFC/date string into a canonical
 * 4-digit-year UTC `.toISOString()` within `[minYear, maxYear]`, rejecting impossible calendar
 * dates (e.g. `2026-02-31`) and out-of-range years (e.g. `-000001`, `+275760`).
 */
export function toSafePgIsoTimestamp(value, { minYear = 1970, maxYear = 2100 } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'symbol' || typeof value === 'function') {
    return null;
  }
  if (typeof value === 'object' && !(value instanceof Date)) return null;

  const [loYear, hiYear] = clampYearBounds(minYear, maxYear);
  let ms = NaN;

  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    ms = (value >= 1e9 && value < 1e10) ? Math.trunc(value * 1000) : Math.trunc(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (UNIX_EPOCH_10_RE.test(trimmed)) {
      ms = Number(trimmed) * 1000;
    } else if (UNIX_EPOCH_13_RE.test(trimmed)) {
      ms = Number(trimmed);
    } else {
      const iso = ISO_8601_TS_RE.exec(trimmed);
      if (iso) {
        const [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
        const [h, mi, s] = [iso[4] ? Number(iso[4]) : 0, iso[5] ? Number(iso[5]) : 0, iso[6] ? Number(iso[6]) : 0];
        const frac = iso[7] ? Number(iso[7].slice(0, 3).padEnd(3, '0')) : 0;
        const off = parseTzOffsetMinutes(iso[8]);
        if (off === null || !isValidUtcCalendar(y, mo, d, h, mi, s)) return null;
        ms = exactUtcMs(y, mo - 1, d, h, mi, s, frac) - off * 60_000;
      } else {
        const rfc = RFC_2822_TS_RE.exec(trimmed);
        if (rfc) {
          const moIdx = MONTH_NAME_MAP[rfc[2].toLowerCase()];
          if (moIdx === undefined) return null;
          const [d, y] = [Number(rfc[1]), Number(rfc[3])];
          const [h, mi, s] = [rfc[4] ? Number(rfc[4]) : 0, rfc[5] ? Number(rfc[5]) : 0, rfc[6] ? Number(rfc[6]) : 0];
          const off = parseTzOffsetMinutes(rfc[7]);
          if (off === null || !isValidUtcCalendar(y, moIdx + 1, d, h, mi, s)) return null;
          ms = exactUtcMs(y, moIdx, d, h, mi, s, 0) - off * 60_000;
        } else {
          const jsd = JS_DATE_STR_RE.exec(trimmed);
          if (jsd) {
            const moIdx = MONTH_NAME_MAP[jsd[1].toLowerCase()];
            if (moIdx === undefined) return null;
            const [d, y] = [Number(jsd[2]), Number(jsd[3])];
            const [h, mi, s] = [jsd[4] ? Number(jsd[4]) : 0, jsd[5] ? Number(jsd[5]) : 0, jsd[6] ? Number(jsd[6]) : 0];
            const off = parseTzOffsetMinutes(jsd[7]);
            if (off === null || !isValidUtcCalendar(y, moIdx + 1, d, h, mi, s)) return null;
            ms = exactUtcMs(y, moIdx, d, h, mi, s, 0) - off * 60_000;
          } else {
            const sl = SLASH_DATE_RE.exec(trimmed);
            if (!sl) return null;
            const [y, mo, d] = [Number(sl[1]), Number(sl[2]), Number(sl[3])];
            if (!isValidUtcCalendar(y, mo, d)) return null;
            ms = exactUtcMs(y, mo - 1, d, 0, 0, 0, 0);
          }
        }
      }
    }
  }

  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  const yr = dt.getUTCFullYear();
  if (!Number.isFinite(yr) || yr < loYear || yr > hiYear) return null;
  const out = dt.toISOString();
  return CANONICAL_4DIGIT_ISO_RE.test(out) ? out : null;
}

/**
 * Strictly validates `Date` or `YYYY-MM-DD` (or ISO timestamp prefix) into a PG `DATE`
 * string (`YYYY-MM-DD`) within `[minYear, maxYear]`, rejecting calendar rollovers.
 */
export function toSafePgDate(value, { minYear = 1970, maxYear = 2100 } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const [loYear, hiYear] = clampYearBounds(minYear, maxYear);

  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    const yr = value.getUTCFullYear();
    if (yr < loYear || yr > hiYear) return null;
    const iso = value.toISOString();
    return CANONICAL_4DIGIT_ISO_RE.test(iso) ? iso.slice(0, 10) : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const exact = YMD_DATE_RE.exec(trimmed);
  if (exact) {
    const [y, mo, d] = [Number(exact[1]), Number(exact[2]), Number(exact[3])];
    if (y < loYear || y > hiYear || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(0);
    dt.setUTCFullYear(y, mo - 1, d);
    dt.setUTCHours(0, 0, 0, 0);
    const ymd = dt.toISOString().slice(0, 10);
    return ymd === trimmed ? ymd : null;
  }

  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(trimmed)) {
    const iso = toSafePgIsoTimestamp(trimmed, { minYear: loYear, maxYear: hiYear });
    return iso ? iso.slice(0, 10) : null;
  }
  return null;
}

/**
 * Strict `/^\d{10,30}$/` validation matching `chk_ump_pin_id_numeric` / `chk_cs_pin_id_numeric`.
 */
export function isValidNumericPinId(value) {
  return typeof value === 'string' && NUMERIC_PIN_ID_RE.test(value);
}
