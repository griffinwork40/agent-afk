/**
 * Public API for CLI-import discovery (dry run, manual review only).
 *
 * @module agent/tools/cli-import/discovery
 */

export type {
  ReviewedIdentity,
  ProbeLimits,
  ProbePlan,
  ProbeRecord,
  QuarantinedCommand,
  ProposalSource,
  ProposedEntry,
  HelpDisclosure,
  DiscoveryConsent,
  ModelAssist,
  DiscoverOptions,
  DiscoveryStatus,
  DiscoveryReport,
} from './types.js';

export { discoverCli } from './discover.js';
export { reviewBinary, identityUnchanged } from './identity.js';
export { DEFAULT_LIMITS, SUBCOMMAND_TOKEN_RE, buildProbePlan, resolveLimits, sanitizeText } from './grammar.js';
export { parseHelp, observedTokens } from './parse-help.js';
export { proposeLocal, classifyRisk } from './propose.js';
export { validateModelEntry } from './model-assist.js';
