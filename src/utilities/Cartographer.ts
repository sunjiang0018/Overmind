import { createTickCache } from "../game/cache";
import { profile } from "../profiler/decorator";
import { flatten } from "es-toolkit";

export const ROOMTYPE_SOURCEKEEPER = "SK";
export const ROOMTYPE_CORE = "CORE";
export const ROOMTYPE_CONTROLLER = "CTRL";
export const ROOMTYPE_ALLEY = "ALLEY";
export const ROOMTYPE_CROSSROAD = "CROSSROAD";

export type RoomType = "SK" | "CORE" | "CTRL" | "ALLEY" | "CROSSROAD";

const roomTypes: Map<string, RoomType> = (PERMACACHE.cartographerRoomTypes ??= new Map());
const coordinates = new Map<string, RoomCoord>();
const exitsByMap = createTickCache((map: GameMap) => {
  const exits = new Map<string, string[]>();
  const describe = (room: string) => Object.values(map.describeExits(room) ?? {}) as string[];
  return (room: string) => exits.getOrInsertComputed(room, describe);
});

function parseCoordinates(roomName: string): RoomCoord {
  const [, xDir, x, yDir, y] = /([EW])(\d+)([NS])(\d+)/.exec(roomName)!;
  return { x: Number(x), y: Number(y), xDir, yDir };
}

function classifyRoom(roomName: string): RoomType {
  const coords = coordinates.getOrInsertComputed(roomName, parseCoordinates);
  const x = coords.x % 10;
  const y = coords.y % 10;
  if (x === 0 && y === 0) return ROOMTYPE_CROSSROAD;
  if (x === 0 || y === 0) return ROOMTYPE_ALLEY;
  if (x === 5 && y === 5) return ROOMTYPE_CORE;
  if (x >= 4 && x <= 6 && y >= 4 && y <= 6) return ROOMTYPE_SOURCEKEEPER;
  return ROOMTYPE_CONTROLLER;
}

/**
 * Cartographer: provides helper methods related to Game.map. A few of these methods have been modified from BonzAI
 * codebase, although I have introduced new methods of my own over time as well.
 */
@profile
export class Cartographer {
  /**
   * Lists all rooms up to and including a given distance away, including roomName
   */
  static findRoomsInRange(roomName: string, depth: number): string[] {
    return flatten(Object.values(this.recursiveRoomSearch(roomName, depth) ?? {}));
  }

  /**
   * Lists all rooms at exactly a given distance away, including roomName
   */
  static findRoomsAtRange(roomName: string, depth: number): string[] {
    return this.recursiveRoomSearch(roomName, depth)[depth];
  }

  /**
   * Recursively enumerate all rooms from a root node using depth first search to a maximum depth
   */
  static recursiveRoomSearch(roomName: string, maxDepth: number): { [depth: number]: string[] } {
    const visitedRooms = this._recursiveRoomSearch(roomName, 0, maxDepth, {}, exitsByMap(Game.map));
    const roomDepths: { [depth: number]: string[] } = {};
    for (const room in visitedRooms) {
      const depth = visitedRooms[room];
      if (!roomDepths[depth]) {
        roomDepths[depth] = [];
      }
      roomDepths[depth].push(room);
    }
    return roomDepths;
  }

  /**
   * The recursive part of recursiveRoomSearch. Yields inverted results mapping roomName to depth.
   */
  private static _recursiveRoomSearch(
    roomName: string,
    depth: number,
    maxDepth: number,
    visited: { [roomName: string]: number },
    exits: (room: string) => string[],
  ): { [roomName: string]: number } {
    if (visited[roomName] == undefined) {
      visited[roomName] = depth;
    } else {
      visited[roomName] = Math.min(depth, visited[roomName]);
    }
    if (depth < maxDepth) {
      for (const neighbor of exits(roomName)) {
        // Visit the neighbor if not already done or if this would be a more direct route
        if (visited[neighbor] == undefined || depth + 1 < visited[neighbor]) {
          this._recursiveRoomSearch(neighbor, depth + 1, maxDepth, visited, exits);
        }
      }
    }
    return visited;
  }

  /**
   * Get the type of the room
   */
  static roomType(roomName: string): RoomType {
    return roomTypes.getOrInsertComputed(roomName, classifyRoom);
  }

  /**
   * Get the name of a room offset from the anchor room
   */
  static findRelativeRoomName(roomName: string, xDelta: number, yDelta: number): string {
    const coords = this.getRoomCoordinates(roomName);
    let xDir = coords.xDir;
    if (xDir === "W") {
      xDelta = -xDelta;
    }
    let yDir = coords.yDir;
    if (yDir === "N") {
      yDelta = -yDelta;
    }
    let x = coords.x + xDelta;
    let y = coords.y + yDelta;
    if (x < 0) {
      x = Math.abs(x) - 1;
      xDir = this.oppositeDir(xDir);
    }
    if (y < 0) {
      // noinspection JSSuspiciousNameCombination
      y = Math.abs(y) - 1;
      yDir = this.oppositeDir(yDir);
    }

    return xDir + x + yDir + y;
  }

  /**
   * Find the relative x and y offsets of two rooms
   */
  static findRoomCoordDeltas(origin: string, otherRoom: string): { x: number; y: number } {
    const originCoords = this.getRoomCoordinates(origin);
    const otherCoords = this.getRoomCoordinates(otherRoom);

    let xDelta = otherCoords.x - originCoords.x;
    if (originCoords.xDir !== otherCoords.xDir) {
      xDelta = otherCoords.x + originCoords.x + 1;
    }

    let yDelta = otherCoords.y - originCoords.y;
    if (originCoords.yDir !== otherCoords.yDir) {
      yDelta = otherCoords.y + originCoords.y + 1;
    }

    // normalize direction
    if (originCoords.xDir === "W") {
      xDelta = -xDelta;
    }
    if (originCoords.yDir === "N") {
      yDelta = -yDelta;
    }

    return { x: xDelta, y: yDelta };
  }

  /**
   * Returns the direction (not magnitude) of a room from an origin room
   */
  static findRelativeRoomDir(origin: string, otherRoom: string): number {
    const coordDeltas = this.findRoomCoordDeltas(origin, otherRoom);
    // noinspection JSSuspiciousNameCombination
    if (Math.abs(coordDeltas.x) == Math.abs(coordDeltas.y)) {
      if (coordDeltas.x > 0) {
        if (coordDeltas.y > 0) {
          return 2;
        } else {
          return 4;
        }
      } else if (coordDeltas.x < 0) {
        if (coordDeltas.y > 0) {
          return 8;
        } else {
          return 6;
        }
      } else {
        return 0;
      }
    } else {
      // noinspection JSSuspiciousNameCombination
      if (Math.abs(coordDeltas.x) > Math.abs(coordDeltas.y)) {
        if (coordDeltas.x > 0) {
          return 3;
        } else {
          return 7;
        }
      } else {
        if (coordDeltas.y > 0) {
          return 1;
        } else {
          return 5;
        }
      }
    }
  }

  /**
   * Return the opposite direction, e.g. "W" => "E"
   */
  static oppositeDir(dir: string): string {
    switch (dir) {
      case "W":
        return "E";
      case "E":
        return "W";
      case "N":
        return "S";
      case "S":
        return "N";
      default:
        return "error";
    }
  }

  /**
   * Get the coordinates from a room name
   */
  static getRoomCoordinates(roomName: string): RoomCoord {
    // Return a copy so callers can adjust offsets without changing the cache.
    return { ...coordinates.getOrInsertComputed(roomName, parseCoordinates) };
  }

  // static isNoviceRoom(roomName: string): boolean {
  // 	if (Memory.zoneRooms) {
  // 		const roomInfo = Memory.zoneRooms[roomName];
  // 		return !!roomInfo && !!roomInfo.novice;
  // 	} else {
  // 		log.alert(`Checking novice room before segment is set in ${roomName}!`);
  // 		return false;
  // 	}
  // }
  //
  // static isRespawnRoom(roomName: string): boolean {
  // 	if (Memory.zoneRooms) {
  // 		const roomInfo = Memory.zoneRooms[roomName];
  // 		return !!roomInfo && !!roomInfo.respawnArea;
  // 	} else {
  // 		log.alert(`Checking respawn room before segment is set in ${roomName}!`);
  // 		return false;
  // 	}
  // }
}

// Register on global for debugging
global.Cartographer = Cartographer;
