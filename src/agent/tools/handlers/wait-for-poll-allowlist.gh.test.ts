import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { evaluateCommand } from './wait-for-conditions.js';
import { ghApiReason } from './wait-for-poll-allowlist.gh.js';

vi.mock('node:child_process', async () => {
  const { fakeSpawnChild } = await import('./__test-utils__/fake-spawn-child.js');
  return { spawn: vi.fn(() => fakeSpawnChild()) };
});
// Pin the POSIX call shape so spawn's first argument is the command on every OS.
vi.mock('../../../utils/resolve-shell.js', () => ({ resolveShell: () => ({ shell: true }) }));

// PR #5956 review: `['api', null]` admitted every `gh api` call, and gh switches
// to POST as soon as any request parameter is present. These run the REAL
// classifier + policy end to end through evaluateCommand.
describe('wait_for gh api flag allowlist', () => {
  beforeEach(() => {
    vi.resetAllMocks();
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
  ])('executes read-only gh api poll: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(result.met).toBe(true);
    expect(spawn).toHaveBeenCalled();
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
  ])('refuses mutating or unknown gh api form: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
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
  ])('refuses: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    'gh run list -w ci.yml --limit 1 --json status',
    'gh workflow view ci.yml',
  ])('still allows: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(spawn).toHaveBeenCalled();
  });
});

// Issue #5974 item 1: X-HTTP-Method-Override header smuggling
describe('wait_for gh api method-override header refusal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    'gh api repos/o/r -H "X-HTTP-Method-Override: POST"',
    'gh api repos/o/r --header "X-HTTP-Method-Override: DELETE"',
    'gh api repos/o/r -H "x-http-method-override: PATCH"',
  ])('refuses method-override header: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    'gh api repos/o/r -H "Accept: application/vnd.github+json"',
    'gh api repos/o/r --header "Authorization: bearer token"',
  ])('still allows safe headers: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(spawn).toHaveBeenCalled();
  });
});

// Issue #5974 item 2: graphql endpoint with URL fragment
describe('wait_for gh api graphql fragment bypass', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    'gh api https://api.github.com/graphql#',
    'gh api https://api.github.com/graphql#fragment',
    'gh api /graphql#',
    'gh api graphql#fragment',
  ])('refuses graphql endpoint with fragment: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });
});

// Issue #5974 item 4: global -R/--repo flag before subcommand
describe('wait_for gh global -R/--repo flag', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    'gh -R o/r pr view 1',
    'gh --repo o/r pr view 1',
    'gh --repo=o/r run view 123 --json status',
    'gh -R o/r issue list --json number',
  ])('allows global repo flag: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.data?.['blocked']).toBeUndefined();
    expect(spawn).toHaveBeenCalled();
  });

  it.each([
    'gh -R o/r run watch 123',
    'gh --repo o/r workflow run deploy.yml',
    'gh -R o/r pr checks 1 --watch',
  ])('still refuses disallowed commands with global repo flag: %s', async (command) => {
    const result = await evaluateCommand({ type: 'command', command });
    expect(result.met).toBe(false);
    expect(result.data?.['blocked']).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });
});
