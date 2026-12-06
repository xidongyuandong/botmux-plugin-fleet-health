// Incremental daemon-log reader with byte cursors. Works on raw bytes so
// invalid or split UTF-8 can never shift offsets. The very first run only
// records a baseline; files that appear later are read from the start.
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { excerpt } from './redact.js';

const MAX_READ = 2 * 1024 * 1024;
const MAX_BACKLOG = 64 * 1024 * 1024;
const HEAD_BYTES = 256;
const NL = 0x0a;
const ERROR_LINE = /\]\s*\[(?:ERROR|FATAL)\]/;
const SUBMIT_UNCONFIRMED = /submit_unconfirmed/;

function readAt(path, start, length) {
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

function headHash(path, size) {
  if (size === 0) return null;
  return createHash('sha256').update(readAt(path, 0, Math.min(HEAD_BYTES, size))).digest('hex');
}

/**
 * @param {string} logsDir
 * @param {Record<string,{ino:number,offset:number,head:string|null}>} cursors
 * @returns {{ cursors: object, faults: object[], lines: object[], notes: object[], error?: string }}
 */
export function readNewLogLines(logsDir, cursors = {}) {
  const firstRun = Object.keys(cursors).length === 0;
  const next = {};
  const faults = [];
  const lines = [];
  const notes = [];
  let names;
  try { names = readdirSync(logsDir).filter(n => n.endsWith('.log')).sort(); } catch (err) {
    return { cursors, faults, lines, notes, error: `logs_unreadable: ${err?.code ?? err}` };
  }

  for (const name of names) {
    const path = join(logsDir, name);
    try {
      const st = statSync(path);
      const prev = cursors[name];
      // Head hash is computed once the head is complete; until then it is only
      // compared when both sides have a full head.
      const head = st.size >= HEAD_BYTES ? headHash(path, st.size) : null;
      if (!prev) {
        next[name] = { ino: st.ino, offset: firstRun ? st.size : 0, head };
        if (firstRun) continue;
      }
      const base = next[name] ?? prev;
      const rotated = base.ino !== st.ino || st.size < base.offset || (base.head && head && base.head !== head);
      let start = rotated ? 0 : base.offset;
      if (st.size - start > MAX_BACKLOG) {
        notes.push({ kind: 'log_backlog_skipped', file: name, skippedBytes: st.size - start - MAX_READ });
        start = st.size - MAX_READ;
      }
      const length = Math.min(st.size - start, MAX_READ);
      if (length <= 0) { next[name] = { ino: st.ino, offset: start, head }; continue; }

      const buf = readAt(path, start, length);
      const lastNl = buf.lastIndexOf(NL);
      if (lastNl < 0) {
        if (length < MAX_READ) { next[name] = { ino: st.ino, offset: start, head }; continue; }
        // A single line longer than MAX_READ: drop this chunk and move on.
        notes.push({ kind: 'log_oversized_line', file: name, offset: start, bytes: length });
        next[name] = { ino: st.ino, offset: start + length, head };
        continue;
      }
      next[name] = { ino: st.ino, offset: start + lastNl + 1, head };
      if (st.size - next[name].offset > 0) notes.push({ kind: 'log_backlog', file: name, backlogBytes: st.size - next[name].offset });

      let errors = 0;
      const errorSamples = [];
      let lineStart = 0;
      while (lineStart <= lastNl) {
        const end = buf.indexOf(NL, lineStart);
        const line = buf.subarray(lineStart, end).toString('utf8');
        const absStart = start + lineStart;
        const absEnd = start + end + 1;
        lineStart = end + 1;
        if (!line.trim()) continue;
        const level = ERROR_LINE.test(line) ? 'error' : /\[WARN\]/.test(line) ? 'warn' : 'info';
        lines.push({ file: name, level, text: excerpt(line, 300) });
        if (level === 'error') {
          errors++;
          if (errorSamples.length < 3) errorSamples.push(excerpt(line));
        }
        if (SUBMIT_UNCONFIRMED.test(line)) {
          faults.push({ kind: 'submit_unconfirmed', file: name, ino: st.ino, offsetStart: absStart, offsetEnd: absEnd, sample: excerpt(line), rotated: !!rotated });
        }
      }
      if (errors) faults.push({ kind: 'error', file: name, ino: st.ino, count: errors, samples: errorSamples, offsetStart: start, offsetEnd: next[name].offset, rotated: !!rotated });
    } catch (err) {
      // One unreadable file must not stop the others or the whole check.
      if (cursors[name]) next[name] = cursors[name];
      notes.push({ kind: 'log_file_unreadable', file: name, error: String(err?.code ?? err) });
    }
  }
  return { cursors: next, faults, lines: lines.slice(-200), notes };
}
