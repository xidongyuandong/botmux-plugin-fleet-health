// Background jobs for slow repair steps. The Dashboard proxy gives a plugin
// service 30 s to send response headers (and closes the upstream socket after
// that), while a restart plus its verification can take minutes. So dry-run
// and apply answer at once with a job id; the Dashboard polls the job.
import { randomBytes } from 'node:crypto';

const MAX_FINISHED = 20;

/**
 * @param {{ now?: () => number, redact?: (s:string)=>string }} [options]
 */
export function createJobs({ now = () => Date.now(), redact = s => s } = {}) {
  const jobs = new Map(); // id -> job, insertion order = age
  const byKey = new Map(); // dedupe key -> id

  function prune() {
    const finished = [...jobs.values()].filter(j => j.status !== 'running');
    for (const j of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) {
      jobs.delete(j.id);
      if (j.key && byKey.get(j.key) === j.id) byKey.delete(j.key);
    }
  }

  /**
   * Start `fn` in the background. With a `key`, a second start for the same
   * key returns the existing job instead of running `fn` again, so a retried
   * request never repeats the work.
   * @returns {{ job: object, created: boolean }}
   */
  function start({ kind, playbook, key = null }, fn) {
    const existingId = key ? byKey.get(key) : null;
    if (existingId && jobs.has(existingId)) return { job: view(jobs.get(existingId)), created: false };
    const job = { id: randomBytes(12).toString('hex'), kind, playbook, key, status: 'running', startedAt: now(), finishedAt: null, result: null };
    jobs.set(job.id, job);
    if (key) byKey.set(key, job.id);
    Promise.resolve()
      .then(fn)
      .then(result => { job.result = result; })
      .catch(err => { job.result = { ok: false, reason: 'internal_error', detail: redact(String(err?.message ?? err)).slice(0, 300) }; })
      .finally(() => { job.status = 'done'; job.finishedAt = now(); prune(); });
    return { job: view(job), created: true };
  }

  /** Running job of a kind (and playbook), if any. */
  function running(kind, playbook) {
    for (const j of jobs.values()) {
      if (j.status === 'running' && (!kind || j.kind === kind) && (!playbook || j.playbook === playbook)) return view(j);
    }
    return null;
  }

  function get(id) {
    const j = jobs.get(id);
    return j ? view(j) : null;
  }

  /** Job previously started under `key`, if it is still kept. */
  function find(key) {
    const id = byKey.get(key);
    return id && jobs.has(id) ? view(jobs.get(id)) : null;
  }

  return { start, get, running, find };
}

function view(j) {
  return { id: j.id, kind: j.kind, playbook: j.playbook, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt, result: j.result };
}
