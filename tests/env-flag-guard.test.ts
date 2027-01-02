/**
 * On/off env flags must be read through `isExplicitlyEnabled` /
 * `isExplicitlyDisabled`, which accept 1/true/yes/on and 0/false/no/off (#6044).
 * Comparing with `'1'` ignores the other spellings without a warning, so an off
 * switch set to `true` leaves the feature on.
 *
 * `STRICT_FLAGS` lists the flags still compared with `'1'`. It may only shrink.
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

/**
 * Each of these turns off or relaxes a safeguard. Accepting more spellings
 * would weaken it for anyone whose value has had no effect so far, so changing
 * one needs its own decision and release note.
 */
const PROTECTIONS = [
  'AFK_DAEMON_BUDGET_GATE_DISABLED', // skips scheduled tasks near the usage limit
  'AFK_DISABLE_PATH_APPROVAL', // path-access prompts and bash restrictions
  'AFK_EVENTS_WEBHOOK_ALLOW_EXTERNAL', // binds the webhook beyond localhost (also accepts `true`)
  'AFK_GMAIL_ALLOW_SEND', // permits sending email
  'AFK_IMAGE_ALLOW_DAEMON', // permits paid image calls with nobody watching
  'AFK_INTERNAL', // shows skills hidden as internal
  'AFK_RATE_LIMIT_ADMISSION_DISABLED', // holds requests back near a rate limit
  'AFK_SESSION_TMPDIR_DISABLE', // gives each session a private temp directory
  'AFK_USAGE_LEDGER_DISABLED', // the daemon budget gate reads this ledger
  'AFK_WAVE_RESUME_UNATTENDED', // offers interrupted work to sessions with nobody watching
] as const;

/** Opt-in features and debug flags not migrated yet: a missed `true` leaves them off. */
const NOT_MIGRATED = [
  'AFK_BANNER_PLAIN',
  'AFK_BELL',
  'AFK_CLOSED_ROUTER',
  'AFK_DEBUG',
  'AFK_DEMO_CLEAN',
  'AFK_EPISODE_SYNTHESIS',
  'AFK_FACT_RECALL',
  'AFK_MEMORY_GC_SWEEP_ENABLE',
  'AFK_NOTIFY',
  'AFK_REDUCED_MOTION',
  'AFK_SCOPED_NEGATIVE_GATE',
  'AFK_SKILL_STREAM_VERBOSE',
  'AFK_SUBAGENT_LOG',
  'AFK_UNPROVEN_DIAGNOSIS_GATE',
] as const;

const STRICT_FLAGS: ReadonlySet<string> = new Set([...PROTECTIONS, ...NOT_MIGRATED]);

const EQUALITY: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

/** `AFK_X` when `node` reads it as a property of anything: `env.AFK_X`, `env['AFK_X']`. */
function flagName(node: ts.Expression): string | undefined {
  const name = ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text
      : undefined;
  return name?.startsWith('AFK_') ? name : undefined;
}

/** Flags that `source` compares with the string `'1'`, in either operand order. */
function strictComparisons(source: string, file = 'x.ts'): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      for (const [a, b] of [[node.left, node.right], [node.right, node.left]] as const) {
        const name = flagName(a);
        if (name !== undefined && ts.isStringLiteralLike(b) && b.text === '1') found.push(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return found;
}

function productFiles(): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts') && !f.includes('__test-utils__'));
}

describe('env flag comparisons', () => {
  const byFlag = new Map<string, string[]>();
  for (const file of productFiles()) {
    const source = readFileSync(path.join(srcDir, file), 'utf8');
    if (!source.includes('AFK_')) continue;
    for (const flag of strictComparisons(source, file)) byFlag.set(flag, [...(byFlag.get(flag) ?? []), file]);
  }

  it('compares no other flag with \'1\'', () => {
    const offending = [...byFlag].filter(([flag]) => !STRICT_FLAGS.has(flag))
      .map(([flag, files]) => `${flag} in ${files.join(', ')}: use isExplicitlyEnabled() from src/config/env-helpers.ts`);
    expect(offending).toEqual([]);
  });

  it('lists no flag that is no longer compared with \'1\'', () => {
    expect([...STRICT_FLAGS].filter((flag) => !byFlag.has(flag))).toEqual([]);
  });

  it.each([
    ["if (env.AFK_X === '1') {}"], ["if (env.AFK_X !== '1') {}"], ["if ('1' === env.AFK_X) {}"],
    ["if (env['AFK_X'] === \"1\") {}"], ["if (process.env['AFK_X'] == '1') {}"], ["if (env.AFK_X\n  === '1') {}"],
  ])('detects %j', (source) => {
    expect(strictComparisons(source)).toEqual(['AFK_X']);
  });

  it.each([
    ['if (isExplicitlyEnabled(env.AFK_X)) {}'], ["if (env.AFK_X === 'dry-run') {}"], ["if (env.DEBUG === '1') {}"],
    ["// env.AFK_X === '1'"], ["const doc = \"env.AFK_X === '1'\";"],
  ])('ignores %j', (source) => {
    expect(strictComparisons(source)).toEqual([]);
  });
});
