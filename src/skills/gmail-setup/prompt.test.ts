import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const prompt = readFileSync(new URL('./prompts/system.md', import.meta.url), 'utf8');

describe('Gmail setup prompt contract', () => {
  test('separates agent commands from user-only OAuth', () => {
    const boundaries = prompt.split('## Inspect')[0]!;
    expect([...boundaries.matchAll(/^- `([^`]+)`/gm)].map(match => match[1])).toEqual([
      'afk gmail check', 'afk gmail install --yes', 'afk gmail verify <email>',
      "afk gmail configure '<json>' [--allow-send]",
    ]);
    expect(boundaries).toMatch(/Never read.*config files.*tokens.*callback URLs.*in chat/);
    expect(prompt).not.toMatch(/gog auth|set-default|set-accounts|brew install|go install/);
  });

  test('resumes from inventory without blanket approval or mailbox probes', () => {
    expect(prompt).toContain('Start and resume with `afk gmail check`');
    expect(prompt).toMatch(/explicit install consent before `afk gmail install --yes`/);
    expect(prompt).toMatch(/approval for the selected probes.*verify <email>.*only for a selected, approved address/);
    expect(prompt).toMatch(/valid:null.*not proof of revocation/);
  });

  test('requires a private desktop flow and Production before sign-in', () => {
    const terminal = prompt.split('## User terminal only')[1]!.split('## Confirm')[0]!;
    expect(terminal).toMatch(/Never execute.*yourself/);
    expect(terminal).toMatch(/own Google Cloud project.*Gmail API.*consent.*Desktop app/);
    expect(terminal).toMatch(/import-client[^]*In production[^]*not verification[^]*authorize <email>/);
    expect(terminal).toMatch(/explicit send approval.*authorize <email> --allow-send/);
  });

  test('protects existing access and confirms complete replacement', () => {
    expect(prompt).toMatch(/Preserve existing aliases.*Default new access to `read-only`.*including retained senders/);
    expect(prompt).toContain('replaces the entire policy');
    expect(prompt).toMatch(/AFK_GMAIL_ACCOUNTS.*AFK_GMAIL_NO_SEND=1.*AFK_GMAIL_ALLOW_SEND=1/);
    expect(prompt).toMatch(/explicit confirmation.*Recheck before writing.*afk gmail configure/);
    expect(prompt).toContain(`confirmed disable-all use \`afk gmail configure '{"accounts":[]}'\``);
  });

  test('rechecks partial writes and explains source-specific reads', () => {
    expect(prompt).toMatch(/policySaved:true.*afk gmail check.*effectiveAccess.*fresh AFK session/);
    expect(prompt).toMatch(/account: "all".*partial failures.*source account.*message ID/);
  });
});
