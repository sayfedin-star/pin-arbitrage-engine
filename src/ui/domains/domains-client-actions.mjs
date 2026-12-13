/**
 * Domains Client App — Clipboard & Dual-Path 10,000-Row CSV Export
 * (`src/ui/domains/domains-client-actions.mjs`)
 *
 * Dual-path CSV export (0 new HTTP routes):
 * - Synchronous same-tick fast-path when all matching rows for active filters are
 *   already in client memory on page 1 (0 awaits, 0 network calls).
 * - Asynchronous full-dataset fetch path up to 10,000 rows from page 1 forwarding
 *   every active filter param when server total > loaded rows or viewing page > 1.
 * Every header & cell routes through `window.PAE.sanitizeCsvCell` via `paeExportCsv`.
 */

export function getDomainsClientActionsMembers() {
  return `        copyToClipboard(text, msg = 'Copied to clipboard') {
          if (!text) return;
          window.PAE.copyText(text, { toast: true, successMessage: msg });
        },

        copyAllKeywords() {
          if (!this.dossierData || !this.dossierData.keyword_monopoly || !this.dossierData.keyword_monopoly.length) {
            this.showToast('No keywords available to copy', 'warning');
            return;
          }
          const list = this.dossierData.keyword_monopoly.map(k => k.keyword_name).filter(Boolean).join('\\n');
          this.copyToClipboard(list, 'Copied ' + this.dossierData.keyword_monopoly.length + ' keywords');
        },

        copyAllArticleUrls() {
          if (this.dossierData && this.dossierData.summary && this.dossierData.summary.is_organic_vault) {
            this.showToast('Linkless organic uploads have no outbound article URLs', 'info');
            return;
          }
          if (!this.dossierData || !this.dossierData.money_urls || !this.dossierData.money_urls.length) {
            this.showToast('No articles available to copy', 'warning');
            return;
          }
          const urls = this.dossierData.money_urls
            .map(u => u.sample_url || (u.clean_slug ? ('https://' + this.dossierDomain + u.clean_slug) : ''))
            .filter(Boolean)
            .join('\\n');
          if (!urls) {
            this.showToast('No articles available to copy', 'warning');
            return;
          }
          this.copyToClipboard(urls, 'Copied ' + this.dossierData.money_urls.length + ' article URLs');
        },

        _getDomainsCsvHeaders() {
          return [
            'domain',
            'official_owner_username',
            'official_owner_verified',
            'is_shared_host',
            'ad_network',
            'ad_manager_domain',
            'previous_ad_network',
            'age_years',
            'age_days',
            'domain_created_at',
            'total_pins',
            'unique_urls',
            'pins_per_url',
            'active_serp_pins',
            'top3_pins',
            'top10_pins',
            'displaced_pins',
            'decay_rate_pct',
            'avg_rank',
            'visibility_score',
            'total_saves',
            'daily_saves_velocity',
            'accounts_count'
          ];
        },

        _formatDomainCsvRow(d) {
          const row = d || {};
          const isLinkless = this.isOrganicDomain(row.domain);
          const owner = this.getVerifiedOfficialOwner(row);
          const vel = this.getRowDailyVelocity(row);
          return {
            domain: row.domain || '',
            official_owner_username: owner ? owner.username : '',
            official_owner_verified: Boolean(owner),
            is_shared_host: this.isSharedHostDomain(row),
            ad_network: isLinkless ? 'organic_unlinked' : (row.ad_network || ''),
            ad_manager_domain: isLinkless ? '' : (row.ad_manager_domain || ''),
            previous_ad_network: (!isLinkless && this.hasValidAdNetworkSwitch(row)) ? row.previous_ad_network : '',
            age_years: (!isLinkless && row.age_years != null) ? row.age_years : '',
            age_days: (!isLinkless && row.age_days != null) ? row.age_days : '',
            domain_created_at: (!isLinkless && row.domain_created_at) ? row.domain_created_at : '',
            total_pins: row.total_pins ?? 0,
            unique_urls: isLinkless ? 0 : (row.unique_urls ?? 0),
            pins_per_url: (!isLinkless && row.pins_per_url != null) ? row.pins_per_url : '',
            active_serp_pins: row.active_serp_pins ?? 0,
            top3_pins: row.top3_pins ?? 0,
            top10_pins: row.top10_pins ?? 0,
            displaced_pins: row.displaced_pins ?? 0,
            decay_rate_pct: row.decay_rate_pct ?? 0,
            avg_rank: row.avg_rank != null ? row.avg_rank : '',
            visibility_score: row.visibility_score ?? 0,
            total_saves: row.total_saves ?? 0,
            daily_saves_velocity: vel !== null ? vel : '',
            accounts_count: row.accounts_count ?? 0
          };
        },

        _exportDomainRowsToCsv(rawRows, totalServerCount = null) {
          const headers = this._getDomainsCsvHeaders();
          const formatted = rawRows.map((row) => this._formatDomainCsvRow(row));
          const filename = 'domain_intelligence_' + new Date().toISOString().slice(0, 10) + '.csv';
          const out = this.paeExportCsv(filename, formatted, { headers, columns: headers });
          const cappedNote = (totalServerCount != null && totalServerCount > rawRows.length && rawRows.length >= 10000)
            ? ' (first 10,000 rows)'
            : '';
          this.showToast('Exported ' + rawRows.length + ' domains to CSV' + cappedNote, 'success');
          return out;
        },

        downloadDomainsCsv() {
          if (this.exportingCsv) return;
          const loadedRows = this.visibleDomains();
          const totalServer = Number(this.totalDomains || 0);
          const needsServerFetch = (Number(this.currentPage || 1) > 1) || (totalServer > loadedRows.length);

          if (!needsServerFetch) {
            if (!loadedRows || loadedRows.length === 0) {
              this.showToast('No domains available to export', 'warning');
              return;
            }
            return this._exportDomainRowsToCsv(loadedRows);
          }

          return this._fetchAndExportDomainsCsv();
        },

        async _fetchAndExportDomainsCsv() {
          if (this.exportingCsv) return;
          this.exportingCsv = true;
          try {
            const params = this.buildDomainQueryParams({ page: 1, limit: 10000, forceRefresh: false });
            const fetchFn = window.safeApiFetch || fetch;
            const res = await fetchFn('/api/domains?' + params.toString(), {
              timeout: 30000,
              headers: { 'Accept': 'application/json' }
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (data && data.success === false) throw new Error(data.error || 'Server error');

            let fetchedRows = Array.isArray(data && data.domains) ? data.domains : [];
            if (this.domainTypeFilter === 'external') {
              fetchedRows = fetchedRows.filter(d => !this.isOrganicDomain(d && d.domain));
            } else if (this.domainTypeFilter === 'linkless') {
              fetchedRows = fetchedRows.filter(d => this.isOrganicDomain(d && d.domain));
            }
            if (fetchedRows.length === 0) {
              this.showToast('No domains available to export', 'warning');
              return;
            }
            const serverTotal = Number((data && (data.total ?? data.total_domains)) || fetchedRows.length);
            return this._exportDomainRowsToCsv(fetchedRows, serverTotal);
          } catch (err) {
            this.showToast('CSV export failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            this.exportingCsv = false;
            this._refreshIcons();
          }
        }`;
}
