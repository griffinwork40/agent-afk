import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { evaluateCommand } from './wait-for-conditions.js';
import { ghApiReason } from './wait-for-poll-allowlist.gh.js';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));

// PR #5956 review: `['api', null]` admitted every `gh api` call, and gh switches
// to POST as soon as any request parameter is present. These run the REAL
// classifier + policy end to end through evaluateCommand.
describe('wait_for gh api flag allowlist', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(execSync).mockReturnValue(Buffer.from(''));
  });

  it.each([
    'gh api repos/o/r/pulls --jq ".[0].number"',
    'gh api repos/o/r/pulls -q ".[0].number"',
    'gh api /repos/o/r/actions/runs/123 --jq ".conclusion"',
    'gh api repos/o/r/issues --paginate --slurp',
    'gh api repos/o/r -H "Accept: application/vnd.github+json"',
    'gh api repos/o/r -i',
    'gh api repos/o/r --hostname github.example.com --cache 60s',
    'gh api repos/o/r -X GET',
    'gh api repos/o/r --method=GET',
    'gh api repos/o/r --method get',
  ])('executes read-only gh api poll: %s', (command) => {
    const result = evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(result.met).toBe(true);
    expect(execSync).toHaveBeenCalled();
  });

  it.each([
    // non-GET methods, every spelling
    'gh api repos/o/r/issues --method=POST',
    'gh api repos/o/r/issues --method POST',
    'gh api repos/o/r/issues -X POST',
    'gh api repos/o/r/issues -XPOST',
    'gh api repos/o/r/issues -X=DELETE',
    'gh api repos/o/r/issues -X "PATCH"',
    'gh api repos/o/r/issues --method=put',
    'gh api repos/o/r/issues -X',
    // request body flags (implicit POST)
    'gh api repos/o/r/issues --raw-field title=x',
    'gh api repos/o/r/issues --raw-field=title=x',
    'gh api repos/o/r/issues -f title=x',
    'gh api repos/o/r/issues -ftitle=x',
    'gh api repos/o/r/issues -F title=x',
    'gh api repos/o/r/issues --field title=x',
    'gh api repos/o/r/issues --input body.json',
    'gh api repos/o/r/issues --input=body.json',
    'gh api repos/o/r/issues -i -f title=x',
    // graphql endpoint accepts mutations
    'gh api graphql --raw-field query=mutation',
    'gh api graphql -f query=x',
    'gh api graphql',
    'gh api /graphql',
    'gh api https://api.github.com/graphql',
    // unknown flag fails closed
    'gh api repos/o/r --allow-escape-sequences',
  ])('refuses mutating or unknown gh api form: %s', (command) => {
    const result = evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(execSync).not.toHaveBeenCalled();
  });

  it('names the method in the refusal reason', () => {
    expect(ghApiReason(['repos/o/r', '--method=POST'])).toMatch(/--method POST/);
    expect(ghApiReason(['graphql'])).toMatch(/graphql/);
    expect(ghApiReason(['repos/o/r', '--jq', '.x'])).toBeUndefined();
    // -t is argv-allowed; its `{{…}}` value is refused earlier by the syntax gate.
    expect(ghApiReason(['repos/o/r', '-t', '{{.name}}'])).toBeUndefined();
  });
});

describe('wait_for gh watch/web and workflow run refusals', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(execSync).mockReturnValue(Buffer.from(''));
  });

  it.each([
    'gh workflow run deploy.yml',
    'gh workflow "run" deploy.yml',
    "gh workflow 'run' deploy.yml",
    'gh pr checks 123 --watch',
    'gh pr checks 123 --web',
    'gh pr view 123 -w',
    'gh run view 123 --web',
    'gh repo view o/r -w',
  ])('refuses: %s', (command) => {
    const result = evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each([
    'gh run list -w ci.yml --limit 1 --json status',
    'gh workflow view ci.yml',
  ])('still allows: %s', (command) => {
    const result = evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(execSync).toHaveBeenCalled();
  });
});
