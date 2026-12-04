import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface TappedFrame {
  ts: number;
  dir: 'c->s' | 's->c';
  frame: unknown;
}

export class JsonRpcTap {
  readonly frames: TappedFrame[] = [];

  constructor(readonly logPath: string) {
    mkdirSync(dirname(logPath), { recursive: true });
  }

  record(dir: 'c->s' | 's->c', frame: unknown): void {
    const entry: TappedFrame = { ts: Date.now(), dir, frame };
    this.frames.push(entry);
    appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf8');
  }
}
