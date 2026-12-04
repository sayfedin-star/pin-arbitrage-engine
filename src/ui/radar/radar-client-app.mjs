/**
 * src/ui/radar/radar-client-app.mjs
 *
 * Calm Slate Monochrome Alpine.js client controller for Workspace Radar (`/radar`).
 * Leaf module (zero imports) — routes text decoding & toasts through `window.PAE`.
 */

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

      function formatCompact(val) {
        if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return '—';
        var n = Number(val);
        if (!isFinite(n)) return '—';
        var abs = Math.abs(n);
        if (abs >= 1000000000) return (n / 1000000000).toFixed(1).replace(/[.]0$/, '') + 'B';
        if (abs >= 1000000) return (n / 1000000).toFixed(1).replace(/[.]0$/, '') + 'M';
        if (abs >= 1000) return (n / 1000).toFixed(1).replace(/[.]0$/, '') + 'K';
        return String(Math.round(n));
      }

      function safeImgUrl(url) {
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.safeImageUrl === 'function') {
          return window.PAE.safeImageUrl(url);
        }
        if (!url || typeof url !== 'string') return '';
        var s = url.replace(/[\\u0000-\\u001F\\u007F]/g, '').trim();
        if (!/^https?:[/][/]/i.test(s)) return '';
        try { var u = new URL(s); return (u.protocol === 'http:' || u.protocol === 'https:') ? s : ''; } catch (_) { return ''; }
      }

      window.radarApp = function() {
        var pageData = (typeof window !== 'undefined' && window.__PAE_PAGE_DATA__) || {};
        var initialTab = String(pageData.initialTab || 'pulse').toLowerCase();
        if (initialTab !== 'pulse' && initialTab !== 'creators' && initialTab !== 'domains') {
          initialTab = 'pulse';
        }
        var rawFolderId = String(pageData.folderId || '').trim();
        var scopedFolderId = /^\\d+$/.test(rawFolderId) ? rawFolderId : '';

        function makeRequestGate() {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.createRequestGate === 'function') {
            return window.PAE.createRequestGate();
          }
          return {
            _seq: 0,
            next: function() {
              var s = ++this._seq;
              var selfGate = this;
              return { seq: s, signal: undefined, isCurrent: function() { return s === selfGate._seq; } };
            }
          };
        }
        var pulseGate = makeRequestGate();
        var creatorsGate = makeRequestGate();

        return {
          isDark: (typeof document !== 'undefined' && document.documentElement)
            ? document.documentElement.classList.contains('dark')
            : false,
          isMobileMenuOpen: false,
          isSidebarCollapsed: (typeof localStorage !== 'undefined' && (localStorage.getItem('pae_sidebar_collapsed') === 'true' || localStorage.getItem('pa_sidebar_collapsed') === 'true')),

          activeTab: initialTab,
          scopedFolderId: scopedFolderId,
          timeframe: '24h',
          searchQuery: '',
          isLoading: false,
          errorMessage: '',

          pulsePins: [],
          pulseSummary: { total_pins: 0, total_gain: 0, hot_pins: 0 },
          creators: [],
          creatorsSummary: { tracked_profiles: 0, total_pins: 0, total_audience: 0, avg_monthly_views: 0 },
          domains: [],
          domainsSummary: { total_domains: 0, total_pins: 0 },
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
                if (typeof self.$nextTick === 'function') {
                  self.$nextTick(function() {
                    if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
                      lucide.createIcons();
                    }
                  });
                }
              });
            }
            this.loadAll();
          },

          toggleTheme() {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleTheme === 'function') {
              this.isDark = window.PAE.toggleTheme();
              return;
            }
            this.isDark = !this.isDark;
            if (typeof document !== 'undefined' && document.documentElement) {
              document.documentElement.classList.toggle('dark', this.isDark);
            }
            try { localStorage.setItem('pa_theme', this.isDark ? 'dark' : 'light'); } catch (_) {}
          },

          toggleSidebar() {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleSidebar === 'function') {
              this.isSidebarCollapsed = window.PAE.toggleSidebar();
              return;
            }
            this.isSidebarCollapsed = !this.isSidebarCollapsed;
            try { localStorage.setItem('pae_sidebar_collapsed', String(this.isSidebarCollapsed)); } catch (_) {}
          },

          showToast(msg, type) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
              window.PAE.toast(String(msg || ''), type || 'info');
            }
          },

          decodeTitle(str) {
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
              return window.PAE.decodeHtmlEntities(str || '');
            }
            return String(str == null ? '' : str);
          },

          fmtNum(n) {
            return formatCompact(n);
          },

          fmtSigned(n) {
            if (n === null || n === undefined || (typeof n === 'string' && n.trim() === '')) return '—';
            var v = Number(n);
            if (!isFinite(v)) return '—';
            var absRounded = Math.round(Math.abs(v));
            if (absRounded === 0) return '0';
            return (v > 0 ? '+' : '-') + formatCompact(absRounded);
          },

          safeImg(url) {
            return safeImgUrl(url);
          },

          isOrganicDomain(dom) {
            var d = String(dom || '').trim().toLowerCase();
            return !d || d === 'uploaded by user' || d === 'uploaded-by-user' || d === 'organic' || /\\s/.test(d);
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
            return firstFiniteNum([dom.avg_velocity, dom.gain_24h, dom.saves_gain_24h], null);
          },

          setTimeframe(tf) {
            if (this.timeframe === tf) return;
            this.timeframe = tf;
            this.loadPulse();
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
              this.$nextTick(function() {
                if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
                  lucide.createIcons();
                }
              });
            }
          },

          async loadPulse() {
            var req = pulseGate.next();
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var url = '/api/pulse/24h?window=' + encodeURIComponent(this.timeframe) + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var res = await reqFn(url, opts);
              if (!req.isCurrent()) return;
              if (!res.ok) {
                this.errorMessage = 'Failed to load Pulse data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              if (!req.isCurrent()) return;
              var rows = Array.isArray(data.breakout_pins)
                ? data.breakout_pins
                : (Array.isArray(data.pins) ? data.pins : (Array.isArray(data.data) ? data.data : []));
              this.pulsePins = rows.slice(0, 60);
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
                  kpis.total_active_pins,
                  data.total_count,
                  data.total,
                  rows.length
                ], 0),
                total_gain: this.timeframe !== '24h'
                  ? firstFiniteNum([kpis.total_window_saves_gain, fallbackGainSum], null)
                  : firstFiniteNum([kpis.total_24h_saves_velocity, kpis.total_saves_velocity, kpis.total_repins_delta, fallbackGainSum], null),
                hot_pins: firstFiniteNum([kpis.pins_gaining_24h_count, kpis.pins_gaining_count, hotCount], 0)
              };
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              if (!req.isCurrent()) return;
              this.errorMessage = String((err && err.message) || 'Failed to load Pulse data.');
            }
          },

          async loadCreators() {
            var req = creatorsGate.next();
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var url = '/api/creators?limit=60&workspace_scope=1' + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var opts = { credentials: 'same-origin' };
              if (req.signal) opts.signal = req.signal;
              var res = await reqFn(url, opts);
              if (!req.isCurrent()) return;
              if (!res.ok) {
                if (!this.errorMessage) this.errorMessage = 'Failed to load Creators data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              if (!req.isCurrent()) return;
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
              if (!this.errorMessage) this.errorMessage = String((err && err.message) || 'Failed to load Creators data.');
            }
          },

          async loadDomains() {
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var domUrl = '/api/domains?limit=60&sort=velocity&workspace_scope=1' + (this.scopedFolderId ? ('&folder_id=' + encodeURIComponent(this.scopedFolderId)) : '');
              var res = await reqFn(domUrl, { credentials: 'same-origin' });
              if (!res.ok) {
                if (!this.errorMessage) this.errorMessage = 'Failed to load Domains data (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              var rows = Array.isArray(data.domains) ? data.domains : (Array.isArray(data.data) ? data.data : []);
              this.domains = rows;
              var totalPins = 0;
              for (var i = 0; i < rows.length; i++) {
                totalPins += firstFiniteNum([rows[i].pin_count, rows[i].total_pins], 0);
              }
              this.domainsSummary = {
                total_domains: firstFiniteNum([data.total_domains, data.total_count, data.total, rows.length], 0),
                total_pins: totalPins
              };
            } catch (err) {
              if (!this.errorMessage) this.errorMessage = String((err && err.message) || 'Failed to load Domains data.');
            }
          },

          async loadWatchlistIndex() {
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var res = await reqFn('/api/watchlist?limit=500', { credentials: 'same-origin' });
              if (!res.ok) {
                if (!this.errorMessage) this.errorMessage = 'Failed to load Watchlist state (HTTP ' + res.status + ').';
                return;
              }
              var data = await res.json();
              var items = Array.isArray(data.items) ? data.items : [];
              var map = {};
              for (var i = 0; i < items.length; i++) {
                var it = items[i];
                map[String(it.entity_type) + ':' + String(it.entity_key).toLowerCase()] = true;
              }
              this.watchlistKeys = map;
            } catch (err) {
              if (!this.errorMessage) this.errorMessage = String((err && err.message) || 'Failed to load Watchlist state.');
            }
          },

          isWatched(entityType, entityKey) {
            return Boolean(this.watchlistKeys[String(entityType) + ':' + String(entityKey || '').toLowerCase()]);
          },

          async toggleWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey) return;
            if (entityType === 'domain' && this.isOrganicDomain(entityKey)) return;
            var key = String(entityType) + ':' + String(entityKey).toLowerCase();
            var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
            if (this.watchlistKeys[key]) {
              try {
                var delRes = await reqFn(
                  '/api/watchlist?entity_type=' + encodeURIComponent(entityType) + '&entity_key=' + encodeURIComponent(String(entityKey)),
                  { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } }
                );
                if (delRes.ok) {
                  var nextMap = Object.assign({}, this.watchlistKeys);
                  delete nextMap[key];
                  this.watchlistKeys = nextMap;
                  this.showToast('Removed from Watchlist', 'info');
                } else {
                  var delErr = await delRes.json().catch(function() { return {}; });
                  this.showToast(delErr.message || delErr.error || 'Could not remove from Watchlist', 'error');
                }
              } catch (_) {
                this.showToast('Network error updating Watchlist', 'error');
              }
              return;
            }
            await this.addToWatchlist(entityType, entityKey, displayName, sweepMode);
          },

          async addToWatchlist(entityType, entityKey, displayName, sweepMode) {
            if (!entityKey) return;
            try {
              var reqFn = (typeof window !== 'undefined' && typeof window.apiFetch === 'function') ? window.apiFetch : fetch;
              var payload = {
                entity_type: entityType,
                entity_key: String(entityKey),
                sweep_mode: sweepMode === 'full_sweep' ? 'full_sweep' : 'metrics_only'
              };
              if (displayName && String(displayName).trim() && String(displayName).trim() !== String(entityKey).trim()) {
                payload.notes = String(displayName).trim();
              }
              var res = await reqFn('/api/watchlist', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload)
              });
              if (res.ok) {
                this.watchlistKeys = Object.assign({}, this.watchlistKeys, {
                  [String(entityType) + ':' + String(entityKey).toLowerCase()]: true
                });
                this.showToast('Added to Workspace Watchlist', 'success');
              } else {
                var err = await res.json().catch(function() { return {}; });
                this.showToast(err.message || err.error || 'Could not add to Watchlist', 'error');
              }
            } catch (_) {
              this.showToast('Network error adding to Watchlist', 'error');
            }
          },

          get filteredPulse() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.pulsePins;
            var self = this;
            return this.pulsePins.filter(function(p) {
              var hay = (self.decodeTitle(p.title || '') + ' ' + String(p.domain || p.clean_domain || '') + ' ' + String(p.keyword_text || p.keyword || '') + ' ' + String(p.pin_id || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredCreators() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.creators;
            return this.creators.filter(function(c) {
              var hay = (String(c.username || '') + ' ' + String(c.display_name || c.full_name || '') + ' ' + String(c.website_url || c.domain || '')).toLowerCase();
              return hay.indexOf(q) !== -1;
            });
          },

          get filteredDomains() {
            var q = String(this.searchQuery || '').trim().toLowerCase();
            if (!q) return this.domains;
            return this.domains.filter(function(d) {
              return String(d.domain || d.clean_domain || '').toLowerCase().indexOf(q) !== -1;
            });
          }
        };
      };
    })();
  `;
}
