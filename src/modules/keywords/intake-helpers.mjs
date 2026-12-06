/**
 * src/modules/keywords/intake-helpers.mjs
 *
 * Pure validation and payload normalization helpers for `intake-orchestrator.mjs`.
 */

const MAX_INTAKE_KEYWORDS = 50;

export function makeBadRequestError(message, code = 'BAD_REQUEST') {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  err.code = code;
  return err;
}

export function normalizeIntakeKeywordList(options = {}) {
  const rawList = [];
  const pushVal = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      for (const item of v) pushVal(item);
      return;
    }
    if (typeof v === 'object') {
      const inner = v.keyword ?? v.term ?? v.seed_keyword;
      if (inner !== undefined && inner !== null && typeof inner !== 'string' && typeof inner !== 'number') {
        throw makeBadRequestError('Keyword entries must be strings.');
      }
      if (inner !== undefined && inner !== null) pushVal(inner);
      return;
    }
    if (typeof v !== 'string' && typeof v !== 'number') {
      throw makeBadRequestError('Keyword entries must be strings.');
    }
    const str = String(v).trim();
    if (!str) return;
    for (const part of str.split(/[\n,;]+/)) {
      const clean = part.replace(/\s+/g, ' ').trim().toLowerCase();
      if (clean.length >= 2) rawList.push(clean);
    }
  };

  for (const scalarKey of ['seed_keyword', 'keyword', 'term', 'query']) {
    const val = options[scalarKey];
    if (val !== undefined && val !== null && typeof val !== 'string' && typeof val !== 'number') {
      throw makeBadRequestError(`${scalarKey} must be a string.`);
    }
  }
  pushVal(options.keywords);
  pushVal(options.seed_keywords);
  pushVal(options.seed_keyword);
  pushVal(options.keyword);
  pushVal(options.term);
  pushVal(options.query);

  return Array.from(new Set(rawList)).slice(0, MAX_INTAKE_KEYWORDS);
}

export function resolveEnabledOverride(raw) {
  if (raw === true || raw === 'true' || raw === 1) return true;
  if (raw === false || raw === 'false' || raw === 0) return false;
  return null;
}

export function buildIntakeSurfaceOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const isOn = (v, def = true) => (v === undefined ? def : (typeof v === 'object' && v !== null ? v.enabled !== false : v !== false));
  const isOptIn = (v) => (typeof v === 'object' && v !== null ? v.enabled === true : v === true);
  const boardsOn = isOn(raw.boards, true);
  const relRaw = raw.related_pins !== undefined
    ? raw.related_pins
    : (raw.related_pin_snowball !== undefined ? raw.related_pin_snowball : raw.related);
  const homeRaw = raw.home_feed;
  return {
    pin_serp_capsules: { enabled: isOn(raw.search, true) },
    ideas_feeds: { enabled: isOn(raw.idea_page, true) },
    fresh_boards: { enabled: boardsOn },
    board_more_ideas: { enabled: boardsOn },
    related_pin_snowball: { enabled: isOptIn(relRaw) },
    home_feed: { enabled: isOptIn(homeRaw) }
  };
}
