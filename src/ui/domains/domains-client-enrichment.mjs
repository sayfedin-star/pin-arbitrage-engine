/**
 * Domains Client App — WHOIS Age, Ads.txt Verification & Monochrome Ad Badges
 * (`src/ui/domains/domains-client-enrichment.mjs`)
 */

export function getDomainsClientEnrichmentMembers() {
  return `        _applyAgeRecordToRow(r) {
          let found = false;
          const next = (Array.isArray(this.domains) ? this.domains : []).map((d) => {
            if (!d || d.domain !== r.domain) return d;
            found = true;
            return {
              ...d,
              age_years: r.age_years,
              age_days: r.age_days,
              domain_created_at: r.domain_created_at || r.registered_at || null,
              domain_expires_at: r.domain_expires_at || r.expires_at || null,
              age_status: r.age_status || r.lookup_status,
              lookup_source: r.lookup_source
            };
          });
          if (found) this.domains = this.freezeRows(next);
          return found;
        },

        _applyAdRecordToRow(r) {
          let found = false;
          const next = (Array.isArray(this.domains) ? this.domains : []).map((d) => {
            if (!d || d.domain !== r.domain) return d;
            found = true;
            return {
              ...d,
              ad_network: r.current_ad_network || r.ad_network,
              ad_manager_domain: r.ad_manager_domain,
              primary_pub_id: r.primary_pub_id,
              previous_ad_network: r.previous_ad_network,
              ad_switched_at: r.switched_at || r.ad_switched_at,
              ads_txt_status: r.ads_txt_status,
              ad_network_history: r.network_history || r.ad_network_history
            };
          });
          if (found) this.domains = this.freezeRows(next);
          return found;
        },

        async enrichAge(domain, force = false) {
          if (!domain || this.isOrganicDomain(domain) || this.enrichingDomains[domain]) return;
          this.enrichingDomains = { ...this.enrichingDomains, [domain]: true };
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-age', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ domain, force })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (data.age_info) {
              this._applyAgeRecordToRow({ domain, ...data.age_info });
              if (this.dossierData && this.dossierDomain === domain) {
                this.dossierData.age_info = data.age_info;
              }
              const ageLabel = data.age_info.age_years != null ? data.age_info.age_years + 'y' : 'Checked';
              this.showToast('Resolved ' + domain + ': ' + ageLabel, 'success');
            }
          } catch (err) {
            this.showToast('Failed to check age for ' + domain + ': ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            const next = { ...this.enrichingDomains };
            delete next[domain];
            this.enrichingDomains = next;
          }
        },

        async recheckAgeForDossier() {
          if (!this.dossierDomain) return;
          await this.enrichAge(this.dossierDomain, true);
        },

        async enrichAd(domain, force = false) {
          if (!domain || this.isOrganicDomain(domain) || this.enrichingAds[domain]) return;
          this.enrichingAds = { ...this.enrichingAds, [domain]: true };
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-ads', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ domain, force })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            const adInfo = data.ad_info || (Array.isArray(data.results) ? data.results[0] : null);
            if (adInfo) {
              this._applyAdRecordToRow({ domain, ...adInfo });
              if (this.dossierData && this.dossierDomain === domain) {
                this.dossierData.ad_info = {
                  ...(this.dossierData.ad_info || {}),
                  ...adInfo,
                  current_ad_network: adInfo.current_ad_network || adInfo.ad_network
                };
              }
              const netLabel = this.getAdNetworkBadgeText(adInfo.current_ad_network || adInfo.ad_network);
              this.showToast('Monetization for ' + domain + ': ' + netLabel, 'success');
            }
          } catch (err) {
            this.showToast('Failed to scan ads.txt for ' + domain + ': ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            const next = { ...this.enrichingAds };
            delete next[domain];
            this.enrichingAds = next;
          }
        },

        async recheckAdsForDossier() {
          if (!this.dossierDomain) return;
          await this.enrichAd(this.dossierDomain, true);
        },

        async _runBatchEnrichChunks({ items, chunkSize, endpoint, mapKey, progressKey, applyRecord }) {
          const chunks = [];
          for (let i = 0; i < items.length; i += chunkSize) {
            chunks.push(items.slice(i, i + chunkSize).map(d => d.domain));
          }
          let updatedCount = 0;
          let failedChunks = 0;
          let authError = null;
          for (const chunk of chunks) {
            const nextMap = { ...this[mapKey] };
            chunk.forEach(d => { nextMap[d] = true; });
            this[mapKey] = nextMap;
            try {
              const res = await (window.safeApiFetch || fetch)(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ domains: chunk })
              });
              if (res.status === 401 || res.status === 403) {
                authError = 'Authentication required (HTTP ' + res.status + ')';
                failedChunks++;
              } else if (!res.ok) {
                failedChunks++;
              } else {
                const data = await res.json();
                if (Array.isArray(data.results)) {
                  for (const r of data.results) {
                    if (applyRecord(r)) updatedCount++;
                  }
                }
              }
            } catch (_) {
              failedChunks++;
            }
            const cleared = { ...this[mapKey] };
            chunk.forEach(d => { delete cleared[d]; });
            this[mapKey] = cleared;
            this[progressKey].done = Math.min(this[progressKey].total, this[progressKey].done + chunk.length);
            if (authError) break;
          }
          return { updatedCount, failedChunks, authError };
        },

        async batchEnrichVisible() {
          const unchecked = this.visibleDomains().filter(d => d.domain && !this.isOrganicDomain(d.domain) && (!d.age_status || d.age_status === 'unchecked') && !this.enrichingDomains[d.domain]);
          if (unchecked.length === 0) {
            this.showToast('All visible domains on this page are already checked', 'info');
            return;
          }
          this.batchEnriching = true;
          this.batchProgress = { done: 0, total: unchecked.length };
          this.showToast('Checking WHOIS age for ' + unchecked.length + ' visible domains...', 'info');
          const { updatedCount, failedChunks, authError } = await this._runBatchEnrichChunks({
            items: unchecked,
            chunkSize: 8,
            endpoint: '/api/domains/enrich-age',
            mapKey: 'enrichingDomains',
            progressKey: 'batchProgress',
            applyRecord: (r) => this._applyAgeRecordToRow(r)
          });
          this.batchEnriching = false;
          this.fetchGlobalEnrichStatus();
          if (authError) this.showToast(authError, 'error');
          else if (failedChunks > 0) this.showToast('Batch age check finished with ' + failedChunks + ' failed request(s). Updated ' + updatedCount + ' domains.', 'warning');
          else this.showToast('Batch age check complete. Updated ' + updatedCount + ' domains.', 'success');
        },

        async batchEnrichAdsVisible() {
          const unchecked = this.visibleDomains().filter(d => d.domain && !this.isOrganicDomain(d.domain) && (!d.ad_network || d.ad_network === 'unchecked') && !this.enrichingAds[d.domain]);
          if (unchecked.length === 0) {
            this.showToast('All visible domains on this page already have ads.txt status', 'info');
            return;
          }
          this.batchAdsEnriching = true;
          this.batchAdsProgress = { done: 0, total: unchecked.length };
          this.showToast('Scanning ads.txt for ' + unchecked.length + ' visible domains...', 'info');
          const { updatedCount, failedChunks, authError } = await this._runBatchEnrichChunks({
            items: unchecked,
            chunkSize: 6,
            endpoint: '/api/domains/enrich-ads',
            mapKey: 'enrichingAds',
            progressKey: 'batchAdsProgress',
            applyRecord: (r) => this._applyAdRecordToRow(r)
          });
          this.batchAdsEnriching = false;
          this.fetchGlobalAdsStatus();
          if (authError) this.showToast(authError, 'error');
          else if (failedChunks > 0) this.showToast('Batch ads.txt scan finished with ' + failedChunks + ' failed request(s). Updated ' + updatedCount + ' domains.', 'warning');
          else this.showToast('Batch ads.txt scan complete. Updated ' + updatedCount + ' domains.', 'success');
        },

        async fetchGlobalEnrichStatus() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich-status');
            if (res.ok) {
              const data = await res.json();
              if (data.stats) this.globalStats = data.stats;
            }
          } catch (_) {}
        },

        async fetchGlobalAdsStatus() {
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/ads-status');
            if (res.ok) {
              const data = await res.json();
              if (data.stats) this.globalAdsStats = data.stats;
            }
          } catch (_) {}
        },

        async _runGlobalEnrichmentLoop({ flagKey, tokenKey, statsKey, fetchStatusFn, endpoint, batchSize, concurrency, delayMs, label, applyRecord }) {
          if (this[flagKey]) return;
          this[flagKey] = true;
          const runToken = (this[tokenKey] = (this[tokenKey] || 0) + 1);
          const attempted = new Set();
          const MAX_BATCHES = 200;
          let iterations = 0;
          let zeroProgressStreak = 0;
          this.showToast('Starting background ' + label + ' verification...', 'info');

          try {
            await fetchStatusFn();
            if (!this[flagKey] || this[tokenKey] !== runToken) return;
            if (this[statsKey].unchecked_domains === 0) {
              this.showToast('All domains already have ' + label + ' verified', 'success');
              this[flagKey] = false;
              return;
            }
            while (this[flagKey] && this[tokenKey] === runToken) {
              if (++iterations > MAX_BATCHES) {
                this[flagKey] = false;
                this.showToast(label + ' verification paused after ' + MAX_BATCHES + ' batches. Resume anytime.', 'warning');
                break;
              }
              const prevUnchecked = Number((this[statsKey] && this[statsKey].unchecked_domains) ?? 0);
              const res = await (window.safeApiFetch || fetch)(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ batch_size: batchSize, concurrency, exclude_domains: Array.from(attempted).slice(-2000) })
              });
              if (!this[flagKey] || this[tokenKey] !== runToken) return;
              if (!res.ok) throw new Error('HTTP ' + res.status);
              const data = await res.json();
              if (!this[flagKey] || this[tokenKey] !== runToken) return;
              if (data.stats) this[statsKey] = data.stats;
              let newlyProcessed = 0;
              if (Array.isArray(data.results)) {
                for (const r of data.results) {
                  if (r && r.domain && !attempted.has(r.domain)) {
                    attempted.add(r.domain);
                    newlyProcessed++;
                  }
                  applyRecord(r);
                }
              }
              const nextUnchecked = Number((this[statsKey] && this[statsKey].unchecked_domains) ?? 0);
              zeroProgressStreak = (newlyProcessed === 0 && nextUnchecked >= prevUnchecked) ? zeroProgressStreak + 1 : 0;
              if (data.is_complete || nextUnchecked === 0 || zeroProgressStreak >= 2) {
                this[flagKey] = false;
                this.showToast(
                  zeroProgressStreak >= 2 && nextUnchecked > 0
                    ? label + ' verification paused: remaining domains could not be checked right now'
                    : 'All domains have ' + label + ' verified',
                  zeroProgressStreak >= 2 && nextUnchecked > 0 ? 'warning' : 'success'
                );
                break;
              }
              await new Promise(r => setTimeout(r, delayMs));
            }
          } catch (err) {
            if (this[tokenKey] === runToken) {
              this[flagKey] = false;
              this.showToast(label + ' verification paused: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
            }
          }
        },

        toggleGlobalEnrichment() {
          if (this.globalEnriching) this.stopGlobalEnrichment();
          else this.startGlobalEnrichment();
        },

        startGlobalEnrichment() {
          return this._runGlobalEnrichmentLoop({
            flagKey: 'globalEnriching',
            tokenKey: '_globalAgeRunToken',
            statsKey: 'globalStats',
            fetchStatusFn: () => this.fetchGlobalEnrichStatus(),
            endpoint: '/api/domains/enrich-all',
            batchSize: 25,
            concurrency: 4,
            delayMs: 600,
            label: 'WHOIS age',
            applyRecord: (r) => this._applyAgeRecordToRow(r)
          });
        },

        stopGlobalEnrichment() {
          this._globalAgeRunToken = (this._globalAgeRunToken || 0) + 1;
          this.globalEnriching = false;
          this.showToast('Age verification paused', 'info');
        },

        toggleGlobalAdsEnrichment() {
          if (this.globalAdsEnriching) this.stopGlobalAdsEnrichment();
          else this.startGlobalAdsEnrichment();
        },

        startGlobalAdsEnrichment() {
          return this._runGlobalEnrichmentLoop({
            flagKey: 'globalAdsEnriching',
            tokenKey: '_globalAdsRunToken',
            statsKey: 'globalAdsStats',
            fetchStatusFn: () => this.fetchGlobalAdsStatus(),
            endpoint: '/api/domains/enrich-ads-all',
            batchSize: 15,
            concurrency: 3,
            delayMs: 800,
            label: 'ads.txt',
            applyRecord: (r) => this._applyAdRecordToRow(r)
          });
        },

        stopGlobalAdsEnrichment() {
          this._globalAdsRunToken = (this._globalAdsRunToken || 0) + 1;
          this.globalAdsEnriching = false;
          this.showToast('Ads verification paused', 'info');
        },

        getAdNetworkBadgeText(net) {
          if (!net || net === 'unchecked') return 'Unchecked';
          const map = {
            raptive: 'Raptive', mediavine: 'Mediavine', journey: 'Journey', ezoic: 'Ezoic',
            hbagency: 'HBAgency', monumetric: 'Monumetric', shemedia: 'SheMedia', freestar: 'Freestar',
            playwire: 'Playwire', snigel: 'Snigel', adsense: 'AdSense', affiliate_only: 'Affiliate Only',
            organic_unlinked: 'Organic / Linkless', unmonetized: 'Direct / None', protected: 'Bot Protected', failed: 'Unreachable'
          };
          return map[net] || this.capitalize(net);
        },

        getAdNetworkBadgeClasses(net) {
          if (net === 'raptive' || net === 'mediavine') {
            return 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 border border-slate-900 dark:border-slate-100';
          }
          if (net === 'journey' || net === 'ezoic' || net === 'hbagency' || net === 'monumetric' || net === 'shemedia' || net === 'freestar' || net === 'playwire' || net === 'snigel') {
            return 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700';
          }
          return 'bg-slate-50 text-slate-600 dark:bg-slate-900 dark:text-slate-400 border border-slate-200 dark:border-slate-800';
        },

        getUnifiedMonetizationChip(adInfo) {
          const net = (adInfo && (adInfo.current_ad_network || adInfo.ad_network)) || 'unchecked';
          const status = (adInfo && adInfo.ads_txt_status) || 'pending';
          const snippet = (adInfo && adInfo.raw_header_snippet) || '';
          const netLabel = this.getAdNetworkBadgeText(net);
          if (net === 'organic_unlinked' || status === 'organic_unlinked') {
            return {
              label: 'Organic / Linkless',
              title: 'Direct organic uploads with no outbound website',
              class: this.getAdNetworkBadgeClasses('organic_unlinked'),
              dotClass: 'text-slate-400 dark:text-slate-500'
            };
          }
          if (['resolved', 'valid'].includes(status)) {
            return {
              label: netLabel + ' · ads.txt valid',
              title: snippet ? (netLabel + ' — ' + snippet) : (netLabel + ' (ads.txt verified)'),
              class: this.getAdNetworkBadgeClasses(net),
              dotClass: 'text-slate-500 dark:text-slate-400'
            };
          }
          if (net === 'failed' || status === 'failed') {
            return {
              label: snippet && snippet.toLowerCase().includes('cloudflare') ? 'Bot Shield · ads.txt blocked' : 'ads.txt unreachable',
              title: snippet || 'ads.txt scan failed or blocked',
              class: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-300 dark:border-slate-700',
              dotClass: 'text-slate-500 dark:text-slate-400'
            };
          }
          if (net === 'protected' || status === 'protected') {
            return {
              label: 'Bot Protected · ads.txt',
              title: snippet || 'Protected by WAF / Cloudflare',
              class: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-300 dark:border-slate-700',
              dotClass: 'text-slate-500 dark:text-slate-400'
            };
          }
          return {
            label: netLabel + ' · ads.txt: ' + status,
            title: snippet || ('ads.txt status: ' + status),
            class: this.getAdNetworkBadgeClasses(net),
            dotClass: 'text-slate-400 dark:text-slate-500'
          };
        }`;
}
