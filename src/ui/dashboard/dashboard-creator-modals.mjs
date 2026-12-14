/**
 * Creator Hub Modals & Unenrolled Preview State (`src/ui/dashboard/dashboard-creator-modals.mjs`)
 *
 * Consolidates:
 * - Unenrolled / Personal Account Preview & Not-In-Workspace View (`renderCreatorPreviewState`)
 * - Assign Existing Creators to Campaign modal (`renderCreatorsAssignModal`)
 * - Remove Creator confirmation modal with Personal Watchlist isolation opt-in (`renderRemoveCreatorModal`)
 */

export function renderCreatorPreviewState() {
  const avatarExpr = 'safeImg(creatorPreviewState.creator?.avatar_url || creatorPreviewState.creator?.image_medium_url || creatorPreviewState.creator?.image_xlarge_url)';
  return `      <!-- VIEW B-PREVIEW: UNENROLLED / PERSONAL ACCOUNT PREVIEW & NOT-FOUND -->
      <template x-if="!activeCreator && creatorPreviewState">
        <div class="space-y-6">
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <button type="button" @click="closeCreatorProfile()"
                    class="inline-flex items-center gap-2 text-xs font-semibold pae-muted hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer self-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-lg">
              <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
              <span>Back to Creators</span>
            </button>

            <div class="flex items-center gap-2 flex-wrap">
              <template x-if="creatorPreviewState.status === 'preview'">
                <button type="button" @click="openCreatorVisualFeed(creatorPreviewState.username)" class="pae-btn h-9 px-3 font-semibold">
                  <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Quick Peek 50</span>
                </button>
              </template>
              <a :href="externalPinterestProfileUrl(creatorPreviewState.username)" target="_blank" rel="noopener noreferrer" class="pae-btn h-9 px-3 font-semibold">
                <span>Pinterest</span>
                <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </a>
              <template x-if="creatorPreviewState.status === 'preview' && !creatorPreviewState.is_personal_account && creatorPreviewState.can_track_creator">
                <div class="inline-flex items-center gap-1.5 flex-wrap">
                  <template x-if="getVisualFeedFolders().length > 0">
                    <select x-model="previewTrackFolderId" aria-label="Target campaign" class="pae-input h-9 px-2.5 font-medium max-w-[180px]">
                      <template x-for="f in getVisualFeedFolders()" :key="'prev-f-' + f.id">
                        <option :value="String(f.id)" x-text="decodeText(f.name || ('Campaign #' + f.id))"></option>
                      </template>
                    </select>
                  </template>
                  <button type="button" @click="enrollPreviewCreator()" :disabled="isEnrollingPreviewCreator" class="pae-btn-pri h-9 px-4 disabled:opacity-50">
                    <i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span x-text="isEnrollingPreviewCreator ? 'Enrolling...' : '+ Track Creator'">+ Track Creator</span>
                  </button>
                </div>
              </template>
            </div>
          </div>

          <template x-if="creatorPreviewState.status === 'preview'">
            <div class="space-y-6">
              <div class="pae-card p-5 sm:p-6 space-y-4">
                <div class="flex items-start gap-4 min-w-0">
                  <template x-if="${avatarExpr}">
                    <img :src="${avatarExpr}" alt="" class="h-14 w-14 rounded-2xl object-cover border pae-border shrink-0 bg-slate-100 dark:bg-slate-800" />
                  </template>
                  <template x-if="!${avatarExpr}">
                    <div class="h-14 w-14 rounded-2xl border pae-border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-bold text-lg shrink-0"
                         x-text="cleanHandle(creatorPreviewState.username).slice(0, 1).toUpperCase() || '?'"></div>
                  </template>

                  <div class="space-y-1.5 min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <h1 class="text-xl sm:text-2xl font-bold tracking-tight pae-text truncate"
                          x-text="decodeText(creatorPreviewState.creator?.display_name || creatorPreviewState.creator?.full_name || cleanHandle(creatorPreviewState.username))"></h1>
                      <template x-if="creatorPreviewState.is_personal_account">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60">Personal Account</span>
                      </template>
                      <template x-if="!creatorPreviewState.is_personal_account">
                        <span class="pae-badge rounded-md font-semibold">Preview Only · Not Enrolled</span>
                      </template>
                    </div>
                    <div class="flex flex-wrap items-center gap-2 text-xs pae-muted pae-num">
                      <span class="text-slate-700 dark:text-slate-300" x-text="'@' + cleanHandle(creatorPreviewState.username)"></span>
                      <template x-if="creatorPreviewState.creator?.follower_count != null">
                        <span class="inline-flex items-center gap-2"><span>·</span><span x-text="formatNumber(creatorPreviewState.creator.follower_count) + ' followers'"></span></span>
                      </template>
                      <template x-if="creatorPreviewState.creator?.monthly_reach != null">
                        <span class="inline-flex items-center gap-2"><span>·</span><span x-text="formatCeilingMetric(creatorPreviewState.creator.monthly_reach) + ' audience'"></span></span>
                      </template>
                      <template x-if="creatorPreviewState.creator?.total_pins != null">
                        <span class="inline-flex items-center gap-2"><span>·</span><span x-text="formatNumber(creatorPreviewState.creator.total_pins) + ' pins'"></span></span>
                      </template>
                    </div>
                    <template x-if="creatorPreviewState.creator?.bio">
                      <p class="text-xs pae-muted max-w-2xl line-clamp-2" x-text="decodeText(creatorPreviewState.creator.bio)"></p>
                    </template>
                  </div>
                </div>

                <div class="pae-panel p-3.5 text-xs text-slate-600 dark:text-slate-300">
                  <template x-if="creatorPreviewState.is_personal_account">
                    <p>Personal Pinterest accounts are read-only previews and cannot be enrolled for creator tracking or daily pin monitoring.</p>
                  </template>
                  <template x-if="!creatorPreviewState.is_personal_account">
                    <p>This business account is not enrolled in your workspace yet. Use + Track Creator to unlock full Account Studio history, boards intelligence, and daily pin velocity tracking.</p>
                  </template>
                </div>
              </div>

              <div class="pae-card p-5 space-y-4">
                <div class="flex items-center justify-between gap-2">
                  <div>
                    <h2 class="text-sm font-semibold pae-text">Latest Public Pins Preview</h2>
                    <p class="text-xs pae-muted">Live public sample from Pinterest without workspace enrollment.</p>
                  </div>
                  <span class="pae-badge pae-num px-2.5 py-1 rounded-lg text-xs font-semibold" x-text="(creatorPreviewState.pins || []).length + ' pins'"></span>
                </div>
                <template x-if="(creatorPreviewState.pins || []).length === 0">
                  <div class="py-10 text-center text-xs pae-muted">No recent public pins returned for this account.</div>
                </template>
                <template x-if="(creatorPreviewState.pins || []).length > 0">
                  <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                    <template x-for="(p, idx) in (creatorPreviewState.pins || []).slice(0, 25)" :key="(p.pin_id || p.id || 'prev') + '-' + idx">
                      <div class="pae-surface rounded-xl overflow-hidden flex flex-col">
                        <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 overflow-hidden">
                          <img :src="safeImg(resolveHdImageUrl(p.image_hd_url || p.image_large_url || p.image_url))" :alt="decodeText(p.title || 'Pin')" loading="lazy" class="w-full h-full object-cover" @error="window.handlePinImgError && window.handlePinImgError($el)" />
                          <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-slate-950/85 to-transparent p-2 flex items-center justify-between text-[10px] pae-num text-white">
                            <span class="font-semibold" x-text="formatNumber(p.saves ?? p.save_count) + ' saves'"></span>
                            <template x-if="p.created_at_pinterest || p.created_at"><span x-text="formatUniversalAge(p.created_at_pinterest || p.created_at)"></span></template>
                          </div>
                        </div>
                        <div class="p-2.5 flex-1 flex flex-col justify-between gap-1.5">
                          <a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.pin_id || p.id) + '/')" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold pae-text hover:underline line-clamp-2" x-text="decodeText(p.title || 'Untitled Pin')"></a>
                          <div class="flex items-center justify-between text-[10px] font-mono pae-muted">
                            <span class="truncate max-w-[110px]" x-text="p.domain || 'Pinterest'"></span>
                            <template x-if="p.in_workspace_db === true"><a :href="pinDossierHref(p)" class="text-slate-700 dark:text-slate-300 hover:underline font-semibold">Dossier</a></template>
                            <template x-if="p.in_workspace_db !== true"><a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.pin_id || p.id) + '/')" target="_blank" rel="noopener noreferrer" class="hover:underline">Pinterest</a></template>
                          </div>
                        </div>
                      </div>
                    </template>
                  </div>
                </template>
              </div>
            </div>
          </template>

          <template x-if="creatorPreviewState.status === 'not_found'">
            <div class="pae-card p-8 text-center max-w-xl mx-auto space-y-4">
              <div class="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 border pae-border text-slate-600 dark:text-slate-300 flex items-center justify-center mx-auto">
                <i data-lucide="user-x" class="w-5 h-5" aria-hidden="true"></i>
              </div>
              <div class="space-y-1.5">
                <h1 class="text-lg font-bold pae-text" x-text="'@' + cleanHandle(creatorPreviewState.username) + ' is not in this workspace'"></h1>
                <p class="text-xs pae-muted" x-text="creatorPreviewState.message || 'This Pinterest handle is not tracked or visible in the active workspace.'"></p>
              </div>
              <div class="flex items-center justify-center gap-2 flex-wrap pt-1">
                <button type="button" @click="closeCreatorProfile()" class="pae-btn px-4 py-2 font-semibold">Back to Creators</button>
                <button type="button" @click="openAddCompetitorModal(); newCompetitorHandle = cleanHandle(creatorPreviewState.username)" class="pae-btn-pri px-4 py-2">Track Creator</button>
              </div>
            </div>
          </template>
        </div>
      </template>`;
}

export function renderCreatorsAssignModal() {
  return `  <!-- Modal: Assign Existing Creators to Campaign -->
  <div x-show="isAssignExistingCreatorModalOpen" x-cloak class="pae-backdrop z-50 flex items-center justify-center p-4" @keydown.escape.window="closeAssignExistingCreatorModal()">
    <div class="pae-card relative w-full max-w-xl shadow-2xl p-5 space-y-4 max-h-[85vh] flex flex-col" role="dialog" aria-modal="true" aria-label="Assign Creators to Campaign" @click.outside="closeAssignExistingCreatorModal()">
      <div class="flex items-center justify-between border-b pae-border pb-3 shrink-0">
        <div class="flex items-center gap-2.5">
          <div class="h-9 w-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center">
            <i data-lucide="user-check" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 class="text-sm font-semibold pae-text">Assign Creators to Campaign</h3>
            <p class="text-xs pae-muted">Link creators from your catalog to monitor in this campaign.</p>
          </div>
        </div>
        <button type="button" @click="closeAssignExistingCreatorModal()" aria-label="Close assign creators modal" class="pae-icon-btn border-0 bg-transparent p-1.5 rounded-lg">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="relative shrink-0">
        <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true"></i>
        <input type="text" x-model="assignCreatorSearch" @input.debounce.250ms="fetchAssignCatalogCreators(assignCreatorSearch)"
               aria-label="Search creators catalog" placeholder="Search creators by username or display name..." class="pae-input w-full pl-9 pr-3 py-2" />
      </div>

      <div class="flex-1 overflow-y-auto space-y-2 pr-1 min-h-[220px]">
        <template x-if="isAssignExistingCreatorModalOpen && isLoadingAssignCatalog">
          <div class="py-8 text-center text-xs pae-muted font-mono">Loading creator catalog...</div>
        </template>
        <template x-if="isAssignExistingCreatorModalOpen && !isLoadingAssignCatalog">
          <div class="space-y-2">
            <template x-for="c in (assignCatalogCreators || []).filter(comp => !assignCreatorSearch.trim() || (comp.username && comp.username.toLowerCase().includes(assignCreatorSearch.toLowerCase().replace('@', ''))) || (comp.display_name && comp.display_name.toLowerCase().includes(assignCreatorSearch.toLowerCase()))).slice(0, 100)" :key="c.id || c.username">
              <div class="p-2.5 rounded-xl border pae-border flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                <div class="flex items-center gap-2.5 min-w-0">
                  <template x-if="safeImg(c.avatar_url)">
                    <img :src="safeImg(c.avatar_url)" alt="" class="w-8 h-8 rounded-full object-cover shrink-0 border pae-border" />
                  </template>
                  <template x-if="!safeImg(c.avatar_url)">
                    <div class="w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-semibold text-xs shrink-0"><span x-text="(c.username || '?')[0].toUpperCase()"></span></div>
                  </template>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 truncate">
                      <span class="text-xs font-semibold pae-text truncate" x-text="decodeText(c.display_name || c.username)"></span>
                      <span class="text-[11px] pae-num pae-muted truncate" x-text="'@' + cleanHandle(c.username)"></span>
                    </div>
                    <div class="text-[10px] pae-num pae-muted">
                      <span x-text="formatCeilingMetric(c.monthly_reach) + ' audience'"></span><span> · </span><span x-text="formatNumber(c.total_pins || 0) + ' pins'"></span>
                    </div>
                  </div>
                </div>
                <button type="button" @click="assignCreatorToFolder(c.competitor_id || c.id || c.username, scopedFolderId)"
                        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                        :class="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId) ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800'">
                  <span x-show="isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1"><i data-lucide="check" class="w-3 h-3" aria-hidden="true"></i><span>Linked</span></span>
                  <span x-show="!isCreatorInFolder(c.competitor_id || c.id || c.username, scopedFolderId)" class="inline-flex items-center gap-1"><i data-lucide="plus" class="w-3 h-3" aria-hidden="true"></i><span>Link</span></span>
                </button>
              </div>
            </template>
            <div x-show="!assignCatalogCreators || assignCatalogCreators.length === 0" class="py-8 text-center text-xs pae-muted">No matching creators found in catalog.</div>
          </div>
        </template>
      </div>

      <div class="flex items-center justify-between border-t pae-border pt-3 shrink-0">
        <span class="text-xs pae-muted pae-num" x-text="((folderCreatorMap[scopedFolderId] ? folderCreatorMap[scopedFolderId].size : (scopedFolderCreatorIds ? scopedFolderCreatorIds.size : 0)) || 0) + ' creators linked'"></span>
        <button type="button" @click="closeAssignExistingCreatorModal()" class="pae-btn-pri px-3.5 py-1.5">Done</button>
      </div>
    </div>
  </div>`;
}

export function renderRemoveCreatorModal() {
  return `  <!-- Modal: Confirm Unscoped Creator Removal (Personal Watchlist Isolated by Default) -->
  <div x-show="isRemoveCreatorModalOpen" x-cloak class="pae-backdrop z-50 flex items-center justify-center p-4" @keydown.escape.window="closeRemoveCreatorModal()">
    <div class="pae-card relative w-full max-w-md shadow-2xl p-6 space-y-4" role="dialog" aria-modal="true" aria-labelledby="pae-remove-creator-title" aria-describedby="pae-remove-creator-desc" @click.outside="closeRemoveCreatorModal()">
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-start gap-3">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border pae-border flex items-center justify-center shrink-0">
            <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
          </div>
          <div>
            <h3 id="pae-remove-creator-title" class="text-sm font-semibold pae-text">Remove Creator</h3>
            <p id="pae-remove-creator-desc" class="text-xs text-slate-600 dark:text-slate-400 mt-1"
               x-text="'Remove @' + (removeCreatorTarget?.username || removeCreatorTarget?.numericId || '') + ' from your Creators workspace? Campaign links and tracked pins in this workspace will be unlinked.'"></p>
          </div>
        </div>
        <button type="button" @click="closeRemoveCreatorModal()" aria-label="Close remove creator modal" class="pae-icon-btn border-0 bg-transparent p-1.5 rounded-lg">
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <label for="pae-remove-creator-watchlist" class="pae-panel flex items-start gap-2.5 p-3.5 cursor-pointer">
        <input id="pae-remove-creator-watchlist" type="checkbox" x-model="removeCreatorAlsoFromWatchlist" aria-describedby="pae-remove-creator-watchlist-hint"
               class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-slate-500 cursor-pointer" />
        <span class="text-xs">
          <span class="font-semibold pae-text block">Also remove from Personal Watchlist</span>
          <span id="pae-remove-creator-watchlist-hint" class="text-[11px] pae-muted block mt-0.5">Leave unchecked to keep this creator in your Personal Watchlist.</span>
        </span>
      </label>

      <div class="pt-2 border-t pae-border flex items-center justify-end gap-2">
        <button type="button" @click="closeRemoveCreatorModal()" :disabled="isRemovingCreator" class="pae-btn px-4 py-2 font-semibold disabled:opacity-50">Cancel</button>
        <button type="button" @click="confirmRemoveCreator()" :disabled="isRemovingCreator" class="pae-btn-pri px-4 py-2 disabled:opacity-50">
          <span x-text="isRemovingCreator ? 'Removing...' : 'Remove Creator'">Remove Creator</span>
        </button>
      </div>
    </div>
  </div>`;
}
