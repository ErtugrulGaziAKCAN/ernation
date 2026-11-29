// A Storage stand-in backed by a Map; `broken` makes every call throw (private mode, blocked storage).

export function memoryStorage(broken = false): Storage {
  const m = new Map<string, string>();
  const guard = () => {
    if (broken) throw new Error('storage blocked');
  };
  return {
    get length() {
      return m.size;
    },
    clear: () => (guard(), m.clear()),
    getItem: (k) => (guard(), m.get(k) ?? null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => (guard(), void m.delete(k)),
    setItem: (k, v) => (guard(), void m.set(k, String(v))),
  };
}

