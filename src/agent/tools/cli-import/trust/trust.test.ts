import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAfkConfigDir } from '../../../../paths.js';
import { getCliImportDir, getCliImportPaths } from '../../../../paths.cli-import.js';
import { assertNotDenylisted } from '../../handlers/write-denylist.js';
import { isReadDenied } from '../../handlers/read-denylist.js';
import {
  approveCliImport, disableCliImport, importDefinition, loadCliImports, removeCliImport, withCliImportDispatch,
  type Approval, type DispatchRequest, type ReviewedIdentity,
} from './index.js';

const sample = JSON.parse(readFileSync(new URL('../manifest/samples/imsg.manifest.json', import.meta.url), 'utf8'));
const bytes = 'synthetic executable';
const hash = createHash('sha256').update(bytes).digest('hex');
let root: string;
let home: string;
let identity: ReviewedIdentity;
let paths: ReturnType<typeof getCliImportPaths>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli trust-')));
  home = join(root, 'profile');
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', join(root, 'state'));
  const selectedPath = join(root, 'tool.exe');
  writeFileSync(selectedPath, bytes, { mode: 0o700 });
  identity = { selectedPath, canonicalPath: realpathSync.native(selectedPath), sha256: hash };
  paths = getCliImportPaths('imsg');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function prepare(namespace = 'imsg'): Approval {
  const { revision, definitionDigest } = importDefinition({ ...sample, namespace }, null);
  return { namespace, revision, definitionDigest, identity, commands: ['chats'], scope: 'user' };
}

function activate(): DispatchRequest {
  const { namespace, revision, definitionDigest } = approveCliImport(prepare());
  return { namespace, revision, definitionDigest, scope: 'user', command: 'chats' };
}

function denied(request: DispatchRequest) {
  const launch = vi.fn();
  expect(() => withCliImportDispatch(request, launch)).toThrow();
  expect(launch).not.toHaveBeenCalled();
}

describe('user-only bindings', () => {
  it('keeps portable files separate and exposes only selected entries at dispatch after restart', async () => {
    expect(loadCliImports().active).toEqual([]);
    expect(existsSync(home)).toBe(false);
    const approval = prepare();
    expect(loadCliImports().diagnostics).toEqual([{ namespace: 'imsg', reason: 'disabled' }]);
    const { grant } = approveCliImport(approval);
    for (const file of [paths.definition, paths.lastGood]) expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(sample);
    vi.resetModules();
    const fresh = await import('./index.js');
    expect(fresh.loadCliImports().active[0]?.grant).toEqual(grant);
    const request = { ...approval, revision: grant.revision, command: 'chats' };
    expect(fresh.withCliImportDispatch(request, verified => verified)).toEqual({
      canonicalPath: identity.canonicalPath, entry: sample.entries[0],
    });
    denied({ ...request, command: 'history' });
    denied({ ...request, command: 'imsg_chats' });
    denied({ ...request, definitionDigest: 'a'.repeat(64) });
    denied({ ...request, scope: 'project' as 'user' });
    expect(loadCliImports().active).toHaveLength(1);
  });

  it('independently verifies reviews, operation selection and definition digest', () => {
    const review = prepare();
    for (const bad of [
      { identity: { ...identity, selectedPath: 'tool.exe' } }, { identity: { ...identity, canonicalPath: root } },
      { identity: { ...identity, sha256: '0'.repeat(64) } }, { definitionDigest: '1'.repeat(64) },
      { commands: [] }, { commands: ['send'] }, { commands: ['chats', 'chats'] }, { scope: 'project' as 'user' },
    ]) expect(() => approveCliImport({ ...review, ...bad })).toThrow();
    writeFileSync(identity.selectedPath, 'changed after discovery');
    expect(() => approveCliImport(review)).toThrow();
    expect(existsSync(paths.grant)).toBe(false);
  });

  it('never imports trust and retains no grant on identical replacement', () => {
    const request = activate();
    const grant = JSON.parse(readFileSync(paths.grant, 'utf8'));
    for (const raw of [{ ...sample, grant }, { ...sample, identity }, { ...sample, enabled: true },
      { ...sample, schemaVersion: 2 }, { ...sample, namespace: '../outside' }, grant]) {
      expect(() => importDefinition(raw, request.revision)).toThrow();
    }
    expect(() => approveCliImport(grant)).toThrow(/approval/);
    expect(() => getCliImportPaths('../outside')).toThrow();
    expect(() => importDefinition(sample, null)).toThrow(/revision/);
    const replacement = importDefinition(sample, request.revision);
    expect(replacement.revision).not.toBe(request.revision);
    denied(request);
    expect(loadCliImports().active).toHaveLength(0);
    expect(existsSync(paths.grant)).toBe(false);
  });

  it('rejects even a whole store copied to another AFK_HOME', () => {
    activate();
    const other = join(root, 'other');
    cpSync(home, other, { recursive: true });
    vi.stubEnv('AFK_HOME', other);
    // Node 22's cpSync drops directory modes; restore owner-only so the store binding (not perms) is what rejects.
    for (const dir of [other, getAfkConfigDir(), getCliImportDir()]) chmodSync(dir, 0o700);
    expect(loadCliImports().active).toEqual([]);
    expect(loadCliImports().disabled[0]?.manifest).toEqual(sample);
    vi.stubEnv('AFK_HOME', home);
    expect(loadCliImports().active).toHaveLength(1);
  });
});

describe('persistent fail-closed revocation', () => {
  it.each(['commands', 'scope', 'revision', 'definitionDigest', 'selectedPath', 'canonicalPath', 'sha256'])('rejects altered %s', field => {
    const request = activate();
    const original = readFileSync(paths.grant);
    const grant = JSON.parse(original.toString());
    if (field in grant.identity) grant.identity[field] = identity.selectedPath + '.changed';
    else grant[field] = field === 'commands' ? ['chats', 'history'] : 'altered';
    writeFileSync(paths.grant, JSON.stringify(grant));
    denied(request);
    writeFileSync(paths.grant, original, { mode: 0o600 });
    expect(loadCliImports().active).toEqual([]);
  });

  it('checks executable contents at dispatch without relying on size and never re-enables after rollback', () => {
    const request = activate();
    writeFileSync(identity.selectedPath, 'x'.repeat(bytes.length));
    denied(request);
    writeFileSync(identity.selectedPath, bytes);
    denied(request);
    expect(loadCliImports().disabled).toHaveLength(1);
  });

  it('catches symlink retargets even between executables with identical hashes', () => {
    const target = join(root, 'other');
    const alias = join(root, 'alias');
    const first = join(root, 'first');
    for (const dir of [target, first]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'tool.exe'), bytes, { mode: 0o700 });
    }
    symlinkSync(first, alias, 'junction');
    const selectedPath = join(alias, 'tool.exe');
    identity = { ...identity, selectedPath, canonicalPath: realpathSync.native(selectedPath) };
    const request = activate();
    expect(withCliImportDispatch(request, cmd => cmd.canonicalPath)).toBe(identity.canonicalPath);
    unlinkSync(alias);
    symlinkSync(target, alias, 'junction');
    denied(request);
    expect(existsSync(paths.grant)).toBe(false);
  });

  it('invalidates stale handlers on definition drift, explicit disable, re-enable and removal', () => {
    const request = activate();
    writeFileSync(paths.definition, JSON.stringify({ ...sample, description: 'different' }));
    denied(request);
    writeFileSync(paths.definition, JSON.stringify(sample));
    const local = loadCliImports().disabled[0]!;
    const active = approveCliImport({ ...local, identity, commands: ['chats'], scope: 'user' });
    denied(request);
    const current = { ...request, revision: active.revision };
    const off = disableCliImport('imsg', current.revision);
    denied(current);
    removeCliImport('imsg', off.revision);
    expect(loadCliImports()).toEqual({ active: [], disabled: [], diagnostics: [] });
    denied(current);
  });

  it('recovers only definitions and isolates corrupt, disabled and valid neighbors', () => {
    const request = activate();
    const grant = readFileSync(paths.grant);
    approveCliImport(prepare('good'));
    prepare('off');
    const brokenReview = prepare('broken');
    const broken = getCliImportPaths('broken');
    writeFileSync(broken.definition, '{');
    writeFileSync(broken.lastGood, '{}');
    writeFileSync(paths.definition, '');
    const snapshot = loadCliImports();
    expect(snapshot.active.map(item => item.namespace)).toEqual(['good']);
    expect(snapshot.diagnostics).toEqual([
      { namespace: 'broken', reason: 'invalid-definition', revision: brokenReview.revision },
      { namespace: 'imsg', reason: 'recovered-definition' },
      { namespace: 'off', reason: 'disabled' },
    ]);
    expect(JSON.parse(readFileSync(paths.definition, 'utf8'))).toEqual(sample);
    writeFileSync(paths.grant, grant, { mode: 0o600 });
    denied(request);
    expect(loadCliImports().active.map(item => item.namespace)).toEqual(['good']);
  });

  it('rejects replay of an old grant and head, even after a new approval', () => {
    const request = activate();
    const oldGrant = readFileSync(paths.grant);
    const oldHead = readFileSync(paths.head);
    const off = disableCliImport('imsg', request.revision);
    expect(existsSync(paths.key)).toBe(false);
    approveCliImport({ ...off, identity, scope: 'user', commands: ['history'] });
    writeFileSync(paths.grant, oldGrant);
    writeFileSync(paths.head, oldHead);
    denied(request);
    expect(loadCliImports().active).toEqual([]);
  });

  it('never recovers grants on a broken commit or disabled backup restore', () => {
    const request = activate();
    const grant = readFileSync(paths.grant);
    writeFileSync(paths.head, '{}');
    denied(request);
    writeFileSync(paths.grant, grant, { mode: 0o600 });
    unlinkSync(paths.definition);
    expect(loadCliImports().active).toEqual([]);
    denied(request);
  });
});

describe('persistence and races', () => {
  it('enforces compare-and-swap and holds the lock through launch, releasing it on exception', () => {
    const review = prepare();
    const { revision } = approveCliImport(review);
    expect(() => approveCliImport(review)).toThrow(/revision/);
    expect(() => importDefinition(sample, review.revision)).toThrow(/revision/);
    const request = { ...review, revision, command: 'chats' };
    expect(() => withCliImportDispatch(request, () => {
      expect(() => disableCliImport('imsg', revision)).toThrow(/locked/);
      denied(request);
      throw new Error('launch failed');
    })).toThrow('launch failed');
    expect(existsSync(paths.lock)).toBe(false);
    disableCliImport('imsg', revision);
    expect(() => removeCliImport('imsg', revision)).toThrow(/revision/);
    denied(request);
  });

  it('cancels an outstanding review even when disable wins the race before approval', () => {
    const review = prepare();
    disableCliImport(review.namespace, review.revision);
    expect(() => approveCliImport(review)).toThrow(/revision/);
    expect(loadCliImports().active).toEqual([]);
  });

  it('does not steal another process lock or leave a usable partial approval', () => {
    const request = activate();
    writeFileSync(paths.lock, 'other owner', { mode: 0o600 });
    denied(request);
    expect(readFileSync(paths.lock, 'utf8')).toBe('other owner');
    unlinkSync(paths.lock);
    unlinkSync(paths.grant);
    mkdirSync(paths.grant);
    const { namespace, revision, definitionDigest, scope } = request;
    expect(() => approveCliImport({ namespace, revision, definitionDigest, scope, identity, commands: ['history'] })).toThrow();
    expect(existsSync(paths.lock)).toBe(false);
    expect(loadCliImports().active).toEqual([]);
  });

  it('protects owner-only records and lock paths against file tools even via an alias', () => {
    activate();
    const alias = join(root, 'alias');
    symlinkSync(getCliImportDir(), alias, 'junction');
    for (const path of Object.values(paths)) {
      expect(() => assertNotDenylisted(path)).toThrow(/protected path/);
      expect(() => assertNotDenylisted(join(alias, basename(path)), 'edit_file')).toThrow(/protected path/);
      expect(isReadDenied(path).denied).toBe(true);
      if (process.getuid && path !== paths.lock) expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    if (process.getuid) {
      expect(statSync(getCliImportDir()).mode & 0o777).toBe(0o700);
      chmodSync(paths.grant, 0o644);
      expect(loadCliImports().active).toHaveLength(0);
    }
  });

  it('refuses redirected config before writing, even for new profiles', () => {
    const outside = join(root, 'redirect');
    mkdirSync(outside);
    mkdirSync(home, { mode: 0o700 });
    symlinkSync(outside, getAfkConfigDir(), 'junction');
    expect(() => prepare()).toThrow();
    expect(existsSync(join(outside, 'cli-import'))).toBe(false);
    expect(loadCliImports().diagnostics).toEqual([{ reason: 'store-unavailable' }]);
  });

  it('never trusts a linked grant, nor writes through the link', () => {
    const request = activate();
    const outside = join(root, 'copy');
    renameSync(paths.grant, outside);
    linkSync(outside, paths.grant);
    const original = readFileSync(outside);
    denied(request);
    expect(readFileSync(outside)).toEqual(original);
  });
});
