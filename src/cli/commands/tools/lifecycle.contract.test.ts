/**
 * Contract specs for the mutating `afk tools` lifecycle (plan package G, #5775).
 * Pending by design: import, enable, disable, remove and refresh are not wired yet.
 * Each todo must become a real failing test before its command is implemented.
 */
import { describe, it } from 'vitest';

describe('afk tools import (contract)', () => {
  it.todo('fails closed with no prompt, probe or write when there is no trusted interactive terminal (non-TTY, daemon, remote, fork)');
  it.todo('shows the resolved executable and probe plan and obtains consent before spawning anything');
  it.todo('offers a selectable list with exact argv previews, parameters, data exposure and approval requirements');
  it.todo('labels suggested risk as non-authoritative; imported calls still ask every time unless a bounded read is separately attested');
  it.todo('cancel at any step leaves no definition, grant or head file behind');
  it.todo('stores the definition disabled first, then grants only the selected commands via the trusted review surface');
  it.todo('refuses to replace an existing namespace without showing the exact definition diff and a stale-revision check');
  it.todo('shows recovery guidance when the namespace collides with builtins, MCP, protected surfaces or another import');
  it.todo('shows recovery guidance when help is ambiguous and nothing can be proposed (manual or file import)');
  it.todo('never installs a missing binary or changes OS permissions; reports guidance instead');
  it.todo('never loads project grants automatically');
});

describe('afk tools enable (contract)', () => {
  it.todo('fails closed without trusted interaction');
  it.todo('rebinds to the reviewed executable fingerprint; a changed binary requires a fresh review');
  it.todo('changed or newly added commands never inherit consent from a previous grant');
  it.todo('persistent bounded reads require a separate explicit attestation per command');
  it.todo('cancellation preserves the previous working grant unless it is stale');
});

describe('afk tools disable (contract)', () => {
  it.todo('revokes authority immediately, including for calls from a stale per-request snapshot');
  it.todo('keeps the definition recoverable for a later enable');
  it.todo('rejects a stale revision instead of disabling a newer review');
});

describe('afk tools remove (contract)', () => {
  it.todo('fails closed without trusted interaction');
  it.todo('invalidates the grant before deleting either copy of the definition');
  it.todo('cancellation leaves the import untouched');
});

describe('afk tools refresh (contract)', () => {
  it.todo('re-runs discovery only after trusted consent and with the same bounded probe plan');
  it.todo('reviews the exact diff against the stored definition before replacing it');
  it.todo('changed commands never inherit consent; unchanged commands are re-approved explicitly');
  it.todo('preserves the previous working state on cancellation or failed discovery unless it is stale');
  it.todo('revokes the grant when the binary changed, then requires a fresh review');
});
