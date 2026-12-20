#!/usr/bin/env node
// Fake `botmux` binary for service integration tests. Behaviour comes from a
// scenario JSON file (FAKE_BOTMUX_SCENARIO); `restart` flips to the
// `afterRestart` view and records the call.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_BOTMUX_SCENARIO;
const scenario = JSON.parse(readFileSync(file, 'utf8'));
const restarted = existsSync(`${file}.restarted`);
const view = restarted && scenario.afterRestart ? { ...scenario, ...scenario.afterRestart } : scenario;
const [cmd] = process.argv.slice(2);
appendFileSync(`${file}.calls`, `${process.argv.slice(2).join(' ')}\n`);

if (cmd === '--version') { process.stdout.write(`${view.version ?? '3.59.40'}\n`); process.exit(0); }
if (cmd === 'status') { process.stdout.write(view.status); process.exit(view.statusExit ?? 0); }
if (cmd === 'observe') { process.stdout.write(JSON.stringify(view.observe)); process.exit(0); }
if (cmd === 'restart') {
  // A slow restart, as on a real fleet: blocks like the real command does.
  if (scenario.restartDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, scenario.restartDelayMs);
  if (scenario.restartExit) { process.stderr.write('restart failed\n'); process.exit(scenario.restartExit); }
  writeFileSync(`${file}.restarted`, '1');
  process.exit(0);
}
process.stderr.write(`fake botmux: unsupported ${cmd}\n`);
process.exit(2);
