/**
 * Per-tick state lives outside engine objects. Weak keys do not retain discarded objects;
 * resetting on Game.time also supports engine objects reused by a runtime across ticks.
 */
export function createTickCache<K extends object, V>(create: (key: K) => V): (key: K) => V {
  let tick: number | undefined;
  let values = new WeakMap<K, V>();
  return (key: K): V => {
    if (tick !== Game.time) {
      tick = Game.time;
      values = new WeakMap<K, V>();
    }
    // Fast path for populated caches. The native lookup also handles cached undefined.
    return values.get(key) ?? values.getOrInsertComputed(key, create);
  };
}
