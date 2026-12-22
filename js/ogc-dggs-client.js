import { decodeUbjson } from './ubjson-decoder.js';

const UBJSON_TYPE = 'application/ubjson';

export class OgcDggsClient {
  constructor(resourceUrl, { maxConcurrency = 4 } = {}) {
    this.resourceUrl = resourceUrl.replace(/\/$/, '');
    this.maxConcurrency = maxConcurrency;
    this.activeCount = 0;
    this.queue = Array.of();
    this.inFlight = new Map();
  }

  getStats() {
    return {
      active: this.activeCount,
      queued: this.queue.length,
      inFlightKeys: Array.from(this.inFlight.keys())
    };
  }

  async getDggrsDescription() {
    const res = await fetch(`${this.resourceUrl}?f=json`, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error(`DGGRS metadata failed: ${res.status}`);
    return res.json();
  }

  syncDesiredQueue(desiredMap) {
    const kept = Array.of();
    let dropped = 0;
    for (const item of this.queue) {
      const spec = desiredMap.get(item.key);
      if (!spec) {
        dropped++;
        item.resolve({ __cancelled: true });
      } else {
        item.priority = spec.priority;
        kept.push(item);
      }
    }
    if (dropped > 0) {
      // console.log(`[DGGS-NET] Dropped ${dropped} stale queued items (remaining queued=${kept.length}, active=${this.activeCount})`);
    }
    kept.sort((a, b) => a.priority - b.priority);
    this.queue = kept;
    this._pump();
  }

  enqueueZoneData(key, zoneTextId, depth, priority = 0) {
    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }
    const existing = this.queue.find(q => q.key === key);
    if (existing) {
      existing.priority = priority;
      return existing.promise;
    }

    let resolveFn;
    const promise = new Promise(res => {
      resolveFn = res;
    });

    this.queue.push({ key, zoneTextId, depth, priority, promise, resolve: resolveFn });
    this.queue.sort((a, b) => a.priority - b.priority);
    this._pump();
    return promise;
  }

  _pump() {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const item = this.queue.shift();
      this.activeCount++;
      const t0 = performance.now();

      const url = `${this.resourceUrl}/zones/${encodeURIComponent(item.zoneTextId)}/data?zone-depth=${item.depth}`;
      // console.log(`[DGGS-NET] -> START ${item.key} (active=${this.activeCount}/${this.maxConcurrency}, queued=${this.queue.length})`);

      const reqPromise = fetch(url, { headers: { Accept: UBJSON_TYPE } })
        .then(async res => {
          const dt = (performance.now() - t0).toFixed(0);
          if (!res.ok || res.status === 204) {
            // console.log(`[DGGS-NET] <- HTTP ${res.status} ${item.key} (${dt}ms)`);
            return null;
          }
          const ctype = res.headers.get('content-type') || '';
          if (ctype.includes('json') && !ctype.includes('ubjson')) {
            console.warn(`[DGGS-NET] <- Unexpected JSON for ${item.key} (${dt}ms)`);
            return null;
          }
          const buf = await res.arrayBuffer();
          if (!buf || buf.byteLength === 0) {
            // console.log(`[DGGS-NET] <- EMPTY BUF ${item.key} (${dt}ms)`);
            return null;
          }
          const decoded = decodeUbjson(buf);
          // console.log(`[DGGS-NET] <- OK ${item.key} (${(buf.byteLength / 1024).toFixed(1)} KB in ${dt}ms)`);
          return decoded;
        })
        .catch(err => {
          const dt = (performance.now() - t0).toFixed(0);
          console.error(`[DGGS-NET] <- ERR ${item.key} (${dt}ms):`, err);
          return null;
        })
        .finally(() => {
          this.inFlight.delete(item.key);
          this.activeCount--;
          this._pump();
        });

      this.inFlight.set(item.key, reqPromise);
      reqPromise.then(item.resolve);
    }
  }
}
