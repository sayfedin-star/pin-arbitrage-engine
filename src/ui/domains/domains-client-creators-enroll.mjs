/**
 * Domains Client App — Creator Campaign Picker, Quick Peek 50 & Reactive State Sync
 * (`src/ui/domains/domains-client-creators-enroll.mjs`)
 */

export function getDomainsClientCreatorsEnrollMembers() {
  return `        getTrackCreatorFolders() {
          if (Array.isArray(this.folders) && this.folders.length > 0) return this.folders;
          if (typeof this.getVisualFeedFolders === 'function') {
            const vf = this.getVisualFeedFolders();
            if (Array.isArray(vf) && vf.length > 0) return vf;
          }
          return [];
        },

        closeTrackCreatorPicker() {
          this.trackCreatorPickerOpen = false;
          this.trackCreatorPickerHandle = '';
          this.trackCreatorPickerDomain = '';
          this.trackCreatorPickerFolderId = '';
        },

        isPersonalAccountApiRejection(status, data) {
          if (!data || typeof data !== 'object') return false;
          if (data.is_personal_account === true) return true;
          if (String(data.account_classification || '').trim().toLowerCase() === 'personal') return true;
          const text = [data.code, data.error, data.message].filter(Boolean).join(' ');
          return /personal/i.test(text) && (Number(status) === 422 || /personal/i.test(String(data.error || data.code || '')));
        },

        async openCreatorVisualFeed(username, contextOrOpts) {
          const handle = this.cleanHandle(username).toLowerCase();
          if (!handle) return false;
          if (this.isCreatorPersonal(handle)) {
            this.showToast('Quick Peek 50 is unavailable for Pinterest Personal Accounts.', 'warning');
            return false;
          }
          const result = await _vfMixin.openCreatorVisualFeed.call(this, username, contextOrOpts);
          if ((this.visualFeedMeta && this.visualFeedMeta.is_personal_account === true) || /personal\\s+account|personal_account/i.test(String(this.visualFeedError || ''))) {
            this.markCreatorPersonal(handle);
          } else if (this.visualFeedMeta && this.visualFeedMeta.is_enrolled_competitor === true) {
            this.markCreatorEnrolled(handle);
          }
          return result;
        },

        async handleTrackCreatorClick(username, opts = {}) {
          const handle = this.cleanHandle(username).toLowerCase();
          if (!handle) return false;
          if (this.isCreatorPersonal(handle)) return false;
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[handle]) return true;

          const activeFid = Number(this.scopedFolderId || this.selectedFolderId || 0);
          if (Number.isInteger(activeFid) && activeFid > 0) {
            return this.enrollCreatorInCampaign(handle, activeFid);
          }

          let avail = this.getTrackCreatorFolders();
          if (!avail.length && !this._foldersLoadedOnce && typeof this.fetchFolders === 'function') {
            await this.fetchFolders();
            avail = this.getTrackCreatorFolders();
          }
          if (!avail.length) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }

          this.trackCreatorPickerHandle = handle;
          this.trackCreatorPickerDomain = String((opts && opts.domain) || this.dossierDomain || '').trim();
          this.trackCreatorPickerFolderId = String(avail[0].id);
          this.trackCreatorPickerOpen = true;
          this._refreshIcons();
          return true;
        },

        async confirmTrackCreatorPicker() {
          const handle = this.cleanHandle(this.trackCreatorPickerHandle).toLowerCase();
          const fid = Number(this.trackCreatorPickerFolderId || 0);
          if (!handle || !Number.isInteger(fid) || fid <= 0) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }
          const ok = await this.enrollCreatorInCampaign(handle, fid);
          if (ok || (this.personalCreatorsMap && this.personalCreatorsMap[handle])) {
            this.closeTrackCreatorPicker();
          }
          return ok;
        },

        async enrollCreatorInCampaign(username, folderId) {
          const handle = this.cleanHandle(username).toLowerCase();
          const fid = Number(folderId || 0);
          if (!handle || !Number.isInteger(fid) || fid <= 0) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }
          if (this.trackCreatorBusy && this.trackCreatorBusy[handle]) return false;
          this.trackCreatorBusy = { ...(this.trackCreatorBusy || {}), [handle]: true };
          this.trackCreatorSubmitting = true;
          try {
            const fetchFn = (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch);
            const res = await fetchFn('/api/creators', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
              body: JSON.stringify({
                username: handle,
                folder_id: fid,
                is_active: true,
                add_to_watchlist: false
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data && data.success !== false) {
              this.markCreatorEnrolled(handle);
              if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.emitCampaignCountsUpdated === 'function') {
                window.PAE.emitCampaignCountsUpdated({ folder_id: fid, action: 'creator_linked', username: handle });
              }
              this.showToast('Enrolled @' + handle + ' in campaign.', 'success');
              return true;
            }
            if (this.isPersonalAccountApiRejection(res.status, data)) {
              this.markCreatorPersonal(handle);
            }
            this.showToast((data && (data.message || data.error)) || ('Could not track creator (HTTP ' + res.status + ')'), 'error');
            return false;
          } catch (err) {
            this.showToast('Failed to track creator: ' + (err && err.message ? err.message : 'Network error'), 'error');
            return false;
          } finally {
            const copy = { ...(this.trackCreatorBusy || {}) };
            delete copy[handle];
            this.trackCreatorBusy = copy;
            this.trackCreatorSubmitting = false;
            this._refreshIcons();
          }
        },

        _patchCreatorLifecycleAcrossState(key, isTracked, isPersonal) {
          if (Array.isArray(this.domains) && this.domains.length > 0) {
            let domChanged = false;
            const nextDomains = this.domains.map((row) => {
              if (!row) return row;
              let rowChanged = false;
              let nextRow = row;
              if (row.official_owner_username && this.cleanHandle(row.official_owner_username).toLowerCase() === key && (row.official_owner_is_tracked !== isTracked || row.official_owner_is_personal !== isPersonal)) {
                nextRow = { ...nextRow, official_owner_is_tracked: isTracked, official_owner_is_personal: isPersonal };
                rowChanged = true;
              }
              if (Array.isArray(row.sample_accounts_meta) && row.sample_accounts_meta.some((m) => m && this.cleanHandle(m.username).toLowerCase() === key && (m.is_tracked_in_workspace !== isTracked || m.is_personal_account !== isPersonal))) {
                nextRow = {
                  ...nextRow,
                  sample_accounts_meta: row.sample_accounts_meta.map((m) => (
                    m && this.cleanHandle(m.username).toLowerCase() === key
                      ? { ...m, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal }
                      : m
                  ))
                };
                rowChanged = true;
              }
              if (rowChanged) domChanged = true;
              return nextRow;
            });
            if (domChanged) this.domains = this.freezeRows(nextDomains);
          }

          if (this.dossierData && typeof this.dossierData === 'object') {
            const dd = { ...this.dossierData };
            if (dd.official_owner_username && this.cleanHandle(dd.official_owner_username).toLowerCase() === key) {
              dd.official_owner_is_tracked = isTracked;
              dd.official_owner_is_personal = isPersonal;
            }
            if (dd.summary && dd.summary.official_owner_username && this.cleanHandle(dd.summary.official_owner_username).toLowerCase() === key) {
              dd.summary = { ...dd.summary, official_owner_is_tracked: isTracked, official_owner_is_personal: isPersonal };
            }
            if (Array.isArray(dd.accounts)) {
              dd.accounts = this.freezeRows(dd.accounts.map((a) => (
                a && this.cleanHandle(a.username).toLowerCase() === key
                  ? { ...a, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal }
                  : a
              )));
            }
            if (Array.isArray(dd.ranked_pins)) {
              dd.ranked_pins = this.freezeRows(dd.ranked_pins.map((p) => (
                p && this.cleanHandle(p.creator_username).toLowerCase() === key
                  ? { ...p, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                  : p
              )));
            }
            if (Array.isArray(dd.money_urls)) {
              dd.money_urls = this.freezeRows(dd.money_urls.map((u) => {
                if (!u || !Array.isArray(u.pins)) return u;
                if (!u.pins.some((p) => p && this.cleanHandle(p.creator_username).toLowerCase() === key)) return u;
                return {
                  ...u,
                  pins: u.pins.map((p) => (
                    p && this.cleanHandle(p.creator_username).toLowerCase() === key
                      ? { ...p, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                      : p
                  ))
                };
              }));
            }
            if (Array.isArray(dd.keyword_monopoly)) {
              dd.keyword_monopoly = this.freezeRows(dd.keyword_monopoly.map((kw) => {
                if (!kw) return kw;
                const hasSlotMatch = Array.isArray(kw.slots) && kw.slots.some((s) => s && this.cleanHandle(s.creator_username).toLowerCase() === key);
                const hasTopMatch = kw.top_slot_attribution && this.cleanHandle(kw.top_slot_attribution.creator_username).toLowerCase() === key;
                if (!hasSlotMatch && !hasTopMatch) return kw;
                return {
                  ...kw,
                  ...(hasSlotMatch ? {
                    slots: kw.slots.map((s) => (
                      s && this.cleanHandle(s.creator_username).toLowerCase() === key
                        ? { ...s, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                        : s
                    ))
                  } : {}),
                  ...(hasTopMatch ? {
                    top_slot_attribution: {
                      ...kw.top_slot_attribution,
                      creator_is_tracked_in_workspace: isTracked,
                      creator_is_personal_account: isPersonal
                    }
                  } : {})
                };
              }));
            }
            this.dossierData = dd;
          }
        },

        markCreatorPersonal(username) {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key) return;
          this.personalCreatorsMap = { ...(this.personalCreatorsMap || {}), [key]: true };
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[key]) {
            const nextEnrolled = { ...this.enrolledCreatorsMap };
            delete nextEnrolled[key];
            this.enrolledCreatorsMap = nextEnrolled;
          }
          this._patchCreatorLifecycleAcrossState(key, false, true);
        },

        markCreatorEnrolled(username) {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key || (this.personalCreatorsMap && this.personalCreatorsMap[key])) return;
          this.enrolledCreatorsMap = { ...(this.enrolledCreatorsMap || {}), [key]: true };
          this._patchCreatorLifecycleAcrossState(key, true, false);
        }`;
}
