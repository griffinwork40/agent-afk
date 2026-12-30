import { describe, expect, it } from 'vitest';
import { prefillChunks } from './slash.interaction.js';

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
