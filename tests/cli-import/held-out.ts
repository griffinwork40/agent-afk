import type { Corpus } from './corpus.js';

// Acceptance only: keep separate from discovery examples and tuning inputs.
export const heldOut: Corpus = {
  name: 'stockroom',
  help: {
    '': 'Usage: stockroom <command>\nCommands:\n  shelf   Browse warehouse shelves',
    shelf: 'Usage: stockroom shelf <command>\nCommands:\n  inspect   Count crates in a bay',
    'shelf inspect': 'Usage: stockroom shelf inspect <bay>\nPrint the crate count as plain text.',
  },
  examples: [{ argv: ['shelf', 'inspect', 'Bay A & B'], stdout: 'Bay A & B: 7 crates\n' }],
};
