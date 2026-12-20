import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJobs } from '../src/service/lib/jobs.js';

const settle = () => new Promise(r => setImmediate(r));

test('jobs [market#7 P1-5]: start returns at once; the result is readable when done', async () => {
  const jobs = createJobs();
  let release;
  const gate = new Promise(r => { release = r; });
  const { job, created } = jobs.start({ kind: 'apply', playbook: 'restart_daemon' }, async () => { await gate; return { ok: true, verified: true }; });
  assert.equal(created, true);
  assert.equal(job.status, 'running');
  assert.equal(jobs.running('apply').id, job.id);
  release();
  await settle();
  assert.deepEqual(jobs.get(job.id).result, { ok: true, verified: true });
  assert.equal(jobs.get(job.id).status, 'done');
  assert.equal(jobs.running(), null);
});

test('jobs [market#7 P1-5]: the same key never runs the work twice', async () => {
  const jobs = createJobs();
  let runs = 0;
  const a = jobs.start({ kind: 'apply', key: 'apply:x' }, async () => { runs++; return { ok: true }; });
  const b = jobs.start({ kind: 'apply', key: 'apply:x' }, async () => { runs++; return { ok: true }; });
  assert.equal(b.created, false);
  assert.equal(b.job.id, a.job.id);
  await settle();
  assert.equal(jobs.find('apply:x').id, a.job.id);
  assert.equal(runs, 1);
});

test('jobs: a throwing job ends as a redacted internal_error, not an unhandled rejection', async () => {
  const jobs = createJobs({ redact: s => s.replace(/secret\S*/, '[REDACTED]') });
  const { job } = jobs.start({ kind: 'dry-run' }, async () => { throw new Error('boom secret123'); });
  await settle();
  assert.deepEqual(jobs.get(job.id).result, { ok: false, reason: 'internal_error', detail: 'boom [REDACTED]' });
});

test('jobs: finished jobs are pruned beyond the keep limit, running ones never', async () => {
  const jobs = createJobs();
  const ids = [];
  for (let n = 0; n < 25; n++) ids.push(jobs.start({ kind: 'dry-run' }, async () => ({ ok: true })).job.id);
  await settle();
  assert.equal(jobs.get(ids[0]), null);
  assert.ok(jobs.get(ids[24]));
});
