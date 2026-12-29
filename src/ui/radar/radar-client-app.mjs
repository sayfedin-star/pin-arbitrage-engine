/**
 * src/ui/radar/radar-client-app.mjs
 *
 * Calm Slate Monochrome Alpine.js client controller for Rising Pins Studio (`/radar`, `/pulse`).
 * Fires strictly 1 initial API call (`/api/pulse/24h` or `/api/pulse/3d`) on load.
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
        var rawFolderId = String(pageData.folderId || '').trim();
        var scopedFolderId = /^\\d+$/.test(rawFolderId) ? rawFolderId : '';

        var base = window.PAE.createStudioBaseMethods({ decodeMethodNames: ['decodeTitle'] });
        var wlMixin = window.PAE.createWatchlistToggleMixin({ toastMethodName: 'showToast' });
        var pulseGate = base.createRequestGate();

        return {
          ...base,
          ...wlMixin,
          ...(window.PAE && typeof window.PAE.readStudioShellState === 'function'
            ? window.PAE.readStudioShellState()
            : { isDark: false, isMobileMenuOpen: false, isSidebarCollapsed: false }),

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
          isPulseTruncated: false,
          pulseTruncationSummary: '',
          errors: { pulse: '' },
          _generalError: '',
          get errorMessage() {
            return this.errors.pulse || this._generalError || '';
          },
          set errorMessage(val) {
            var msg = String(val || '');
            if (!msg) {
              this.errors.pulse = '';
              this._generalError = '';
            } else {
              this._generalError = msg;
            }
          },

          pulsePins: [],
          freshRocketPins: [],
          vaultSurgePins: [],
          pulseSummary: {
            total_pins: 0,
            total_gain: 0,
            hot_pins: 0,
            fresh_rockets: 0,
            vault_surges: 0,
            active_domains: 0,
            domainless_viral: 0
          },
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
            return this.loadAll();
          },

          pinGain(pin) {
            if (!pin) return null;
            if (this.timeframe === '3d') {
              return firstFiniteNum([
                pin.window_saves_gain,
                pin.gains_3d,
                pin.effective_24h_gain,
                pin.daily_save_velocity,
                pin.delta_saves_24h,
                pin.saves_gain_24h
              ], null);
            }
            return firstFiniteNum([
              pin.effective_24h_gain,
              pin.daily_save_velocity,
              pin.delta_saves_24h,
              pin.saves_gain_24h
            ], null);
          },

          pinGainLabel(pin) {
            var g = this.pinGain(pin);
            if (g === null) return (pin && (pin.is_day1 || pin.is_day1_blocked)) ? 'Day 1' : '—';
            return this.fmtSigned(g);
          },

          setPulseFeedView(view) {
            var valid = ['breakouts', 'fresh_rockets', 'vault_surges'];
            var next = valid.indexOf(String(view || '')) !== -1 ? String(view) : 'breakouts';
            if (this.pulseFeedView === next) return;
            this.pulseFeedView = next;
            this.currentPage = 1;
            this.expandedAnnotations = {};
            this.expandedCampaigns = {};
            this._refreshIcons();
          },

          setTimeframe(tf) {
            var clean = String(tf || '').trim().toLowerCase();
            if (clean !== '24h' && clean !== '3d') return Promise.resolve();
            if (this.timeframe === clean) return Promise.resolve();
            this.timeframe = clean;
            this.currentPage = 1;
            return this.loadPulse();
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
            return typeof this.paeClampPage === 'function'
              ? this.paeClampPage(this.currentPage, tp)
              : Math.min(Math.max(1, parseInt(this.currentPage, 10) || 1), tp);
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

          async loadAll(forceRefresh) {
            if (forceRefresh === true && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
              window.PAE.invalidateBootstrap();
            }
            this.isLoading = true;
            this.errorMessage = '';
            try {
              await this.loadPulse(forceRefresh === true);
            } catch (err) {
              this.errorMessage = String((err && err.message) || 'Failed to load rising pins radar');
            } finally {
              this.isLoading = false;
              this._refreshIcons();
            }
          },

          async loadPulse(forceRefresh) {
            var req = pulseGate.next();
            this.isLoading = true;
            this.isPulseDegraded = false;
            this.isPulseTruncated = false;
            this.pulseTruncationSummary = '';
            this.errors.pulse = '';
            try {
              var win = this.timeframe === '3d' ? '3d' : '24h';
              var params = [];
              if (this.scopedFolderId) params.push('folder_id=' + encodeURIComponent(this.scopedFolderId));
              if (forceRefresh === true) params.push('refresh=true');
              var url = '/api/pulse/' + encodeURIComponent(win) + (params.length ? ('?' + params.join('&')) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var customFetch = (typeof window !== 'undefined' && typeof window.apiFetch === 'function' && window.apiFetch !== (window.PAE && window.PAE.apiFetch)) ? window.apiFetch : null;
              var out;
              if (customFetch) {
                var rawRes = await customFetch(url, opts);
                if (!req.isCurrent()) return;
                var rawData = rawRes && typeof rawRes.json === 'function' ? await rawRes.json().catch(function() { return {}; }) : {};
                out = { ok: Boolean(rawRes && rawRes.ok && rawData.success !== false), status: rawRes ? rawRes.status : 0, data: rawData, error: (rawData && (rawData.message || rawData.error)) || '', aborted: false };
              } else {
                out = await this.paeApiJson(url, opts);
              }
              if (out.aborted || !req.isCurrent()) return;
              if (!out.ok) {
                this.errors.pulse = String(out.error || ('Failed to load Pulse data' + (out.status ? (' (HTTP ' + out.status + ')') : '') + '.'));
                return;
              }
              var data = out.data || {};
              this.errors.pulse = '';
              this.isPulseDegraded = data.degraded === true;
              var rows = Array.isArray(data.breakout_pins)
                ? data.breakout_pins
                : (Array.isArray(data.pins) ? data.pins : (Array.isArray(data.data) ? data.data : []));
              var freeze = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
                ? window.PAE.freezeRows
                : function(arr) { return Array.isArray(arr) ? arr.slice() : []; };
              this.pulsePins = freeze(rows);
              this.freshRocketPins = freeze(Array.isArray(data.fresh_rocket_pins) ? data.fresh_rocket_pins : []);
              this.vaultSurgePins = freeze(Array.isArray(data.vault_surge_pins) ? data.vault_surge_pins : []);
              this._hydrateWatchlistFromPulse(data);
              this.currentPage = this.clampedPageFor(this.filteredActivePulsePins.length);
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
                  if (g > 0) hotCount++;
                }
              }
              var fallbackGainSum = gainCovered > 0 ? gainSum : null;
              var kpis = data.kpis || {};
              var trunc = (data && data.truncation && typeof data.truncation === 'object') ? data.truncation : null;
              if (trunc && trunc.is_truncated === true) {
                var truncParts = [];
                var bTot = toFiniteNum(trunc.breakout_pins_total, 0);
                var bRet = toFiniteNum(trunc.breakout_pins_returned, bTot);
                var fTot = toFiniteNum(trunc.fresh_rocket_pins_total, 0);
                var fRet = toFiniteNum(trunc.fresh_rocket_pins_returned, fTot);
                var vTot = toFiniteNum(trunc.vault_surge_pins_total, 0);
                var vRet = toFiniteNum(trunc.vault_surge_pins_returned, vTot);
                if (bRet < bTot) truncParts.push('Breakouts ' + this.fmtNum(bRet) + '/' + this.fmtNum(bTot));
                if (fRet < fTot) truncParts.push('Fresh Rockets ' + this.fmtNum(fRet) + '/' + this.fmtNum(fTot));
                if (vRet < vTot) truncParts.push('Vault Surges ' + this.fmtNum(vRet) + '/' + this.fmtNum(vTot));
                var activeSlots = toFiniteNum(kpis.total_active_serp_slots, 0);
                if (activeSlots > 2500) {
                  truncParts.push('active SERP slots capped at 2,500 of ' + this.fmtNum(activeSlots));
                }
                if (truncParts.length > 0) {
                  this.pulseTruncationSummary = 'Showing trimmed pulse feed (' + truncParts.join(' · ') + ') to stay within the response size limit.';
                } else if (trunc.stripped_verbose_fields === true) {
                  this.pulseTruncationSummary = 'Compact pin details shown to stay within the response size limit.';
                } else {
                  this.pulseTruncationSummary = 'Pulse feed response was capped to stay within the response size limit.';
                }
                this.isPulseTruncated = true;
              } else {
                this.isPulseTruncated = false;
                this.pulseTruncationSummary = '';
              }
              this.pulseSummary = {
                total_pins: firstFiniteNum([
                  kpis.total_active_serp_pins,
                  kpis.active_pins_24h,
                  data.total_count,
                  data.total,
                  rows.length
                ], 0),
                total_gain: win === '3d'
                  ? firstFiniteNum([kpis.total_window_saves_gain, fallbackGainSum], null)
                  : firstFiniteNum([kpis.total_24h_saves_velocity, fallbackGainSum], null),
                hot_pins: firstFiniteNum([kpis.pins_gaining_24h_count, hotCount], 0),
                fresh_rockets: firstFiniteNum([kpis.fresh_rocket_pins_30d_count, kpis.fresh_rocket_pins_14d_count, this.freshRocketPins.length], 0),
                vault_surges: firstFiniteNum([kpis.vault_surge_pins_count, this.vaultSurgePins.length], 0),
                active_domains: firstFiniteNum([kpis.active_domains_24h], 0),
                domainless_viral: firstFiniteNum([kpis.domainless_viral_pins_count], 0)
              };
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              if (!req.isCurrent()) return;
              this.errors.pulse = String((err && err.message) || 'Failed to load Pulse data.');
            } finally {
              if (req.isCurrent()) {
                this.isLoading = false;
                this._refreshIcons();
              }
            }
          },
${getRadarWatchlistAndFilterMembers()}
        };
      };
    })();
  `;
}
