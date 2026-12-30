import { describe, expect, it, vi } from 'vitest';
import { TelegramWriter } from '../writer.telegram.js';
import { createSlashInteraction, prefillChunks } from './slash.interaction.js';

describe('prefillChunks', () => {
  const prefill = (message: string) => ({ kind: 'prefill', message });

  it('keeps instructions that look like framework headers', () => {
    expect(prefillChunks(prefill('[task: keep compat]\nImplement it'))).toEqual(['<pre>[task: keep compat]\nImplement it</pre>']);
  });

  it('drops only the attribution the bot added for this sender', () => {
    const own = '[from Ann (id 1)]: ';
    expect(prefillChunks(prefill(`${own}Do not touch config\nRun tests`), own)).toEqual(['<pre>Do not touch config\nRun tests</pre>']);
    expect(prefillChunks(prefill('[from Bob (id 2)]: hi'), own)).toEqual(['<pre>[from Bob (id 2)]: hi</pre>']);
  });

  it.each(['continue', undefined, null, { kind: 'submit', message: 'x' }, prefill('  ')])('sends nothing for %j', (result) => {
    expect(prefillChunks(result)).toEqual([]);
  });
});

describe('createSlashInteraction', () => {
  it('does not open a menu when the session ended while earlier output was being sent', async () => {
    let current = true;
    const choose = vi.fn();
    const writer = new TelegramWriter();
    writer.fn('Files to restore (1):');
    const interaction = createSlashInteraction({
      ctx: {} as never, route: { chatId: 5 }, writer, menus: { choose } as never,
      sendHtml: async () => { current = false; },
      isSessionCurrent: () => current, isSuperseded: () => false,
    });
    expect(await interaction.choose({ corrId: 'c', title: 'Restore files?', options: [{ value: '0', label: 'Yes' }] })).toBeNull();
    expect(choose).not.toHaveBeenCalled();
    expect(writer.toHtmlChunks().join('')).toContain('switched conversations');
  });
});
