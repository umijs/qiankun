export class LRUCache<K, V> {
  private readonly capacity: number;
  private readonly onEvict?: (key: K, value: V) => void;
  private cache: Map<K, V>;

  constructor(capacity: number, onEvict?: (key: K, value: V) => void) {
    this.capacity = capacity;
    this.onEvict = onEvict;
    this.cache = new Map();
  }

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, value);
    if (this.cache.size > this.capacity) {
      const firstKey = this.cache.keys().next().value as K;
      const firstValue = this.cache.get(firstKey) as V;
      this.cache.delete(firstKey);
      this.onEvict?.(firstKey, firstValue);
    }
  }

  delete(key: K): void {
    this.cache.delete(key);
  }
}
