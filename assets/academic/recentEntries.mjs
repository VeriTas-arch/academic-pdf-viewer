/** Read an entry and move it to the end of the map's eviction order. */
export function getRecentEntry(entries, key) {
    const value = entries.get(key);
    if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
    }
    return value;
}
export function setRecentEntry(entries, key, value, limit) {
    entries.delete(key);
    entries.set(key, value);
    if (entries.size > limit) {
        entries.delete(entries.keys().next().value);
    }
}
export function getOrLoadRecentEntry(entries, key, limit, load) {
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
