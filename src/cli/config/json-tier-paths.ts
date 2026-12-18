// Re-export: the tier list moved to the Foundation layer (src/config/) so the
// agent-layer default-model resolver can walk it without a Core→Surface import.
export {
  jsonConfigTierPaths,
  TIER_LABELS,
  type JsonConfigTier,
  type JsonConfigTierPath,
} from '../../config/json-tier-paths.js';
