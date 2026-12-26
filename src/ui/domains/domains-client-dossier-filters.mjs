/**
 * Domains Client App — Deep Dossier Filters, Sorting, Pagination,
 * Clipboard & Dual-Path 2,000-Row CSV Export (`src/ui/domains/domains-client-dossier-filters.mjs`)
 */

export function getDomainsClientDossierFilterMembers() {
  return `        compareVelocityDesc(rawA, rawB) {
          const av = this.normalizeVelocityVal(rawA);
          const bv = this.normalizeVelocityVal(rawB);
          if (av === null && bv === null) return 0;
          if (av === null) return 1;
          if (bv === null) return -1;
          return bv - av;
        },

        compareNullableDesc(rawA, rawB) {
          const parse = (v) => {
            if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const a = parse(rawA);
          const b = parse(rawB);
          if (a === null && b === null) return 0;
          if (a === null) return 1;
          if (b === null) return -1;
          return b - a;
        },

        _sortByEdgeTime(list, sort, getTimeFn) {
          const mult = sort === 'age_asc' ? -1 : 1;
          return list.sort((a, b) => {
            const aT = getTimeFn(a);
            const bT = getTimeFn(b);
            if (aT === null && bT === null) return 0;
            if (aT === null) return 1;
            if (bT === null) return -1;
            return (aT - bT) * mult;
          });
        },

        filteredDossierPins() {
          const ranked = Array.isArray(this.dossierData?.ranked_pins) ? this.dossierData.ranked_pins : [];
          const isActiveOrGracePin = (p) => !p.is_displaced && (
            p.best_rank !== null || p.guest_rank_position != null
            || p.serp_presence === 'grace' || p.is_grace === true || p.best_grace_rank != null
            || p.last_known_rank != null || p.last_known_guest_rank != null
            || (Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a && !a.is_displaced && ((a.rank_position ?? a.guest_rank_position) != null || a.serp_presence === 'grace' || a.last_known_rank != null || a.last_known_guest_rank != null)))
          );
          let list = this.dossierStatusFilter === 'active'
            ? ranked.filter(isActiveOrGracePin)
            : (this.dossierStatusFilter === 'displaced' ? ranked.filter(p => Boolean(p.is_displaced)) : [...ranked]);

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) list = list.filter(p => Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().trim() === selectedKw));

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(p =>
              (p.title && p.title.toLowerCase().includes(q)) || (p.pin_id && String(p.pin_id).includes(q))
              || (p.clean_slug && p.clean_slug.toLowerCase().includes(q)) || (p.creator_username && p.creator_username.toLowerCase().includes(q))
              || (Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().includes(q)))
            );
          }

          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') list.sort((a, b) => this.compareNullableDesc(a.saves, b.saves));
          else if (sort === 'velocity') list.sort((a, b) => this.compareVelocityDesc(a.velocity, b.velocity) || this.compareNullableDesc(a.gains_7d, b.gains_7d) || this.compareNullableDesc(a.saves, b.saves));
          else if (sort === 'gains_7d') list.sort((a, b) => this.compareNullableDesc(a.gains_7d, b.gains_7d) || this.compareVelocityDesc(a.velocity, b.velocity));
          else if (sort === 'age_asc' || sort === 'age_desc') this._sortByEdgeTime(list, sort, (p) => { const t = p?.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : NaN; return isFinite(t) ? t : null; });
          else if (sort === 'multiplier') list.sort((a, b) => ((b.serp_appearances?.length) || 0) - ((a.serp_appearances?.length) || 0));
          else if (sort === 'rank') {
            const pRankKey = (p) => (Number(p.best_rank) || (Number(p.best_grace_rank) ? 500 + Number(p.best_grace_rank) : 999));
            list.sort((a, b) => pRankKey(a) - pRankKey(b));
          }
          return list;
        },

        paginatedDossierPins() {
          const rows = this.filteredDossierPins();
          const size = Number(this.dossierPinsPerPage) || 10;
          const totalPages = Math.max(1, Math.ceil(rows.length / size));
          const page = Math.min(Math.max(1, Number(this.dossierPinsPage) || 1), totalPages);
          const start = (page - 1) * size;
          return rows.slice(start, start + size);
        },
        totalDossierPinsPages() { return Math.max(1, Math.ceil(this.filteredDossierPins().length / (Number(this.dossierPinsPerPage) || 10))); },
        prevDossierPinsPage() { if (this.dossierPinsPage > 1) this.dossierPinsPage--; },
        nextDossierPinsPage() { if (this.dossierPinsPage < this.totalDossierPinsPages()) this.dossierPinsPage++; },
        setDossierPinsPageSize(size) {
          const n = Number(size);
          this.dossierPinsPerPage = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.dossierPinsPage = 1;
          this._refreshIcons();
        },

        filteredDossierArticles() {
          const isOrganic = Boolean(this.dossierData?.summary?.is_organic_vault);
          let list = Array.isArray(this.dossierData?.money_urls) ? [...this.dossierData.money_urls] : [];
          const hasNonRoot = list.some(art => art && art.clean_slug && art.clean_slug !== '/');
          const hasArticleFilter = this.dossierStatusFilter !== 'all' || Boolean((this.dossierSelectedKeyword || '').trim()) || Boolean((this.dossierSearch || '').trim());
          list = list
            .filter(art => art && (isOrganic || art.is_upload_board || (art.clean_slug && (!hasNonRoot || art.clean_slug !== '/'))))
            .map(art => {
              const pins = Array.isArray(art.pins) ? art.pins : [];
              const authoritativeCount = Math.max(Number(art.pins_count) || 0, pins.length);
              return { ...art, pins, pins_count: hasArticleFilter ? pins.length : authoritativeCount };
            })
            .filter(art => art.pins.length > 0 || (!hasArticleFilter && art.pins_count > 0));

          if (this.dossierStatusFilter === 'active') list = list.filter(art => art.pins.some(p => !p.is_displaced));
          else if (this.dossierStatusFilter === 'displaced') list = list.filter(art => art.pins.some(p => Boolean(p.is_displaced)));

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().trim() === selectedKw))
                || (Array.isArray(art.pins) && art.pins.some(p => Array.isArray(p.serp_appearances) && p.serp_appearances.some(sa => sa.keyword_name && sa.keyword_name.toLowerCase().trim() === selectedKw)));
            });
          }

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (art.clean_slug && art.clean_slug.toLowerCase().includes(q)) || (art.board_name && art.board_name.toLowerCase().includes(q))
                || (art.sample_url && art.sample_url.toLowerCase().includes(q)) || (Array.isArray(art.angles_targeted) && art.angles_targeted.some(ang => ang.toLowerCase().includes(q)))
                || (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().includes(q))) || (Array.isArray(art.pins) && art.pins.some(p => p.title && p.title.toLowerCase().includes(q)));
            });
          }

          const getEdgeTime = (art, newest) => {
            const direct = newest ? (art.newest_pin_date || art.created_at_pinterest) : art.oldest_pin_date;
            if (direct) { const t = new Date(direct).getTime(); if (isFinite(t)) return t; }
            const times = (art.pins || []).map(p => p.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : null).filter(t => t !== null && isFinite(t));
            return times.length ? (newest ? Math.max(...times) : Math.min(...times)) : null;
          };
          const getArtVel = (art) => {
            if (art.daily_velocity !== undefined) return this.normalizeVelocityVal(art.daily_velocity);
            const measured = (art.pins || []).map(p => this.normalizeVelocityVal(p.velocity)).filter(v => v !== null);
            return measured.length > 0 ? measured.reduce((acc, v) => acc + v, 0) : null;
          };
          const parseNumOrNull = (v) => {
            if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
            const n = Number(v);
            return Number.isFinite(n) ? n : null;
          };
          const getArtG7 = (art) => {
            if (art.gains_7d !== undefined) return parseNumOrNull(art.gains_7d);
            const measured = (art.pins || []).map(p => parseNumOrNull(p.gains_7d)).filter(v => v !== null);
            return measured.length > 0 ? measured.reduce((acc, v) => acc + v, 0) : null;
          };

          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') list.sort((a, b) => this.compareNullableDesc(a.total_saves, b.total_saves));
          else if (sort === 'velocity') list.sort((a, b) => this.compareVelocityDesc(getArtVel(a), getArtVel(b)) || this.compareNullableDesc(getArtG7(a), getArtG7(b)) || this.compareNullableDesc(a.total_saves, b.total_saves));
          else if (sort === 'gains_7d') list.sort((a, b) => this.compareNullableDesc(getArtG7(a), getArtG7(b)) || this.compareVelocityDesc(getArtVel(a), getArtVel(b)));
          else if (sort === 'multiplier') list.sort((a, b) => (Number(b.pins_count) || 0) - (Number(a.pins_count) || 0));
          else if (sort === 'rank') {
            const pRankKey = (p) => (Number(p.best_rank) || (Number(p.best_grace_rank) ? 500 + Number(p.best_grace_rank) : 999));
            list.sort((a, b) => pRankKey(a) - pRankKey(b));
          }
          else if (sort === 'age_asc' || sort === 'age_desc') this._sortByEdgeTime(list, sort, (art) => getEdgeTime(art, sort === 'age_asc'));
          return list;
        },

        paginatedDossierArticles() {
          const rows = this.filteredDossierArticles();
          const size = Number(this.dossierArticlesPerPage) || 10;
          const totalPages = Math.max(1, Math.ceil(rows.length / size));
          const page = Math.min(Math.max(1, Number(this.dossierArticlesPage) || 1), totalPages);
          const start = (page - 1) * size;
          return rows.slice(start, start + size);
        },
        totalDossierArticlesPages() { return Math.max(1, Math.ceil(this.filteredDossierArticles().length / (Number(this.dossierArticlesPerPage) || 10))); },
        prevDossierArticlesPage() { if (this.dossierArticlesPage > 1) this.dossierArticlesPage--; },
        nextDossierArticlesPage() { if (this.dossierArticlesPage < this.totalDossierArticlesPages()) this.dossierArticlesPage++; },
        setDossierArticlesPageSize(size) {
          const n = Number(size);
          this.dossierArticlesPerPage = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.dossierArticlesPage = 1;
          this._refreshIcons();
        },

        filteredDossierAccounts() {
          let list = Array.isArray(this.dossierData?.accounts) ? [...this.dossierData.accounts] : [];
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(acc =>
              (acc.username && acc.username.toLowerCase().includes(q)) || (acc.role_label && acc.role_label.toLowerCase().includes(q))
              || (acc.role && acc.role.toLowerCase().includes(q)) || (Array.isArray(acc.sister_domains) && acc.sister_domains.some(sd => sd?.domain && sd.domain.toLowerCase().includes(q)))
            );
          }
          return list;
        },

        filteredDossierKeywords() {
          let list = Array.isArray(this.dossierData?.keyword_monopoly) ? [...this.dossierData.keyword_monopoly] : [];
          if (this.dossierStatusFilter === 'active') list = list.filter(kw => (Number(kw.active_slots) || 0) > 0 || (Number(kw.grace_slots) || 0) > 0 || (Array.isArray(kw.slots) && kw.slots.some(s => s && !s.is_displaced && (s.serp_presence === 'grace' || (s.last_known_rank ?? s.last_known_guest_rank) != null))));
          else if (this.dossierStatusFilter === 'displaced') list = list.filter(kw => (Number(kw.displaced_slots) || 0) > 0);
          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) list = list.filter(kw => kw.keyword_name && kw.keyword_name.toLowerCase().trim() === selectedKw);
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(kw =>
              (kw.keyword_name && kw.keyword_name.toLowerCase().includes(q)) || (kw.strategy && kw.strategy.toLowerCase().includes(q))
              || (kw.top_slot_attribution?.title && kw.top_slot_attribution.title.toLowerCase().includes(q))
              || (kw.top_slot_attribution?.clean_slug && kw.top_slot_attribution.clean_slug.toLowerCase().includes(q))
            );
          }

          const getKwEdge = (kw, newest) => {
            const direct = newest ? kw.newest_pin_date : kw.oldest_pin_date;
            if (direct) { const t = new Date(direct).getTime(); if (isFinite(t)) return t; }
            const times = (kw.slots || []).map(s => s.created_at_pinterest ? new Date(s.created_at_pinterest).getTime() : null).filter(t => t !== null && isFinite(t));
            return times.length ? (newest ? Math.max(...times) : Math.min(...times)) : null;
          };

          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') list.sort((a, b) => this.compareNullableDesc(a.total_saves, b.total_saves));
          else if (sort === 'velocity') list.sort((a, b) => this.compareVelocityDesc(a.daily_velocity, b.daily_velocity) || this.compareNullableDesc(a.gains_7d, b.gains_7d) || this.compareNullableDesc(a.total_saves, b.total_saves));
          else if (sort === 'gains_7d') list.sort((a, b) => this.compareNullableDesc(a.gains_7d, b.gains_7d) || this.compareVelocityDesc(a.daily_velocity, b.daily_velocity));
          else if (sort === 'multiplier') list.sort((a, b) => (Number(b.active_slots) || 0) - (Number(a.active_slots) || 0) || (Number(b.displaced_slots) || 0) - (Number(a.displaced_slots) || 0));
          else if (sort === 'rank') {
            const rankKey = (kw) => (kw.best_rank != null && Number(kw.best_rank) > 0) ? Number(kw.best_rank) : ((kw.best_grace_rank != null && Number(kw.best_grace_rank) > 0) ? 500 + Number(kw.best_grace_rank) : ((kw.best_vault_rank != null && Number(kw.best_vault_rank) > 0) ? 1000 + Number(kw.best_vault_rank) : 9999));
            list.sort((a, b) => rankKey(a) - rankKey(b));
          } else if (sort === 'age_asc' || sort === 'age_desc') this._sortByEdgeTime(list, sort, (kw) => getKwEdge(kw, sort === 'age_asc'));
          return list;
        },

        paginatedDossierKeywords() {
          const rows = this.filteredDossierKeywords();
          const size = Number(this.dossierKeywordsPerPage) || 10;
          const totalPages = Math.max(1, Math.ceil(rows.length / size));
          const page = Math.min(Math.max(1, Number(this.dossierKeywordsPage) || 1), totalPages);
          const start = (page - 1) * size;
          return rows.slice(start, start + size);
        },
        totalDossierKeywordsPages() { return Math.max(1, Math.ceil(this.filteredDossierKeywords().length / (Number(this.dossierKeywordsPerPage) || 10))); },
        prevDossierKeywordsPage() { if (this.dossierKeywordsPage > 1) this.dossierKeywordsPage--; },
        nextDossierKeywordsPage() { if (this.dossierKeywordsPage < this.totalDossierKeywordsPages()) this.dossierKeywordsPage++; },
        setDossierKeywordsPageSize(size) {
          const n = Number(size);
          this.dossierKeywordsPerPage = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.dossierKeywordsPage = 1;
          this._refreshIcons();
        }`;
}

export function getDomainsClientActionsMembers() {
  return `        copyToClipboard(text, msg = 'Copied to clipboard') {
          if (text && typeof window !== 'undefined' && window.PAE && typeof window.PAE.copyText === 'function') {
            window.PAE.copyText(text, { toast: true, successMessage: msg });
          } else if (text && typeof this.paeCopyText === 'function') {
            this.paeCopyText(text, msg);
          }
        },

        copyAllKeywords() {
          if (!this.dossierData?.keyword_monopoly?.length) { this.showToast('No keywords available to copy', 'warning'); return; }
          const list = this.dossierData.keyword_monopoly.map(k => k.keyword_name).filter(Boolean).join('\\n');
          this.copyToClipboard(list, 'Copied ' + this.dossierData.keyword_monopoly.length + ' keywords');
        },

        copyAllArticleUrls() {
          if (this.dossierData?.summary?.is_organic_vault) { this.showToast('Linkless organic uploads have no outbound article URLs', 'info'); return; }
          if (!this.dossierData?.money_urls?.length) { this.showToast('No articles available to copy', 'warning'); return; }
          const urls = this.dossierData.money_urls.map(u => u.sample_url || (u.clean_slug ? ('https://' + this.dossierDomain + u.clean_slug) : '')).filter(Boolean).join('\\n');
          if (!urls) { this.showToast('No articles available to copy', 'warning'); return; }
          this.copyToClipboard(urls, 'Copied ' + this.dossierData.money_urls.length + ' article URLs');
        },

        _getDomainsCsvHeaders() {
          return [
            'domain', 'official_owner_username', 'official_owner_verified', 'is_shared_host',
            'ad_network', 'ad_manager_domain', 'previous_ad_network', 'age_years', 'age_days',
            'domain_created_at', 'total_pins', 'unique_urls', 'pins_per_url', 'active_serp_pins',
            'top3_pins', 'top10_pins', 'displaced_pins', 'decay_rate_pct', 'avg_rank',
            'visibility_score', 'total_saves', 'daily_saves_velocity', 'accounts_count'
          ];
        },

        _formatDomainCsvRow(d) {
          const row = d || {};
          const isLinkless = this.isOrganicDomain(row.domain);
          const owner = this.getVerifiedOfficialOwner(row);
          const vel = this.getRowDailyVelocity(row);
          return {
            domain: row.domain || '', official_owner_username: owner ? owner.username : '',
            official_owner_verified: Boolean(owner), is_shared_host: this.isSharedHostDomain(row),
            ad_network: isLinkless ? 'organic_unlinked' : (row.ad_network || ''),
            ad_manager_domain: isLinkless ? '' : (row.ad_manager_domain || ''),
            previous_ad_network: (!isLinkless && this.hasValidAdNetworkSwitch(row)) ? row.previous_ad_network : '',
            age_years: (!isLinkless && row.age_years != null) ? row.age_years : '',
            age_days: (!isLinkless && row.age_days != null) ? row.age_days : '',
            domain_created_at: (!isLinkless && row.domain_created_at) ? row.domain_created_at : '',
            total_pins: row.total_pins ?? 0, unique_urls: isLinkless ? 0 : (row.unique_urls ?? 0),
            pins_per_url: (!isLinkless && row.pins_per_url != null) ? row.pins_per_url : '',
            active_serp_pins: row.active_serp_pins ?? 0, top3_pins: row.top3_pins ?? 0, top10_pins: row.top10_pins ?? 0,
            displaced_pins: row.displaced_pins ?? 0, decay_rate_pct: row.decay_rate_pct ?? 0,
            avg_rank: row.avg_rank != null ? row.avg_rank : '', visibility_score: row.visibility_score ?? 0,
            total_saves: row.total_saves ?? 0, daily_saves_velocity: vel !== null ? vel : '', accounts_count: row.accounts_count ?? 0
          };
        },

        _exportDomainRowsToCsv(rawRows, totalServerCount = null) {
          const headers = this._getDomainsCsvHeaders();
          const formatted = rawRows.map((row) => this._formatDomainCsvRow(row));
          const filename = 'domain_intelligence_' + new Date().toISOString().slice(0, 10) + '.csv';
          const out = this.paeExportCsv(filename, formatted, { headers, columns: headers });
          const cappedNote = (totalServerCount != null && totalServerCount > rawRows.length && rawRows.length >= 2000) ? ' (first 2,000 rows)' : '';
          this.showToast('Exported ' + rawRows.length + ' domains to CSV' + cappedNote, 'success');
          return out;
        },

        downloadDomainsCsv() {
          if (this.exportingCsv) return;
          const loadedRows = this.visibleDomains();
          const needsServerFetch = (Number(this.currentPage || 1) > 1) || (Number(this.totalDomains || 0) > loadedRows.length);
          if (!needsServerFetch) {
            if (!loadedRows?.length) { this.showToast('No domains available to export', 'warning'); return; }
            return this._exportDomainRowsToCsv(loadedRows);
          }
          return this._fetchAndExportDomainsCsv();
        },

        async _fetchAndExportDomainsCsv() {
          if (this.exportingCsv) return;
          this.exportingCsv = true;
          try {
            const params = this.buildDomainQueryParams({ page: 1, limit: 2000, forceRefresh: false });
            params.set('export', 'csv');
            params.set('for_export', 'true');
            const res = await this.paeApiJson('/api/domains?' + params.toString(), { timeout: 30000 });
            if (res.aborted) return;
            if (!res.ok) throw new Error(res.data?.error || res.error || ('HTTP ' + res.status));
            const data = res.data || {};
            let fetchedRows = Array.isArray(data?.domains) ? data.domains : [];
            if (this.domainTypeFilter === 'external') fetchedRows = fetchedRows.filter(d => !this.isOrganicDomain(d?.domain));
            else if (this.domainTypeFilter === 'linkless') fetchedRows = fetchedRows.filter(d => this.isOrganicDomain(d?.domain));
            if (fetchedRows.length === 0) { this.showToast('No domains available to export', 'warning'); return; }
            return this._exportDomainRowsToCsv(fetchedRows, Number(data?.total ?? data?.total_domains ?? fetchedRows.length));
          } catch (err) {
            this.showToast('CSV export failed: ' + (err?.message || 'Unknown error'), 'error');
          } finally {
            this.exportingCsv = false;
            this._refreshIcons();
          }
        }`;
}
