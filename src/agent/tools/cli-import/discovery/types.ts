/**
 * Types for CLI-import discovery (#5775 Wave 2 E).
 *
 * Discovery is a dry run: it probes a user-selected binary with a fixed,
 * bounded `--version` / `--help` plan, parses the output locally, and proposes
 * v1 manifest entries for manual review. It never registers tools, grants
 * access, or runs business commands or documented examples.
 *
 * @module agent/tools/cli-import/discovery/types
 */

import type { CliImportManifest, ManifestEntry } from '../manifest/index.js';

/** Reviewed identity of the user-selected binary. */
export interface ReviewedIdentity {
  /** Absolute path exactly as the user selected it. Never resolved via PATH or cwd. */
  readonly selectedPath: string;
  /** `realpath` of the selection (symlinks resolved). This is what is spawned. */
  readonly canonicalPath: string;
  /** Lowercase hex SHA-256 of the canonical file's bytes. */
  readonly sha256: string;
}

/** Hard bounds for the probe traversal. */
export interface ProbeLimits {
  /** Maximum subcommand depth below the root (root = 0). */
  readonly maxDepth: number;
  /** Maximum number of processes spawned, including `--version`. */
  readonly maxProbes: number;
  /** Per-probe wall-clock timeout (ms). */
  readonly probeTimeoutMs: number;
  /** Total wall-clock budget for the whole traversal (ms). */
  readonly totalTimeoutMs: number;
  /** Per-probe cap on combined stdout+stderr bytes; the child is killed beyond it. */
  readonly maxOutputBytes: number;
}

/** The probe plan shown to the user before anything is spawned. */
export interface ProbePlan {
  /** Fixed first probe. */
  readonly versionArgv: readonly ['--version'];
  /** Help probe shape: `[...subcommandPath, '--help']`. */
  readonly helpSuffix: '--help';
  /** Source of the regex every subcommand token must match. */
  readonly tokenGrammar: string;
  readonly limits: ProbeLimits;
  /** Child environment (exact, minimal). */
  readonly env: Readonly<Record<string, string>>;
  /** Fixed guarantees, for display. */
  readonly guarantees: readonly string[];
}

/** One completed (or aborted) probe. */
export interface ProbeRecord {
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly bytes: number;
  /** Sanitized stdout (ANSI/control stripped, capped). */
  readonly stdout: string;
}

/** Help text keyed by space-joined subcommand path ('' = root). */
export type HelpByPath = Readonly<Record<string, string>>;

/** A command that could not be proposed unambiguously. */
export interface QuarantinedCommand {
  readonly path: readonly string[];
  readonly reasons: readonly string[];
}

/** Where an accepted entry came from. */
export type ProposalSource = 'local' | 'model';

export interface ProposedEntry {
  readonly path: readonly string[];
  readonly source: ProposalSource;
  readonly entry: ManifestEntry;
}

/** Context passed to the separate help-disclosure consent and the model. */
export interface HelpDisclosure {
  readonly identity: ReviewedIdentity;
  /** Quarantined command paths whose sanitized help would be disclosed. */
  readonly commands: readonly { readonly path: readonly string[]; readonly sanitizedHelp: string }[];
}

/**
 * Trusted consent, injected by the caller (UI layer). Discovery never infers
 * consent. Returning anything but `true` denies.
 */
export interface DiscoveryConsent {
  approveProbePlan(identity: ReviewedIdentity, plan: ProbePlan): Promise<boolean> | boolean;
  /** Separate consent for sending sanitized help text to a model. Absent = deny. */
  approveHelpDisclosure?(disclosure: HelpDisclosure): Promise<boolean> | boolean;
}

/**
 * Optional, tool-free model callback. Receives only sanitized help text for a
 * single quarantined command and returns an untrusted candidate entry, which
 * is validated against that command's observed tokens.
 */
export type ModelAssist = (request: {
  readonly path: readonly string[];
  readonly sanitizedHelp: string;
}) => Promise<unknown>;

export interface DiscoverOptions {
  /** Absolute path the user selected. Relative paths and bare names are rejected. */
  readonly selectedPath: string;
  /** Manifest namespace for the proposal. */
  readonly namespace: string;
  readonly consent: DiscoveryConsent;
  readonly limits?: Partial<ProbeLimits>;
  /**
   * Test/launcher seam: when set, spawn `interpreter [canonicalPath, ...argv]`
   * (e.g. `process.execPath` for a script fixture). The hashed file is still
   * the selected script.
   */
  readonly interpreter?: string;
  readonly modelAssist?: ModelAssist;
}

export type DiscoveryStatus = 'proposed' | 'denied' | 'swapped' | 'failed';

export interface DiscoveryReport {
  readonly status: DiscoveryStatus;
  /** Always true: discovery never grants, registers or runs business commands. */
  readonly dryRun: true;
  readonly identity: ReviewedIdentity | null;
  readonly plan: ProbePlan | null;
  readonly probes: readonly ProbeRecord[];
  readonly version: string | null;
  /** Draft manifest of accepted entries, validated with `validateManifest`; null when none. */
  readonly manifest: CliImportManifest | null;
  readonly proposed: readonly ProposedEntry[];
  readonly quarantined: readonly QuarantinedCommand[];
  readonly notes: readonly string[];
}
