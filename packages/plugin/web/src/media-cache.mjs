export function createMediaCache({ maxEntries, maxChars, ttlMs, retryMs }) {
  if (![maxEntries, maxChars, ttlMs, retryMs].every(limit => Number.isSafeInteger(limit) && limit > 0)) {
    throw new RangeError('Invalid media cache limits');
  }
  const entries = new Map();
  const pending = new Map();
  let total = 0;

  function remove(key) {
    total -= entries.get(key).size;
    entries.delete(key);
  }

  function store(key, entry) {
    if (entry.size > maxChars) return;
    while (entries.size >= maxEntries || total + entry.size > maxChars) remove(entries.keys().next().value);
    entries.set(key, entry);
    total += entry.size;
  }

  function read(key, load, forceRefresh = false) {
    const hit = entries.get(key);
    if (hit) {
      if (!forceRefresh && hit.until > Date.now()) {
        entries.delete(key);
        entries.set(key, hit);
        return 'error' in hit ? Promise.reject(hit.error) : Promise.resolve(hit.value);
      }
      remove(key);
    }
    const active = pending.get(key);
    if (active && (!forceRefresh || active.forceRefresh)) return active.request;
    const request = Promise.resolve().then(load).then(value => {
      if (pending.get(key)?.request !== request) return value;
      if (typeof value !== 'string' && !(Array.isArray(value) && value.every(url => typeof url === 'string'))) {
        throw new TypeError('Invalid media cache value');
      }
      const size = Array.isArray(value) ? value.reduce((n, url) => n + url.length, 0) : value.length;
      store(key, { value, size, until: Date.now() + ttlMs });
      return value;
    }).catch(error => {
      if (pending.get(key)?.request === request) store(key, { error, size: 0, until: Date.now() + retryMs });
      throw error;
    }).finally(() => {
      if (pending.get(key)?.request === request) pending.delete(key);
    });
    pending.set(key, { request, forceRefresh });
    return request;
  }

  function clear() {
    pending.clear();
    entries.clear();
    total = 0;
  }

  return { read, clear };
}
