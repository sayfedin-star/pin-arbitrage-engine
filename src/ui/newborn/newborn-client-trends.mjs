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
            }
          } catch (_) {
            if (seq === this._ideaLookupSeq) this.ideaPageInfo = null;
          } finally {
            if (seq === this._ideaLookupSeq) {
              this.isLookingUpIdeaPage = false;
              this.refreshIcons();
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
            if (!this.trendsResult) {
              this.toast('No trend data returned for "' + term + '".', 'info');
            }
          } catch (err) {
            if (err && err.name !== 'AbortError') {
              this.toast('Trends lookup failed: ' + err.message, 'error');
            }
          } finally {
            this.isLoadingTrends = false;
            this.refreshIcons();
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
            this.refreshIcons();
          }
        },

        async loadTrendsFeed() {
          try {
            const params = new URLSearchParams({
              country: this.selectedCountry || 'US',
              trend_type: this.trendsFeedType || 'growing',
              l1_interest: this.trendsFeedInterest || 'all',
              limit: '50'
            });
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const { data } = await this.apiJson('/api/newborn/launchpad?' + params.toString());
            this.trendsFeedItems = Array.isArray(data?.trends) ? data.trends : [];
          } catch (_) {}
          this.refreshIcons();
        },

        async refreshTrendsFeed() {
          if (this.isRefreshingTrendsFeed) return;
          this.isRefreshingTrendsFeed = true;
          try {
            const { data } = await this.apiJson('/api/newborn/launchpad', {
              method: 'POST',
              body: JSON.stringify({
                country: this.selectedCountry || 'US',
                trend_type: this.trendsFeedType || 'growing',
                l1_interest: this.trendsFeedInterest || 'all',
                limit: 50,
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            this.trendsFeedItems = Array.isArray(data?.trends) ? data.trends : [];
            this.toast('Loaded ' + this.trendsFeedItems.length + ' Pinterest trends', 'success');
          } catch (err) {
            this.toast('Trends feed refresh failed: ' + err.message, 'error');
          } finally {
            this.isRefreshingTrendsFeed = false;
            this.refreshIcons();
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
