import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_ENTRIES, validateManifest, type CliImportManifest } from '../manifest/index.js';
import { boundedRead } from '../policy.js';
import { digest, identitySchema, matchesExecutable } from './identity.js';
import { discard, MAX_DEFINITION_BYTES, persist, readJson, type Paths } from './storage.js';

export interface LocalDefinition {
  readonly namespace: string;
  readonly revision: string;
  readonly definitionDigest: string;
  readonly manifest: CliImportManifest;
}

const reviewFields = {
  namespace: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  revision: z.uuid(),
  definitionDigest: digest,
  identity: identitySchema,
  commands: z.array(z.string()).min(1).max(MAX_ENTRIES),
  scope: z.literal('user'),
  persistentReads: z.array(z.string()).max(MAX_ENTRIES).optional(),
};
// A caller may spread LocalDefinition into its review. Never accept a stored grant as a fresh review.
export const reviewSchema = z.strictObject({ ...reviewFields, manifest: z.unknown().optional() });
const grantSchema = z.strictObject({ schemaVersion: z.literal(1), ...reviewFields, store: z.string() });
const headSchema = z.strictObject({
  schemaVersion: z.literal(1), revision: z.uuid(), definitionDigest: digest, grantDigest: digest.nullable(),
});
export type CliGrant = Readonly<z.infer<typeof grantSchema>>;
export type ActiveImport = LocalDefinition & { readonly grant: CliGrant };
export type Reason = 'disabled' | 'invalid-definition' | 'recovered-definition' | 'definition-drift' |
  'invalid-grant' | 'executable-drift' | 'invalid-head' | 'store-unavailable';
type State = { active: ActiveImport } | { reason: Reason; disabled?: LocalDefinition; revision?: string };

/** Keep key order: v1 emits flags in argument insertion order. Whitespace is immaterial. */
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function definition(raw: unknown, namespace?: string): CliImportManifest | undefined {
  let result;
  try {
    result = validateManifest(raw);
  } catch {
    // A malformed value can exceed the validator's error formatting depth. Treat as corrupt.
    return undefined;
  }
  if (!result.ok || (namespace && result.manifest.namespace !== namespace)) return undefined;
  // Don't let JSON keys collide with inherited properties on the compiler's ordinary maps.
  for (const entry of result.manifest.entries) {
    for (const [key, arg] of Object.entries(entry.args)) {
      if (Object.hasOwn(Object.prototype, key) || (arg.executorOnly !== undefined && typeof arg.executorOnly !== 'boolean')) {
        return undefined;
      }
    }
  }
  return result.manifest;
}

/** Snapshot untrusted portable JSON before validation. No local fields are merged from imports. */
export function portable(raw: unknown): CliImportManifest {
  const text = JSON.stringify(raw);
  const manifest = text && Buffer.byteLength(text) <= MAX_DEFINITION_BYTES && definition(JSON.parse(text));
  if (!manifest) throw new Error('Invalid portable CLI definition');
  return manifest;
}

export function checkSelection(manifest: CliImportManifest, commands: readonly string[], reads: readonly string[] = []): boolean {
  if (new Set(reads).size !== reads.length || !reads.every(name => commands.includes(name) &&
    manifest.entries.some(e => e.name === name && boundedRead(e)))) return false;
  const names = new Set(manifest.entries.map(entry => entry.name));
  return new Set(commands).size === commands.length && commands.every(name => names.has(name));
}

/** Rotate on every approval. Replaying an old grant AND its head after disable must not restore trust. */
function grantMac(grant: CliGrant, key: string): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(grant)).digest('hex');
}

export function forgetGrant(paths: Paths): void {
  discard(paths.key);
  discard(paths.grant);
}

function readHead(paths: Paths) {
  return headSchema.safeParse(readJson(paths.head, 1024)).data;
}

export function compareRevision(paths: Paths, expected: string | null): void {
  const current = readHead(paths)?.revision ?? null;
  if (current !== expected) throw new Error('Stale CLI import revision; review again');
}

/** The head is the commit point. A grant file by itself never authorizes anything. */
export function disable(paths: Paths, manifest: CliImportManifest): LocalDefinition {
  const revision = randomUUID();
  const definitionDigest = fingerprint(manifest);
  persist(paths.head, { schemaVersion: 1, revision, definitionDigest, grantDigest: null });
  forgetGrant(paths);
  return { namespace: manifest.namespace, revision, definitionDigest, manifest };
}

export function enable(paths: Paths, manifest: CliImportManifest, grant: CliGrant): ActiveImport {
  const { namespace, revision, definitionDigest } = grant;
  const record = grantSchema.parse(grant);
  const key = randomBytes(32).toString('hex');
  persist(paths.lastGood, manifest);
  persist(paths.key, key);
  persist(paths.grant, record);
  persist(paths.head, { schemaVersion: 1, revision, definitionDigest, grantDigest: grantMac(record, key) });
  return { namespace, revision, definitionDigest, manifest, grant: record };
}

/** Under the namespace lock, permanently break stale bindings before exposing any recovery. */
export function reconcile(namespace: string, paths: Paths, store: string): State {
  const head = readHead(paths);
  const manifest = definition(readJson(paths.definition), namespace);
  if (!manifest) {
    const backup = definition(readJson(paths.lastGood), namespace);
    if (!backup || !head || fingerprint(backup) !== head.definitionDigest) {
      const revision = head?.grantDigest ? randomUUID() : head?.revision;
      if (head?.grantDigest) persist(paths.head, { ...head, revision, grantDigest: null });
      forgetGrant(paths);
      return { reason: 'invalid-definition', revision };
    }
    const disabled = disable(paths, backup);
    persist(paths.definition, backup);
    return { reason: 'recovered-definition', disabled };
  }
  const definitionDigest = fingerprint(manifest);
  if (!head || head.definitionDigest !== definitionDigest) {
    return { reason: head ? 'definition-drift' : 'invalid-head', disabled: disable(paths, manifest) };
  }
  const local = { namespace, manifest, definitionDigest, revision: head.revision };
  if (head.grantDigest === null) {
    forgetGrant(paths);
    return { reason: 'disabled', disabled: local };
  }
  const grant = grantSchema.safeParse(readJson(paths.grant, 512 * 1024)).data;
  const key = digest.safeParse(readJson(paths.key, 128)).data;
  if (!key || !grant || grantMac(grant, key) !== head.grantDigest || grant.namespace !== namespace ||
      grant.store !== store || grant.revision !== head.revision || grant.definitionDigest !== definitionDigest ||
      !checkSelection(manifest, grant.commands, grant.persistentReads)) {
    return { reason: 'invalid-grant', disabled: disable(paths, manifest) };
  }
  if (!matchesExecutable(grant.identity)) {
    return { reason: 'executable-drift', disabled: disable(paths, manifest) };
  }
  return { active: { ...local, grant } };
}
