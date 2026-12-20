/**
 * Pin Details Client App — Dual Attribution (`Saved by` vs `Official Domain Owner · Claimed`),
 * `Personal Account` Detection & Shared Multi-Tenant Host Guard
 * (`src/ui/pin-details/client-attribution.mjs`, L6 -> L0, 0 SCCs)
 */

import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../../domain/verified-domain-ownership.mjs';

const SHARED_HOSTS_JSON = JSON.stringify(SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY);

export function getPinDetailsClientAttributionMembers() {
  return `        _sharedMultiTenantHosts: new Set(${SHARED_HOSTS_JSON}),

        _isSharedMultiTenantHost(rawHostOrUrl) {
          const raw = String(rawHostOrUrl || '').trim().toLowerCase();
          if (!raw) return false;
          const host = raw
            .replace(/^https?:\\/\\//i, '')
            .split(/[/?#]/)[0]
            .replace(/:\\d+$/, '')
            .replace(/\\.+$/, '')
            .replace(/^www\\./, '');
          if (!host) return false;
          if (this.isPinterestInternalDomain(host)) return true;
          if (this._sharedMultiTenantHosts && this._sharedMultiTenantHosts.has(host)) return true;
          let dotIdx = host.indexOf('.');
          while (dotIdx !== -1) {
            const suffix = host.slice(dotIdx + 1);
            if (this._sharedMultiTenantHosts && this._sharedMultiTenantHosts.has(suffix)) return true;
            dotIdx = host.indexOf('.', dotIdx + 1);
          }
          return /(?:^|\\.)(?:amazon|blogspot|ebay|pinterest)\\.[a-z]{2,3}(?:\\.[a-z]{2})?$/i.test(host);
        },

        isPinDomainSharedHost() {
          if (this.dossier?.domain_summary?.is_linkless) return false;
          if (this.dossier?.domain_summary?.is_shared_host === true || this.dossier?.is_shared_host === true) return true;
          const dom = this.getPinDomain() || this.dossier?.creative?.destination_url || '';
          return dom ? this._isSharedMultiTenantHost(dom) : false;
        },

        _creatorSummaryMatchesSaver() {
          const cs = this.dossier?.creator_summary;
          if (!cs || typeof cs !== 'object') return false;
          const saver = this.getSavedByUsername().toLowerCase();
          if (!saver) return true;
          const csUser = this.cleanHandle(cs.username || '').toLowerCase();
          return !csUser || csUser === saver;
        },

        getSavedByUsername() {
          const cs = this.dossier?.creator_summary;
          const cr = this.dossier?.creative;
          const raw =
            cs?.saved_by_username ||
            this.dossier?.saved_by_username ||
            cr?.pinner_username ||
            cs?.username ||
            cr?.creator_username ||
            cr?.metadata?.pinner?.username ||
            this.getCreatorUsername() ||
            '';
          return this.cleanHandle(raw);
        },

        getSavedByDisplayName() {
          const cs = this.dossier?.creator_summary;
          const cr = this.dossier?.creative;
          const saver = this.getSavedByUsername();
          const raw = cs?.saved_by_display_name || (this._creatorSummaryMatchesSaver() ? cs?.display_name : '') || cr?.metadata?.pinner?.full_name || '';
          return this.decodeText(raw || (saver ? ('@' + saver) : 'Unattributed Creator'));
        },

        getSavedByAvatarUrl() {
          const cs = this.dossier?.creator_summary;
          const cr = this.dossier?.creative;
          return (this._creatorSummaryMatchesSaver() ? cs?.avatar_url : '') || cr?.metadata?.pinner?.image_small_url || '';
        },

        isSavedByRemoved404() {
          const cs = this.dossier?.creator_summary;
          return Boolean(cs?.is_removed_404 === true);
        },

        getSavedByRemovedAt() {
          const cs = this.dossier?.creator_summary;
          return cs?.removed_at || cs?.deleted_at || null;
        },

        formatRemoved404Badge(removedAt) {
          const dt = removedAt ? this.formatShortDate(removedAt) : '';
          return (dt && dt !== '—') ? ('Removed · 404 · ' + dt) : 'Removed · 404';
        },

        _isPersonalAccount422Response(res, data) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.isPersonalAccountRejection === 'function') {
            if (window.PAE.isPersonalAccountRejection(res?.status, data)) return true;
          }
          const status = Number(res?.status || 0);
          if (data?.is_personal_account === true || data?.isPersonalAccount === true) return true;
          if (status !== 422) return false;
          const msg = [data?.error, data?.code, data?.message, data?.account_classification, data?.classification].filter(Boolean).join(' ');
          return /personal|non[_ -]?business/i.test(msg);
        },

        markHandlePersonalAccount(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key) return;
          this.detectedPersonalHandles = { ...(this.detectedPersonalHandles || {}), [key]: true };
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[key]) {
            const nextEnrolled = { ...this.enrolledCreatorsMap };
            delete nextEnrolled[key];
            this.enrolledCreatorsMap = nextEnrolled;
          }
          if (this.watchlistedCreatorsMap && this.watchlistedCreatorsMap[key]) {
            const nextWl = { ...this.watchlistedCreatorsMap };
            delete nextWl[key];
            this.watchlistedCreatorsMap = nextWl;
          }
          const saver = this.getSavedByUsername().toLowerCase();
          const cs = this.dossier?.creator_summary;
          if (saver && saver === key) {
            this.isCreatorWatchlisted = false;
            if (cs && typeof cs === 'object' && !Object.isFrozen(cs)) {
              cs.saved_by_is_personal = true;
              cs.saved_by_is_tracked = false;
              if (this._creatorSummaryMatchesSaver()) {
                cs.is_personal_account = true;
                cs.is_owned = false;
                cs.is_watchlisted = false;
                cs.watchlist_status = 'not_watched';
              }
            }
          }
          if (cs?.origin_creator && typeof cs.origin_creator === 'object' && this.cleanHandle(cs.origin_creator.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
            cs.origin_creator = { ...cs.origin_creator, is_personal_account: true, is_tracked_in_workspace: false, is_tracked: false, is_watchlisted: false };
          }
          const ds = this.dossier?.domain_summary;
          if (cs?.official_domain_owner && typeof cs.official_domain_owner === 'object' && this.cleanHandle(cs.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
            cs.official_domain_owner = { ...cs.official_domain_owner, is_personal_account: true, is_tracked_in_workspace: false, is_tracked: false, is_watchlisted: false };
          }
          if (ds?.official_domain_owner && typeof ds.official_domain_owner === 'object' && this.cleanHandle(ds.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(ds)) {
            ds.official_domain_owner = { ...ds.official_domain_owner, is_personal_account: true, is_tracked_in_workspace: false, is_tracked: false, is_watchlisted: false };
          }
          if (ds?.official_owner_username && this.cleanHandle(ds.official_owner_username).toLowerCase() === key && !Object.isFrozen(ds)) {
            ds.official_owner_is_personal = true;
          }
        },

        markHandleEnrolled(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key || this.isHandlePersonalAccount(key)) return;
          this.enrolledCreatorsMap = { ...(this.enrolledCreatorsMap || {}), [key]: true };
          const saver = this.getSavedByUsername().toLowerCase();
          const cs = this.dossier?.creator_summary;
          if (saver && saver === key && cs && typeof cs === 'object' && !Object.isFrozen(cs)) {
            cs.saved_by_is_tracked = true;
            if (this._creatorSummaryMatchesSaver()) cs.is_owned = true;
          }
          if (cs?.origin_creator && typeof cs.origin_creator === 'object' && this.cleanHandle(cs.origin_creator.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
            cs.origin_creator = { ...cs.origin_creator, is_tracked_in_workspace: true, is_tracked: true, is_personal_account: false };
          }
          const ds = this.dossier?.domain_summary;
          if (cs?.official_domain_owner && typeof cs.official_domain_owner === 'object' && this.cleanHandle(cs.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(cs)) {
            cs.official_domain_owner = { ...cs.official_domain_owner, is_tracked_in_workspace: true, is_tracked: true, is_personal_account: false };
          }
          if (ds?.official_domain_owner && typeof ds.official_domain_owner === 'object' && this.cleanHandle(ds.official_domain_owner.username || '').toLowerCase() === key && !Object.isFrozen(ds)) {
            ds.official_domain_owner = { ...ds.official_domain_owner, is_tracked_in_workspace: true, is_tracked: true, is_personal_account: false };
          }
        },

        _syncPersonalAccountFromVisualFeed(feedUser) {
          const u = feedUser || this.visualFeedUser;
          if (!u || typeof u !== 'object') return;
          const isPers = Boolean(
            u.is_personal_account === true ||
            u.isPersonalAccount === true ||
            String(u.account_type || '').toLowerCase() === 'personal' ||
            u.is_business === false
          );
          if (!isPers) return;
          const key = this.cleanHandle(u.username || this.visualFeedUsername || '').toLowerCase();
          if (key) this.markHandlePersonalAccount(key);
        },

        _rawOriginCreatorObject() {
          const cs = this.dossier?.creator_summary;
          const cr = this.dossier?.creative;
          if (cs?.origin_creator && typeof cs.origin_creator === 'object') return cs.origin_creator;
          const rawHandle = this.cleanHandle(cs?.origin_creator_username || cr?.origin_creator_username || '');
          if (!rawHandle) return null;
          return {
            username: rawHandle,
            full_name: cr?.metadata?.origin_pinner?.full_name || cr?.metadata?.native_creator?.full_name || '',
            avatar_url: cr?.metadata?.origin_pinner?.image_small_url || cr?.metadata?.native_creator?.image_small_url || '',
            is_tracked_in_workspace: Boolean(cs?.is_owned && this.cleanHandle(cs?.username || '').toLowerCase() === rawHandle.toLowerCase()),
            is_personal_account: Boolean(cr?.metadata?.origin_pinner?.is_personal_account || cr?.metadata?.native_creator?.is_personal_account)
          };
        },

        isHandlePersonalAccount(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key) return false;
          if (this.detectedPersonalHandles && this.detectedPersonalHandles[key] === true) return true;
          const feedUser = this.visualFeedUser;
          const feedKey = this.cleanHandle(feedUser?.username || this.visualFeedUsername || '').toLowerCase();
          if (feedKey && feedKey === key && feedUser && (
            feedUser.is_personal_account === true ||
            feedUser.isPersonalAccount === true ||
            String(feedUser.account_type || '').toLowerCase() === 'personal' ||
            feedUser.is_business === false
          )) {
            return true;
          }
          const saver = this.getSavedByUsername().toLowerCase();
          if (saver && key === saver) {
            const cs = this.dossier?.creator_summary;
            if (
              cs?.saved_by_is_personal === true ||
              (this._creatorSummaryMatchesSaver() && cs?.is_personal_account === true) ||
              this.dossier?.saved_by_is_personal === true ||
              this.dossier?.creative?.saved_by_is_personal === true ||
              this.dossier?.creative?.metadata?.pinner?.is_personal_account === true
            ) {
              return true;
            }
          }
          const rawOrigin = this._rawOriginCreatorObject();
          if (rawOrigin && this.cleanHandle(rawOrigin.username || '').toLowerCase() === key && rawOrigin.is_personal_account === true) {
            return true;
          }
          const rawOwner = this._rawOfficialDomainOwnerObject();
          if (rawOwner && this.cleanHandle(rawOwner.username || '').toLowerCase() === key && rawOwner.is_personal_account === true) {
            return true;
          }
          return false;
        },

        isSavedByPersonalAccount() {
          const cs = this.dossier?.creator_summary;
          if (
            cs?.saved_by_is_personal === true ||
            (this._creatorSummaryMatchesSaver() && cs?.is_personal_account === true) ||
            this.dossier?.saved_by_is_personal === true ||
            this.dossier?.creative?.saved_by_is_personal === true ||
            this.dossier?.creative?.metadata?.pinner?.is_personal_account === true
          ) {
            return true;
          }
          const saver = this.getSavedByUsername();
          return saver ? this.isHandlePersonalAccount(saver) : false;
        },

        isHandleTrackedInWorkspace(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key || this.isHandlePersonalAccount(key)) return false;
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[key] === true) return true;
          const cs = this.dossier?.creator_summary;
          const saver = this.getSavedByUsername().toLowerCase();
          if (saver && key === saver) {
            if (typeof cs?.saved_by_is_tracked === 'boolean') return cs.saved_by_is_tracked;
            if (typeof this.dossier?.saved_by_is_tracked === 'boolean') return this.dossier.saved_by_is_tracked;
            if (cs?.is_owned === true && this._creatorSummaryMatchesSaver()) return true;
          }
          const rawOrigin = this._rawOriginCreatorObject();
          if (rawOrigin && this.cleanHandle(rawOrigin.username || '').toLowerCase() === key) {
            if (rawOrigin.is_tracked_in_workspace === true || rawOrigin.is_tracked === true || rawOrigin.is_owned === true) return true;
          }
          const rawOwner = this._rawOfficialDomainOwnerObject();
          if (rawOwner && this.cleanHandle(rawOwner.username || '').toLowerCase() === key) {
            if (rawOwner.is_tracked_in_workspace === true || rawOwner.is_tracked === true || rawOwner.is_owned === true) return true;
          }
          if (cs?.is_owned === true && this.cleanHandle(cs?.username || '').toLowerCase() === key) return true;
          return false;
        },

        isSavedByTracked() {
          const saver = this.getSavedByUsername();
          if (!saver) return false;
          return this.isHandleTrackedInWorkspace(saver);
        },

        canOpenCreatorStudioFor(handle) {
          const clean = this.cleanHandle(handle || '');
          if (!clean) return false;
          return !this.isHandlePersonalAccount(clean) && this.isHandleTrackedInWorkspace(clean);
        },

        isHandleWatchlisted(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key) return false;
          const saver = this.getSavedByUsername().toLowerCase();
          if (saver && key === saver) return Boolean(this.isCreatorWatchlisted);
          if (this.watchlistedCreatorsMap && Object.prototype.hasOwnProperty.call(this.watchlistedCreatorsMap, key)) {
            return Boolean(this.watchlistedCreatorsMap[key]);
          }
          const rawOrigin = this._rawOriginCreatorObject();
          if (rawOrigin && this.cleanHandle(rawOrigin.username || '').toLowerCase() === key && typeof rawOrigin.is_watchlisted === 'boolean') {
            return rawOrigin.is_watchlisted;
          }
          const rawOwner = this._rawOfficialDomainOwnerObject();
          if (rawOwner && this.cleanHandle(rawOwner.username || '').toLowerCase() === key && typeof rawOwner.is_watchlisted === 'boolean') {
            return rawOwner.is_watchlisted;
          }
          return false;
        },

        isHandleWatchlistBusy(handle) {
          const key = this.cleanHandle(handle || '').toLowerCase();
          if (!key) return false;
          const saver = this.getSavedByUsername().toLowerCase();
          if (saver && key === saver && this.isCreatorWatchlistBusy) return true;
          return Boolean(this.creatorWatchlistBusyMap && this.creatorWatchlistBusyMap[key]);
        },

        getDistinctOriginCreator() {
          if (!this.dossier) return null;
          const raw = this._rawOriginCreatorObject();
          if (!raw || typeof raw !== 'object') return null;
          const username = this.cleanHandle(raw.username || '');
          if (!username) return null;
          const saver = this.getSavedByUsername();
          if (saver && username.toLowerCase() === saver.toLowerCase()) return null;
          const isPersonal = Boolean(raw.is_personal_account) || this.isHandlePersonalAccount(username);
          const followerRaw = raw.follower_count ?? raw.followerCount;
          const followerNum = (followerRaw !== null && followerRaw !== undefined && followerRaw !== '') ? Number(followerRaw) : null;
          return {
            username,
            full_name: this.decodeText(raw.full_name || raw.fullName || raw.display_name || ''),
            avatar_url: raw.avatar_url || '',
            follower_count: (followerNum !== null && Number.isFinite(followerNum)) ? followerNum : null,
            is_verified_merchant: Boolean(raw.is_verified_merchant ?? raw.isVerifiedMerchant),
            is_tracked_in_workspace: !isPersonal && this.isHandleTrackedInWorkspace(username),
            is_personal_account: isPersonal,
            is_removed_404: Boolean(raw.is_removed_404 === true),
            removed_at: raw.removed_at || raw.deleted_at || null
          };
        },

        hasDistinctOriginCreator() {
          return Boolean(this.getDistinctOriginCreator()?.username);
        },

        _rawOfficialDomainOwnerObject() {
          const cs = this.dossier?.creator_summary;
          const ds = this.dossier?.domain_summary;
          const cr = this.dossier?.creative;
          if (cs?.official_domain_owner && typeof cs.official_domain_owner === 'object') return cs.official_domain_owner;
          if (ds?.official_domain_owner && typeof ds.official_domain_owner === 'object') return ds.official_domain_owner;
          if (this.dossier?.official_domain_owner && typeof this.dossier.official_domain_owner === 'object') return this.dossier.official_domain_owner;
          if (ds?.official_owner_username && ds?.official_owner_verified !== false) {
            return {
              username: ds.official_owner_username,
              full_name: ds.official_owner_full_name || '',
              follower_count: null,
              is_verified_merchant: false,
              is_tracked_in_workspace: Boolean(ds.official_owner_is_tracked),
              is_personal_account: Boolean(ds.official_owner_is_personal)
            };
          }
          const metaOwner =
            cr?.domain_official_user ||
            cr?.metadata?.domain_official_user ||
            this.dossier?.metadata?.domain_official_user ||
            this.dossier?.pin?.metadata?.domain_official_user ||
            null;
          return (metaOwner && typeof metaOwner === 'object') ? metaOwner : null;
        },

        getOfficialDomainOwner() {
          if (!this.dossier || this.dossier?.domain_summary?.is_linkless || this.isPinDomainSharedHost()) return null;
          const raw = this._rawOfficialDomainOwnerObject();
          if (!raw || typeof raw !== 'object') return null;
          const username = this.cleanHandle(raw.username || '');
          if (!username) return null;
          const isPersonal = Boolean(raw.is_personal_account) || this.isHandlePersonalAccount(username);
          const followerRaw = raw.follower_count ?? raw.followerCount;
          const followerNum = (followerRaw !== null && followerRaw !== undefined && followerRaw !== '') ? Number(followerRaw) : null;
          const out = {
            username,
            full_name: this.decodeText(raw.full_name || raw.fullName || raw.display_name || ''),
            follower_count: (followerNum !== null && Number.isFinite(followerNum)) ? followerNum : null,
            is_verified_merchant: Boolean(raw.is_verified_merchant ?? raw.isVerifiedMerchant),
            is_tracked_in_workspace: !isPersonal && Boolean((this.enrolledCreatorsMap && this.enrolledCreatorsMap[username.toLowerCase()] === true) || raw.is_tracked_in_workspace === true || raw.is_tracked === true || raw.is_owned === true),
            is_personal_account: isPersonal
          };
          if (raw.is_removed_404 !== undefined || raw.removed_at !== undefined || raw.deleted_at !== undefined) {
            out.is_removed_404 = Boolean(raw.is_removed_404 === true);
            out.removed_at = raw.removed_at || raw.deleted_at || null;
          }
          return out;
        },

        isOfficialDomainOwnerRemoved404() {
          const owner = this.getOfficialDomainOwner();
          return Boolean(owner?.is_removed_404 === true);
        },

        getOfficialDomainOwnerRemovedAt() {
          const owner = this.getOfficialDomainOwner();
          return owner?.removed_at || null;
        },

        hasDistinctOfficialDomainOwner() {
          const owner = this.getOfficialDomainOwner();
          if (!owner || !owner.username) return false;
          const saver = this.getSavedByUsername();
          if (!saver) return true;
          return owner.username.toLowerCase() !== saver.toLowerCase();
        }`;
}
