/** Permission-mode value rule for check-docs-refs. Pure functions over text.
 * The other rules check that a flag exists; this one checks the value, because
 * a removed mode (`--permission-mode default`) makes the CLI exit with an error.
 */
import {
  CONFIG_PERMISSION_MODES, REMOVED_PERMISSION_MODES, VALID_PERMISSION_MODE_SET,
} from '../../src/utils/permission-mode.js';
import { nearest, type RefFinding } from './docs-refs-command.js';

const CLI_MODES: ReadonlySet<string> = VALID_PERMISSION_MODE_SET;
/** `unrestricted` is the accepted config and hosts.json spelling of `bypassPermissions`. */
const CONFIG_MODES: ReadonlySet<string> = new Set([...CONFIG_PERMISSION_MODES, 'unrestricted']);

/** Values start with a letter, so `<mode>`, `$MODE`, and a closing backtick never match. */
const FORMS: readonly { pattern: RegExp; label: string; modes: ReadonlySet<string> }[] = [
  { pattern: /--permission-mode(?:\s+|=)["']?([A-Za-z][\w-]*)/g, label: '--permission-mode', modes: CLI_MODES },
  { pattern: /\bconfig set permissionMode\s+["']?([A-Za-z][\w-]*)/g, label: 'permissionMode', modes: CONFIG_MODES },
  // An object key can be config JSON or an SDK option, which accept different modes.
  // The text alone cannot tell them apart, so accept either set.
  { pattern: /\bpermissionMode["']?\s*:\s*["']([A-Za-z][\w-]*)["']/g, label: 'permissionMode', modes: new Set([...CLI_MODES, ...CONFIG_MODES]) },
];

/** Findings for one logical line of code: a fenced line or an inline code span. */
export function permissionModeFindings(code: string): RefFinding[] {
  return FORMS.flatMap(({ pattern, label, modes }) => [...code.matchAll(pattern)]
    .map((match) => match[1]!)
    .filter((value) => !modes.has(value))
    .map((value) => ({
      kind: 'permission-mode',
      token: `${label} ${value}`,
      suggestion: REMOVED_PERMISSION_MODES.has(value) ? 'plan' : nearest(value, modes),
    })));
}
