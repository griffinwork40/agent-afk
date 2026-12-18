/**
 * Tests for assembleSystemPrompt: surface-aware appending of the routing
 * directive and the end-of-turn protocol.
 *
 * The end-of-turn protocol is REPL infrastructure — the verdict-ledger /
 * verdict-card UI depends on the model emitting one of four named terminal
 * states (Done / Blocked / Asking / Interrupted) at the tail of every turn.
 * Without these tests, a refactor that drops the protocol from interactive
 * surfaces would silently disable the ledger rail and the regression would
 * only surface as "the rail never appears" — exactly the symptom that
 * motivated this fix.
 */

import { describe, it, expect } from 'vitest';

import { parseTerminalState } from '../cli/commands/interactive/terminal-state.js';

import { NARRATION_DIRECTIVE } from './narration-directive.js';
import { SHARED_CONTEXT_DIRECTIVE } from './shared-context-directive.js';
import {
  END_OF_TURN_DIRECTIVE,
  ROUTING_DIRECTIVE,
  assembleSystemPrompt,
} from './routing-directive.js';

const BASE = 'You are a careful assistant.';

describe('assembleSystemPrompt', () => {
  describe('base prompt handling', () => {
    it('returns undefined when base is undefined', () => {
      expect(assembleSystemPrompt(undefined, false)).toBeUndefined();
      expect(assembleSystemPrompt(undefined, true, 'repl')).toBeUndefined();
    });

    it('returns the base prompt unchanged when nothing should be appended', () => {
      expect(assembleSystemPrompt(BASE, false, 'one-shot')).toBe(BASE);
    });

    it('returns the base prompt unchanged when base is an empty string', () => {
      // `if (!base) return base` short-circuits — covers the
      // "empty-string base" case so we don't append directives to nothing
      // and produce a leading-newline prompt.
      expect(assembleSystemPrompt('', true, 'repl')).toBe('');
    });
  });

  describe('routing directive (auto-routing flag)', () => {
    it('appends ROUTING_DIRECTIVE when autoRouting=true', () => {
      const out = assembleSystemPrompt(BASE, true, 'one-shot');
      expect(out).toContain(BASE);
      expect(out).toContain(ROUTING_DIRECTIVE);
    });

    it('omits ROUTING_DIRECTIVE when autoRouting=false', () => {
      const out = assembleSystemPrompt(BASE, false, 'one-shot');
      expect(out).not.toContain(ROUTING_DIRECTIVE);
    });
  });

  describe('end-of-turn directive (surface)', () => {
    it('appends END_OF_TURN_DIRECTIVE on the REPL surface', () => {
      const out = assembleSystemPrompt(BASE, false, 'repl');
      expect(out).toContain(BASE);
      expect(out).toContain(END_OF_TURN_DIRECTIVE);
    });

    it('appends END_OF_TURN_DIRECTIVE on the Telegram surface', () => {
      const out = assembleSystemPrompt(BASE, false, 'telegram');
      expect(out).toContain(END_OF_TURN_DIRECTIVE);
    });

    it('omits END_OF_TURN_DIRECTIVE on the one-shot surface', () => {
      // Invariant: non-interactive surfaces must not receive the directive.
      // Scripted callers of `afk chat` parse stdout; injecting a structured
      // terminal-state heading would corrupt downstream pipelines.
      const out = assembleSystemPrompt(BASE, false, 'one-shot');
      expect(out).not.toContain(END_OF_TURN_DIRECTIVE);
    });

    it('defaults to one-shot semantics when surface is omitted', () => {
      // Contract: omitting the surface tag MUST be the safe choice. Any new
      // call site that forgets to pass a surface must not silently inject
      // protocol into a non-interactive output stream.
      const out = assembleSystemPrompt(BASE, false);
      expect(out).not.toContain(END_OF_TURN_DIRECTIVE);
      expect(out).toBe(BASE);
    });
  });

  describe('narration directive (surface)', () => {
    it.each(['repl', 'telegram'] as const)('appends NARRATION_DIRECTIVE on the %s surface', (surface) => {
      expect(assembleSystemPrompt(BASE, false, surface)).toContain(NARRATION_DIRECTIVE);
    });

    it('omits NARRATION_DIRECTIVE on the one-shot surface and by default', () => {
      // Invariant: nobody watches one-shot / daemon / subagent turns live, so
      // narration there is pure token cost; the base "do not narrate" stands.
      expect(assembleSystemPrompt(BASE, true, 'one-shot')).not.toContain(NARRATION_DIRECTIVE);
      expect(assembleSystemPrompt(BASE, true)).not.toContain(NARRATION_DIRECTIVE);
    });

    it('places narration after routing and before the end-of-turn protocol', () => {
      const out = assembleSystemPrompt(BASE, true, 'repl')!;
      const routingIdx = out.indexOf(ROUTING_DIRECTIVE);
      const narrationIdx = out.indexOf(NARRATION_DIRECTIVE);
      const endIdx = out.indexOf(END_OF_TURN_DIRECTIVE);
      expect(routingIdx).toBeLessThan(narrationIdx);
      expect(narrationIdx).toBeLessThan(endIdx);
      expect(out.endsWith(END_OF_TURN_DIRECTIVE)).toBe(true);
    });

    it('names the base-prompt line it refines', () => {
      // Contract: the directive must reference the base line explicitly so
      // the model reads it as a scoped refinement, not a conflict.
      expect(NARRATION_DIRECTIVE).toContain('"Run the loop; do not narrate it"');
    });
  });

  describe('shared-context directive (surface)', () => {
    it.each(['repl', 'telegram'] as const)('appends SHARED_CONTEXT_DIRECTIVE on the %s surface', (surface) => {
      expect(assembleSystemPrompt(BASE, false, surface)).toContain(SHARED_CONTEXT_DIRECTIVE);
    });

    it('omits SHARED_CONTEXT_DIRECTIVE on the one-shot surface and by default', () => {
      expect(assembleSystemPrompt(BASE, true, 'one-shot')).not.toContain(SHARED_CONTEXT_DIRECTIVE);
      expect(assembleSystemPrompt(BASE, true)).not.toContain(SHARED_CONTEXT_DIRECTIVE);
    });

    it('places shared-context after narration and before the end-of-turn protocol', () => {
      const out = assembleSystemPrompt(BASE, true, 'repl') ?? '';
      const narrationIdx = out.indexOf(NARRATION_DIRECTIVE);
      const sharedIdx = out.indexOf(SHARED_CONTEXT_DIRECTIVE);
      const endIdx = out.indexOf(END_OF_TURN_DIRECTIVE);
      expect(narrationIdx).toBeGreaterThan(-1);
      expect(narrationIdx).toBeLessThan(sharedIdx);
      expect(sharedIdx).toBeLessThan(endIdx);
    });

    it('is normative and makes no claim about what the renderer shows', () => {
      // Invariant (see shared-context-directive.ts): a rendering claim is false
      // on some surface; the directive must stay phrased as an instruction.
      expect(SHARED_CONTEXT_DIRECTIVE).toContain('Do not assume the user has seen the underlying results.');
      expect(SHARED_CONTEXT_DIRECTIVE).not.toMatch(/collapsed|has not seen|cannot see|sees a/i);
    });
  });

  describe('combined directives', () => {
    it('appends both directives when autoRouting=true and surface=repl', () => {
      const out = assembleSystemPrompt(BASE, true, 'repl');
      expect(out).toContain(BASE);
      expect(out).toContain(ROUTING_DIRECTIVE);
      expect(out).toContain(END_OF_TURN_DIRECTIVE);
    });

    it('orders sections as: base, routing, shared-context, end-of-turn', () => {
      // Invariant: end-of-turn must be the final block so it lands in the
      // model's highest-attention tail region. Routing rides between base
      // and end-of-turn — its content is structural guidance, not a
      // turn-terminator. SHARED_CONTEXT_DIRECTIVE sits after routing (and
      // after narration) but before end-of-turn.
      const out = assembleSystemPrompt(BASE, true, 'repl');
      expect(out).toBeDefined();
      const baseIdx = out!.indexOf(BASE);
      const routingIdx = out!.indexOf(ROUTING_DIRECTIVE);
      const sharedIdx = out!.indexOf(SHARED_CONTEXT_DIRECTIVE);
      const endIdx = out!.indexOf(END_OF_TURN_DIRECTIVE);
      expect(baseIdx).toBeLessThan(routingIdx);
      expect(routingIdx).toBeLessThan(sharedIdx);
      expect(sharedIdx).toBeLessThan(endIdx);
    });

    it('separates sections with a blank line', () => {
      const out = assembleSystemPrompt(BASE, true, 'repl');
      expect(out).toBeDefined();
      // Five sections (base, routing, narration, shared-context, end-of-turn)
      // → at least four `\n\n` separators.
      const separators = (out!.match(/\n\n/g) ?? []).length;
      expect(separators).toBeGreaterThanOrEqual(4);
    });
  });

  describe('ROUTING_DIRECTIVE content', () => {
    it('routes /ground-state as a pre-write trigger in the primary routing block', () => {
      // Regression guard (the "agent ran inline git instead of /ground-state"
      // fix): /ground-state must live in the imperative "Route recurring work"
      // block, not only under the weaker "exploratory investigators" heading.
      // When it sat under "exploratory", the agent gated it out during
      // concrete implementation work and substituted inline `git status` /
      // `get_runtime_state` for the skill.
      const groundStateIdx = ROUTING_DIRECTIVE.indexOf('/ground-state');
      const exploratoryIdx = ROUTING_DIRECTIVE.indexOf('the task is exploratory');
      expect(groundStateIdx).toBeGreaterThan(-1);
      expect(exploratoryIdx).toBeGreaterThan(-1);
      // The first (authoritative) /ground-state mention sits above the
      // exploratory section, i.e. in the primary routing block.
      expect(groundStateIdx).toBeLessThan(exploratoryIdx);
    });

    it('warns against substituting inline git / get_runtime_state for /ground-state', () => {
      // The anti-substitution clause is the core of the fix: without it the
      // imperative names a behavior ("establish git state") that the cheap
      // inline tools satisfy, so the skill never gets invoked.
      expect(ROUTING_DIRECTIVE).toMatch(/Do NOT substitute inline/);
      expect(ROUTING_DIRECTIVE).toContain('get_runtime_state');
    });

    it('keeps an escape hatch when /ground-state dispatch fails', () => {
      // A hard prohibition with no fallback is worse than the pre-fix state:
      // at depth limits or when the skill manifest is unavailable, the agent
      // would otherwise be told to neither call the skill nor use the inline
      // fallback.
      expect(ROUTING_DIRECTIVE).toMatch(/dispatch fails/);
      expect(ROUTING_DIRECTIVE).toMatch(/fall back to inline checks/);
    });

    it('pins the parallel-first scheduling posture', () => {
      expect(ROUTING_DIRECTIVE).toContain('Default to parallel execution');
    });

    it('names all three tiers of the tiered dispatch model', () => {
      // Regression guard for #1675: the tiered dispatch model (recon-parallel,
      // synthesis-inline, implementation-guarded) must be present in the
      // routing directive so the interactive model applies it without a skill
      // invocation. If any tier is removed the enforcement layer is silently
      // lost and the agent collapses back to unstructured fan-out.
      expect(ROUTING_DIRECTIVE).toContain('Recon tier');
      expect(ROUTING_DIRECTIVE).toContain('Synthesis');
      expect(ROUTING_DIRECTIVE).toContain('Implementation tier');
    });

    it('constrains recon tier to read-only, parallel, speculative agents', () => {
      // The key safety property: recon agents must have no write authority.
      // A model that reads "recon" but dispatches write-capable agents defeats
      // the guard entirely.
      expect(ROUTING_DIRECTIVE).toMatch(/read.only/);
      expect(ROUTING_DIRECTIVE).toContain('no write authority');
    });

    it('constrains implementation tier to single, guarded dispatch', () => {
      // The implementation tier must be bounded: at most one write-capable
      // subagent per synthesis decision, gated on a confirmed hypothesis.
      expect(ROUTING_DIRECTIVE).toMatch(/at most one write-capable subagent/);
      expect(ROUTING_DIRECTIVE).toContain('confirmed hypothesis');
    });

    it('keeps synthesis inline in the parent context', () => {
      // Delegating synthesis loses the tradeoff-resolution property: the child
      // cannot access the parent blackboard and cannot reduce across all recon
      // findings simultaneously. The directive must name this constraint.
      expect(ROUTING_DIRECTIVE).toMatch(/inline/);
      expect(ROUTING_DIRECTIVE).toContain('do not delegate synthesis to a subagent');
    });

    it('places the tiered dispatch model after the parallel-execution paragraph', () => {
      // Structural guard: the tiered model must follow (and refine) the
      // parallel-first posture, not precede it. Reading order matters: the
      // agent reads the posture first, then the tiered structure that
      // implements it.
      const parallelIdx = ROUTING_DIRECTIVE.indexOf('Default to parallel execution');
      const tieredIdx = ROUTING_DIRECTIVE.indexOf('Tiered dispatch model');
      expect(parallelIdx).toBeGreaterThan(-1);
      expect(tieredIdx).toBeGreaterThan(-1);
      expect(parallelIdx).toBeLessThan(tieredIdx);
    });
  });

  describe('END_OF_TURN_DIRECTIVE content', () => {
    it('names all five terminal kinds', () => {
      expect(END_OF_TURN_DIRECTIVE).toMatch(/\bWaiting\b/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/\bDone\b/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/\bBlocked\b/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/\bAsking\b/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/\bInterrupted\b/);
    });

    it('uses the bold-heading format the terminal-state parser accepts', () => {
      // Contract: `parseTerminalState()` in cli/commands/interactive/
      // terminal-state.ts matches headings like `**Done**`. If the directive
      // drifts to a different format (e.g. `# Done`) without the parser
      // following, the ledger silently breaks. This test pins the format.
      expect(END_OF_TURN_DIRECTIVE).toContain('**Done**');
      expect(END_OF_TURN_DIRECTIVE).toContain('**Blocked**');
      expect(END_OF_TURN_DIRECTIVE).toContain('**Asking**');
      expect(END_OF_TURN_DIRECTIVE).toContain('**Interrupted**');
      expect(END_OF_TURN_DIRECTIVE).toContain('**Waiting**');
    });

    it('reserves Interrupted for user halts and routes background waits to Waiting', () => {
      expect(END_OF_TURN_DIRECTIVE).toContain('Use Interrupted only when the user halted the work.');
      expect(END_OF_TURN_DIRECTIVE).toContain('Never use Interrupted for this.');
      // Waiting is offered before Interrupted so the model meets the right
      // state first when its turn ends on a running background job.
      expect(END_OF_TURN_DIRECTIVE.indexOf('**Waiting**')).toBeLessThan(
        END_OF_TURN_DIRECTIVE.indexOf('**Interrupted**'),
      );
    });

    it('makes Not checked and Undo omittable when trivially empty', () => {
      expect(END_OF_TURN_DIRECTIVE).toContain('- Not checked:');
      expect(END_OF_TURN_DIRECTIVE).toContain('omit this bullet when nothing material');
      expect(END_OF_TURN_DIRECTIVE).toContain('- Undo:');
      expect(END_OF_TURN_DIRECTIVE).toContain('irreversible');
      expect(END_OF_TURN_DIRECTIVE).toContain('omit this bullet otherwise');
      for (const line of END_OF_TURN_DIRECTIVE.split('\n').filter((line) => /^- (Not checked|Undo):/.test(line))) {
        expect(line).not.toContain('—');
      }
    });

    it('carries the uncommitted-mutation guard in the Done block', () => {
      // Regression guard for the commit-gate invariant (pattern card
      // "world_changed && commits=0 leaves work in an unrecoverable
      // intermediate state"). A Done state that claims clean completion while
      // files were mutated but never committed is the failure this prevents.
      // The check is self-observed: the agent reasons from its own in-turn
      // tool history, because world_changes telemetry (facets/derive.ts) is
      // computed post-session and is not visible to the model at turn-end.
      expect(END_OF_TURN_DIRECTIVE).toMatch(/git commit/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/uncommitted/i);
    });

    it('carries an Assumptions bullet in the Done block for declined ask_question proceeds', () => {
      // Regression guard for issue #5107: when the agent proceeds on a stated
      // assumption after a cancelled/declined ask_question, the Done block must
      // have a named slot for it. Without this bullet the guidance in the
      // Answerability section ("record the assumption in your Done terminal
      // state") has nowhere to land and operators cannot inspect what assumption
      // was made during async review.
      //
      // The bullet is optional (omit when no assumptions were made) so it must
      // carry explicit omit semantics, not "always include" semantics.
      expect(END_OF_TURN_DIRECTIVE).toContain('- Assumptions:');
      expect(END_OF_TURN_DIRECTIVE).toMatch(/declined or cancelled ask_question/);
      expect(END_OF_TURN_DIRECTIVE).toMatch(/omit this bullet when no assumptions were made/);
    });
  });

  describe('end-to-end contract with parseTerminalState', () => {
    // These tests are the central regression guard for the verdict-ledger
    // feature. They simulate a model that followed the END_OF_TURN_DIRECTIVE
    // and assert that the parser the REPL uses can recover a non-null verdict.
    // If either the directive or the parser drift such that they no longer
    // agree on the format, these tests fail before the ledger silently breaks
    // in production.

    it('parses a Done response shaped like the directive prescribes', () => {
      const response = [
        'I refactored the cache layer and ran the suite.',
        '',
        '**Done**',
        '- What was done: extracted CacheManager into its own module',
        '- Evidence that exists: 47 tests pass, no new failures',
        '- What changed in the world: src/cache/manager.ts created',
        '- Deferred: none',
        '- Not checked: production traffic was not exercised.',
        '- Undo: revert the cache extraction commit.',
      ].join('\n');

      const verdict = parseTerminalState(response);
      expect(verdict).not.toBeNull();
      expect(verdict?.kind).toBe('done');
      expect(verdict?.whatWasDone).toContain('CacheManager');
      expect(verdict?.evidence).toContain('47 tests');
      expect(verdict?.whatChanged).toContain('src/cache/manager.ts created');
      expect(verdict?.deferred).toBe('none');
      expect(verdict?.notChecked).toBe('production traffic was not exercised.');
      expect(verdict?.undoSteps).toBe('revert the cache extraction commit.');
    });

    it('parses a Blocked response shaped like the directive prescribes', () => {
      const response = [
        'I cannot proceed without credentials.',
        '',
        '**Blocked**',
        '- What blocks: missing GITHUB_TOKEN in env',
        '- What must change to unblock: operator exports the token',
        '- What has already been done: branch created, diff staged',
      ].join('\n');

      const verdict = parseTerminalState(response);
      expect(verdict).not.toBeNull();
      expect(verdict?.kind).toBe('blocked');
      expect(verdict?.whatBlocks).toContain('GITHUB_TOKEN');
      expect(verdict?.unblockCondition).toContain('operator');
      expect(verdict?.alreadyDone).toContain('branch created');
    });

    it('parses an Asking response shaped like the directive prescribes', () => {
      const response = [
        '**Asking**',
        '- One precise question: should I bump major or minor version?',
        '- The assumption it resolves: whether the API change is breaking',
        '- What you will do once answered: tag the release and push',
      ].join('\n');

      const verdict = parseTerminalState(response);
      expect(verdict).not.toBeNull();
      expect(verdict?.kind).toBe('asking');
      expect(verdict?.question).toContain('major or minor');
    });

    it('parses a Waiting response shaped like the directive prescribes', () => {
      const response = [
        '**Waiting**',
        '- Waiting on: proc-3f9a, the PR merge loop',
        '- On wake: summarize which PRs merged and which failed',
        '- Progress: get_background_job_health proc-3f9a',
      ].join('\n');

      const verdict = parseTerminalState(response);
      expect(verdict?.kind).toBe('waiting');
      expect(verdict?.waitingOn).toContain('proc-3f9a');
      expect(verdict?.onWake).toContain('summarize');
      expect(verdict?.progressAt).toContain('get_background_job_health');
    });

    it('parses an Interrupted response shaped like the directive prescribes', () => {
      const response = [
        '**Interrupted**',
        '- What you were doing: running the migration script',
        '- Where state was saved: ~/.afk/state/sessions/abc.json',
        '- What resumption requires: re-run with --resume abc',
      ].join('\n');

      const verdict = parseTerminalState(response);
      expect(verdict).not.toBeNull();
      expect(verdict?.kind).toBe('interrupted');
      expect(verdict?.whatWasInProgress).toContain('migration');
    });
  });
});
