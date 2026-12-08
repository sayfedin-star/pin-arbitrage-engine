/**
 * Campaign Folders Client App — Campaign CRUD, Shortlink & Visual Feed Mixin
 * Inherits `formatNumber`, `formatUniversalAge`, and visual feed handlers from `window.PAE`.
 */
export function getFoldersClientHelperMembers() {
  return `        ...window.PAE.createVisualFeedMixin(),

        async createFolder() {
          if (!this.newFolderName.trim()) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: this.newFolderName.trim(),
                description: this.newFolderDesc.trim(),
                color: this.newFolderColor,
                icon: 'folder'
              })
            });
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.openNewFolderModal = false;
              this.newFolderName = '';
              this.newFolderDesc = '';
              this.showToast('Campaign created', 'success');
              if (data.folder?.id) {
                window.location.href = '/campaigns/' + data.folder.id;
              } else {
                await this.loadFolders();
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to create campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error creating campaign: ' + e.message, 'error');
          }
        },

        confirmDeleteFolder(id) {
          this.deleteModalFolderId = id;
        },

        async executeDeleteFolder() {
          const id = this.deleteModalFolderId;
          if (!id) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + id, { method: 'DELETE' });
            if (res.ok) {
              this.foldersList = this.foldersList.filter((f) => String(f.id) !== String(id));
              this.deleteModalFolderId = null;
              this.showToast('Campaign deleted', 'success');
              if (String(this.activeFolderId) === String(id)) {
                window.location.href = '/campaigns';
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to delete campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error deleting campaign: ' + e.message, 'error');
          }
        },

        async resolveShortlinkSearch(url) {
          if (!url) return;
          try {
            const res = await window.apiFetch('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url), { timeout: 8000 });
            if (!res.ok) return;
            const data = await res.json().catch(() => ({}));
            if (data?.success && data.pin_id) {
              this.searchQuery = String(data.pin_id);
              this.showToast('Resolved pin.it shortlink to Pin #' + data.pin_id, 'success');
            }
          } catch (_) {}
        },

        scrollToSection(id) {
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
              if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth' });
            });
          }
        }`;
}
