/**
 * Campaign Tracked Pins, Pin Graph Seeds & Workspace Watchlist (`src/modules/workspaces/tracking.mjs`)
 *
 * Layer-4 public entrypoint preserving exact exports from cohesive `< 500 LOC` sub-modules:
 * - `./campaign-tracking-service.mjs` (`campaign_tracked_pins`)
 * - `./pin-graph-seeds-service.mjs` (`campaign_pin_graph_seeds`)
 * - `./watchlist-service.mjs` (`workspace_watchlist`)
 */

export {
  addCampaignTrackedPins,
  listCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  syncCampaignTopNSerpPins,
  removeCampaignTrackedPin
} from './campaign-tracking-service.mjs';

export {
  listCampaignPinGraphSeeds,
  addCampaignPinGraphSeeds,
  removeCampaignPinGraphSeed
} from './pin-graph-seeds-service.mjs';

export {
  normalizeWatchlistEntityKey,
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItem,
  removeWatchlistItemByEntity
} from './watchlist-service.mjs';
