/**
 * Keywords Client App — SERP & Newborn Matrix Navigation, Trends & Displaced Hydration (< 300 LOC)
 * Filter/scope computations are factored into `./keywords-client-serp-filters.mjs`.
 */
import { getKeywordsClientSerpFilterMembers } from './keywords-client-serp-filters.mjs';

export function getKeywordsClientSerpMembers() {
  return `        _resetSerpStudioSelections() {
          this.currentKeywordFolders = []; this.displacedPins = []; this.totalDisplacedCountServer = 0; this.displacedOffset = 0;
          this.selectedPinIds = []; this.activeVisualTagFilter = ''; this.activeVisualTagPair = null;
          this.activeDomainFilter = ''; this.activeCreatorFilter = ''; this.trendsData = null; this.relatedInterestsData = null;
          this._resetPromotedState(); this._resetNewbornState();
          if (typeof this._resetKwTaxState === 'function') this._resetKwTaxState();
          this.closeHoverPreview(); this.closeAnnotationPopover();
        },
        switchToDashboard() {
          this._abortKeywordScopedGates(true); this.isDetailsLoading = false; this.viewModeLevel = 'dashboard';
          this.selectedKeyword = null; this.selectedKeywordDetails = null; this._resetSerpStudioSelections();
          try {
            window.history.pushState({}, '', this.activeFolderId ? ('/campaigns/' + encodeURIComponent(this.activeFolderId) + '/keywords') : '/keywords');
          } catch (_) {}
        },
        switchToSerpStudio(kw) { if (!kw) return; this.viewModeLevel = 'serp_studio'; this.selectKeyword(kw, true); },
        navigateToKeyword(kw) {
          if (!kw) return;
          this.isKeywordSwitcherOpen = false;
          this.keywordSwitcherQuery = '';
          this.viewModeLevel = 'serp_studio';
          this.selectKeyword(kw, true);
        },
        onKeywordLinkClick(ev, kw, closeOmnibar = false) {
          if (!kw) return;
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          if (closeOmnibar) { this.isOmnibarDropdownOpen = false; this.omnibarQuery = ''; }
          this.navigateToKeyword(kw);
        },
        setSerpScope(rawScope) {
          const norm = String(rawScope || 'all').trim().toLowerCase();
          const mapped = norm === 'guest_gems' ? 'guest_only' : norm;
          this.serpScope = ['all', 'active', 'guest_only', 'newborn', 'displaced'].includes(mapped) ? mapped : 'all';
          this.pinPage = 1;
          if (this.serpScope === 'displaced' && this.selectedKeyword?.id && this.displacedVaultPins.length === 0) this.fetchDisplacedPins();
          if (this.serpScope === 'newborn' && this.selectedKeyword?.id && this.newbornLoadedForKeywordId !== this.selectedKeyword.id) this.fetchKeywordNewborn({ resetOffset: true });
        },

        async loadKeywordBySlugOrText(slugOrText, updateHistory = true, allowCreate = false) {
          const clean = String(slugOrText || '').trim();
          if (!clean) return;
          const normalized = clean.toLowerCase().replace(/-/g, ' ');

          let found = (this.keywords || []).find(k => {
            const kwText = String(k.keyword || '').toLowerCase();
            const kwSlug = kwText.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            return kwText === normalized || kwSlug === clean.toLowerCase();
          });

          if (found) {
            await this.selectKeyword(found, updateHistory);
            return;
          }

          // S6-3: When allowCreate is true (e.g. clicking a related trend chip while viewing a tracked keyword),
          // preserve prior activeKeywordQuery & active keyword-scoped gates until we know the slug exists!
          let preloadedData = null;
          let existingReq = null;
          if (allowCreate) {
            const probeReq = typeof this._getReqGate === 'function' ? this._getReqGate('slugLookup').next() : { isCurrent: () => true, signal: null };
            try {
              const fetchOpts = probeReq.signal ? { signal: probeReq.signal } : undefined;
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?slug=' + encodeURIComponent(clean)), fetchOpts);
              if (!probeReq.isCurrent()) return;
              if (res.ok) {
                const data = await res.json();
                if (!probeReq.isCurrent()) return;
                found = data?.keyword || (data?.id ? data : null);
                if (found) preloadedData = data;
              }
            } catch (err) {
              if ((err && err.name === 'AbortError') || !probeReq.isCurrent()) return;
            }
            if (found) {
              await this.selectKeyword(found, updateHistory, preloadedData ? { preloadedData } : {});
            } else {
              this.openIntakeModal(normalized);
            }
            return;
          }

          this.activeKeywordQuery = normalized;
          this.viewModeLevel = 'serp_studio';
          this.isDetailsLoading = true;
          existingReq = this._getReqGate('selectKeyword').next();
          this._abortKeywordScopedGates(false);
          try {
            const fetchOpts = existingReq.signal ? { signal: existingReq.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?slug=' + encodeURIComponent(clean)), fetchOpts);
            if (!existingReq.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!existingReq.isCurrent()) return;
              found = data?.keyword || (data?.id ? data : null);
              if (found) preloadedData = data;
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !existingReq.isCurrent()) return;
          }

          if (found) {
            await this.selectKeyword(found, updateHistory, preloadedData ? { preloadedData, existingReq } : {});
          } else {
            if (existingReq && !existingReq.isCurrent()) return;
            this.selectedKeyword = { id: null, keyword: normalized };
            this.selectedKeywordDetails = { current_pins: [], displaced_pins: [], guides: [], stats: {} };
            this._recomputePinScopes();
            this.isDetailsLoading = false;
            this.fetchTrends(normalized, false);
          }
        },

        async selectKeyword(kw, updateHistory = true, opts = {}) {
          if (!kw) return;
          const req = opts?.existingReq || this._getReqGate('selectKeyword').next();
          if (!req.isCurrent()) return;
          if (!opts?.existingReq) this._abortKeywordScopedGates(false);
          this.selectedKeyword = kw;
          this.activeKeywordQuery = kw.keyword || '';
          this.viewModeLevel = 'serp_studio';
          this.activeTab = 'serp';
          this.serpScope = 'all';
          this.pinPage = 1;
          this._resetSerpStudioSelections();
          this.isDetailsLoading = true;

          if (updateHistory) {
            try {
              const url = typeof this.getCanonicalKeywordHref === 'function'
                ? this.getCanonicalKeywordHref(kw)
                : ('/keywords/' + encodeURIComponent(String(kw.keyword || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')));
              window.history.pushState({ keywordId: kw.id }, '', url);
            } catch (_) {}
          }

          try {
            let needsEagerNewborn = false;
            const hasPreloaded = Boolean(opts && opts.preloadedData && typeof opts.preloadedData === 'object');
            if (kw.id || hasPreloaded) {
              let data = hasPreloaded ? opts.preloadedData : null;
              if (!data) {
                const fetchOpts = req.signal ? { signal: req.signal } : undefined;
                const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?keyword_id=' + encodeURIComponent(kw.id)), fetchOpts);
                if (!req.isCurrent()) return;
                if (!res.ok) throw new Error('HTTP ' + res.status);
                data = await res.json();
                if (!req.isCurrent()) return;
              }
              const taxUpdatedAt = data?.taxonomy_updated_at || data?.keyword?.taxonomy_checked_at || null;
              this.selectedKeywordDetails = data ? { ...data, taxonomy_updated_at: taxUpdatedAt } : {};
              delete this.selectedKeywordDetails.taxonomy_explorer;
              delete this.selectedKeywordDetails.visual_intelligence;
              if (taxUpdatedAt && this.taxStudioTelemetry && !this.taxStudioTelemetry.last_updated_at) {
                this.taxStudioTelemetry = { ...this.taxStudioTelemetry, last_updated_at: taxUpdatedAt };
              }
              if (data?.keyword) this.selectedKeyword = { ...kw, ...data.keyword };
              const resolvedKwId = this.selectedKeyword?.id || kw.id;
              const freezeRows = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows : (arr) => arr;
              const dropped = Array.isArray(data?.dropped_out_pins)
                ? data.dropped_out_pins
                : (Array.isArray(data?.displaced_pins) ? data.displaced_pins : []);
              if (dropped.length > 0) {
                this.displacedPins = freezeRows(dropped.map(p => ({ ...p, is_displaced: true })));
                this.displacedOffset = this.displacedPins.length;
              }
              this.totalDisplacedCountServer = Number(data?.total_displaced_count ?? data?.displaced_count ?? this.displacedPins.length);
              if (Array.isArray(data?.promoted_pins)) {
                this.promotedPins = freezeRows(data.promoted_pins);
                this.promotedTotal = Number(data?.promoted_count ?? data.promoted_pins.length);
                this.promotedActiveCount = Number(data?.dual_serp_stats?.promoted_active_count ?? data.promoted_pins.filter(r => r.is_active_latest).length);
              } else if (data?.promoted_count != null || data?.dual_serp_stats?.promoted_total_count != null) {
                this.promotedTotal = Number(data?.promoted_count ?? data?.dual_serp_stats?.promoted_total_count ?? 0);
                this.promotedActiveCount = Number(data?.dual_serp_stats?.promoted_active_count ?? 0);
              }

              // Eager Newborn hydration from SERP payload (eliminates initial-load Newborn 0 lag)
              if (Array.isArray(data?.newborn_pins)) {
                this.newbornPins = data.newborn_pins;
                this.newbornTotal = Number(data?.newborn_count ?? data.newborn_pins.length);
                const sc = data?.newborn_stage_counts || {};
                this.newbornStageCounts = {
                  discovered: Number(sc.discovered ?? data.newborn_pins.filter(p => (p.stage || 'discovered') === 'discovered').length),
                  watchlist: Number(sc.watchlist ?? data.newborn_pins.filter(p => p.stage === 'watchlist').length),
                  promoted: Number(sc.promoted ?? data.newborn_pins.filter(p => p.stage === 'promoted').length),
                  discarded: Number(sc.discarded ?? 0)
                };
                this.newbornWindowCounts = { ...this.newbornWindowCounts, all: this.newbornTotal };
                this.newbornLoadedForKeywordId = resolvedKwId;
              } else {
                if (data?.newborn_count != null) this.newbornTotal = Number(data.newborn_count);
                needsEagerNewborn = true;
              }
            }
            if (!req.isCurrent()) return;
            this._recomputePinScopes();
            this.fetchTrends(this.selectedKeyword?.keyword || kw.keyword, false);
            this.fetchCurrentKeywordFolders();
            const targetKwId = this.selectedKeyword?.id || kw.id;
            if (targetKwId && typeof this.fetchKeywordTaxonomy === 'function') {
              this.fetchKeywordTaxonomy('all', { silent: true }).catch(() => {});
            }
            if (needsEagerNewborn && targetKwId) {
              this.fetchKeywordNewborn({ resetOffset: true });
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            console.error('selectKeyword error:', err);
            this.showToast('Failed to load SERP report: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) this.isDetailsLoading = false;
          }
        },

        async fetchTrends(term, force = false) {
          const clean = String(term || '').trim();
          if (!clean) return;
          const req = this._getReqGate('trends').next();
          this.isTrendsLoading = true;
          try {
            const country = this.appSettings?.default_country || 'US';
            const url = force
              ? this.getApiUrl('/api/keywords/trends/refresh')
              : this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(clean) + '&country=' + encodeURIComponent(country));
            const payload = { term: clean, country, keyword_id: this.selectedKeyword?.id || undefined, folder_id: this.activeFolderId || undefined };
            const opts = force ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {};
            if (req.signal) opts.signal = req.signal;
            const res = await (window.apiFetch || fetch)(url, Object.keys(opts).length ? opts : undefined);
            if (!req.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent()) return;
              this.trendsData = data?.data || data?.trends || data || null;
              if (typeof this._kwTaxPushSharedMatrix === 'function') this._kwTaxPushSharedMatrix();
              else if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
            } else if (res.status === 429) {
              const errData = await res.json().catch(() => ({}));
              if (!req.isCurrent()) return;
              const waitSec = errData?.retry_after || errData?.remaining_seconds;
              this.showToast(waitSec ? ('Pinterest rate limit active. Retry in ' + waitSec + 's.') : (errData?.message || 'Rate limit active. Please retry shortly.'), 'warning');
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            console.error('fetchTrends error:', err);
          } finally {
            if (req.isCurrent()) this.isTrendsLoading = false;
          }
        },

        async fetchDisplacedPins(keywordId, append = false) {
          const id = keywordId || this.selectedKeyword?.id;
          if (!id) return;
          const req = this._getReqGate('displaced').next();
          if (append) this.isLoadingMoreDisplaced = true;
          else this.isDisplacedLoading = true;
          try {
            const offset = append ? this.displacedOffset : 0;
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/displaced?keyword_id=' + encodeURIComponent(id) + '&limit=500&offset=' + offset), opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(id)) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(id)) return;
            const batch = Array.isArray(data?.pins) ? data.pins : (Array.isArray(data?.displaced_pins) ? data.displaced_pins : []);
            const marked = batch.map(p => ({ ...p, is_displaced: true }));
            const freezeRows = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows : (arr) => arr;
            if (append) {
              const seen = new Set(this.displacedPins.map(p => String(p.pin_id)));
              this.displacedPins = freezeRows([...this.displacedPins, ...marked.filter(p => !seen.has(String(p.pin_id)))]);
            } else {
              this.displacedPins = freezeRows(marked);
            }
            this.displacedOffset = this.displacedPins.length;
            this.totalDisplacedCountServer = Number(data?.total ?? data?.total_count ?? Math.max(this.totalDisplacedCountServer, this.displacedPins.length));
            this._recomputePinScopes();
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.showToast('Failed to load displaced pins: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) { this.isDisplacedLoading = false; this.isLoadingMoreDisplaced = false; }
          }
        },

        async loadMoreDisplacedPins() {
          if (this.isLoadingMoreDisplaced || this.isDisplacedLoading) return;
          if (this.displacedVaultPins.length >= this.totalDisplacedCount) return;
          if (this.displacedOffset === 0 && this.displacedVaultPins.length > 0) this.displacedOffset = this.displacedVaultPins.length;
          await this.fetchDisplacedPins(this.selectedKeyword?.id, true);
        },

${getKeywordsClientSerpFilterMembers()}`;
}
