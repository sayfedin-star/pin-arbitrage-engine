/**
 * Concurrency-limited, bounded in-memory background task queue (p-limit(4), maxPending=250).
 * // [INVARIANT: NON-BLOCKING-QUEUE-EXECUTION]
 */
export class AsyncTaskQueue {
  constructor(concurrency = 4, maxPending = 250) {
    if (concurrency && typeof concurrency === 'object') {
      this.concurrency = Math.max(1, Number(concurrency.concurrency) || 4);
      this.maxPending = Math.max(1, Number(concurrency.maxPending) || 250);
    } else {
      this.concurrency = Math.max(1, Number(concurrency) || 4);
      this.maxPending = Math.max(1, Number(maxPending) || 250);
    }
    this.running = 0;
    this.queue = [];
  }

  get isSaturated() {
    return this.queue.length >= this.maxPending;
  }

  add(task) {
    if (this.queue.length >= this.maxPending) {
      const err = new Error(`Background task queue saturated (pending=${this.queue.length}, maxPending=${this.maxPending})`);
      err.code = 'QUEUE_SATURATED';
      err.statusCode = 503;
      err.status = 503;
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      this.queue.push({
        fn: typeof task === 'function' ? task : () => task,
        resolve,
        reject
      });
      this._drain();
    });
  }

  _drain() {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.running++;
      Promise.resolve()
        .then(() => item.fn())
        .then((res) => {
          item.resolve(res);
        })
        .catch((err) => {
          console.warn('[server.mjs background task note]:', err?.message || err);
          item.reject(err);
        })
        .finally(() => {
          this.running--;
          this._drain();
        });
    }
  }

  get pending() {
    return this.queue.length;
  }

  get active() {
    return this.running;
  }

  async drain(timeoutMs = 4000) {
    if (this.running === 0 && this.queue.length === 0) return;
    const start = Date.now();
    while ((this.running > 0 || this.queue.length > 0) && (Date.now() - start < timeoutMs)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
