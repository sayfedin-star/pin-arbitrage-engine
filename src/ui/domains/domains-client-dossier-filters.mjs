/**
 * Domains Client App — Deep Dossier Filters, Sorting & Pagination
 * (`src/ui/domains/domains-client-dossier-filters.mjs`)
 */

export function getDomainsClientDossierFilterMembers() {
  return `        filteredDossierPins() {
          const ranked = Array.isArray(this.dossierData && this.dossierData.ranked_pins) ? this.dossierData.ranked_pins : [];
          let list = [];
          if (this.dossierStatusFilter === 'active') {
            list = ranked.filter(p => !p.is_displaced && p.best_rank !== null);
          } else if (this.dossierStatusFilter === 'displaced') {
            list = ranked.filter(p => Boolean(p.is_displaced));
          } else {
            list = [...ranked];
          }

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(p => Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().trim() === selectedKw));
          }

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(p =>
              (p.title && p.title.toLowerCase().includes(q)) ||
              (p.pin_id && String(p.pin_id).includes(q)) ||
              (p.clean_slug && p.clean_slug.toLowerCase().includes(q)) ||
              (p.creator_username && p.creator_username.toLowerCase().includes(q)) ||
              (Array.isArray(p.serp_appearances) && p.serp_appearances.some(a => a.keyword_name && a.keyword_name.toLowerCase().includes(q)))
            );
          }

          const getPinTime = (p) => {
            if (!p || !p.created_at_pinterest) return null;
            const t = new Date(p.created_at_pinterest).getTime();
            return isFinite(t) ? t : null;
          };
          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.saves) || 0) - (Number(a.saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => {
              const av = this.normalizeVelocityVal(a.velocity);
              const bv = this.normalizeVelocityVal(b.velocity);
              if (av === null && bv === null) return (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.saves) || 0) - (Number(a.saves) || 0);
              if (av === null) return 1;
              if (bv === null) return -1;
              return (bv - av) || (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.saves) || 0) - (Number(a.saves) || 0);
            });
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.velocity) || 0) - (Number(a.velocity) || 0));
          } else if (sort === 'age_asc' || sort === 'age_desc') {
            const mult = sort === 'age_asc' ? -1 : 1;
            list.sort((a, b) => {
              const aT = getPinTime(a);
              const bT = getPinTime(b);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return (aT - bT) * mult;
            });
          } else if (sort === 'multiplier') {
            list.sort((a, b) => ((b.serp_appearances && b.serp_appearances.length) || 0) - ((a.serp_appearances && a.serp_appearances.length) || 0));
          } else if (sort === 'rank') {
            list.sort((a, b) => (Number(a.best_rank) || 999) - (Number(b.best_rank) || 999));
          }
          return list;
        },

        paginatedDossierPins() {
          const start = (this.dossierPinsPage - 1) * this.dossierPinsPerPage;
          return this.filteredDossierPins().slice(start, start + this.dossierPinsPerPage);
        },

        totalDossierPinsPages() {
          return Math.max(1, Math.ceil(this.filteredDossierPins().length / this.dossierPinsPerPage));
        },

        prevDossierPinsPage() {
          if (this.dossierPinsPage > 1) this.dossierPinsPage--;
        },

        nextDossierPinsPage() {
          if (this.dossierPinsPage < this.totalDossierPinsPages()) this.dossierPinsPage++;
        },

        filteredDossierArticles() {
          const isOrganic = Boolean(this.dossierData && this.dossierData.summary && this.dossierData.summary.is_organic_vault);
          let list = Array.isArray(this.dossierData && this.dossierData.money_urls) ? [...this.dossierData.money_urls] : [];
          list = list
            .filter(art => art && (isOrganic || art.is_upload_board || (art.clean_slug && art.clean_slug !== '/')))
            .map(art => {
              const pins = Array.isArray(art.pins) ? art.pins : [];
              return { ...art, pins, pins_count: pins.length };
            })
            .filter(art => art.pins.length > 0);

          if (this.dossierStatusFilter === 'active') {
            list = list.filter(art => art.pins.some(p => !p.is_displaced));
          } else if (this.dossierStatusFilter === 'displaced') {
            list = list.filter(art => art.pins.some(p => Boolean(p.is_displaced)));
          }

          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().trim() === selectedKw)) ||
                (Array.isArray(art.pins) && art.pins.some(p => Array.isArray(p.serp_appearances) && p.serp_appearances.some(sa => sa.keyword_name && sa.keyword_name.toLowerCase().trim() === selectedKw)));
            });
          }

          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(art => {
              const kws = art.keywords || art.target_keywords || [];
              return (art.clean_slug && art.clean_slug.toLowerCase().includes(q)) ||
                (art.board_name && art.board_name.toLowerCase().includes(q)) ||
                (art.sample_url && art.sample_url.toLowerCase().includes(q)) ||
                (Array.isArray(art.angles_targeted) && art.angles_targeted.some(ang => ang.toLowerCase().includes(q))) ||
                (Array.isArray(kws) && kws.some(kw => kw && kw.toLowerCase().includes(q))) ||
                (Array.isArray(art.pins) && art.pins.some(p => p.title && p.title.toLowerCase().includes(q)));
            });
          }

          const getEdgeTime = (art, newest) => {
            const direct = newest ? (art.newest_pin_date || art.created_at_pinterest) : art.oldest_pin_date;
            if (direct) {
              const t = new Date(direct).getTime();
              if (isFinite(t)) return t;
            }
            const times = (art.pins || []).map(p => p.created_at_pinterest ? new Date(p.created_at_pinterest).getTime() : null).filter(t => t !== null && isFinite(t));
            if (!times.length) return null;
            return newest ? Math.max(...times) : Math.min(...times);
          };
          const getArtVel = (art) => {
            if (art.daily_velocity !== undefined) return this.normalizeVelocityVal(art.daily_velocity);
            const measured = (art.pins || []).map(p => this.normalizeVelocityVal(p.velocity)).filter(v => v !== null);
            return measured.length > 0 ? measured.reduce((acc, v) => acc + v, 0) : null;
          };
          const getArtG7 = (art) => (art.gains_7d != null ? Number(art.gains_7d) || 0 : (art.pins || []).reduce((acc, p) => acc + Number(p.gains_7d || 0), 0));

          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => {
              const av = getArtVel(a);
              const bv = getArtVel(b);
              if (av === null && bv === null) return getArtG7(b) - getArtG7(a) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0);
              if (av === null) return 1;
              if (bv === null) return -1;
              return (bv - av) || getArtG7(b) - getArtG7(a) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0);
            });
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => getArtG7(b) - getArtG7(a) || getArtVel(b) - getArtVel(a));
          } else if (sort === 'multiplier') {
            list.sort((a, b) => (Number(b.pins_count) || 0) - (Number(a.pins_count) || 0));
          } else if (sort === 'rank') {
            list.sort((a, b) => (Number(a.best_rank) || 999) - (Number(b.best_rank) || 999));
          } else if (sort === 'age_asc' || sort === 'age_desc') {
            const newest = sort === 'age_asc';
            const mult = newest ? -1 : 1;
            list.sort((a, b) => {
              const aT = getEdgeTime(a, newest);
              const bT = getEdgeTime(b, newest);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return (aT - bT) * mult;
            });
          }
          return list;
        },

        paginatedDossierArticles() {
          const start = (this.dossierArticlesPage - 1) * this.dossierArticlesPerPage;
          return this.filteredDossierArticles().slice(start, start + this.dossierArticlesPerPage);
        },

        totalDossierArticlesPages() {
          return Math.max(1, Math.ceil(this.filteredDossierArticles().length / this.dossierArticlesPerPage));
        },

        prevDossierArticlesPage() {
          if (this.dossierArticlesPage > 1) this.dossierArticlesPage--;
        },

        nextDossierArticlesPage() {
          if (this.dossierArticlesPage < this.totalDossierArticlesPages()) this.dossierArticlesPage++;
        },

        filteredDossierAccounts() {
          let list = Array.isArray(this.dossierData && this.dossierData.accounts) ? [...this.dossierData.accounts] : [];
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(acc =>
              (acc.username && acc.username.toLowerCase().includes(q)) ||
              (acc.role_label && acc.role_label.toLowerCase().includes(q)) ||
              (acc.role && acc.role.toLowerCase().includes(q)) ||
              (Array.isArray(acc.sister_domains) && acc.sister_domains.some(sd => sd && sd.domain && sd.domain.toLowerCase().includes(q)))
            );
          }
          return list;
        },

        filteredDossierKeywords() {
          let list = Array.isArray(this.dossierData && this.dossierData.keyword_monopoly) ? [...this.dossierData.keyword_monopoly] : [];
          if (this.dossierStatusFilter === 'active') {
            list = list.filter(kw => (Number(kw.active_slots) || 0) > 0);
          } else if (this.dossierStatusFilter === 'displaced') {
            list = list.filter(kw => (Number(kw.displaced_slots) || 0) > 0);
          }
          const selectedKw = (this.dossierSelectedKeyword || '').toLowerCase().trim();
          if (selectedKw) {
            list = list.filter(kw => kw.keyword_name && kw.keyword_name.toLowerCase().trim() === selectedKw);
          }
          const q = (this.dossierSearch || '').toLowerCase().trim();
          if (q) {
            list = list.filter(kw =>
              (kw.keyword_name && kw.keyword_name.toLowerCase().includes(q)) ||
              (kw.strategy && kw.strategy.toLowerCase().includes(q)) ||
              (kw.top_slot_attribution && kw.top_slot_attribution.title && kw.top_slot_attribution.title.toLowerCase().includes(q)) ||
              (kw.top_slot_attribution && kw.top_slot_attribution.clean_slug && kw.top_slot_attribution.clean_slug.toLowerCase().includes(q))
            );
          }

          const getKwEdge = (kw, newest) => {
            const direct = newest ? kw.newest_pin_date : kw.oldest_pin_date;
            if (direct) {
              const t = new Date(direct).getTime();
              if (isFinite(t)) return t;
            }
            const times = (kw.slots_detail || kw.slots || []).map(s => s.created_at_pinterest ? new Date(s.created_at_pinterest).getTime() : null).filter(t => t !== null && isFinite(t));
            if (!times.length) return null;
            return newest ? Math.max(...times) : Math.min(...times);
          };

          const sort = this.dossierSort || 'saves';
          if (sort === 'saves') {
            list.sort((a, b) => (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          } else if (sort === 'velocity') {
            list.sort((a, b) => {
              const av = this.normalizeVelocityVal(a.daily_velocity);
              const bv = this.normalizeVelocityVal(b.daily_velocity);
              if (av === null && bv === null) return (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0);
              if (av === null) return 1;
              if (bv === null) return -1;
              return (bv - av) || (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0);
            });
          } else if (sort === 'gains_7d') {
            list.sort((a, b) => (Number(b.gains_7d) || 0) - (Number(a.gains_7d) || 0) || (Number(b.daily_velocity) || 0) - (Number(a.daily_velocity) || 0));
          } else if (sort === 'multiplier') {
            list.sort((a, b) => (Number(b.active_slots) || 0) - (Number(a.active_slots) || 0) || (Number(b.displaced_slots) || 0) - (Number(a.displaced_slots) || 0));
          } else if (sort === 'rank') {
            const rankKey = (kw) => (kw.best_rank != null && Number(kw.best_rank) > 0)
              ? Number(kw.best_rank)
              : ((kw.best_vault_rank != null && Number(kw.best_vault_rank) > 0) ? 1000 + Number(kw.best_vault_rank) : 9999);
            list.sort((a, b) => rankKey(a) - rankKey(b));
          } else if (sort === 'age_asc' || sort === 'age_desc') {
            const newest = sort === 'age_asc';
            const mult = newest ? -1 : 1;
            list.sort((a, b) => {
              const aT = getKwEdge(a, newest);
              const bT = getKwEdge(b, newest);
              if (aT === null && bT === null) return 0;
              if (aT === null) return 1;
              if (bT === null) return -1;
              return (aT - bT) * mult;
            });
          }
          return list;
        }`;
}
