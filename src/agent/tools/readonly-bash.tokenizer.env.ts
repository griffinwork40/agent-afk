/**
 * `env` option parsing for `resolveSegment`, split out of
 * `readonly-bash.tokenizer.ts` to keep that file under the 350-code-line ceiling.
 *
 * @module agent/tools/readonly-bash.tokenizer.env
 */

// Short options that take an operand, attached (`-uFOO`, `-C..`) or separate
// (`-u FOO`). GNU: -u -C -S -a; BSD/macOS: -u -S -P.
const ENV_SHORT_OPERAND = new Set(['u', 'C', 'S', 'a', 'P']);
const ENV_LONG_OPERAND = new Set(['--unset', '--chdir', '--split-string', '--argv0']);

/**
 * Stands for an unquoted `$(…)`/backtick inside a word (`subshells` mode only, so
 * only the checkout guard sees it). Bash arguments cannot contain NUL.
 */
export const SUBSTITUTION = '\x00';

/** An assigned value, up to any substitution: `x=$(…)` is recorded as empty, i.e. unknown. */
export const assignedValue = (value: string): string => value.split(SUBSTITUTION, 1)[0]!;

/**
 * Consume `env`'s own assignments and options starting at `start`, mutating
 * `tokens` in place: a `-S`/`--split-string` payload is split on whitespace and
 * spliced back in, as env itself does. Combined short flags (`-iC dir`) are
 * expanded so the operand is never mistaken for the command. Returns the index
 * of the wrapped command and whether a split-string payload used quotes,
 * escapes or `$`/backtick (only approximated here, so the checkout guard
 * refuses it). A payload of plain words splits exactly as env splits it.
 */
export function consumeEnvOptions(
  tokens: string[], start: number, vars: Map<string, string>, chdirs: string[],
): { idx: number; splitString: boolean } {
  let idx = start;
  let splitString = false;
  const operand = (attached: string | undefined): string | undefined =>
    attached !== undefined && attached !== '' ? attached : tokens[idx++];
  const apply = (flag: string, value: string | undefined): void => {
    if (value === undefined) return;
    if (flag === 'C' || flag === '--chdir') chdirs.push(value);
    if (flag === 'S' || flag === '--split-string') {
      // env strips quotes, honours backslash escapes and expands ${VAR} in the
      // payload; a plain whitespace split only matches env when none appear.
      if (/['"\\$`]/.test(value) || value.includes(SUBSTITUTION)) splitString = true;
      tokens.splice(idx, 0, ...value.split(/\s+/).filter(Boolean));
    }
  };
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    const am = /^([A-Za-z_]\w*)=(.*)$/.exec(t);
    if (am !== null) {
      vars.set(am[1]!, assignedValue(am[2]!));
      idx++;
      continue;
    }
    if (!t.startsWith('-')) break;
    idx++;
    if (t === '-' || t === '--') continue;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (ENV_LONG_OPERAND.has(name)) apply(name, operand(eq === -1 ? undefined : t.slice(eq + 1)));
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const flag = t[k]!;
      if (!ENV_SHORT_OPERAND.has(flag)) continue;
      apply(flag, operand(t.slice(k + 1)));
      break;
    }
  }
  return { idx, splitString };
}
