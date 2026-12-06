// Plugin-private persistent state under BOTMUX_PLUGIN_HOME. Atomic writes.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createStore(home) {
  const dir = join(home, 'state');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = name => join(dir, name);

  function read(name, fallback) {
    try { return JSON.parse(readFileSync(file(name), 'utf8')); } catch { return fallback; }
  }
  function write(name, value) {
    const tmp = `${file(name)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file(name));
  }
  function audit(entry) {
    appendFileSync(file('audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  }
  function readAudit(limit = 100) {
    try {
      return readFileSync(file('audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-limit).map(l => JSON.parse(l));
    } catch { return []; }
  }
  return { read, write, audit, readAudit, dir };
}
