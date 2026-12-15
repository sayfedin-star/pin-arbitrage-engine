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

        async refreshDossierFacts() {
          const domain = this.normalizeInputDomain(this.dossierDomain || '');
          if (!domain || this.isOrganicDomain(domain) || this.refreshingDossierFacts) return false;
          this.refreshingDossierFacts = true;
          this.enrichingDomains = { ...this.enrichingDomains, [domain]: true };
          this.enrichingAds = { ...this.enrichingAds, [domain]: true };
          try {
            const res = await (window.safeApiFetch || fetch)('/api/domains/enrich', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
              body: JSON.stringify({ domain, force: true })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || (data && data.success === false)) {
              throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
            }
            this.invalidateBootstrap();
            const ageInfo = data.age_info || null;
            const adInfo = data.ad_info || null;
            if (ageInfo) this._applyAgeRecordToRow({ domain, ...ageInfo });
            if (adInfo) this._applyAdRecordToRow({ domain, ...adInfo });
            if (this.dossierData && this.normalizeInputDomain(this.dossierDomain || '') === domain) {
              const nextDossier = { ...this.dossierData };
              if (ageInfo) {
                nextDossier.age_info = {
                  ...(nextDossier.age_info || {}),
                  ...ageInfo,
                  domain_created_at: ageInfo.domain_created_at || ageInfo.registered_at || nextDossier.age_info?.domain_created_at || null,
                  domain_expires_at: ageInfo.domain_expires_at || ageInfo.expires_at || nextDossier.age_info?.domain_expires_at || null
                };
                nextDossier.needs_age_enrichment = false;
              }
              if (adInfo) {
                nextDossier.ad_info = {
                  ...(nextDossier.ad_info || {}),
                  ...adInfo,
                  current_ad_network: adInfo.current_ad_network || adInfo.ad_network || nextDossier.ad_info?.current_ad_network || null
                };
                nextDossier.needs_ad_enrichment = false;
              }
              this.dossierData = nextDossier;
            }
            const ageLabel = ageInfo && ageInfo.age_years != null ? (ageInfo.age_years + 'y') : null;
            const netLabel = adInfo ? this.getAdNetworkBadgeText(adInfo.current_ad_network || adInfo.ad_network) : null;
            const parts = [ageLabel, netLabel].filter(Boolean);
            this.showToast('Refreshed facts for ' + domain + (parts.length ? ': ' + parts.join(' · ') : ''), 'success');
            return true;
          } catch (err) {
            this.showToast('Failed to refresh facts for ' + domain + ': ' + (err && err.message ? err.message : 'Unknown error'), 'error');
            return false;
          } finally {
            this.refreshingDossierFacts = false;
            const nextAge = { ...this.enrichingDomains };
            delete nextAge[domain];
            this.enrichingDomains = nextAge;
            const nextAds = { ...this.enrichingAds };
            delete nextAds[domain];
            this.enrichingAds = nextAds;
            this._refreshIcons();
          }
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
