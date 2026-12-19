/**
 * src/ui/watchlist/watchlist-client-nav.mjs
 *
 * Pagination getters, Zero-404 navigation helpers, and saved-pin campaign
 * folder assignment actions with `[B5]` count bus emission
 * (composed into `watchlist-client-bulk.mjs`).
 */

export function getWatchlistClientNavJs() {
  return `
    get totalCreatorPages() {
      const sz = Math.max(1, Number(this.creatorPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredCreators.length / sz));
    },

    get paginatedCreators() {
      const sz = Math.max(1, Number(this.creatorPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.creatorPage) || 1), this.totalCreatorPages);
      return this.filteredCreators.slice((page - 1) * sz, page * sz);
    },

    get totalDomainPages() {
      const sz = Math.max(1, Number(this.domainPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredDomains.length / sz));
    },

    get paginatedDomains() {
      const sz = Math.max(1, Number(this.domainPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.domainPage) || 1), this.totalDomainPages);
      return this.filteredDomains.slice((page - 1) * sz, page * sz);
    },

    get totalPinPages() {
      const sz = Math.max(1, Number(this.pinPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredPins.length / sz));
    },

    get paginatedPins() {
      const sz = Math.max(1, Number(this.pinPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.pinPage) || 1), this.totalPinPages);
      return this.filteredPins.slice((page - 1) * sz, page * sz);
    },

    watchlistCreatorMeta(item) {
      const handle = String(item?.entity_key || '').replace(/^@+/, '').trim();
      const isPersonal = item?.creator_is_personal === true || item?.creator_profile_status === 'personal';
      const isRemoved404 = item?.creator_is_removed_404 === true || item?.creator_profile_status === 'removed_404' || item?.creator_deleted_at != null;
      const hasStudio = Boolean(!isPersonal && !isRemoved404 && item?.has_creator_studio === true);
      const opts = {
        tracked: hasStudio,
        has_creator_studio: hasStudio,
        is_personal_account: isPersonal,
        is_removed_404: isRemoved404,
        profile_status: item?.creator_profile_status || null,
        deleted_at: item?.creator_deleted_at ?? null
      };
      if (typeof window !== 'undefined' && typeof window.PAE?.nav?.creatorLinkMeta === 'function') {
        return window.PAE.nav.creatorLinkMeta(handle, opts);
      }
      if (!handle) return { href: '/creators', isExternal: false, target: null, rel: null };
      const href = hasStudio ? ('/creators/@' + encodeURIComponent(handle)) : ('https://www.pinterest.com/' + encodeURIComponent(handle) + '/');
      return { href, isExternal: !hasStudio, target: hasStudio ? null : '_blank', rel: hasStudio ? null : 'noopener noreferrer' };
    },

    watchlistCreatorExternalHref(username) {
      if (typeof window !== 'undefined' && typeof window.PAE?.nav?.creatorHref === 'function') {
        return window.PAE.nav.creatorHref(username, { external: true });
      }
      return this.externalPinterestProfileUrl(username);
    },

    watchlistDomainHref(domain) {
      const dom = String(domain || '').trim();
      if (typeof window !== 'undefined' && typeof window.PAE?.nav?.domainHref === 'function') {
        return window.PAE.nav.domainHref(dom);
      }
      if (!dom || this.isOrganicDomain(dom)) return '/domains?domain_type=linkless';
      return '/domains/' + encodeURIComponent(dom);
    },

    watchlistPinHref(item, queryObj = null) {
      const hasDossier = Boolean(item && (item.pin_has_dossier ?? item.has_dossier));
      const pinId = String(item?.entity_key || item?.pin_id || '').trim();
      if (typeof window !== 'undefined' && typeof window.PAE?.nav?.pinHref === 'function') {
        return window.PAE.nav.pinHref(pinId, {
          hasDossier,
          ...(queryObj ? { query: queryObj } : {})
        });
      }
      if (!pinId) return '#';
      if (!hasDossier) return 'https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/';
      return '/pin/' + encodeURIComponent(pinId) + (queryObj && queryObj.tab ? ('?tab=' + encodeURIComponent(queryObj.tab)) : '');
    },

    watchlistPinIsExternal(item) {
      return !Boolean(item && (item.pin_has_dossier ?? item.has_dossier));
    },

    async openPinCampaignModal(item) {
      if (!item) return;
      this.pinCampaignTarget = item;
      this.showPinCampaignModal = true;
      this.pinCampaignFoldersLoading = true;
      try {
        const res = await this._reqFetch('/api/folders?lite=true', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        this.workspaceFolders = Array.isArray(data.folders) ? data.folders : [];
      } catch (err) {
        this.showToast(err.message || 'Failed to load workspace campaigns', 'error');
      } finally {
        this.pinCampaignFoldersLoading = false;
      }
    },

    closePinCampaignModal() {
      this.showPinCampaignModal = false;
      this.pinCampaignTarget = null;
    },

    async assignSavedPinToFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const fid = Number(folder.id);
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_ids: [String(item.entity_key)], source_type: 'related', source_ref: 'watchlist' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to assign pin to campaign');
        if (!Array.isArray(item.campaigns)) item.campaigns = [];
        if (!item.campaigns.some((c) => Number(c.folder_id) === fid)) {
          item.campaigns = [...item.campaigns, {
            folder_id: fid,
            folder_name: folder.name || ('Campaign #' + folder.id),
            folder_color: folder.color || null,
            source_type: 'related'
          }];
        }
        if (Number.isInteger(fid) && fid > 0 && typeof window !== 'undefined') {
          window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid });
        }
        this.showToast('Added Pin #' + item.entity_key + ' to ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not assign pin to campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    },

    async removeSavedPinFromFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const fid = Number(folder.id);
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins/' + encodeURIComponent(String(item.entity_key)), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to remove pin from campaign');
        if (Array.isArray(item.campaigns)) item.campaigns = item.campaigns.filter((c) => Number(c.folder_id) !== fid);
        if (Number.isInteger(fid) && fid > 0 && typeof window !== 'undefined') {
          window.PAE?.emitCampaignCountsUpdated?.({ folder_id: fid });
        }
        this.showToast('Removed Pin #' + item.entity_key + ' from ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not remove pin from campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    }`;
}
