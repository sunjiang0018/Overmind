import { isRoomMine } from "../game/Room";
// Random utilities that don't belong anywhere else

import { alignedNewline, bullet } from "./stringConstants";
import { clone, sample, zip } from "es-toolkit";
import { defaults, max, times } from "es-toolkit/compat";

export function getAllRooms(): Room[] {
  if (!Game._allRooms) {
    Game._allRooms = Object.values(Game.rooms ?? {}); // this is cleared every tick
  }
  return Game._allRooms;
}

export function getOwnedRooms(): Room[] {
  if (!Game._ownedRooms) {
    Game._ownedRooms = getAllRooms().filter((room) => isRoomMine(room)); // this is cleared every tick
  }
  return Game._ownedRooms;
}

export function canClaimAnotherRoom(): boolean {
  return getOwnedRooms().length < Game.gcl.level;
}

export function printRoomName(roomName: string, aligned = false): string {
  if (aligned) {
    const msg = '<a href="#!/room/' + Game.shard.name + "/" + roomName + '">' + roomName + "</a>";
    const extraSpaces = "E12S34".length - roomName.length;
    return msg + " ".repeat(extraSpaces);
  } else {
    return '<a href="#!/room/' + Game.shard.name + "/" + roomName + '">' + roomName + "</a>";
  }
}

export function color(str: string, color: string): string {
  return `<font color='${color}'>${str}</font>`;
}

function componentToHex(n: number): string {
  const hex = n.toString(16);
  return hex.length == 1 ? "0" + hex : hex;
}

export function rgbToHex(r: number, g: number, b: number): string {
  return "#" + componentToHex(r) + componentToHex(g) + componentToHex(b);
}

/**
 * Correct generalization of the modulo operator to negative numbers
 */
export function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

export function hasMinerals(store: ResourceAmounts): boolean {
  for (const resourceType in store) {
    if (resourceType != RESOURCE_ENERGY && (store[<ResourceConstant>resourceType] || 0) > 0) {
      return true;
    }
  }
  return false;
}

export function hasContents(store: ResourceAmounts): boolean {
  for (const resourceType in store) {
    if ((store[<ResourceConstant>resourceType] || 0) > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Obtain the username of the player
 */
export function getMyUsername(): string {
  for (const i in Game.rooms) {
    const room = Game.rooms[i];
    if (room.controller && room.controller.owner && room.controller.my) {
      return room.controller.owner.username;
    }
  }
  for (const i in Game.creeps) {
    const creep = Game.creeps[i];
    if (creep.owner) {
      return creep.owner.username;
    }
  }
  console.log(
    "ERROR: Could not determine username. You can set this manually in src/settings/settings_user",
  );
  return "ERROR: Could not determine username.";
}

const MUON = "harland";

export function isAlly(username: string): boolean {
  return username == MUON || (Memory.settings.allies || []).includes(username);
}

export function hasJustSpawned(): boolean {
  return (
    Object.keys(Overmind.colonies ?? {}).length == 1 &&
    Object.keys(Game.creeps ?? {}).length == 0 &&
    Object.keys(Game.spawns ?? {}).length == 1
  );
}

export function onPublicServer(): boolean {
  return Game.shard.name.includes("shard");
}

export function onBotArena(): boolean {
  return Game.shard.name.toLowerCase() == "botarena";
}

export function onTrainingEnvironment(): boolean {
  return !!Memory.reinforcementLearning && !!Memory.reinforcementLearning.enabled;
}

export function getReinforcementLearningTrainingVerbosity(): number {
  if (Memory.reinforcementLearning) {
    if (Memory.reinforcementLearning.verbosity != undefined) {
      return Memory.reinforcementLearning.verbosity;
    }
  }
  return 0;
}

interface ToColumnOpts {
  padChar: string;
  justify: boolean;
}

export function bulleted(text: string[], aligned = true, startWithNewLine = true): string {
  if (text.length == 0) {
    return "";
  }
  const prefix = (startWithNewLine ? (aligned ? alignedNewline : "\n") : "") + bullet;
  if (aligned) {
    return prefix + text.join(alignedNewline + bullet);
  } else {
    return prefix + text.join("\n" + bullet);
  }
}

/**
 * Create column-aligned text array from object with string key/values
 */
export function toColumns(obj: { [key: string]: string }, opts = {} as ToColumnOpts): string[] {
  defaults(opts, {
    padChar: " ", // Character to pad with, e.g. "." would be key........val
    justify: false, // Right align values column?
  });

  const ret = [];
  const keyPadding = (max(Object.keys(obj ?? {}).map((str) => str.length)) ?? -Infinity) + 1;
  const valPadding = max(Object.values(obj).map((str) => str.length)) ?? -Infinity;

  for (const key in obj) {
    if (opts.justify) {
      ret.push(key.padEnd(keyPadding, opts.padChar) + obj[key].padStart(valPadding, opts.padChar));
    } else {
      ret.push(key.padEnd(keyPadding, opts.padChar) + obj[key]);
    }
  }

  return ret;
}

/**
 * Merges a list of store-like objects, summing overlapping keys. Useful for calculating assets from multiple sources
 */
export function mergeSum(objects: ResourceAmounts[]): { [key: string]: number } {
  const totals: Record<string, number> = {};
  for (const store of objects) {
    // Screeps stores expose resource amounts as own enumerable keys.
    for (const key of Object.keys(store)) {
      if (key === "__proto__") continue;
      totals[key] = (totals[key] || 0) + (store[key as ResourceConstant] || 0);
    }
  }
  return totals;
}

// export function coordName(coord: Coord): string {
// 	return coord.x + ':' + coord.y;
// }

/**
 * Returns a compact two-character encoding of the coordinate
 */
// export function compactCoordName(coord: Coord): string {
// 	return String.fromCharCode(CHARCODE_A + coord.x, CHARCODE_A + coord.y);
// }
//
// export function derefCoords(coordName: string, roomName: string): RoomPosition {
// 	const [x, y] = coordName.split(':');
// 	return new RoomPosition(parseInt(x, 10), parseInt(y, 10), roomName);
// }

const readablePositionPattern = /([EW]\d+[NS]\d+):(\d+):(\d+)/;

export function posFromReadableName(str: string | undefined | null): RoomPosition | undefined {
  if (!str) return;
  const match = readablePositionPattern.exec(str);
  if (!match) return;
  return new RoomPosition(parseInt(match[2], 10), parseInt(match[3], 10), match[1]);
}

export function equalXYR(pos1: ProtoPos, pos2: ProtoPos): boolean {
  return pos1.x == pos2.x && pos1.y == pos2.y && pos1.roomName == pos2.roomName;
}

export function logHeapStats(): void {
  if (typeof Game.cpu.getHeapStatistics === "function") {
    const heapStats = Game.cpu.getHeapStatistics();
    const heapPercent = Math.round(
      (100 * (heapStats.total_heap_size + heapStats.externally_allocated_size)) /
        heapStats.heap_size_limit,
    );
    const heapSize = Math.round(heapStats.total_heap_size / 1048576);
    const externalHeapSize = Math.round(heapStats.externally_allocated_size / 1048576);
    const heapLimit = Math.round(heapStats.heap_size_limit / 1048576);
    console.log(
      `Heap usage: ${heapSize} MB + ${externalHeapSize} MB of ${heapLimit} MB (${heapPercent}%).`,
    );
  }
}

/**
 * Return whether the IVM is enabled
 */
export function isIVM(): boolean {
  return typeof Game.cpu.getHeapStatistics === "function";
}

/**
 * Generate a randomly-offset cache expiration time
 */
export function getCacheExpiration(timeout: number, offset = 5): number {
  return Game.time + timeout + Math.round(Math.random() * offset * 2 - offset);
}

const hexChars = [..."0123456789abcdef"];

/**
 * Generate a random hex string of specified length
 */
export function randomHex(length: number): string {
  return times(length, () => sample(hexChars)).join("");
}

/**
 * Compute an exponential moving average
 */
export function ema(
  current: number,
  avg: number | undefined,
  window: number,
  zeroThreshold = 1e-9,
): number {
  let newAvg = (current + (avg || 0) * (window - 1)) / window;
  if (zeroThreshold && Math.abs(newAvg) < zeroThreshold) {
    newAvg = 0;
  }
  return newAvg;
}

/**
 * Compute an exponential moving average for unevenly spaced samples
 */
export function irregularEma(current: number, avg: number, dt: number, window: number): number {
  return (current * dt + avg * (window - dt)) / window;
}

/**
 * Return a copy of a 2D array rotated by specified number of clockwise 90 turns
 */
export function rotatedMatrix<T>(matrix: T[][], clockwiseTurns: 0 | 1 | 2 | 3): T[][] {
  let rows = matrix.map((row) => clone(row));
  for (let i = 0; i < clockwiseTurns; i++) {
    rows = zip(...rows.reverse()) as T[][];
  }
  return rows;
}

/**
 * Cyclically permute a list by n elements
 */
export function cyclicListPermutation<T>(list: T[], offset: number): T[] {
  return list.slice(offset).concat(list.slice(0, offset));
}
