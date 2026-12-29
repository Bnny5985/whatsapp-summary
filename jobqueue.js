// One heavy local job at a time. Jobs for the model that is already loaded go first (a few in a row at most), so that models are
// not swapped for every message. Every job has a time limit and can be cancelled, while it waits and while it runs.

class JobError extends Error { constructor(code, text) { super(text); this.name = 'JobError'; this.code = code; } }
const TEXT = { cancelled: 'העבודה בוטלה', timeout: 'העבודה לא הסתיימה בזמן', full: 'יש יותר מדי עבודות בתור' };
const fail = (code) => new JobError(code, TEXT[code]);

function createJobQueue({ inARow = 8, maxWaiting = 500 } = {}) {
  const waiting = [];
  let running = null; let lastKey = null; let streak = 0;

  function next() {
    if (running || !waiting.length) return;
    let i = streak < inARow ? waiting.findIndex((j) => j.key === lastKey) : waiting.findIndex((j) => j.key !== lastKey);
    if (i < 0) i = 0;
    const [job] = waiting.splice(i, 1);
    streak = job.key === lastKey ? streak + 1 : 1;
    lastKey = job.key;
    start(job);
  }
  async function start(job) {
    running = job;
    const limit = setTimeout(() => job.stop('timeout'), job.timeoutMs);
    try { job.resolve(await job.fn(job.abort.signal)); } catch (e) { job.reject(job.why ? fail(job.why) : e); } finally {
      clearTimeout(limit);
      job.done();
      running = null; // only now: the next one never starts while this one still holds a model
      next();
    }
  }
  /** fn(signal) must end soon after the signal is aborted. key: the model it needs. */
  function run({ key, signal = null, timeoutMs = 120000, label = '' }, fn) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(fail('cancelled'));
      if (waiting.length >= maxWaiting) return reject(fail('full'));
      const job = { key, label, fn, timeoutMs, resolve, reject, why: null, abort: new AbortController() };
      job.stop = (why) => {
        if (job.why) return;
        job.why = why;
        const at = waiting.indexOf(job);
        if (at >= 0) { waiting.splice(at, 1); job.done(); }
        reject(fail(why)); // the caller does not wait for the model to let go
        job.abort.abort();
      };
      const onAbort = () => job.stop('cancelled');
      job.done = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting.push(job);
      next();
    });
  }
  function cancelAll() { const n = waiting.length + (running ? 1 : 0); for (const j of [...waiting]) j.stop('cancelled'); running?.stop('cancelled'); return n; }
  return { run, cancelAll, status: () => ({ running: running ? running.label || String(running.key) : null, waiting: waiting.length }) };
}

module.exports = { createJobQueue, JobError };
