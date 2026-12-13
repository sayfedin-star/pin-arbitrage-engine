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
          if (/(?:^|\\.)(?:pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$/i.test(host)) return true;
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
          const raw = cs?.saved_by_display_name || cs?.display_name || cr?.metadata?.pinner?.full_name || '';
          return this.decodeText(raw || (saver ? ('@' + saver) : 'Unattributed Creator'));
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
          if (!key) return;
          this.detectedPersonalHandles = { ...(this.detectedPersonalHandles || {}), [key]: true };
          const saver = this.getSavedByUsername().toLowerCase();
          if (saver && saver === key && this.dossier?.creator_summary) {
            this.dossier.creator_summary.saved_by_is_personal = true;
          }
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
              cs?.is_personal_account === true ||
              this.dossier?.saved_by_is_personal === true ||
              this.dossier?.creative?.saved_by_is_personal === true ||
              this.dossier?.creative?.metadata?.pinner?.is_personal_account === true
            ) {
              return true;
            }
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
            cs?.is_personal_account === true ||
            this.dossier?.saved_by_is_personal === true ||
            this.dossier?.creative?.saved_by_is_personal === true ||
            this.dossier?.creative?.metadata?.pinner?.is_personal_account === true
          ) {
            return true;
          }
          const saver = this.getSavedByUsername();
          return saver ? this.isHandlePersonalAccount(saver) : false;
        },

        isSavedByTracked() {
          const cs = this.dossier?.creator_summary;
          return Boolean(cs?.saved_by_is_tracked === true || cs?.is_owned === true || this.dossier?.saved_by_is_tracked === true);
        },

        canOpenCreatorStudioFor(handle) {
          const clean = this.cleanHandle(handle || '');
          if (!clean) return false;
          return !this.isHandlePersonalAccount(clean);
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
              is_tracked_in_workspace: false,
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
          const followerRaw = raw.follower_count ?? raw.followerCount;
          const followerNum = (followerRaw !== null && followerRaw !== undefined && followerRaw !== '') ? Number(followerRaw) : null;
          return {
            username,
            full_name: this.decodeText(raw.full_name || raw.fullName || raw.display_name || ''),
            follower_count: (followerNum !== null && Number.isFinite(followerNum)) ? followerNum : null,
            is_verified_merchant: Boolean(raw.is_verified_merchant ?? raw.isVerifiedMerchant),
            is_tracked_in_workspace: Boolean(raw.is_tracked_in_workspace ?? raw.is_owned),
            is_personal_account: Boolean(raw.is_personal_account) || this.isHandlePersonalAccount(username)
          };
        },

        hasDistinctOfficialDomainOwner() {
          const owner = this.getOfficialDomainOwner();
          if (!owner || !owner.username) return false;
          const saver = this.getSavedByUsername();
          if (!saver) return true;
          return owner.username.toLowerCase() !== saver.toLowerCase();
        }`;
}
