/**
 * src/ui/radar/radar-client-app.mjs
 *
 * Calm Slate Monochrome Alpine.js client controller for Workspace Radar (`/radar`, `/pulse`).
 * Composes watchlist & filter helpers from `./radar-client-helpers.mjs`.
 */

import { getRadarWatchlistAndFilterMembers } from './radar-client-helpers.mjs';

export function getRadarClientAppScript() {
  return `
    (function() {
      function toFiniteNum(val, fallback) {
        if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return fallback;
        var n = Number(val);
        return isFinite(n) ? n : fallback;
      }

      function firstFiniteNum(values, fallback) {
        for (var i = 0; i < values.length; i++) {
          var v = toFiniteNum(values[i], NaN);
          if (isFinite(v)) return v;
        }
        return fallback;
      }

      window.radarApp = function() {
        var pageData = (typeof window !== 'undefined' && window.__PAE_PAGE_DATA__) || {};
        var initialTab = String(pageData.initialTab || 'pulse').toLowerCase();
        if (initialTab !== 'pulse' && initialTab !== 'creators' && initialTab !== 'domains') {
          initialTab = 'pulse';
        }
        var rawFolderId = String(pageData.folderId || '').trim();
        var scopedFolderId = /^\\d+$/.test(rawFolderId) ? rawFolderId : '';

        var base = window.PAE.createStudioBaseMethods({ decodeMethodNames: ['decodeTitle'] });
        var pulseGate = base.createRequestGate();
        var creatorsGate = base.createRequestGate();
        var domainsGate = base.createRequestGate();

        return {
          ...base,
          isDark: (typeof document !== 'undefined' && document.documentElement)
            ? document.documentElement.classList.contains('dark')
            : false,
          isMobileMenuOpen: false,
          isSidebarCollapsed: (typeof localStorage !== 'undefined' && localStorage.getItem('pae_sidebar_collapsed') === 'true'),

          activeTab: initialTab,
          pulseFeedView: 'breakouts',
          scopedFolderId: scopedFolderId,
          timeframe: '24h',
          searchQuery: '',
          currentPage: 1,
          pageSize: 10,
          expandedAnnotations: {},
          expandedCampaigns: {},
          isLoading: false,
          isPulseDegraded: false,
          errors: { pulse: '', creators: '', domains: '' },
          _generalError: '',
          get errorMessage() {
            return this.errors.pulse || this.errors.creators || this.errors.domains || this._generalError || '';
          },
          set errorMessage(val) {
            var msg = String(val || '');
            if (!msg) {
              this.errors.pulse = '';
              this.errors.creators = '';
              this.errors.domains = '';
              this._generalError = '';
            } else {
              this._generalError = msg;
            }
          },

          pulsePins: [],
          freshRocketPins: [],
          vaultSurgePins: [],
          creatorBreakouts: [],
          pulseSummary: { total_pins: 0, total_gain: 0, hot_pins: 0 },
          creators: [],
          creatorsSummary: { tracked_profiles: 0, total_pins: 0, total_audience: 0, avg_monthly_views: 0 },
          domains: [],
          domainsSummary: { total_domains: 0, total_pins: 0, total_pins_is_partial: false, sampled_domains_count: 0 },
          watchlistKeys: {},
          _hasInitialized: false,

          init() {
            if (this._hasInitialized) return;
            this._hasInitialized = true;
            var self = this;
            if (typeof window !== 'undefined') {
              window.addEventListener('pae:theme-changed', function(ev) {
                self.isDark = Boolean(ev && ev.detail && ev.detail.isDark);
              });
            }
            if (typeof this.$watch === 'function') {
              this.$watch('activeTab', function() {
                self.currentPage = 1;
                self._refreshIcons();
              });
              this.$watch('pulseFeedView', function() {
                self.currentPage = 1;
                self._refreshIcons();
              });
              this.$watch('searchQuery', function() {
                self.currentPage = 1;
              });
              this.$watch('pageSize', function() {
                self.currentPage = 1;
                self._refreshIcons();
              });
            }
            this.loadAll();
          },

          fmtSigned(n) {
            return this.formatSignedDelta(n, { compact: true });
          },

          isOrganicDomain(dom) {
            var d = String(dom || '').trim().toLowerCase();
            return !d || d === 'uploaded by user' || d === 'uploaded-by-user' || d === 'uploaded by pinner' || d === 'organic' || /\\s/.test(d);
          },

          pinGain(pin) {
            if (!pin) return null;
            var base24 = firstFiniteNum([
              pin.effective_24h_gain,
              pin.delta_saves_24h,
              pin.delta_repins_24h,
              pin.daily_save_velocity,
              pin.gain_24h,
              pin.repin_gain_24h,
              pin.saves_gain_24h
            ], null);
            if (this.timeframe !== '24h') {
              var winGain = toFiniteNum(pin.window_saves_gain, NaN);
              if (isFinite(winGain)) return winGain;
            }
            if (this.timeframe === '5d') return firstFiniteNum([pin.gain_5d, pin.repin_gain_5d, pin.saves_gain_5d], base24);
            if (this.timeframe === '7d') return firstFiniteNum([pin.gain_7d, pin.repin_gain_7d, pin.saves_gain_7d, pin.saves_delta_7d], base24);
            if (this.timeframe === '10d') return firstFiniteNum([pin.gain_10d, pin.repin_gain_10d, pin.gain_7d], base24);
            if (this.timeframe === '15d') return firstFiniteNum([pin.gain_15d, pin.repin_gain_15d, pin.gain_7d], base24);
            if (this.timeframe === '30d') return firstFiniteNum([pin.gain_30d, pin.repin_gain_30d, pin.gain_15d, pin.gain_7d], base24);
            return base24;
          },

          domainGain(dom) {
            if (!dom) return null;
            return firstFiniteNum([dom.daily_saves_velocity, dom.avg_velocity, dom.gain_24h, dom.saves_gain_24h], null);
          },

          setActiveTab(tab) {
            var valid = ['pulse', 'creators', 'domains'];
            var next = valid.indexOf(String(tab || '')) !== -1 ? String(tab) : 'pulse';
            if (this.activeTab === next) return;
            this.activeTab = next;
            this.currentPage = 1;
            this._refreshIcons();
          },

          setPulseFeedView(view) {
            var valid = ['breakouts', 'fresh_rockets', 'vault_surges', 'creator_breakouts'];
            var next = valid.indexOf(String(view || '')) !== -1 ? String(view) : 'breakouts';
            if (this.pulseFeedView === next) return;
            this.pulseFeedView = next;
            this.currentPage = 1;
            this.expandedAnnotations = {};
            this.expandedCampaigns = {};
            this._refreshIcons();
          },

          setTimeframe(tf) {
            if (this.timeframe === tf) return;
            this.timeframe = tf;
            this.currentPage = 1;
            this.loadPulse();
          },

          setPageSize(size) {
            var n = Number(size);
            this.pageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
            this.currentPage = 1;
            this._refreshIcons();
          },

          totalPagesFor(totalCount) {
            var total = Math.max(0, Number(totalCount) || 0);
            var size = Math.max(1, Number(this.pageSize) || 10);
            return Math.max(1, Math.ceil(total / size));
          },

          clampedPageFor(totalCount) {
            var tp = this.totalPagesFor(totalCount);
            var p = parseInt(this.currentPage, 10) || 1;
            return Math.min(Math.max(1, p), tp);
          },

          paginationRangeText(totalCount) {
            var total = Math.max(0, Number(totalCount) || 0);
            if (total === 0) return 'Showing 0 of 0';
            var size = Math.max(1, Number(this.pageSize) || 10);
            var page = this.clampedPageFor(total);
            var start = (page - 1) * size + 1;
            var end = Math.min(page * size, total);
            return 'Showing ' + start + '–' + end + ' of ' + this.formatNumber(total);
          },

          prevPage() {
            var p = parseInt(this.currentPage, 10) || 1;
            if (p > 1) {
              this.currentPage = p - 1;
              this._refreshIcons();
            }
          },

          nextPage(totalCount) {
            var tp = this.totalPagesFor(totalCount);
            var p = parseInt(this.currentPage, 10) || 1;
            if (p < tp) {
              this.currentPage = p + 1;
              this._refreshIcons();
            }
          },

          async loadAll() {
            this.isLoading = true;
            this.errorMessage = '';
            try {
              await Promise.all([
                this.loadPulse(),
                this.loadCreators(),
                this.loadDomains(),
                this.loadWatchlistIndex()
              ]);
            } catch (err) {
              this.errorMessage = String((err && err.message) || 'Failed to load workspace radar data');
            } finally {
              this.isLoading = false;
              this._refreshIcons();
            }
          },

          async loadPulse() {
            var req = pulseGate.next();
            this.isPulseDegraded = false;
            this.errors.pulse = '';
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var url = '/api/pulse/24h?window=' + encodeURIComponent(this.timeframe) + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var res = await reqFn(url, opts);
              if (!req.isCurrent()) return;
              if (!res.ok) {
                this.errors.pulse = 'Failed to load Pulse data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              if (!req.isCurrent()) return;
              if (!data || data.success === false) {
                this.errors.pulse = String((data && (data.message || data.error)) || 'Failed to load Pulse data.');
                return;
              }
              this.errors.pulse = '';
              this.isPulseDegraded = data.degraded === true;
              var rows = Array.isArray(data.breakout_pins)
                ? data.breakout_pins
                : (Array.isArray(data.pins) ? data.pins : (Array.isArray(data.data) ? data.data : []));
              this.pulsePins = rows.slice();
              this.freshRocketPins = Array.isArray(data.fresh_rocket_pins) ? data.fresh_rocket_pins.slice() : [];
              this.vaultSurgePins = Array.isArray(data.vault_surge_pins) ? data.vault_surge_pins.slice() : [];
              this.creatorBreakouts = Array.isArray(data.creator_breakouts) ? data.creator_breakouts.slice() : [];
              this.expandedAnnotations = {};
              this.expandedCampaigns = {};
              var gainSum = 0;
              var gainCovered = 0;
              var hotCount = 0;
              for (var i = 0; i < this.pulsePins.length; i++) {
                var g = this.pinGain(this.pulsePins[i]);
                if (g !== null) {
                  gainSum += g;
                  gainCovered++;
                  if (g >= 10) hotCount++;
                }
              }
              var fallbackGainSum = gainCovered > 0 ? gainSum : null;
              var kpis = data.kpis || {};
              this.pulseSummary = {
                total_pins: firstFiniteNum([
                  kpis.total_active_serp_pins,
                  kpis.active_pins_24h,
                  data.total_count,
                  data.total,
                  rows.length
                ], 0),
                total_gain: this.timeframe !== '24h'
                  ? firstFiniteNum([kpis.total_window_saves_gain, fallbackGainSum], null)
                  : firstFiniteNum([kpis.total_24h_saves_velocity, fallbackGainSum], null),
                hot_pins: firstFiniteNum([kpis.pins_gaining_24h_count, hotCount], 0)
              };
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              if (!req.isCurrent()) return;
              this.errors.pulse = String((err && err.message) || 'Failed to load Pulse data.');
            }
          },

          async loadCreators() {
            var req = creatorsGate.next();
            this.errors.creators = '';
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var url = '/api/creators?limit=200&workspace_scope=1' + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var res = await reqFn(url, opts);
              if (!req.isCurrent()) return;
              if (!res.ok) {
                this.errors.creators = 'Failed to load Creators data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              if (!req.isCurrent()) return;
              if (!data || data.success === false) {
                this.errors.creators = String((data && (data.message || data.error)) || 'Failed to load Creators data.');
                return;
              }
              this.errors.creators = '';
              var rows = Array.isArray(data.creators) ? data.creators : (Array.isArray(data.competitors) ? data.competitors : (Array.isArray(data.data) ? data.data : []));
              this.creators = rows;
              var ov = data.overview || {};
              var trackedProfiles = firstFiniteNum([ov.total_scoped_creators, ov.tracked_profiles, rows.length], 0);
              var avgDivisor = Math.max(1, firstFiniteNum([ov.tracked_profiles, rows.length], 1));
              var explicitAvg = toFiniteNum(ov.avg_monthly_views, NaN);
              var avgMonthlyViews = isFinite(explicitAvg)
                ? explicitAvg
                : Math.round(firstFiniteNum([ov.total_impressions], 0) / avgDivisor);
              this.creatorsSummary = {
                tracked_profiles: trackedProfiles,
                total_pins: firstFiniteNum([ov.pins_tracked, ov.total_pins], 0),
                total_audience: firstFiniteNum([ov.total_audience, ov.combined_reach], 0),
                avg_monthly_views: avgMonthlyViews
              };
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              if (!req.isCurrent()) return;
              this.errors.creators = String((err && err.message) || 'Failed to load Creators data.');
            }
          },

          async loadDomains() {
            var req = domainsGate.next();
            this.errors.domains = '';
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var domUrl = '/api/domains?limit=200&sort=velocity&workspace_scope=1' + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var res = await reqFn(domUrl, opts);
              if (!req.isCurrent()) return;
              if (!res.ok) {
                this.errors.domains = 'Failed to load Domains data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              if (!req.isCurrent()) return;
              if (!data || data.success === false) {
                this.errors.domains = String((data && (data.message || data.error)) || 'Failed to load Domains data.');
                return;
              }
              this.errors.domains = '';
              var rows = Array.isArray(data.domains) ? data.domains : (Array.isArray(data.data) ? data.data : []);
              this.domains = rows;
              var ov = data.overview || {};
              var totalDomains = firstFiniteNum([ov.total_domains, data.total_domains, data.total_count, data.total, rows.length], 0);
              var serverTotalPins = firstFiniteNum([ov.total_pins, ov.mapped_pins, data.total_pins], null);
              var rowPinsSum = 0;
              for (var i = 0; i < rows.length; i++) {
                rowPinsSum += firstFiniteNum([rows[i].pin_count, rows[i].total_pins], 0);
              }
              var isExactTotal = serverTotalPins !== null || rows.length >= totalDomains;
              this.domainsSummary = {
                total_domains: totalDomains,
                total_pins: serverTotalPins !== null ? serverTotalPins : rowPinsSum,
                total_pins_is_partial: !isExactTotal,
                sampled_domains_count: rows.length
              };
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              if (!req.isCurrent()) return;
              this.errors.domains = String((err && err.message) || 'Failed to load Domains data.');
            }
          },
${getRadarWatchlistAndFilterMembers()}
        };
      };
    })();
  `;
}
