import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readNewLogLines } from '../src/service/lib/logs.js';
import { redact } from '../src/service/lib/redact.js';

test('redact: planted secrets never survive', () => {
  // Token-shaped values are assembled at runtime so the source never contains
  // a literal that secret scanners or push protection would flag.
  const fake = (prefix, n) => prefix + 'x9'.repeat(n);
  const planted = [
    fake('s' + 'k-', 12), fake('gh' + 'p_', 18), fake('xo' + 'xb-', 8),
    fake('gl' + 'pat-', 10), 'Bearer abcdef0123456789xyz', 'token=supersecretvalue',
    'https://x/login?token=abcdef123456&x=1', '"api_key": "abcdefghij123"',
  ];
  for (const s of planted) {
    const out = redact(`line with ${s} inside`);
    assert.match(out, /\[REDACTED\]/, s);
    assert.ok(!out.includes(s.split(/[=: ]/).pop().replace(/"/g, '')), `${s} leaked: ${out}`);
  }
  assert.equal(redact('ordinary log line 123'), 'ordinary log line 123');
});

function tmpLogs() {
  const dir = mkdtempSync(join(tmpdir(), 'health-logs-'));
  return { dir, file: join(dir, 'daemon-0-err.log') };
}

test('logs: first encounter is a baseline, only later lines count', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, '[2026-12-04T00:00:00Z] [ERROR] old history\n');
  const first = readNewLogLines(dir, {});
  assert.deepEqual(first.faults, []);
  appendFileSync(file, '[2026-12-04T00:01:00Z] [ERROR] new failure token=abcdefghijk\n');
  const second = readNewLogLines(dir, first.cursors);
  assert.equal(second.faults[0].kind, 'error');
  assert.equal(second.faults[0].count, 1);
  assert.match(second.faults[0].samples[0], /\[REDACTED\]/);
});

test('logs: partial trailing line waits for completion', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, '');
  const c0 = readNewLogLines(dir, {}).cursors;
  appendFileSync(file, '[x] [ERROR] half');
  const r1 = readNewLogLines(dir, c0);
  assert.equal(r1.faults.length, 0);
  appendFileSync(file, ' done\n');
  const r2 = readNewLogLines(dir, r1.cursors);
  assert.equal(r2.faults[0].count, 1);
});

test('logs: rotation restarts from zero', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, 'a\nb\nc\n');
  const c0 = readNewLogLines(dir, {}).cursors;
  renameSync(file, `${file}.1`);
  writeFileSync(file, '[x] [ERROR] after rotate\n');
  const r = readNewLogLines(dir, c0);
  assert.equal(r.faults[0].rotated, true);
});

test('logs: submit_unconfirmed lines are surfaced with byte offsets', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, '');
  const c0 = readNewLogLines(dir, {}).cursors;
  appendFileSync(file, '[t] [WARN] [90a39d94] Worker user_notify: 错误码：submit_unconfirmed\n');
  const r = readNewLogLines(dir, c0);
  const f = r.faults.find(x => x.kind === 'submit_unconfirmed');
  assert.equal(f.offsetStart, 0);
  assert.ok(f.offsetEnd > 0);
});

test('logs [review#8]: a file appearing after the first run is read from the start', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, 'x\n');
  const c0 = readNewLogLines(dir, {}).cursors;
  writeFileSync(join(dir, 'daemon-9-err.log'), '[t] [ERROR] early line in new file\n');
  const r = readNewLogLines(dir, c0);
  assert.equal(r.faults.find(f => f.file === 'daemon-9-err.log').count, 1);
});

test('logs [review#8]: invalid UTF-8 never shifts the byte offset', () => {
  const { dir, file } = tmpLogs();
  writeFileSync(file, '');
  const c0 = readNewLogLines(dir, {}).cursors;
  const bad = Buffer.concat([Buffer.from('[t] [WARN] '), Buffer.from([0xff, 0xfe, 0xe4]), Buffer.from(' broken\n')]);
  appendFileSync(file, bad);
  const r = readNewLogLines(dir, c0);
  assert.equal(r.cursors['daemon-0-err.log'].offset, bad.length);
  appendFileSync(file, '[t] [ERROR] next\n');
  const r2 = readNewLogLines(dir, r.cursors);
  assert.equal(r2.faults[0].offsetStart, bad.length);
});

test('logs [review#8]: copytruncate followed by regrowth past the old offset is detected', () => {
  const { dir, file } = tmpLogs();
  const filler = `${'[t] [INFO] old content line padding padding padding\n'.repeat(10)}`;
  writeFileSync(file, filler);
  const c0 = readNewLogLines(dir, {}).cursors;
  writeFileSync(file, `${'[t] [ERROR] new generation after truncate padding padding\n'.repeat(12)}`);
  const r = readNewLogLines(dir, c0);
  const f = r.faults.find(x => x.kind === 'error');
  assert.equal(f.rotated, true);
  assert.equal(f.count, 12);
});

test('logs [review#8]: unreadable directory is reported, cursors kept', () => {
  const r = readNewLogLines('/nonexistent/health-logs', { 'a.log': { ino: 1, offset: 5 } });
  assert.match(r.error, /logs_unreadable/);
  assert.deepEqual(r.cursors, { 'a.log': { ino: 1, offset: 5 } });
});
