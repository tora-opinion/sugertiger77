import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodePrompter } from '../src/io.js';

const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
let activeInput: EventEmitter | undefined;

afterEach(() => {
  if (activeInput) {
    if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
    else Reflect.deleteProperty(process, 'stdin');
    activeInput = undefined;
  }
});

describe('createNodePrompter', () => {
  it('pauses after leaving raw mode and resumes when the next hidden prompt starts', async () => {
    const events: string[] = [];
    const input = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      setRawMode: (enabled: boolean) => void;
      resume: () => void;
      pause: () => void;
    };
    input.isTTY = true;
    input.setRawMode = vi.fn((enabled: boolean) => { events.push(`raw:${enabled}`); });
    input.resume = vi.fn(() => { events.push('resume'); });
    input.pause = vi.fn(() => { events.push('pause'); });
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    activeInput = input;

    const prompter = createNodePrompter();
    const first = prompter.askHidden('first: ');
    input.emit('data', Buffer.from('value\r'));
    await expect(first).resolves.toBe('value');

    const second = prompter.askHidden('second: ');
    input.emit('data', Buffer.from('next\r'));
    await expect(second).resolves.toBe('next');

    expect(events).toEqual([
      'raw:true', 'resume', 'raw:false', 'pause',
      'raw:true', 'resume', 'raw:false', 'pause',
    ]);
  });
});
