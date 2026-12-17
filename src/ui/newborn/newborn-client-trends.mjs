/**
 * src/ui/newborn/newborn-client-trends.mjs
 *
 * Tab 1 (Trends Explorer) + Idea Page intelligence + pure SVG 52-week sparkline math.
 */

export function getNewbornClientTrendsJs() {
  return `
        async lookupIdeaPage(rawTerm) {
          const term = String(rawTerm || '').trim();
          const seq = ++this._ideaLookupSeq;
          if (!term || term.length < 2 || term.length > 120 || /^https?:\\/\\//i.test(term) || /^\\d{10,30}$/.test(term)) {
            this.ideaPageInfo = null;
            this.isLookingUpIdeaPage = false;
            return;
          }
          this.isLookingUpIdeaPage = true;
          try {
            const params = new URLSearchParams({ q: term, country: this.selectedCountry || 'US' });
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const { data } = await this.apiJson('/api/newborn/idea-intelligence?' + params.toString(), {
              signal: this._nextAbortSignal('ideaPage')
            });
            if (seq === this._ideaLookupSeq) {
              this.ideaPageInfo = data && data.found ? data : null;
              this.ideaPageShowAllRelated = false;
            }
          } catch (_) {
            if (seq === this._ideaLookupSeq) this.ideaPageInfo = null;
          } finally {
            if (seq === this._ideaLookupSeq) {
              this.isLookingUpIdeaPage = false;
            }
          }
        },

        async inspectSeedTrends() {
          const term = String(this.huntInput || '').trim();
          if (!term) return;
          this.trendsQuery = term;
          this.activeView = 'trends';
          await this.loadTrendsExplorer(false);
        },

        async loadTrendsExplorer(forceRefresh = false) {
          const term = String(this.trendsQuery || '').trim();
          if (term.length < 2) {
            this.toast('Enter at least 2 characters to inspect trends.', 'warning');
            return;
          }
          this.isLoadingTrends = true;
          try {
            const params = new URLSearchParams({
              term,
              country: this.selectedCountry || 'US'
            });
            if (forceRefresh) params.set('force', 'true');
            const { data } = await this.apiJson('/api/keywords/trends?' + params.toString(), {
              signal: this._nextAbortSignal('trends')
            });
            this.trendsResult = data && data.success ? data : null;
            if (this.trendsResult) {
              const key = term.toLowerCase();
              const returnedTerm = String(this.trendsResult.term || '').trim().toLowerCase();
              const isExactCurveMatch = !returnedTerm || returnedTerm === key;
              const rawCounts = Array.isArray(this.trendsResult.counts_52_weeks) && this.trendsResult.counts_52_weeks.length >= 2
                ? this.trendsResult.counts_52_weeks
                : (Array.isArray(this.trendsResult.counts) && this.trendsResult.counts.length >= 2 ? this.trendsResult.counts : null);
              const counts = isExactCurveMatch ? rawCounts : null;
              const exactVol = Number(this.trendsResult.exact_volume ?? this.trendsResult.estimated_volume ?? 0);
              const volIdx = isExactCurveMatch && this.trendsResult.current_index != null && Number.isFinite(Number(this.trendsResult.current_index))
                ? Math.max(0, Math.min(100, Math.round(Number(this.trendsResult.current_index))))
                : null;
              const prev = this.trendsRowHydration[key] || {};
              this.trendsRowHydration = {
                ...this.trendsRowHydration,
                [key]: {
                  ...prev,
                  loading: false,
                  done: true,
                  ...(counts ? { counts } : {}),
                  ...(Number.isFinite(exactVol) && exactVol > 0 ? { exact_volume: Math.round(exactVol) } : {}),
                  ...(volIdx !== null ? { vol_index: volIdx } : {})
                }
              };
            } else {
              this.toast('No trend data returned for "' + term + '".', 'info');
            }
          } catch (err) {
            if (err && err.name !== 'AbortError') {
              this.toast('Trends lookup failed: ' + err.message, 'error');
            }
          } finally {
            this.isLoadingTrends = false;
          }
        },

        async refreshTrendsExplorer() {
          const term = String(this.trendsQuery || '').trim();
          if (term.length < 2) return;
          this.isLoadingTrends = true;
          try {
            const { data } = await this.apiJson('/api/keywords/trends/refresh', {
              method: 'POST',
              body: JSON.stringify({
                term,
                country: this.selectedCountry || 'US',
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            this.trendsResult = data && data.success ? data : null;
            this.toast('Refreshed 52-week trends for "' + term + '"', 'success');
          } catch (err) {
            this.toast('Live trends refresh failed: ' + err.message, 'error');
          } finally {
            this.isLoadingTrends = false;
          }
        },

        hasActiveTrendsFeedFilters() {
          return (this.trendsFeedType && this.trendsFeedType !== 'growing') ||
            (this.trendsFeedInterest && this.trendsFeedInterest !== 'all') ||
            this.trendsFeedIncludeTerms.length > 0 ||
            this.trendsFeedExcludeTerms.length > 0;
        },

        toggleTrendsFilterPopover(kind) {
          this.trendsFilterPopover = this.trendsFilterPopover === kind ? '' : kind;
        },

        async addTrendsIncludeTerms() {
          const parsed = this.parseFilterTerms(this.trendsIncludeDraft);
          this.trendsIncludeDraft = '';
          this.trendsFilterPopover = '';
          if (parsed.length === 0) return;
          const next = Array.from(new Set([...this.trendsFeedIncludeTerms, ...parsed]));
          this.trendsFeedIncludeTerms = next;
          this.trendsPage = 1;
        },

        async removeTrendsIncludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.trendsFeedIncludeTerms = this.trendsFeedIncludeTerms.filter((t) => t !== target);
          this.trendsPage = 1;
        },

        async addTrendsExcludeTerms() {
          const parsed = this.parseFilterTerms(this.trendsExcludeDraft);
          this.trendsExcludeDraft = '';
          this.trendsFilterPopover = '';
          if (parsed.length === 0) return;
          const next = Array.from(new Set([...this.trendsFeedExcludeTerms, ...parsed]));
          this.trendsFeedExcludeTerms = next;
          this.trendsPage = 1;
        },

        async removeTrendsExcludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.trendsFeedExcludeTerms = this.trendsFeedExcludeTerms.filter((t) => t !== target);
          this.trendsPage = 1;
        },

        async resetTrendsFeedFilters() {
          this.trendsFeedType = 'growing';
          this.trendsFeedInterest = 'all';
          this.trendsFeedIncludeTerms = [];
          this.trendsFeedExcludeTerms = [];
          this.trendsIncludeDraft = '';
          this.trendsExcludeDraft = '';
          this.trendsFilterPopover = '';
          this.trendsSortBy = 'default';
          this.trendsSortDir = 'desc';
          this.trendsPage = 1;
        },

        getFilteredTrendsFeedItems() {
          const items = Array.isArray(this.trendsFeedItems) ? this.trendsFeedItems : [];
          const inc = (this.trendsFeedIncludeTerms || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
          const exc = (this.trendsFeedExcludeTerms || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
          if (inc.length === 0 && exc.length === 0) return items;
          return items.filter((tr) => {
            const term = this.decodeText(tr?.term || '').trim().toLowerCase();
            if (!term) return false;
            if (inc.length > 0 && !inc.some((tok) => term.includes(tok))) return false;
            if (exc.length > 0 && exc.some((tok) => term.includes(tok))) return false;
            return true;
          });
        },

        getTrendGrowthPct(tr, period) {
          if (!tr || typeof tr !== 'object') return null;
          if (period === 'weekly') return tr.weekly_growth_pct ?? tr.weekly_change ?? null;
          if (period === 'monthly') return tr.monthly_growth_pct ?? tr.monthly_change ?? null;
          if (period === 'yearly') return tr.yearly_growth_pct ?? tr.yearly_change ?? null;
          return null;
        },

        formatTrendDeltaPct(val) {
          const fmt = (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatTrendDeltaPct === 'function')
            ? window.PAEFormatters.formatTrendDeltaPct
            : ((typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatTrendDeltaPct === 'function')
              ? window.PAE.formatTrendDeltaPct
              : null);
          return fmt ? fmt(val) : '—';
        },

        async loadTrendsFeed() {
          if (this.isLoadingTrendsFeed) return;
          const seq = ++this._trendsFeedSeq;
          const includeCsv = (this.trendsFeedIncludeTerms || []).join(',');
          const excludeCsv = (this.trendsFeedExcludeTerms || []).join(',');
          this.isLoadingTrendsFeed = true;
          try {
            const params = new URLSearchParams({
              country: this.selectedCountry || 'US',
              trend_type: this.trendsFeedType || 'growing',
              l1_interest: this.trendsFeedInterest || 'all',
              limit: '100'
            });
            if (includeCsv) params.set('include_terms', includeCsv);
            if (excludeCsv) params.set('exclude_terms', excludeCsv);
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const { data } = await this.apiJson('/api/newborn/launchpad?' + params.toString(), {
              signal: this._nextAbortSignal('trendsFeed')
            });
            if (seq !== this._trendsFeedSeq) return;
            const rawTrends = Array.isArray(data?.trends) ? data.trends : [];
            this.trendsFeedItems = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
              ? window.PAE.freezeRows(rawTrends)
              : rawTrends;
            this.trendsFeedLoaded = true;
            this.trendsFeedCacheInsufficient = Boolean(data?.cache_insufficient === true || this.trendsFeedItems.length === 0);
            this.trendsPage = 1;
            if (typeof this._autoHydrateVisibleTrendsPage === 'function') this._autoHydrateVisibleTrendsPage();
          } catch (err) {
            if (err && err.name !== 'AbortError') {
              this.toast('Trends feed fetch failed: ' + err.message, 'error');
            }
          } finally {
            if (seq === this._trendsFeedSeq) {
              this.isLoadingTrendsFeed = false;
            }
          }
        },

        async refreshTrendsFeed(opts = {}) {
          if (this.isRefreshingTrendsFeed) return;
          this.isRefreshingTrendsFeed = true;
          const includeCsv = (this.trendsFeedIncludeTerms || []).join(',');
          const excludeCsv = (this.trendsFeedExcludeTerms || []).join(',');
          try {
            const { data } = await this.apiJson('/api/newborn/launchpad', {
              method: 'POST',
              body: JSON.stringify({
                country: this.selectedCountry || 'US',
                trend_type: this.trendsFeedType || 'growing',
                l1_interest: this.trendsFeedInterest || 'all',
                include_terms: includeCsv,
                exclude_terms: excludeCsv,
                limit: 100,
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            const rawTrends = Array.isArray(data?.trends) ? data.trends : [];
            this.trendsFeedItems = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
              ? window.PAE.freezeRows(rawTrends)
              : rawTrends;
            this.trendsFeedLoaded = true;
            this.trendsFeedCacheInsufficient = Boolean(data?.cache_insufficient === true);
            this.trendsPage = 1;
            if (typeof this._autoHydrateVisibleTrendsPage === 'function') this._autoHydrateVisibleTrendsPage();
            if (!opts || !opts.silentToast) {
              this.toast('Loaded ' + this.trendsFeedItems.length + ' Pinterest trends', 'success');
            }
          } catch (err) {
            this.toast('Trends feed refresh failed: ' + err.message, 'error');
          } finally {
            this.isRefreshingTrendsFeed = false;
          }
        },

        buildSparklinePoints(counts, width = 140, height = 24, pad = 2) {
          if (!Array.isArray(counts) || counts.length < 2) return '';
          const nums = counts.map((v) => {
            const n = Number(v);
            return Number.isFinite(n) ? n : 0;
          });
          const min = Math.min.apply(null, nums);
          const max = Math.max.apply(null, nums);
          const span = max - min || 1;
          const innerW = Math.max(1, width - pad * 2);
          const innerH = Math.max(1, height - pad * 2);
          const stepX = innerW / (nums.length - 1);
          return nums.map((val, idx) => {
            const x = (pad + idx * stepX).toFixed(1);
            const y = (pad + innerH - ((val - min) / span) * innerH).toFixed(1);
            return x + ',' + y;
          }).join(' ');
        },

        buildSparklineAreaPoints(counts, width = 600, height = 110, pad = 6) {
          const line = this.buildSparklinePoints(counts, width, height, pad);
          if (!line) return '';
          const bottomY = (height - pad).toFixed(1);
          const leftX = pad.toFixed(1);
          const rightX = (width - pad).toFixed(1);
          return leftX + ',' + bottomY + ' ' + line + ' ' + rightX + ',' + bottomY;
        },
  `;
}
