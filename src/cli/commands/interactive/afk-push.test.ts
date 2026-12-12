import { describe, it, expect, vi } from 'vitest';
import {
  doneHasCorroboratingEvidence,
  classifyDoneEvidence,
  isVerificationCommand,
} from './afk-push.js';
import { redactInlineSecrets } from '../../../agent/session/prompt-dump.js';
import type { TerminalState, TerminalKind } from './terminal-state.js';
import type { ToolEvent } from '../../slash/types.js';

// ---------------------------------------------------------------------------
// formatTerminalStateForTelegram — moved here from afk-push.ts because it has
// no production caller. Tests are its only consumer (#5520).
// ---------------------------------------------------------------------------

const MAX_RAW_BODY_FALLBACK_CHARS = 500;

const KIND_LABEL: Record<TerminalKind, string> = {
  done: '✅ Done',
  blocked: '⛔ Blocked',
  asking: '❓ Asking',
  interrupted: '⏸️ Interrupted',
};

const KIND_FIELDS: Record<TerminalKind, ReadonlyArray<readonly [string, keyof TerminalState]>> = {
  done: [
    ['', 'whatWasDone'],
    ['Evidence', 'evidence'],
    ['Delivery', 'delivery'],
    ['Pending', 'deferred'],
    ['Worth doing', 'worthDoing'],
    ['Assumptions', 'assumptions'],
    ['Not checked', 'notChecked'],
    ['Undo', 'undoSteps'],
  ],
  blocked: [
    ['Blocked by', 'whatBlocks'],
    ['Unblock', 'unblockCondition'],
    ['Done so far', 'alreadyDone'],
  ],
  asking: [
    ['', 'question'],
    ['Resolves', 'assumption'],
    ['Then', 'followup'],
  ],
  interrupted: [
    ['', 'whatWasInProgress'],
    ['State saved', 'stateLocation'],
    ['Resume needs', 'resumeRequires'],
  ],
};

function formatTerminalStateForTelegram(
  state: TerminalState,
  opts: { unverified?: boolean } = {},
): string {
  const downgraded = state.kind === 'done' && opts.unverified === true;
  const kindLabel = downgraded ? '⚠️ Done (unverified)' : KIND_LABEL[state.kind];
  const header = `🤖 AFK · ${kindLabel}`;
  const lines: string[] = [];
  for (const [label, field] of KIND_FIELDS[state.kind]) {
    const value = state[field];
    if (typeof value === 'string' && value.trim().length > 0) {
      lines.push(label ? `• ${label}: ${value.trim()}` : `• ${value.trim()}`);
    }
  }
  const hasStructuredLines = lines.length > 0;
  if (!hasStructuredLines && state.rawBody.trim().length > 0) {
    const raw = state.rawBody.trim();
    lines.push(
      raw.length > MAX_RAW_BODY_FALLBACK_CHARS
        ? `${raw.slice(0, MAX_RAW_BODY_FALLBACK_CHARS)}… [truncated]`
        : raw,
    );
  }
  const pendingStated = typeof state.deferred === 'string' && state.deferred.trim().length > 0;
  if (state.kind === 'done' && hasStructuredLines && !pendingStated) {
    lines.push('• Pending: not stated');
  }
  if (downgraded) {
    lines.push(
      '• ⚠️ Unverified: no recognized successful verification was observed backing this Done claim — confirm before relying on this.',
    );
  }
  const body = lines.length > 0 ? lines.join('\n') : '(no detail)';
  return redactInlineSecrets(`${header}\n${body}`);
}

function done(extra: Partial<TerminalState> = {}): TerminalState {
  return { kind: 'done', rawBody: '', ...extra };
}

let toolSeq = 0;
function tool(toolName: string, isError?: boolean, input = ''): ToolEvent {
  toolSeq += 1;
  return { toolName, toolUseId: `tu-${toolSeq}`, input, ...(isError !== undefined && { isError }) };
}

describe('formatTerminalStateForTelegram', () => {
  it('renders a kind label header for each terminal state', () => {
    expect(formatTerminalStateForTelegram(done())).toContain('AFK');
    expect(formatTerminalStateForTelegram(done()).toLowerCase()).toContain('done');
    expect(
      formatTerminalStateForTelegram({ kind: 'blocked', rawBody: '' }).toLowerCase(),
    ).toContain('blocked');
    expect(
      formatTerminalStateForTelegram({ kind: 'asking', rawBody: '' }).toLowerCase(),
    ).toContain('asking');
  });

  it('includes the structured fields for the state kind', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'migrated the field', evidence: 'src/x.ts:10', deferred: 'phase 2' }),
    );
    expect(msg).toContain('migrated the field');
    expect(msg).toContain('src/x.ts:10');
    expect(msg).toContain('phase 2');
  });

  it('renders Delivery in Telegram output when present', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'wired the flag', delivery: 'PR #123 · branch fix/flag' }),
    );
    expect(msg).toContain('Delivery: PR #123 · branch fix/flag');
  });

  it('omits Delivery line when field is absent', () => {
    const msg = formatTerminalStateForTelegram(done({ whatWasDone: 'wired the flag' }));
    expect(msg).not.toContain('Delivery:');
  });

  it('renders Not checked and Undo in Telegram output', () => {
    const msg = formatTerminalStateForTelegram(done({
      whatWasDone: 'updated config', notChecked: 'Production was not tested.',
      undoSteps: 'Restore the backup.',
    }));
    expect(msg).toContain('Not checked: Production was not tested.');
    expect(msg).toContain('Undo: Restore the backup.');
  });

  it('omits Undo in read-only Telegram output', () => {
    const msg = formatTerminalStateForTelegram(done({
      whatWasDone: 'reviewed config', notChecked: 'nothing material',
    }));
    expect(msg).toContain('Not checked: nothing material');
    expect(msg).not.toContain('Undo:');
  });

  it('is an allowlist by construction — only fields for THIS kind appear', () => {
    // A done verdict that also (nonsensically) carries blocked/asking fields:
    // the formatter must ignore the off-kind fields entirely.
    const msg = formatTerminalStateForTelegram(
      done({
        whatWasDone: 'the real summary',
        whatBlocks: 'SHOULD-NOT-APPEAR-blocked',
        question: 'SHOULD-NOT-APPEAR-question',
      }),
    );
    expect(msg).toContain('the real summary');
    expect(msg).not.toContain('SHOULD-NOT-APPEAR');
  });

  it('passes through secrets in a structured field', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'set key sk-ant-abcdefgh12345678 in config' }),
    );
    expect(msg).toContain('sk-ant-abcdefgh12345678');
  });

  it('falls back to rawBody only when no structured field is present', () => {
    expect(formatTerminalStateForTelegram(done({ rawBody: 'fallback body text' }))).toContain(
      'fallback body text',
    );
  });

  it('marks a done with no Pending bullet as "not stated"', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'wired the flag', evidence: 'pnpm test passed' }),
    );
    expect(msg).toContain('• Pending: not stated');
  });

  it('shows "Pending: none" when the model wrote none, not "not stated"', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'wired the flag', deferred: 'none' }),
    );
    expect(msg).toContain('• Pending: none');
    expect(msg).not.toContain('not stated');
  });

  it('does not mark "not stated" on the rawBody fallback path', () => {
    const msg = formatTerminalStateForTelegram(done({ rawBody: 'fallback body text' }));
    expect(msg).not.toContain('not stated');
  });

  it('never adds "not stated" to blocked, asking, or interrupted', () => {
    const blocked = formatTerminalStateForTelegram({ kind: 'blocked', rawBody: '', whatBlocks: 'no token' });
    const asking = formatTerminalStateForTelegram({ kind: 'asking', rawBody: '', question: 'which branch?' });
    const interrupted = formatTerminalStateForTelegram({ kind: 'interrupted', rawBody: '', whatWasInProgress: 'running tests' });
    expect(blocked).not.toContain('not stated');
    expect(asking).not.toContain('not stated');
    expect(interrupted).not.toContain('not stated');
  });

  it('places "not stated" before the unverified caveat line', () => {
    const msg = formatTerminalStateForTelegram(done({ whatWasDone: 'shipped' }), { unverified: true });
    const pendingAt = msg.indexOf('• Pending: not stated');
    const caveatAt = msg.indexOf('• ⚠️ Unverified:');
    expect(pendingAt).toBeGreaterThan(-1);
    expect(caveatAt).toBeGreaterThan(pendingAt);
  });
});

describe('isVerificationCommand', () => {
  it.each([
    // Package-manager test/lint/check scripts
    ['pnpm test', true],
    ['pnpm run test', true],
    ['pnpm lint', true],
    ['pnpm run lint', true],
    ['npm test', true],
    ['npm run check', true],
    ['yarn test', true],
    ['yarn typecheck', true],
    ['bun test', true],
    ['pnpm run typecheck', true],
    ['pnpm run type-check', true],
    ['pnpm build', true],
    ['npm run build', true],
    ['pnpm run verify', true],
    // pnpm exec / npx + runner
    ['pnpm exec vitest run src/foo.test.ts', true],
    ['npx jest --coverage', true],
    ['npx tsc --noEmit', true],
    // Direct test runners
    ['vitest run', true],
    ['jest', true],
    ['pytest', true],
    ['mocha', true],
    // Compilers / type-checkers
    ['tsc --noEmit', true],
    ['tsc', true],
    ['gcc -o main main.c', true],
    ['rustc main.rs', true],
    ['javac Main.java', true],
    // Make / cargo / go
    ['make test', true],
    ['make check', true],
    ['cargo test', true],
    ['cargo check', true],
    ['cargo clippy', true],
    ['cargo build', true],
    ['go test ./...', true],
    ['go vet ./...', true],
    ['go build', true],
    // Swift / dotnet / ruby
    ['swift test', true],
    ['swift build', true],
    ['dotnet test', true],
    ['dotnet build', true],
    ['rake test', true],
    ['bundle exec rspec', true],
    // Python
    ['python -m pytest', true],
    ['python3 -m unittest', true],
    // Cause 1 (#5408): prefixed verification commands — cd, env assignments, time, parens
    ['cd /home/me/project && pnpm lint', true],
    ['(pnpm lint 2>&1 | tail -n 12)', true],
    ['CI=1 pnpm test', true],
    ['time pnpm test', true],
    ['cd website && pnpm build', true],
    ['NODE_ENV=test pnpm run typecheck', true],
    // NON-verification commands
    ['ls -la', false],
    ['cat src/foo.ts', false],
    ['grep -rn "test" src/', false],
    ['git status', false],
    ['git diff', false],
    ['git log --oneline', false],
    ['git add .', false],
    ['git commit -m "fix"', false],
    ['pnpm install', false],
    ['npm install', false],
    ['yarn add lodash', false],
    ['cd src && pwd', false],
    ['echo "hello"', false],
    ['mkdir -p dist', false],
    ['rm -rf dist', false],
    ['node server.js', false],
    ['pnpm dev', false],
    ['npm start', false],
    ['pnpm format', false],
    ['prettier --write .', false],
    ['', false],
  ])('%s -> %s', (cmd, expected) => {
    expect(isVerificationCommand(cmd)).toBe(expected);
  });
});

describe('classifyDoneEvidence', () => {
  it('returns no-code-changes when no tool events', () => {
    expect(classifyDoneEvidence([])).toBe('no-code-changes');
  });

  it('returns no-code-changes for read-only tools', () => {
    expect(classifyDoneEvidence([
      tool('read_file'), tool('grep'), tool('glob'),
    ])).toBe('no-code-changes');
  });

  it('returns no-code-changes for bash-only turns (no code mutation)', () => {
    expect(classifyDoneEvidence([
      tool('bash', false, ' ls -la'),
      tool('bash', false, ' git status'),
    ])).toBe('no-code-changes');
  });

  it('returns unverified for edit_file with no verification', () => {
    expect(classifyDoneEvidence([tool('edit_file')])).toBe('unverified');
  });

  it('returns unverified for write_file with no verification', () => {
    expect(classifyDoneEvidence([tool('write_file')])).toBe('unverified');
  });

  it('returns unverified when edit followed by non-verification bash', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' ls -la'),
    ])).toBe('unverified');
  });

  it('returns verified when edit followed by successful test', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' pnpm test'),
    ])).toBe('verified');
  });

  it('returns verified when edit followed by successful lint', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' pnpm lint'),
    ])).toBe('verified');
  });

  it('returns verified when edit followed by successful typecheck', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' tsc --noEmit'),
    ])).toBe('verified');
  });

  it('returns unverified when test ran BEFORE edit (stale verification)', () => {
    expect(classifyDoneEvidence([
      tool('bash', false, ' pnpm test'),
      tool('edit_file'),
    ])).toBe('unverified');
  });

  it('returns unverified when edit -> test -> edit (stale verification)', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' pnpm test'),
      tool('edit_file'),
    ])).toBe('unverified');
  });

  it('returns unverified when test failed after edit', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', true, ' pnpm test'),
    ])).toBe('unverified');
  });

  it('returns no-code-changes when edit_file itself failed', () => {
    expect(classifyDoneEvidence([
      tool('edit_file', true),
    ])).toBe('no-code-changes');
  });

  it('returns verified for multiple mutations followed by one verification', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('write_file'),
      tool('edit_file'),
      tool('bash', false, ' pnpm exec vitest run src/foo.test.ts'),
    ])).toBe('verified');
  });

  it('returns verified for edit followed by cargo test', () => {
    expect(classifyDoneEvidence([
      tool('write_file'),
      tool('bash', false, ' cargo test'),
    ])).toBe('verified');
  });

  it('returns verified for edit followed by go test', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' go test ./...'),
    ])).toBe('verified');
  });

  it('ignores non-verification bash between edit and verification', () => {
    expect(classifyDoneEvidence([
      tool('edit_file'),
      tool('bash', false, ' git diff'),
      tool('bash', false, ' pnpm test'),
    ])).toBe('verified');
  });
});

describe('doneHasCorroboratingEvidence', () => {
  // General corroboration: did observable work happen?
  it('is false for no tool events (no evidence at all)', () => {
    expect(doneHasCorroboratingEvidence([])).toBe(false);
  });

  it('is false when the turn only read (read-only tools are not evidence)', () => {
    expect(
      doneHasCorroboratingEvidence([tool('read_file'), tool('grep'), tool('glob'), tool('list_directory')]),
    ).toBe(false);
  });

  // Code verification: code changed but not verified
  it('is false for edit_file without verification (unverified code)', () => {
    expect(doneHasCorroboratingEvidence([tool('edit_file')])).toBe(false);
    expect(doneHasCorroboratingEvidence([tool('write_file')])).toBe(false);
  });

  it('is true for edit_file followed by successful test', () => {
    expect(doneHasCorroboratingEvidence([
      tool('edit_file'),
      tool('bash', false, ' pnpm test'),
    ])).toBe(true);
  });

  it('is true for bash-only turns (evidence tool present, no code mutation)', () => {
    expect(doneHasCorroboratingEvidence([tool('bash')])).toBe(true);
  });

  it('is false when all evidence tools failed', () => {
    expect(doneHasCorroboratingEvidence([tool('write_file', true)])).toBe(false);
    expect(doneHasCorroboratingEvidence([
      tool('edit_file'),
      tool('bash', true, ' pnpm test'),
    ])).toBe(false); // real edit, failed test
  });

  it('is true when edit + verification succeeded amid failures/reads', () => {
    expect(
      doneHasCorroboratingEvidence([
        tool('read_file'), tool('bash', true), tool('edit_file'), tool('bash', false, ' pnpm lint'),
      ]),
    ).toBe(true);
  });

  // Subagent-only coordinator: no tool events from DONE_EVIDENCE_TOOLS
  it('is false for subagent-only coordinator turn (delegation tools are not evidence)', () => {
    expect(doneHasCorroboratingEvidence([tool('agent'), tool('compose')])).toBe(false);
  });
});

describe('formatTerminalStateForTelegram — assumptions field (#5385)', () => {
  it('renders Assumptions in Telegram output when present', () => {
    const msg = formatTerminalStateForTelegram(
      done({ whatWasDone: 'wired the flag', assumptions: 'proceeded on main; no ask declined' }),
    );
    expect(msg).toContain('Assumptions: proceeded on main; no ask declined');
  });

  it('omits Assumptions line when field is absent', () => {
    const msg = formatTerminalStateForTelegram(done({ whatWasDone: 'wired the flag' }));
    expect(msg).not.toContain('Assumptions:');
  });

  it('assumptions appears between Worth doing and Not checked in output order', () => {
    const msg = formatTerminalStateForTelegram(
      done({
        whatWasDone: 'shipped',
        worthDoing: 'High value',
        assumptions: 'used default branch',
        notChecked: 'integration tests',
      }),
    );
    const worthAt = msg.indexOf('Worth doing:');
    const assumAt = msg.indexOf('Assumptions:');
    const notAt = msg.indexOf('Not checked:');
    expect(worthAt).toBeGreaterThan(-1);
    expect(assumAt).toBeGreaterThan(worthAt);
    expect(notAt).toBeGreaterThan(assumAt);
  });
});

describe('formatTerminalStateForTelegram — verification downgrade', () => {
  it('downgrades a done verdict to "unverified" when opts.unverified is true', () => {
    const msg = formatTerminalStateForTelegram(done({ whatWasDone: 'shipped' }), { unverified: true });
    expect(msg.toLowerCase()).toContain('unverified');
    // The structured field still appears — downgrade annotates, never hides.
    expect(msg).toContain('shipped');
    // A caveat line explains the downgrade.
    expect(msg.toLowerCase()).toContain('no recognized successful verification');
  });

  it('keeps the standard done label when unverified is false or absent', () => {
    expect(formatTerminalStateForTelegram(done()).toLowerCase()).not.toContain('unverified');
    expect(
      formatTerminalStateForTelegram(done(), { unverified: false }).toLowerCase(),
    ).not.toContain('unverified');
  });

  it('only downgrades the done kind — blocked/asking are never relabelled', () => {
    expect(
      formatTerminalStateForTelegram({ kind: 'blocked', rawBody: 'x' }, { unverified: true }).toLowerCase(),
    ).not.toContain('unverified');
    expect(
      formatTerminalStateForTelegram({ kind: 'asking', rawBody: 'x' }, { unverified: true }).toLowerCase(),
    ).not.toContain('unverified');
  });
});
