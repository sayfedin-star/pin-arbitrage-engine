/**
 * Pin Arbitrage Engine — Canonical SERP Presence, Grace & Vault Badge Helpers
 * (`public/shell/pae-serp-badges.js`)
 *
 * Pure classic browser IIFE concatenated into `/pae-shell.js` right after `pae-formatters.js`.
 * Single runtime SSOT for Dual-SERP presence, hysteresis grace holding, and displaced Vault
 * badge labels shared by Campaign Overview and Keyword SERP Studio.
 */
(function initPaeSerpBadges(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var EM_DASH = '\u2014';

  function hasVal(v) {
    return v !== null && v !== undefined && v !== '';
  }

  function hasPos(v) {
    return hasVal(v) && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 1;
  }

  function getPinSerpPresence(pin) {
    if (!pin) return 'displaced';
    if (pin.is_newborn_only) return 'newborn';
    if (pin.is_displaced) return 'displaced';
    var raw = String(pin.serp_presence || '').trim().toLowerCase();
    if (raw === 'dual' || raw === 'auth_only' || raw === 'guest_only' || raw === 'guest_unresolved' || raw === 'grace' || raw === 'displaced') {
      return raw;
    }
    var hasAuth = hasVal(pin.rank_position);
    var hasGuest = hasVal(pin.guest_rank_position);
    if (hasAuth && hasGuest) return 'dual';
    if (hasAuth) return 'auth_only';
    if (hasGuest) return 'guest_only';
    return pin.is_displaced === false ? 'grace' : 'displaced';
  }

  function isPinInGrace(pin) {
    if (!pin || pin.is_displaced || pin.is_newborn_only) return false;
    if (String(pin.serp_presence || '').trim().toLowerCase() === 'grace') return true;
    if (hasVal(pin.rank_position) || hasVal(pin.guest_rank_position)) return false;
    return pin.is_displaced === false && Boolean(hasPos(pin.last_known_rank) || hasPos(pin.last_known_guest_rank) || pin.is_unresolved_guest);
  }

  function formatGraceLabel(pin) {
    var lastRank = hasPos(pin && pin.last_known_rank)
      ? Number(pin.last_known_rank)
      : (hasPos(pin && pin.last_known_guest_rank) ? Number(pin.last_known_guest_rank) : null);
    return lastRank != null ? ('Holding \u00b7 Last #' + lastRank) : 'Holding';
  }

  function formatDisplacedOriginLabel(pin) {
    var hasA = hasPos(pin && pin.last_known_rank);
    var hasG = hasPos(pin && pin.last_known_guest_rank);
    var raw = pin && pin.displaced_origin;
    var origin = (raw === 'dual' || raw === 'auth_only' || raw === 'guest_only')
      ? raw
      : (pin && pin.is_unresolved_guest ? 'guest_only' : (hasA && hasG ? 'dual' : (hasA ? 'auth_only' : (hasG ? 'guest_only' : null))));
    if (origin === 'dual') return 'Vault \u00b7 Dual';
    if (origin === 'auth_only') return 'Vault \u00b7 Auth';
    if (origin === 'guest_only') return 'Vault \u00b7 Guest';
    return 'Vault';
  }

  function formatVaultRankSummary(pin, opts) {
    var hasA = hasPos(pin && pin.last_known_rank);
    var hasG = hasPos(pin && pin.last_known_guest_rank);
    if (hasA && hasG) return 'Was Auth #' + Number(pin.last_known_rank) + ' \u00b7 Guest #' + Number(pin.last_known_guest_rank);
    if (hasA) return 'Was Auth #' + Number(pin.last_known_rank);
    if (hasG) return 'Was Guest #' + Number(pin.last_known_guest_rank);
    if (opts && opts.fallbackToOrigin) return formatDisplacedOriginLabel(pin);
    return '';
  }

  function formatPrimarySerpRankLabel(pin, opts) {
    var empty = (opts && typeof opts.emptyLabel === 'string') ? opts.emptyLabel : EM_DASH;
    if (!pin) return empty;
    if (pin.is_newborn_only) {
      var surf = (opts && typeof opts.formatNewbornSurface === 'function')
        ? opts.formatNewbornSurface(pin)
        : (opts && typeof opts.newbornSurface === 'string' && opts.newbornSurface
          ? opts.newbornSurface
          : String(pin.newborn_surface || pin.first_surface || 'Search'));
      return 'Newborn \u00b7 ' + surf;
    }
    if (pin.is_displaced) {
      var origin = formatDisplacedOriginLabel(pin);
      var summary = formatVaultRankSummary(pin);
      return summary ? (origin + ' \u00b7 ' + summary) : origin;
    }
    if (isPinInGrace(pin)) return formatGraceLabel(pin);
    if (hasVal(pin.rank_position)) return 'Auth #' + pin.rank_position;
    if (hasVal(pin.guest_rank_position)) return 'Guest #' + pin.guest_rank_position;
    return formatVaultRankSummary(pin) || empty;
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    getPinSerpPresence: getPinSerpPresence,
    isPinInGrace: isPinInGrace,
    formatGraceLabel: formatGraceLabel,
    formatDisplacedOriginLabel: formatDisplacedOriginLabel,
    formatVaultRankSummary: formatVaultRankSummary,
    formatPrimarySerpRankLabel: formatPrimarySerpRankLabel
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
