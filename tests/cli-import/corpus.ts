// Synthetic wire examples only, not claims about installed tools or their output framing.
export interface Corpus {
  name: string;
  help: Record<string, string>;
  examples: readonly { argv: readonly string[]; stdout: string }[];
}

export const contacts: Corpus = {
  name: 'contacts',
  help: {
    '': `Usage: contacts <command> [options]
Commands:
  search   Find contacts by name
  lookup   Read one contact by ID`,
    search: `Usage: contacts search <name> --format json
Options:
  --format <format>  Output format (json or text)`,
    lookup: `Usage: contacts lookup <id> --format json
Options:
  --format <format>  Output format (json or text)`,
  },
  examples: [
    {
      argv: ['search', 'Alex Morgan', '--format', 'json'],
      stdout: '[{"id":"c1","name":"Alex Morgan"},{"id":"c2","name":"Alex Morgan"}]\n',
    },
    {
      argv: ['lookup', 'c2', '--format', 'json'],
      stdout: '{"id":"c2","name":"Alex Morgan","email":"second@example.invalid"}\n',
    },
  ],
};

export const imsg: Corpus = {
  name: 'imsg',
  help: {
    '': `Usage: imsg <command> [options]
Commands:
  chats    List recent chats
  history  Read messages in a chat
  send     Send a message`,
    chats: `Usage: imsg chats --limit <count> --json
Options:
  --limit <count>  Maximum chats (integer 1-50)
  --json           Print JSON lines`,
    history: `Usage: imsg history --chat-id <id> --limit <count> --json
Options:
  --chat-id <id>   Numeric chat ID
  --limit <count>  Maximum messages (integer 1-50)
  --json           Print JSON lines`,
    send: 'Usage: imsg send --to <recipient> --text <message>',
  },
  examples: [
    {
      argv: ['chats', '--limit', '2', '--json'],
      stdout: '{"id":41,"name":"Alex Morgan"}\n{"id":42,"name":"Alex Morgan"}\n',
    },
    {
      argv: ['history', '--chat-id', '42', '--limit', '2', '--json'],
      stdout: '{"chat_id":42,"text":"First"}\n{"chat_id":42,"text":"Second"}\n',
    },
  ],
};
