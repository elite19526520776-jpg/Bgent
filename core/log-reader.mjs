import { openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { digest, logEvent } from './store.mjs';
import { tokenCounts } from './policy.mjs';

const bound = 192 * 1024;
const known = new Set(['token_count', 'task_started', 'task_complete', 'turn_aborted', 'context_compacted', 'error']);

export class LogReader {
  path = '';
  offset = 0;
  identity = '';
  remainder = '';
  counts = null;
  initialized = false;
  error = '';

  select(path) {
    this.path = path;
    this.offset = 0;
    this.remainder = '';
    this.identity = '';
    this.counts = null;
    this.initialized = false;
    this.error = '';
  }

  read(db) {
    if (!this.path) return;
    let file;
    try {
      file = openSync(this.path, 'r');
      const info = fstatSync(file);
      if (!info.isFile()) throw Error('Select a regular JSONL file.');
      const identity = [info.dev, info.ino, info.birthtimeMs].join(':');
      if (!this.initialized) {
        this.initialized = true;
        this.identity = identity;
        this.offset = info.size; // Watch arrivals after the user selected the file.
      }
      if (this.identity !== identity || this.offset > info.size) {
        this.offset = 0;
        this.remainder = '';
        this.identity = identity;
      }
      if (this.offset === info.size) { this.error = ''; return; }
      let skipped = false;
      if (info.size - this.offset > bound) {
        this.offset = info.size - bound;
        this.remainder = '';
        skipped = true;
      }
      const data = Buffer.alloc(Math.min(bound, info.size - this.offset));
      const length = readSync(file, data, 0, data.length, this.offset);
      this.offset += length;
      const lines = (this.remainder + data.toString('utf8', 0, length)).split('\n');
      this.remainder = (lines.pop() ?? '').slice(-bound);
      if (skipped) lines.shift();
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const payload = row?.payload;
        if (row?.type !== 'event_msg' || !known.has(payload?.type)) continue;
        if (payload.type === 'token_count' && payload.info?.last_token_usage) {
          this.counts = tokenCounts(payload.info.last_token_usage);
        }
        logEvent(db, {source: 'log', event: payload.type, session: digest(this.path), details: {usage: payload.type === 'token_count' ? this.counts : undefined}});
      }
      this.error = '';
    } catch (error) {
      this.error = error.message;
    } finally {
      if (file !== undefined) closeSync(file);
    }
  }
}

