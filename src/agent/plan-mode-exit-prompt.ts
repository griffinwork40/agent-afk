/**
 * The crafted implement-turn used when a session leaves plan mode.
 *
 * Invariant: this is the SINGLE source of truth for the plan-exit implement
 * prompt. Two call sites materialize it and MUST produce byte-identical text:
 *   - the `/plan off` slash command (`src/cli/slash/commands/plan.ts`), which
 *     seeds it as the next REPL user turn; and
 *   - the model-callable `exit_plan_mode` tool
 *     (`src/agent/tools/handlers/exit-plan-mode.ts`), which seeds the same turn
 *     through the session→REPL seed bridge on user approval.
 *
 * Lives in the agent layer (not under `src/cli`) so the agent-layer tool
 * handler can import it without inverting the cli→agent dependency direction.
 * It depends only on pre-resolved path strings, so it pulls in nothing from
 * either layer.
 *
 * @module agent/plan-mode-exit-prompt
 */

/**
 * Build the prompt seeded into the user's next message buffer when plan mode
 * is exited.
 *
 * When `planFilePath` is provided (model-initiated exit via `exit_plan_mode`):
 *   the seed instructs the model to implement the already-written plan file,
 *   binding the approved content hash so the model reads the exact snapshot.
 *
 * When `planFilePath` is absent (`/plan off` manual escape):
 *   the seed uses the original "save the plan, then implement" wording —
 *   preserving full backward compatibility with the slash-command path.
 *
 * `plansDir` is always an absolute path to the session's `<cwd>/.afk/plans/`
 * directory.
 */
export function buildPlanExitPrompt(
  plansDir: string,
  planFilePath?: string,
  contentHash?: string,
): string {
  if (planFilePath !== undefined) {
    // Model-initiated exit: plan was already written to disk before approval.
    // Instruct the model to read the exact approved snapshot — never reconstruct
    // from conversation.
    const hashNote =
      contentHash !== undefined
        ? ` (approved content hash: ${contentHash.slice(0, 8)})`
        : '';
    return [
      'The user has approved your plan. Writes are now permitted. Do two things, in order:',
      '',
      `1. Read the approved plan. The exact plan you submitted is at \`${planFilePath}\`${hashNote}. Read that file — do not reconstruct the plan from the conversation. This is the approved scope.`,
      '',
      '2. Implement the plan. Work through the steps recorded in the plan file, verifying as you go — run the project\'s lint/test gates where they apply. End in a terminal state: Done with evidence, Blocked with the exact unblock condition, or Asking one precise question.',
    ].join('\n');
  }

  // /plan off manual escape: original save-and-implement wording.
  return [
    'The user has switched off plan mode. Writes are now permitted. Do two things, in order:',
    '',
    `1. Save the plan. Write the plan you developed in this conversation to a new markdown file under \`${plansDir}/\` — pick a short, descriptive kebab-case filename (e.g. \`${plansDir}/refactor-auth-flow.md\`). Capture the full plan: the chosen approach, the concrete step-by-step changes, the risks named, and the alternatives considered. This is the durable record.`,
    '',
    '2. Implement the plan. Work through the steps you just recorded, verifying as you go — run the project\'s lint/test gates where they apply. End in a terminal state: Done with evidence, Blocked with the exact unblock condition, or Asking one precise question.',
  ].join('\n');
}
