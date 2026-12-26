/**
 * src/ui/command-palette-client-app.mjs
 *
 * Pure JS provider for the Calm Slate Monochrome Global Command Palette (`Cmd+K`),
 * Workspace Switcher, and Sidebar Ctrl+B bootstrapper.
 */

import { getWorkspaceSwitcherAndBootstrapJs } from './command-palette-workspace-switcher.mjs';

export function getAppSidebarClientScriptCode() {
  return `
    (function() {
      var SLATE_BADGE = 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700';
      var STATIC_STUDIO_ITEMS = [
        { groupKey: 'exec', groupTitle: 'Core Workspaces', uid: 'static-radar', kind: 'static', title: 'Radar', metric: '/radar', iconGlyph: 'R', iconClass: SLATE_BADGE, url: '/radar' },
        { groupKey: 'exec', groupTitle: 'Core Workspaces', uid: 'static-discover', kind: 'static', title: 'Discover', metric: '/discover', iconGlyph: 'D', iconClass: SLATE_BADGE, url: '/discover' },
        { groupKey: 'exec', groupTitle: 'Core Workspaces', uid: 'static-campaigns', kind: 'static', title: 'Campaigns', metric: '/campaigns', iconGlyph: 'C', iconClass: SLATE_BADGE, url: '/campaigns' },
        { groupKey: 'exec', groupTitle: 'Core Workspaces', uid: 'static-watchlist', kind: 'static', title: 'Watchlist', metric: '/watchlist', iconGlyph: 'W', iconClass: SLATE_BADGE, url: '/watchlist' },
        { groupKey: 'exec', groupTitle: 'Core Workspaces', uid: 'static-settings', kind: 'static', title: 'Settings', metric: '/settings', iconGlyph: 'S', iconClass: SLATE_BADGE, url: '/settings' },
        { groupKey: 'intel', groupTitle: 'Deep Studios', uid: 'static-creators', kind: 'static', title: 'Creator Hub Ledger', metric: '/creators', iconGlyph: '@', iconClass: SLATE_BADGE, url: '/creators' },
        { groupKey: 'intel', groupTitle: 'Deep Studios', uid: 'static-keywords', kind: 'static', title: 'Keywords SERP Studio', metric: '/keywords', iconGlyph: 'K', iconClass: SLATE_BADGE, url: '/keywords' },
        { groupKey: 'intel', groupTitle: 'Deep Studios', uid: 'static-domains', kind: 'static', title: 'Domain Radar', metric: '/domains', iconGlyph: 'G', iconClass: SLATE_BADGE, url: '/domains' }
      ];

      function refreshPaletteIcons() {
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.refreshIcons === 'function') {
          window.PAE.refreshIcons();
        }
      }

      function paeCompactMetric(val) {
        if (val === null || val === undefined || typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) return '—';
        var n = Number(val);
        if (!isFinite(n)) return '—';
        if (n <= 0) return '0';
        return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatCeilingMetric === 'function')
          ? window.PAE.formatCeilingMetric(n, { compact: true })
          : String(Math.round(n));
      }

      function decodeText(val) {
        return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function')
          ? window.PAE.decodeHtmlEntities(val)
          : String(val == null ? '' : val);
      }

      if (typeof window !== 'undefined' && typeof window.paeCommandPalette !== 'function') {
        window.paeCommandPalette = function() {
          return {
            isCommandOpen: false,
            cmdQuery: '',
            cmdLoading: false,
            cmdHasQueried: false,
            cmdError: '',
            cmdActiveIndex: 0,
            cmdResults: { keywords: [], creators: [], folders: [], domains: [], pins: [] },
            _cmdTimer: null,
            _cmdAbort: null,
            _cmdSeq: 0,
            _cmdCache: new Map(),
            _cmdCacheWorkspaceId: Number((typeof window !== 'undefined' && window.__PAE_ACTIVE_WORKSPACE_ID__) || 1),

            getCmdWorkspaceId() {
              var wid = Number((typeof window !== 'undefined' && window.__PAE_ACTIVE_WORKSPACE_ID__) || 1);
              return (isFinite(wid) && wid > 0) ? wid : 1;
            },

            clearCmdCache() {
              if (this._cmdCache && typeof this._cmdCache.clear === 'function') this._cmdCache.clear();
              this._cmdCacheWorkspaceId = this.getCmdWorkspaceId();
            },

            get cmdTrimmed() { return String(this.cmdQuery || '').trim(); },

            get cmdTotalMatches() {
              var r = this.cmdResults || {};
              return (r.keywords ? r.keywords.length : 0) + (r.creators ? r.creators.length : 0) + (r.folders ? r.folders.length : 0) + (r.domains ? r.domains.length : 0) + (r.pins ? r.pins.length : 0);
            },

            cmdSafeUrl(url) {
              if (!url || typeof url !== 'string') return '#';
              var s = url.trim();
              if (/^https:[/][/]www[.]pinterest[.]com[/]pin[/][0-9]{10,30}[/]?$/.test(s)) return s;
              return (s.startsWith('/') && !s.startsWith('//') && s.charCodeAt(1) !== 92) ? s : '#';
            },

            safeAvatarUrl(url) {
              return (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeImageUrl === 'function')
                ? window.PAE.safeImageUrl(url)
                : '';
            },

            get staticCmdSections() {
              var execItems = [];
              var intelItems = [];
              for (var i = 0; i < STATIC_STUDIO_ITEMS.length; i++) {
                var item = Object.assign({}, STATIC_STUDIO_ITEMS[i], { idx: i });
                if (item.groupKey === 'exec') execItems.push(item);
                else intelItems.push(item);
              }
              return [
                { key: 'exec', title: 'Core Workspaces', items: execItems },
                { key: 'intel', title: 'Deep Studios', items: intelItems }
              ];
            },

            get groupedCmdSections() {
              var q = this.cmdTrimmed;
              if (!q) return [];
              var idx = 0;
              var sections = [];
              var res = this.cmdResults || { keywords: [], creators: [], folders: [], domains: [], pins: [] };

              var directItems = [];
              if (/^[0-9]{10,30}$/.test(q)) {
                var hasExactPin = (res.pins || []).some(function(p) { return String(p.pin_id || '') === q; });
                if (!hasExactPin) {
                  directItems.push({ uid: 'direct-pin-' + q, idx: idx++, kind: 'action', isExternal: true, title: 'Open Pin #' + q + ' on Pinterest', subtitle: 'Not indexed in workspace — opens Pinterest in new tab', metric: 'Pinterest', iconGlyph: '#', iconClass: SLATE_BADGE, url: 'https://www.pinterest.com/pin/' + encodeURIComponent(q) + '/' });
                }
              } else if (q.indexOf('.') !== -1 && q.indexOf(' ') === -1) {
                var qLowerDom = q.toLowerCase().replace(/^https?:[/][/]/i, '').split(/[/?#]/)[0].replace(/:[0-9]+$/, '').replace(/^www[.]/i, '');
                var hasExactDom = (res.domains || []).some(function(d) { return String(d.domain || '').toLowerCase() === qLowerDom; });
                if (!hasExactDom && qLowerDom.indexOf('.') !== -1) {
                  directItems.push({ uid: 'direct-domain-' + qLowerDom, idx: idx++, kind: 'action', title: 'Search Domain Radar: ' + qLowerDom, subtitle: '/domains?search=' + encodeURIComponent(qLowerDom), metric: 'Domain Radar', iconGlyph: 'D', iconClass: SLATE_BADGE, url: '/domains?search=' + encodeURIComponent(qLowerDom) });
                }
              }
              if (directItems.length > 0) sections.push({ key: 'direct', title: 'Direct Jump', badge: '', items: directItems });

              if (Array.isArray(res.keywords) && res.keywords.length > 0) {
                var kwItems = res.keywords.map(function(k) {
                  var fmtVol = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatKeywordSearchVolume === 'function')
                    ? window.PAE.formatKeywordSearchVolume(k.search_volume)
                    : (Number(k.search_volume) > 0 ? paeCompactMetric(Number(k.search_volume)) : '—');
                  var volText = (fmtVol && fmtVol !== '—') ? (paeCompactMetric(Number(k.search_volume)) + ' vol') : '—';
                  var pins = Number(k.active_pin_count || 0);
                  var kwHref = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.keywordHref === 'function')
                    ? window.PAE.keywordHref(k.slug || k.canonical_keyword || k.keyword || '')
                    : (k.url || '/keywords');
                  return { uid: 'kw-' + k.id, idx: idx++, kind: 'keyword', isActive: k.is_active !== false, title: decodeText(k.keyword), subtitle: decodeText(k.category || 'General') + ' · ' + volText, metric: pins + ' pins', iconGlyph: 'K', iconClass: SLATE_BADGE, url: kwHref };
                });
                sections.push({ key: 'keywords', title: 'Keywords', badge: kwItems.length + ' match' + (kwItems.length === 1 ? '' : 'es'), items: kwItems });
              }

              if (Array.isArray(res.creators) && res.creators.length > 0) {
                var crItems = res.creators.map(function(c) {
                  var audience = Number(c.monthly_reach || 0);
                  return { uid: 'cr-' + c.id, idx: idx++, kind: 'creator', avatarUrl: c.avatar_url || '', title: decodeText(c.display_name) || ('@' + c.username), subtitle: '@' + c.username + (c.total_pins ? (' · ' + paeCompactMetric(c.total_pins) + ' pins') : ''), metric: audience > 0 ? (paeCompactMetric(audience) + ' audience') : 'Creator', iconGlyph: '@', iconClass: SLATE_BADGE, url: c.url };
                });
                sections.push({ key: 'creators', title: 'Creators & Accounts', badge: crItems.length + ' match' + (crItems.length === 1 ? '' : 'es'), items: crItems });
              }

              if (Array.isArray(res.folders) && res.folders.length > 0) {
                var flItems = res.folders.map(function(f) {
                  return { uid: 'fl-' + f.id, idx: idx++, kind: 'folder', color: f.color || '#64748b', title: decodeText(f.name), subtitle: decodeText(f.description) || 'Campaign workspace', metric: (f.keyword_count || 0) + ' kw', iconGlyph: 'F', iconClass: SLATE_BADGE, url: f.url };
                });
                sections.push({ key: 'folders', title: 'Campaigns', badge: flItems.length + ' match' + (flItems.length === 1 ? '' : 'es'), items: flItems });
              }

              if (Array.isArray(res.domains) && res.domains.length > 0) {
                var domItems = res.domains.map(function(d) {
                  var adBadge = d.ad_network && d.ad_network !== 'unchecked' ? d.ad_network : '';
                  var ageText = d.age_years != null ? (Number(d.age_years).toFixed(1) + 'y') : '';
                  var subParts = [d.total_pins + ' pins'];
                  if (adBadge) subParts.push(adBadge);
                  if (ageText) subParts.push(ageText);
                  var domSaves = paeCompactMetric(d.total_saves);
                  return { uid: 'dom-' + d.domain, idx: idx++, kind: 'domain', title: d.domain, subtitle: subParts.join(' · '), metric: domSaves === '—' ? '—' : (domSaves + ' saves'), iconGlyph: 'G', iconClass: SLATE_BADGE, url: d.url };
                });
                sections.push({ key: 'domains', title: 'Domains', badge: domItems.length + ' match' + (domItems.length === 1 ? '' : 'es'), items: domItems });
              }

              if (Array.isArray(res.pins) && res.pins.length > 0) {
                var pinItems = res.pins.map(function(p) {
                  var subParts = ['#' + p.pin_id];
                  if (p.domain) subParts.push(p.domain);
                  var vel = Number(p.daily_save_velocity || 0);
                  var savesStr = paeCompactMetric(p.save_count);
                  var metricText = vel > 0 ? ('+' + vel.toFixed(0) + '/d') : (savesStr === '—' ? '—' : (savesStr + ' saves'));
                  return { uid: 'pin-' + p.pin_id, idx: idx++, kind: 'pin', title: decodeText(p.title) || ('Pin #' + p.pin_id), subtitle: subParts.join(' · '), metric: metricText, iconGlyph: '#', iconClass: SLATE_BADGE, url: p.url };
                });
                sections.push({ key: 'pins', title: 'Pins', badge: pinItems.length + ' match' + (pinItems.length === 1 ? '' : 'es'), items: pinItems });
              }

              if (q.length >= 2) {
                var enc = encodeURIComponent(q);
                var encCreator = encodeURIComponent(q.replace(/^@+/, ''));
                sections.push({
                  key: 'fallbacks',
                  title: 'Filter In Studio',
                  badge: '',
                  items: [
                    { uid: 'fb-newborn', idx: idx++, kind: 'action', title: 'Filter Discover Studio for "' + q + '"', subtitle: '/discover?search=' + enc, metric: 'Discover', iconGlyph: 'D', iconClass: SLATE_BADGE, url: '/discover?search=' + enc },
                    { uid: 'fb-keywords', idx: idx++, kind: 'action', title: 'Filter Keywords Studio for "' + q + '"', subtitle: '/keywords?search=' + enc, metric: 'Keywords', iconGlyph: 'K', iconClass: SLATE_BADGE, url: '/keywords?search=' + enc },
                    { uid: 'fb-creators', idx: idx++, kind: 'action', title: 'Filter Creator Hub for "' + q + '"', subtitle: '/creators?search=' + encCreator, metric: 'Creators', iconGlyph: '@', iconClass: SLATE_BADGE, url: '/creators?search=' + encCreator },
                    { uid: 'fb-domains', idx: idx++, kind: 'action', title: 'Filter Domain Radar for "' + q + '"', subtitle: '/domains?search=' + enc, metric: 'Domains', iconGlyph: 'G', iconClass: SLATE_BADGE, url: '/domains?search=' + enc },
                    { uid: 'fb-folders', idx: idx++, kind: 'action', title: 'Filter Campaigns for "' + q + '"', subtitle: '/campaigns?search=' + enc, metric: 'Campaigns', iconGlyph: 'C', iconClass: SLATE_BADGE, url: '/campaigns?search=' + enc }
                  ]
                });
              }
              return sections;
            },

            get flatCmdItems() {
              var sections = this.cmdTrimmed.length > 0 ? this.groupedCmdSections : this.staticCmdSections;
              var flat = [];
              for (var i = 0; i < sections.length; i++) {
                var items = sections[i].items || [];
                for (var j = 0; j < items.length; j++) {
                  flat.push(items[j]);
                }
              }
              return flat;
            },

            openCmd() {
              this.isCommandOpen = true;
              this.cmdQuery = '';
              this.cmdLoading = false;
              this.cmdHasQueried = false;
              this.cmdError = '';
              this.cmdActiveIndex = 0;
              this.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [] };
              this.$nextTick(function() {
                var el = document.getElementById('pae-global-cmd-input');
                if (el) el.focus();
                refreshPaletteIcons();
              });
            },

            closeCmd() {
              this.isCommandOpen = false;
              this.cmdQuery = '';
              this.cmdLoading = false;
              this.cmdHasQueried = false;
              this.cmdError = '';
              this.cmdActiveIndex = 0;
              this.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [] };
              if (this._cmdTimer) {
                clearTimeout(this._cmdTimer);
                this._cmdTimer = null;
              }
              if (this._cmdAbort) {
                try { this._cmdAbort.abort(); } catch (_) {}
                this._cmdAbort = null;
              }
            },

            clearCmdQuery() {
              this.cmdQuery = '';
              this.onCmdInput();
              this.$nextTick(function() {
                var el = document.getElementById('pae-global-cmd-input');
                if (el) el.focus();
              });
            },

            onCmdInput() {
              var self = this;
              var q = this.cmdTrimmed;
              this.cmdError = '';
              this.cmdActiveIndex = 0;
              if (this._cmdTimer) {
                clearTimeout(this._cmdTimer);
                this._cmdTimer = null;
              }
              if (this._cmdAbort) {
                try { this._cmdAbort.abort(); } catch (_) {}
                this._cmdAbort = null;
              }

              var effectiveLen = q.indexOf('@') === 0 ? q.replace(/^@+/, '').trim().length : q.length;
              if (!q || effectiveLen < 2) {
                this.cmdLoading = false;
                this.cmdHasQueried = false;
                this.cmdResults = { keywords: [], creators: [], folders: [], domains: [], pins: [] };
                return;
              }

              var activeWsId = this.getCmdWorkspaceId();
              if (this._cmdCacheWorkspaceId !== activeWsId) {
                this.clearCmdCache();
              }
              var cacheKey = activeWsId + ':' + q.toLowerCase();
              var cached = this._cmdCache.get(cacheKey);
              if (cached && (Date.now() - cached.ts) < 30000) {
                this.cmdLoading = false;
                this.cmdHasQueried = true;
                this.cmdResults = cached.entities;
                this.cmdActiveIndex = 0;
                if (typeof this.$nextTick === 'function') {
                  this.$nextTick(refreshPaletteIcons);
                }
                return;
              }

              this.cmdLoading = true;
              var seq = ++this._cmdSeq;
              this._cmdTimer = setTimeout(function() {
                self.fetchCmdSuggestions(q, seq);
              }, 180);
            },

            async fetchCmdSuggestions(q, seq) {
              var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
              this._cmdAbort = controller;
              try {
                var activeWsId = this.getCmdWorkspaceId();
                var fetchOpts = { headers: { Accept: 'application/json' } };
                if (controller) fetchOpts.signal = controller.signal;
                var res = await ((window.PAE && window.PAE.apiFetch) || window.apiFetch)('/api/search/autocomplete?q=' + encodeURIComponent(q) + '&limit=5', fetchOpts);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                var data = await res.json();
                if (seq !== this._cmdSeq || this.cmdTrimmed.toLowerCase() !== q.toLowerCase()) return;
                if (activeWsId !== this.getCmdWorkspaceId()) return;
                var entities = (data && data.entities) ? data.entities : {
                  keywords: Array.isArray(data?.results) ? data.results.map(function(r) {
                    var kwUrl = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.keywordHref === 'function')
                      ? window.PAE.keywordHref(r.slug || r.canonical_keyword || r.keyword || '')
                      : (r.url || ('/keywords/' + encodeURIComponent(String(r.keyword || '').toLowerCase().trim().split(' ').filter(Boolean).join('-'))));
                    return { id: r.id || r.keyword, keyword: r.keyword, slug: r.slug || r.canonical_keyword || '', url: kwUrl, active_pin_count: r.active_pin_count ?? r.pin_count ?? 0, search_volume: r.search_volume ?? null, is_active: r.is_active !== false };
                  }) : [],
                  creators: [],
                  folders: [],
                  domains: [],
                  pins: []
                };
                if (this._cmdCache.size >= 50) {
                  var firstKey = this._cmdCache.keys().next().value;
                  if (firstKey !== undefined) this._cmdCache.delete(firstKey);
                }
                this._cmdCache.set(activeWsId + ':' + q.toLowerCase(), { ts: Date.now(), entities: entities });
                this.cmdResults = entities;
                this.cmdHasQueried = true;
                this.cmdActiveIndex = 0;
                if (typeof this.$nextTick === 'function') {
                  this.$nextTick(refreshPaletteIcons);
                }
              } catch (err) {
                if (err && err.name === 'AbortError') return;
                if (seq !== this._cmdSeq) return;
                this.cmdError = 'Live search unavailable — use studio filter links below.';
              } finally {
                if (seq === this._cmdSeq) {
                  this.cmdLoading = false;
                }
              }
            },

            moveCmdSelection(delta) {
              var items = this.flatCmdItems;
              if (!items || items.length === 0) return;
              var next = (this.cmdActiveIndex + delta + items.length) % items.length;
              this.cmdActiveIndex = next;
              this.$nextTick(function() {
                if (typeof document !== 'undefined') {
                  var el = document.querySelector('[data-cmd-idx="' + next + '"]');
                  if (el && typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'nearest' });
                  }
                }
              });
            },

            navigateToCmdUrl(url) {
              var safe = this.cmdSafeUrl(url);
              if (safe && safe !== '#') {
                this.closeCmd();
                if (typeof window !== 'undefined') {
                  if (safe.startsWith('https://')) {
                    if (typeof window.open === 'function') {
                      window.open(safe, '_blank', 'noopener,noreferrer');
                    }
                  } else {
                    window.location.href = safe;
                  }
                }
              }
            },

            handleCmdSubmit() {
              var items = this.flatCmdItems;
              if (items && items.length > 0 && items[this.cmdActiveIndex]) {
                this.navigateToCmdUrl(items[this.cmdActiveIndex].url);
                return;
              }
              var q = this.cmdTrimmed;
              if (!q) return;
              var res = this.cmdResults || { domains: [], pins: [] };
              if (/^[0-9]{10,30}$/.test(q)) {
                var exactPin = (res.pins || []).find(function(p) { return String(p.pin_id || '') === q; });
                if (exactPin) {
                  this.navigateToCmdUrl(exactPin.url || ('/pin/' + encodeURIComponent(q)));
                } else {
                  this.navigateToCmdUrl('https://www.pinterest.com/pin/' + encodeURIComponent(q) + '/');
                }
              } else if (q.indexOf('.') !== -1 && q.indexOf(' ') === -1) {
                var qHost = q.toLowerCase().replace(/^https?:[/][/]/i, '').split(/[/?#]/)[0].replace(/:[0-9]+$/, '').replace(/^www[.]/i, '');
                var exactDom = (res.domains || []).find(function(d) { return String(d.domain || '').toLowerCase() === qHost; });
                if (exactDom) {
                  this.navigateToCmdUrl(exactDom.url || ('/domains/' + encodeURIComponent(qHost)));
                } else {
                  this.navigateToCmdUrl('/domains?search=' + encodeURIComponent(qHost || q));
                }
              } else {
                this.navigateToCmdUrl('/keywords?search=' + encodeURIComponent(q));
              }
            }
          };
        };
      }
    })();
${getWorkspaceSwitcherAndBootstrapJs()}
`;
}
