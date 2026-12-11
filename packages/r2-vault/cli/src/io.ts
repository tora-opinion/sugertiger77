import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';

export interface OutputStream {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
}

export interface Output {
  stdout: OutputStream;
  stderr: OutputStream;
}

export interface Prompter {
  ask(prompt: string): Promise<string>;
  askHidden(prompt: string): Promise<string>;
  confirm(prompt: string): Promise<boolean>;
}

export class PromptInterruptedError extends Error {
  constructor() {
    super('Prompt interrupted');
    this.name = 'PromptInterruptedError';
  }
}

export function createNodePrompter(): Prompter {
  return {
    async ask(prompt: string): Promise<string> {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
    async askHidden(prompt: string): Promise<string> {
      process.stderr.write(prompt);
      if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
        const rl = createInterface({ input: process.stdin });
        try {
          return await rl.question('');
        } finally {
          rl.close();
        }
      }

      const input = process.stdin;
      const decoder = new StringDecoder('utf8');
      let value = '';
      input.setRawMode(true);
      input.resume();
      return await new Promise<string>((resolve, reject) => {
        const cleanup = (): void => {
          input.off('data', onData);
          input.setRawMode(false);
          input.pause();
          process.stderr.write('\n');
        };
        const onData = (chunk: Buffer): void => {
          const text = decoder.write(chunk);
          for (const character of text) {
            if (character === '\u0003') {
              cleanup();
              reject(new PromptInterruptedError());
              return;
            }
            if (character === '\r' || character === '\n') {
              cleanup();
              resolve(value);
              return;
            }
            if (character === '\u007f' || character === '\b') {
              const points = Array.from(value);
              points.pop();
              value = points.join('');
            } else if (character >= ' ') {
              value += character;
            }
          }
        };
        input.on('data', onData);
      });
    },
    async confirm(prompt: string): Promise<boolean> {
      const answer = (await this.ask(`${prompt} [y/N] `)).trim().toLowerCase();
      return answer === 'y' || answer === 'yes';
    },
  };
}

export function createNodeOutput(): Output {
  return { stdout: process.stdout, stderr: process.stderr };
}
