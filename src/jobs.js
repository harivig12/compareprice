/**
 * One queue for manual and scheduled runs.
 *
 * Jobs run one at a time, FIFO. Sites inside a job run in parallel (the
 * engine does that), so a site is never in two jobs at once: a schedule that
 * fires during a manual run just waits its turn.
 */
import { EventEmitter } from 'node:events';

// Lazy so importing the queue (tests, server boot) doesn't load the engine.
const compareBasket = (opts) => import('./compare.js').then((m) => m.compareBasket(opts));

export class JobQueue extends EventEmitter {
  #run;
  #pending = [];
  #current = null;
  #localId = 0;

  /**
   * @param {object} opts
   * @param {(opts: object) => Promise<object>} [opts.run]  compareBasket-compatible
   * @param {ReturnType<import('./store.js').openStore>} [opts.store]
   */
  constructor({ run = compareBasket, store } = {}) {
    super();
    this.#run = run;
    this.store = store ?? null;
  }

  /**
   * Record a job's state. On a full disk the store write throws; that must not
   * stop the queue or end the process (seen 2026-11-28/29), so it's logged and
   * the job goes on.
   */
  #save(id, patch) {
    try {
      this.store?.updateJob(id, patch);
    } catch (err) {
      console.warn(`jobs: could not record job ${id} (${err.code ?? err.message})`);
    }
  }

  /** Run the next job; a failure here is logged, never an unhandled rejection. */
  #kick() {
    queueMicrotask(() => {
      this.#next().catch((err) => console.warn(`jobs: queue error: ${err.message}`));
    });
  }

  /** @returns {number} jobId */
  enqueue({ items, sites, trigger = 'manual', only, data, meta }) {
    const id = this.store ? this.store.createJob({ sites, items, trigger }) : ++this.#localId;
    // `only`: { site: [queries] } — search just these pairs ("Get for missing only").
    // `data`: what a non-search job needs (a scheduled add: account and entries).
    // `meta`: what started it, for the Activity view (src/activity.js); optional, never sent to the run.
    const job = { id, items, sites, trigger, ...(only ? { only } : {}), ...(data ? { data } : {}), status: 'queued', createdAt: new Date().toISOString() };
    // Told before the job is pending, so a listener sees the job ahead of this one as "current".
    try {
      this.emit('queued', id, { ...job, meta: meta ?? null, ahead: this.#ahead() });
    } catch (err) {
      console.warn(`jobs: a 'queued' listener failed for job ${id}: ${err.message}`);
    }
    this.#pending.push(job);
    // Start on the next turn so the caller has the id before any events fire.
    this.#kick();
    return id;
  }

  /** The job a new one waits behind: the running one, else the last queued; null when it starts at once. */
  #ahead() {
    const j = this.#current ?? this.#pending.at(-1);
    return j ? { id: j.id, trigger: j.trigger, count: (this.#current ? 1 : 0) + this.#pending.length } : null;
  }

  /** The running job, or null. */
  current() {
    if (!this.#current) return null;
    const { controller, ...job } = this.#current;
    return job;
  }

  /** Jobs waiting behind the current one, in run order. */
  pending() {
    return this.#pending.map((job) => ({ ...job }));
  }

  cancel(jobId) {
    if (this.#current?.id === jobId) {
      this.#current.controller.abort(new Error('cancelled'));
      return true;
    }
    const i = this.#pending.findIndex((job) => job.id === jobId);
    if (i === -1) return false;
    this.#pending.splice(i, 1);
    this.#save(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.emit('done', jobId, new Error('cancelled'));
    return true;
  }

  async #next() {
    if (this.#current || this.#pending.length === 0) return;
    const job = this.#pending.shift();
    const controller = new AbortController();
    this.#current = { ...job, status: 'running', startedAt: new Date().toISOString(), controller };
    this.#save(job.id, { status: 'running', startedAt: this.#current.startedAt });
    try {
      this.emit('start', job.id, { ...job, startedAt: this.#current.startedAt });
    } catch (err) {
      console.warn(`jobs: a 'start' listener failed for job ${job.id}: ${err.message}`);
    }

    let outcome;
    try {
      const result = await this.#run({
        items: job.items,
        platforms: job.sites,
        // 'offers' jobs are the offer check (src/offers.js), not a basket run.
        trigger: job.trigger,
        ...(job.only ? { only: job.only } : {}),
        ...(job.data ? { data: job.data } : {}),
        signal: controller.signal,
        onProgress: (...args) =>
          this.emit('progress', job.id, args.length === 1 ? args[0] : { platform: args[0], query: args[1] }),
      });
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error('cancelled');
      if (this.store) {
        this.store.annotate(result);
        this.store.recordResult(result, { jobId: job.id, trigger: job.trigger });
      }
      this.#save(job.id, {
        status: 'done',
        finishedAt: new Date().toISOString(),
        summary: { winner: result?.winner ?? null, unavailable: result?.unavailable ?? [] },
      });
      outcome = result;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.#save(job.id, {
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        finishedAt: new Date().toISOString(),
        error: error.message,
      });
      outcome = error;
    }
    this.#current = null;
    // Schedule the next job first so a throwing 'done' listener can't stall the queue.
    this.#kick();
    this.emit('done', job.id, outcome);
  }
}
