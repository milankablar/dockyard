const pending = new Map<string, Promise<void>>();
export function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const last = pending.get(key) ?? Promise.resolve();
  const result = last.then(work);
  const release = () => {
    if (pending.get(key) === tail) pending.delete(key);
  };
  const tail = result.then(release, release);
  pending.set(key, tail);
  return result;
}
