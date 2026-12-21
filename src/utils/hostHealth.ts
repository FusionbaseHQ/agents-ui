// One status bar moves between hosts. Carry the original refresh deadline
// through remounts so rapid switches neither flood SSH nor postpone updates.
type Host = string | null;
type Sample<T> = { value: T | null; at: number };

export function createHealthSampler<T>(interval: number, read: (host: Host) => Promise<T | null>) {
  const recent = new Map<Host, Sample<T>>();
  const pending = new Map<Host, Promise<Sample<T>>>();
  const remaining = (sample: Sample<T>) => {
    const age = Date.now() - sample.at;
    return age >= 0 ? Math.max(0, interval - age) : 0;
  };
  function current(host: Host) {
    const sample = recent.get(host);
    return sample && remaining(sample) > 0 ? sample : undefined;
  }
  function refresh(host: Host, force = false): Promise<Sample<T>> {
    const flight = pending.get(host);
    if (flight) return flight;
    const cached = !force && current(host);
    if (cached) return Promise.resolve(cached);
    const request = read(host).catch(() => null).then(value => {
      pending.delete(host);
      recent.delete(host);
      const sample = { value, at: Date.now() };
      if (value !== null) {
        recent.set(host, sample);
        const oldest = recent.keys().next();
        if (recent.size > 32 && !oldest.done) recent.delete(oldest.value);
      }
      return sample;
    });
    pending.set(host, request);
    return request;
  }
  return { current, refresh, remaining };
}
