/** Read an entry and move it to the end of the map's eviction order. */
export function getRecentEntry<K, V>(entries: Map<K, V>, key: K): V | undefined {
    const value = entries.get(key);
    if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
    }
    return value;
}

export function setRecentEntry<K, V>(entries: Map<K, V>, key: K, value: V, limit: number): void {
    entries.delete(key);
    entries.set(key, value);
    if (entries.size > limit) {
        entries.delete(entries.keys().next().value!);
    }
}

export function getOrLoadRecentEntry<K, V>(
    entries: Map<K, Promise<V>>, key: K, limit: number, load: () => Promise<V>,
): Promise<V> {
    const cached = getRecentEntry(entries, key);
    if (cached) {
        return cached;
    }
    const pending = load();
    setRecentEntry(entries, key, pending, limit);
    void pending.catch(() => {
        if (entries.get(key) === pending) {
            entries.delete(key);
        }
    });
    return pending;
}
