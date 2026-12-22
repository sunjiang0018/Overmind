import { profile } from "../profiler/decorator";
import { getCacheExpiration } from "../utilities/utils";

const CACHE_TIMEOUT = 50;
const SHORT_CACHE_TIMEOUT = 10;
const COSTMATRIX_TIMEOUT = 20;

// Keep the old array intact for callers holding a snapshot of the previous tick.
function resolveObjects<T extends HasID>(objects: T[]): T[] {
  const game = Game;
  const live: T[] = [];
  for (const object of objects) {
    const current = game.getObjectById(object.id);
    if (current) live.push(current as T);
  }
  return live;
}

function resolveObject(value: HasID | HasID[]): HasID | HasID[] | null {
  return Array.isArray(value) ? resolveObjects(value) : Game.getObjectById(value.id);
}

/**
 * The GlobalCache ($) module saves frequently accessed deserialized objects in temporary, volatile global memory
 */
@profile
export class $ {
  // $ = cash = cache... get it? :D

  static structures<T extends Structure>(
    saver: { ref: string },
    key: string,
    callback: () => T[],
    timeout = CACHE_TIMEOUT,
  ): T[] {
    const cacheKey = saver.ref + "s" + key;
    const previous = _cache.structures[cacheKey];
    if (!previous || Game.time > _cache.expiration[cacheKey]) {
      _cache.structures[cacheKey] = callback();
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
    } else if (_cache.accessed[cacheKey] !== Game.time) {
      _cache.structures[cacheKey] = resolveObjects(previous);
    } else {
      return previous as T[];
    }
    _cache.accessed[cacheKey] = Game.time;
    return _cache.structures[cacheKey] as T[];
  }

  static number(
    saver: { ref: string },
    key: string,
    callback: () => number,
    timeout = SHORT_CACHE_TIMEOUT,
  ): number {
    const cacheKey = saver.ref + "#" + key;
    if (_cache.numbers[cacheKey] == undefined || Game.time > _cache.expiration[cacheKey]) {
      // Recache if new entry or entry is expired
      _cache.numbers[cacheKey] = callback();
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
    }
    return _cache.numbers[cacheKey];
  }

  static numberRecall(saver: { ref: string }, key: string): number | undefined {
    const cacheKey = saver.ref + "#" + key;
    return _cache.numbers[cacheKey] as number | undefined;
  }

  // static pos(saver: { ref: string }, key: string, callback: () => RoomPosition, timeout ?: number): RoomPosition;
  static pos(
    saver: { ref: string },
    key: string,
    callback: () => RoomPosition | undefined,
    timeout?: number,
  ): RoomPosition | undefined {
    const cacheKey = saver.ref + "p" + key;
    if (_cache.roomPositions[cacheKey] == undefined || Game.time > _cache.expiration[cacheKey]) {
      // Recache if new entry or entry is expired
      _cache.roomPositions[cacheKey] = callback();
      if (!timeout) timeout = CACHE_TIMEOUT;
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
    }
    return _cache.roomPositions[cacheKey];
  }

  static list<T>(
    saver: { ref: string },
    key: string,
    callback: () => T[],
    timeout = CACHE_TIMEOUT,
  ): T[] {
    const cacheKey = saver.ref + "l" + key;
    if (_cache.lists[cacheKey] == undefined || Game.time > _cache.expiration[cacheKey]) {
      // Recache if new entry or entry is expired
      _cache.lists[cacheKey] = callback();
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
    }
    return _cache.lists[cacheKey];
  }

  /**
   * Caches a CostMatrix computation. Times out quickly, but you can use $.costMatrixRecall() to pull the value for
   * an invisible room without triggering a recalc
   */
  static costMatrix(
    roomName: string,
    key: string,
    callback: () => CostMatrix,
    timeout = COSTMATRIX_TIMEOUT,
  ): CostMatrix {
    const cacheKey = roomName + "m" + key;
    if (_cache.costMatrices[cacheKey] == undefined || Game.time > _cache.expiration[cacheKey]) {
      // Recache if new entry or entry is expired
      _cache.costMatrices[cacheKey] = callback();
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
    }
    return _cache.costMatrices[cacheKey];
  }

  /**
   * Returns the value of a previously cached CostMatrix without triggering a cache expiration and recalc
   */
  static costMatrixRecall(roomName: string, key: string): CostMatrix | undefined {
    const cacheKey = roomName + ":" + key;
    return _cache.costMatrices[cacheKey];
  }

  static path(_fromPos: RoomPosition, _toPos: RoomPosition, _opts: any /*todo*/): RoomPosition[] {
    // TODO
    return [];
  }

  static set<T extends HasRef, K extends keyof T>(
    thing: T,
    key: K,
    callback: () => T[K] & (undefined | HasID | HasID[]),
    timeout = CACHE_TIMEOUT,
  ): void {
    const cacheKey = thing.ref + "$" + <string>key;
    const previous = _cache.things[cacheKey];
    if (!previous || Game.time > _cache.expiration[cacheKey]) {
      _cache.things[cacheKey] = callback();
      _cache.expiration[cacheKey] = getCacheExpiration(timeout, Math.ceil(timeout / 10));
      _cache.accessed[cacheKey] = Game.time;
    } else if (_cache.accessed[cacheKey] !== Game.time) {
      _cache.things[cacheKey] = resolveObject(previous) as HasID | HasID[];
      _cache.accessed[cacheKey] = Game.time;
    }
    thing[key] = _cache.things[cacheKey] as T[K] & (undefined | HasID | HasID[]);
  }

  static refresh<T extends Record<K, undefined | HasID | HasID[]>, K extends string>(
    thing: T,
    ...keys: K[]
  ): void {
    for (const key of keys) {
      const previous = thing[key];
      if (previous) thing[key] = resolveObject(previous) as T[K];
    }
  }

  static refreshObject<
    T extends Record<K, { [prop: string]: undefined | HasID | HasID[] }>,
    K extends string,
  >(thing: T, ...keys: K[]): void {
    for (const key of keys) {
      const group: Record<string, HasID | HasID[] | undefined> = thing[key];
      if (!group) continue;
      for (const prop in group) {
        const previous = group[prop];
        if (previous) group[prop] = resolveObject(previous) as HasID | HasID[];
      }
    }
  }

  static refreshRoom<T extends { room: Room }>(thing: T): void {
    thing.room = Game.rooms[thing.room.name];
  }
}
