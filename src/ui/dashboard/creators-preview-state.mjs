/**
 * Account Studio — Unenrolled / Personal Account Preview & Not-In-Workspace States
 * (`src/ui/dashboard/creators-preview-state.mjs`)
 *
 * Rendered when direct navigation to `/creators/@handle` receives 404 from
 * `/api/creators/detail` and probes `GET /api/creators/:username/latest-pins`.
 */
export function renderCreatorPreviewState() {
  return `      <!-- VIEW B-PREVIEW: UNENROLLED / PERSONAL ACCOUNT PREVIEW & NOT-FOUND -->
      <template x-if="!activeCreator && creatorPreviewState">
        <div class="space-y-6">
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <button type="button" @click="closeCreatorProfile()"
                    class="inline-flex items-center gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition cursor-pointer self-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded-lg">
              <i data-lucide="arrow-left" class="w-4 h-4" aria-hidden="true"></i>
              <span>Back to Creators</span>
            </button>

            <div class="flex items-center gap-2 flex-wrap">
              <template x-if="creatorPreviewState.status === 'preview'">
                <button type="button" @click="openCreatorVisualFeed(creatorPreviewState.username)"
                        class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                  <i data-lucide="grid-2x2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                  <span>Quick Peek 50</span>
                </button>
              </template>

              <a :href="externalPinterestProfileUrl(creatorPreviewState.username)"
                 target="_blank" rel="noopener noreferrer"
                 class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                <span>Pinterest</span>
                <i data-lucide="external-link" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </a>

              <template x-if="creatorPreviewState.status === 'preview' && !creatorPreviewState.is_personal_account && creatorPreviewState.can_track_creator">
                <div class="inline-flex items-center gap-1.5 flex-wrap">
                  <template x-if="getVisualFeedFolders().length > 0">
                    <select x-model="previewTrackFolderId" aria-label="Target campaign"
                            class="h-9 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 max-w-[180px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                      <template x-for="f in getVisualFeedFolders()" :key="'prev-f-' + f.id">
                        <option :value="String(f.id)" x-text="decodeText(f.name || ('Campaign #' + f.id))"></option>
                      </template>
                    </select>
                  </template>
                  <button type="button" @click="enrollPreviewCreator()" :disabled="isEnrollingPreviewCreator"
                          class="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white px-4 text-xs font-semibold transition disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
                    <i data-lucide="user-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                    <span x-text="isEnrollingPreviewCreator ? 'Enrolling...' : '+ Track Creator'">+ Track Creator</span>
                  </button>
                </div>
              </template>
            </div>
          </div>

          <!-- Status: Preview (Unenrolled Business or Personal Account) -->
          <template x-if="creatorPreviewState.status === 'preview'">
            <div class="space-y-6">
              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
                <div class="flex items-start gap-4 min-w-0">
                  <template x-if="safeImg(creatorPreviewState.creator?.avatar_url || creatorPreviewState.creator?.image_medium_url || creatorPreviewState.creator?.image_xlarge_url)">
                    <img :src="safeImg(creatorPreviewState.creator?.avatar_url || creatorPreviewState.creator?.image_medium_url || creatorPreviewState.creator?.image_xlarge_url)" alt="" class="h-14 w-14 rounded-2xl object-cover border border-slate-200 dark:border-slate-800 shrink-0 bg-slate-100 dark:bg-slate-800" />
                  </template>
                  <template x-if="!safeImg(creatorPreviewState.creator?.avatar_url || creatorPreviewState.creator?.image_medium_url || creatorPreviewState.creator?.image_xlarge_url)">
                    <div class="h-14 w-14 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center font-bold text-lg shrink-0"
                         x-text="cleanHandle(creatorPreviewState.username).slice(0, 1).toUpperCase() || '?'"></div>
                  </template>

                  <div class="space-y-1.5 min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 truncate"
                          x-text="decodeText(creatorPreviewState.creator?.display_name || creatorPreviewState.creator?.full_name || cleanHandle(creatorPreviewState.username))"></h1>
                      <template x-if="creatorPreviewState.is_personal_account">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60">Personal Account</span>
                      </template>
                      <template x-if="!creatorPreviewState.is_personal_account">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">Preview Only · Not Enrolled</span>
                      </template>
                    </div>
                    <div class="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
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
                      <p class="text-xs text-slate-500 dark:text-slate-400 max-w-2xl line-clamp-2" x-text="decodeText(creatorPreviewState.creator.bio)"></p>
                    </template>
                  </div>
                </div>

                <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3.5 text-xs text-slate-600 dark:text-slate-300">
                  <template x-if="creatorPreviewState.is_personal_account">
                    <p>Personal Pinterest accounts are read-only previews and cannot be enrolled for creator tracking or daily pin monitoring.</p>
                  </template>
                  <template x-if="!creatorPreviewState.is_personal_account">
                    <p>This business account is not enrolled in your workspace yet. Use + Track Creator to unlock full Account Studio history, boards intelligence, and daily pin velocity tracking.</p>
                  </template>
                </div>
              </div>

              <!-- Public Pins Preview Grid -->
              <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
                <div class="flex items-center justify-between gap-2">
                  <div>
                    <h2 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Latest Public Pins Preview</h2>
                    <p class="text-xs text-slate-500 dark:text-slate-400">Live public sample from Pinterest without workspace enrollment.</p>
                  </div>
                  <span class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-mono tabular-nums font-semibold text-slate-700 dark:text-slate-300"
                        x-text="(creatorPreviewState.pins || []).length + ' pins'"></span>
                </div>

                <template x-if="(creatorPreviewState.pins || []).length === 0">
                  <div class="py-10 text-center text-xs text-slate-500 dark:text-slate-400">No recent public pins returned for this account.</div>
                </template>

                <template x-if="(creatorPreviewState.pins || []).length > 0">
                  <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                    <template x-for="(p, idx) in (creatorPreviewState.pins || []).slice(0, 25)" :key="(p.pin_id || p.id || 'prev') + '-' + idx">
                      <div class="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col">
                        <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-950 overflow-hidden">
                          <img :src="safeImg(resolveHdImageUrl(p.image_hd_url || p.image_large_url || p.image_url))" :alt="decodeText(p.title || 'Pin')" loading="lazy" class="w-full h-full object-cover" @error="window.handlePinImgError && window.handlePinImgError($el)" />
                          <div class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-slate-950/90 to-transparent p-2 flex items-center justify-between text-[10px] font-mono tabular-nums text-white">
                            <span class="font-semibold" x-text="formatNumber(p.saves ?? p.save_count) + ' saves'"></span>
                            <template x-if="p.created_at_pinterest || p.created_at"><span x-text="formatUniversalAge(p.created_at_pinterest || p.created_at)"></span></template>
                          </div>
                        </div>
                        <div class="p-2.5 flex-1 flex flex-col justify-between gap-1.5">
                          <a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.pin_id || p.id) + '/')" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline line-clamp-2" x-text="decodeText(p.title || 'Untitled Pin')"></a>
                          <div class="flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-slate-400">
                            <span class="truncate max-w-[100px]" x-text="p.domain || 'Pinterest'"></span>
                            <template x-if="p.in_workspace_db === true">
                              <a :href="pinDossierHref(p)" class="text-slate-700 dark:text-slate-300 hover:underline font-semibold">Dossier</a>
                            </template>
                            <template x-if="p.in_workspace_db !== true">
                              <a :href="safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.pin_id || p.id) + '/')" target="_blank" rel="noopener noreferrer" class="hover:underline">Pinterest</a>
                            </template>
                          </div>
                        </div>
                      </div>
                    </template>
                  </div>
                </template>
              </div>
            </div>
          </template>

          <!-- Status: Not In Workspace (404 on both detail and latest-pins) -->
          <template x-if="creatorPreviewState.status === 'not_found'">
            <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 sm:p-10 text-center max-w-xl mx-auto space-y-4">
              <div class="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center mx-auto">
                <i data-lucide="user-x" class="w-5 h-5" aria-hidden="true"></i>
              </div>
              <div class="space-y-1.5">
                <h1 class="text-lg font-bold text-slate-900 dark:text-slate-100" x-text="'@' + cleanHandle(creatorPreviewState.username) + ' is not in this workspace'"></h1>
                <p class="text-xs text-slate-500 dark:text-slate-400" x-text="creatorPreviewState.message || 'This Pinterest handle is not tracked or visible in the active workspace.'"></p>
              </div>
              <div class="flex items-center justify-center gap-2 flex-wrap pt-1">
                <button type="button" @click="closeCreatorProfile()"
                        class="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-300 transition cursor-pointer">
                  Back to Creators
                </button>
                <button type="button" @click="openAddCompetitorModal(); newCompetitorHandle = cleanHandle(creatorPreviewState.username)"
                        class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer">
                  Track Creator
                </button>
              </div>
            </div>
          </template>
        </div>
      </template>`;
}
