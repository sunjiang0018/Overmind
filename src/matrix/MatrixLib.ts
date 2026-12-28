import { directionX, directionY, roomPositionGetRangeToXY } from "../game/RoomPosition";
import { createTickCache } from "../game/cache";
import { isConstructionSiteWalkable } from "../game/Miscellaneous";
import { isStructureWalkable } from "../game/Structures";
import {
  getRoomContainers,
  getRoomKeeperLairs,
  getRoomPortals,
  getRoomRamparts,
  getRoomRoads,
  getRoomSources,
  getRoomWalkableRamparts,
} from "../game/RoomStructures";
import {
  getRoomConstructionSites,
  getRoomCreeps,
  getRoomFriendlies,
  getRoomHostileConstructionSites,
  getRoomHostiles,
  getRoomSourceKeepers,
  getRoomStructures,
} from "../game/Room";

import { log } from "../console/log";
import { RoomIntel } from "../intel/RoomIntel";
import { normalizePos } from "../movement/helpers";
import { TerrainCosts } from "../movement/Pathing";
import { profile } from "../profiler/decorator";
import { Cartographer, ROOMTYPE_SOURCEKEEPER } from "../utilities/Cartographer";
import { packCoordList, unpackPosList } from "../utilities/packrat";
import { color, isAlly, rgbToHex } from "../utilities/utils";
import { isManagedKeeperRoom } from "../~settings";
import { max } from "es-toolkit/compat";
import { compact } from "es-toolkit";

// Properties and sub-properties here shouldn't be undefined
export interface MatrixOptions {
  // Listed in the order they are processed in
  roomName: string; // Name of the room
  roomVisibile: boolean; // Whether the room is visible
  explicitTerrainCosts: boolean; // If true, call MatrixLib.addTerrainCosts(matrix, roomName, terrainCosts)
  terrainCosts: TerrainCosts; // terrain costs, determined automatically for creep body if unspecified
  roadCost: number | "auto" | "ignore"; // road costs; 'auto' = set to ceil(plain/2); 'ignore' = ignore roads
  blockExits: boolean; // Whether to block the exits; shouldn't be used with exitCosts
  avoidSK: boolean; // Avoid getting near source keepers
  allowPortals: boolean; // Portals are hard-blocked if false; soft-blocked if true
  ignoreStructures: boolean; // Ignore structures (excluding roads) and impassible construction sites
  obstacles: string; // Obstacles packed as packPos (not packCoord!); should rarely change
  swarmWidth: number; // The width of the squad (if any); >1 calls MatrixLib.applyMovingMaxPool()
  swarmHeight: number; // The height of the squad (if any); >1 calls MatrixLib.applyMovingMaxPool()
}

export const getDefaultMatrixOptions: () => MatrixOptions = () => ({
  roomName: "none",
  roomVisibile: false,
  explicitTerrainCosts: false,
  terrainCosts: {
    plainCost: 1,
    swampCost: 5,
  },
  roadCost: "auto",
  blockExits: false,
  avoidSK: true,
  allowPortals: false,
  ignoreStructures: false,
  obstacles: "",
  swarmWidth: 1,
  swarmHeight: 1,
});

// This describes matrix options that generally only last for one tick. All properties here should be optional!
export interface VolatileMatrixOptions {
  blockCreeps?: boolean; // Whether to block creeps (default is undefined -> false)
}

const terrainMatrices: Map<string, CostMatrix> = (PERMACACHE.terrainMatrices ??= new Map());

type ResolvedMatrixOptions = MatrixOptions & { roadCost: number | "ignore" };

function matrixLifetime(roomName: string, visible: boolean): number {
  const owner = RoomIntel.roomOwnedBy(roomName);
  const hostile = owner && !isAlly(owner);
  if (!visible) return hostile ? 100 : 1000;
  if (Cartographer.roomType(roomName) === ROOMTYPE_SOURCEKEEPER) return 10;
  return hostile ? 25 : 100;
}

const matrixDefaults = getDefaultMatrixOptions();
const roomCreeps = createTickCache((room: Room) => room.find(FIND_CREEPS));
const volatileMatrices = createTickCache((_matrix: CostMatrix) => new Map<boolean, CostMatrix>());

const KEEPER_RADIUS = 3;

// Compare only the tiles that affect the matrix, not a lair's changing countdown.
// The per-tick snapshot owns live positions. Longer-lived entries keep only the packed key.
const keeperObstacles = createTickCache((room: Room) => {
  const directive = Overmind.overseer
    .getDirectivesInRoom(room.name)
    .find((dir) => dir.directiveName === "outpostSK");
  const patrolled = directive && isManagedKeeperRoom(room.name);
  const positions: RoomPosition[] = [];
  if (patrolled || !(directive && directive.age > 2500)) {
    for (const keeper of getRoomSourceKeepers(room)) positions.push(keeper.pos);
    for (const lair of getRoomKeeperLairs(room)) {
      if ((lair.ticksToSpawn ?? Infinity) < (patrolled ? 11 : 100)) positions.push(lair.pos);
    }
    if (!patrolled) {
      for (const info of RoomIntel.getKeeperLairInfo(room.name) || []) {
        if (info.chillPos) positions.push(info.chillPos);
      }
    }
  }
  return positions;
});

// A cached truck route needs only the positions. Pack them only for matrix lookups.
const keeperMatrixKey = createTickCache((room: Room) => packCoordList(keeperObstacles(room)));

const MatrixCache: {
  [hash: string]: {
    matrix: CostMatrix;
    generated: number;
    keeperKey?: string;
    expiration: number;
    invalidateCondition?: () => boolean;
  };
} = {};

/**
 * MatrixLib contains an assortment of CostMatrix-related manipulation functions. I use C-style loops in most of this
 * library because even though they are ugly af, they are significantly (~20x!) faster than _.forEach or
 * for (const thing of things) { } loops.
 */
@profile
export class MatrixLib {
  static settings = {
    portalCost: 20, // if portals are not blocked, we still want to avoid accidentally stepping on them
  };

  /** Check the upcoming segment against the same live threats as the pathfinder. */
  static keeperBlocksPath(pos: RoomPosition, path: string, offset: number): boolean {
    if (!isManagedKeeperRoom(pos.roomName)) return false;
    const room = Game.rooms[pos.roomName];
    if (!room) return false;
    const lookahead = Math.min(3, path.length - offset);
    const limit = KEEPER_RADIUS + lookahead;
    const startX = pos.x,
      startY = pos.y;
    for (const threat of keeperObstacles(room)) {
      const tx = threat.x;
      if (tx < startX - limit || tx > startX + limit) continue;
      const ty = threat.y;
      if (ty < startY - limit || ty > startY + limit) continue;
      let x = startX,
        y = startY;
      let distance = roomPositionGetRangeToXY(threat, x, y);
      for (let i = 0; i < lookahead; i++) {
        const direction = path.charCodeAt(offset + i) - 48;
        x += directionX[direction] ?? 0;
        y += directionY[direction] ?? 0;
        if (x < 0 || x > 49 || y < 0 || y > 49) break;
        const next = roomPositionGetRangeToXY(threat, x, y);
        // If a keeper moved onto the route, allow a trapped truck to move out.
        if (next <= KEEPER_RADIUS && next < distance) return true;
        if (x === 0 || y === 0 || x === 49 || y === 49) break;
        distance = next;
      }
    }
    return false;
  }

  /** A single avoidance zone covers every range-one tile around this interior goal. */
  static keeperBlocksGoal(pos: RoomPosition): boolean {
    const room = Game.rooms[pos.roomName];
    if (
      !room ||
      !isManagedKeeperRoom(pos.roomName) ||
      Cartographer.roomType(pos.roomName) !== ROOMTYPE_SOURCEKEEPER ||
      pos.x === 0 ||
      pos.y === 0 ||
      pos.x === 49 ||
      pos.y === 49
    )
      return false;
    for (const threat of keeperObstacles(room)) {
      if (Math.abs(threat.x - pos.x) < KEEPER_RADIUS && Math.abs(threat.y - pos.y) < KEEPER_RADIUS)
        return true;
    }
    return false;
  }

  static getMatrix(
    roomName: string,
    opts: Partial<MatrixOptions>,
    volatileOpts: VolatileMatrixOptions = {},
  ): CostMatrix {
    const room = Game.rooms[roomName] as Room | undefined;
    const costs = opts.terrainCosts ?? matrixDefaults.terrainCosts;
    const requestedRoadCost = room ? (opts.roadCost ?? matrixDefaults.roadCost) : "ignore";
    const options: ResolvedMatrixOptions = {
      roomName,
      roomVisibile: !!room,
      explicitTerrainCosts: opts.explicitTerrainCosts ?? matrixDefaults.explicitTerrainCosts,
      terrainCosts: costs,
      roadCost: requestedRoadCost === "auto" ? Math.ceil(costs.plainCost / 2) : requestedRoadCost,
      blockExits: opts.blockExits ?? matrixDefaults.blockExits,
      avoidSK: opts.avoidSK ?? matrixDefaults.avoidSK,
      allowPortals: opts.allowPortals ?? matrixDefaults.allowPortals,
      ignoreStructures: opts.ignoreStructures ?? matrixDefaults.ignoreStructures,
      obstacles: opts.obstacles ?? matrixDefaults.obstacles,
      swarmWidth: opts.swarmWidth ?? matrixDefaults.swarmWidth,
      swarmHeight: opts.swarmHeight ?? matrixDefaults.swarmHeight,
    };
    const key = MatrixLib.generateMatrixOptionsHash(options);
    const keeperKey =
      room && options.avoidSK && isManagedKeeperRoom(roomName) ? keeperMatrixKey(room) : undefined;
    let entry = MatrixCache[key];
    if (
      !entry ||
      entry.keeperKey !== keeperKey ||
      Game.time >= entry.expiration ||
      entry.invalidateCondition?.()
    ) {
      const matrix = room
        ? MatrixLib.generateCostMatrixForRoom(room, options)
        : MatrixLib.generateCostMatrixForInvisibleRoom(roomName, options);
      const count = room && !options.ignoreStructures ? getRoomStructures(room).length : undefined;
      entry = MatrixCache[key] = {
        matrix,
        generated: Game.time,
        keeperKey,
        expiration: Game.time + matrixLifetime(roomName, !!room),
        invalidateCondition:
          count === undefined
            ? undefined
            : () => {
                const current = Game.rooms[roomName];
                return !!current && getRoomStructures(current).length !== count;
              },
      };
    }

    const { matrix } = entry;
    if (volatileOpts.blockCreeps === undefined) return matrix;
    // Each variant belongs to this exact base matrix and expires on the next tick.
    return volatileMatrices(matrix).getOrInsertComputed(volatileOpts.blockCreeps, () =>
      MatrixLib.applyVolatileModifications(matrix.clone(), options, volatileOpts),
    );
  }

  private static generateMatrixOptionsHash(opts: MatrixOptions): string {
    // PathFinder receives terrain costs separately unless the matrix stores explicit costs.
    // A fixed tuple keeps nested costs distinct without sorting keys or escaping packed obstacles by hand.
    return JSON.stringify([
      opts.roomName,
      opts.roomVisibile,
      opts.roadCost,
      opts.explicitTerrainCosts,
      opts.explicitTerrainCosts ? opts.terrainCosts.plainCost : null,
      opts.explicitTerrainCosts ? opts.terrainCosts.swampCost : null,
      opts.blockExits,
      opts.avoidSK,
      opts.allowPortals,
      opts.ignoreStructures,
      opts.swarmWidth,
      opts.swarmHeight,
      opts.obstacles,
    ]);
  }

  /**
   * Applies modifications to account for volatile options. Make sure to clone the matrix before passing it to this!
   */
  private static applyVolatileModifications(
    clonedMatrix: CostMatrix,
    opts: MatrixOptions,
    volatileOpts: VolatileMatrixOptions,
  ): CostMatrix {
    const room = Game.rooms[opts.roomName] as Room | undefined;

    // Block creep positions
    if (volatileOpts.blockCreeps) {
      if (room) {
        if (opts.swarmWidth > 1 || opts.swarmHeight > 1) {
          MatrixLib.blockAfterMaxPooling(
            clonedMatrix,
            roomCreeps(room),
            opts.swarmWidth,
            opts.swarmHeight,
          );
        } else {
          // use soft-block to avoid creeps but not result in unpathable errors
          MatrixLib.softBlock(clonedMatrix, roomCreeps(room), opts.roomName, 100);
        }
      } else {
        // Can't block creeps without vision
      }
    }

    return clonedMatrix;
  }

  /**
   * Generates a cost matrix for a visible room based on the fully-specified matrix options
   */
  private static generateCostMatrixForRoom(room: Room, opts: ResolvedMatrixOptions): CostMatrix {
    const matrix = new PathFinder.CostMatrix();

    // Explicitly specify the terrain costs if needed
    if (opts.explicitTerrainCosts) {
      MatrixLib.addTerrainCosts(matrix, room.name, opts.terrainCosts);
    }

    // Set road costs, usually to plainCost / 2
    if (opts.roadCost != "ignore") {
      for (const road of getRoomRoads(room)) {
        matrix.set(road.pos.x, road.pos.y, opts.roadCost);
      }
    }

    // Mark the exits as unpathable
    if (opts.blockExits) {
      MatrixLib.blockExits(matrix);
    }

    // Avoid source keepers
    if (opts.avoidSK && Cartographer.roomType(room.name) == ROOMTYPE_SOURCEKEEPER) {
      MatrixLib.blockWithinRange(matrix, keeperObstacles(room), KEEPER_RADIUS);
    }

    // Block or soft-block portals
    if (opts.allowPortals) {
      MatrixLib.softBlock(matrix, getRoomPortals(room), room.name, MatrixLib.settings.portalCost);
    } else {
      MatrixLib.block(matrix, getRoomPortals(room));
    }

    // Block structure positions
    if (!opts.ignoreStructures) {
      for (const structure of getRoomStructures(room)) {
        if (!isStructureWalkable(structure)) matrix.set(structure.pos.x, structure.pos.y, 0xff);
      }
      for (const site of getRoomConstructionSites(room)) {
        if (!isConstructionSiteWalkable(site)) matrix.set(site.pos.x, site.pos.y, 0xff);
      }
      for (const site of getRoomHostileConstructionSites(room)) {
        if (isAlly(site.owner.username)) matrix.set(site.pos.x, site.pos.y, 0xff);
      }
      // Source containers are workstations, not through roads. Keep a finite
      // cost so miners can still reach them and single-access sources stay reachable.
      const sources = getRoomSources(room);
      for (const container of getRoomContainers(room)) {
        if (sources.some((source) => container.pos.isNearTo(source.pos))) {
          matrix.set(
            container.pos.x,
            container.pos.y,
            Math.max(matrix.get(container.pos.x, container.pos.y), 20),
          );
        }
      }
    }

    // Block any other obstacles that might be specified
    if (opts.obstacles.length > 0) {
      const obstacles = unpackPosList(opts.obstacles).filter((pos) => pos.roomName == room.name);
      MatrixLib.block(matrix, obstacles);
    }

    // Finally, as the very last step, we apply a smear to account for swarm size if greater than 1x1
    if (opts.swarmWidth > 1 || opts.swarmHeight > 1) {
      if (!opts.explicitTerrainCosts) {
        log.error(
          `Swarm matrix generation requires opts.explicitTerrainCosts! opts: ${JSON.stringify(opts)}`,
        );
      }
      MatrixLib.applyMovingMaxPool(matrix, opts.swarmWidth, opts.swarmHeight);
    }

    // Tada!
    return matrix;
  }

  /**
   * Generates a cost matrix for an invisible room based on the fully-specified matrix options
   */
  private static generateCostMatrixForInvisibleRoom(
    roomName: string,
    opts: Full<MatrixOptions>,
  ): CostMatrix {
    const matrix = new PathFinder.CostMatrix();

    // Explicitly specify the terrain costs if needed
    if (opts.explicitTerrainCosts) {
      MatrixLib.addTerrainCosts(matrix, roomName, opts.terrainCosts);
    }

    // Mark the exits as unpathable
    if (opts.blockExits) {
      MatrixLib.blockExits(matrix);
    }

    // Avoid source keepers
    if (opts.avoidSK && Cartographer.roomType(roomName) == ROOMTYPE_SOURCEKEEPER) {
      // Skip this step if we've been harvesting from the room for a while
      const skDirective = Overmind.overseer
        .getDirectivesInRoom(roomName)
        .find((dir) => dir.directiveName == "outpostSK"); // had to do this ungly thing due to circular dependency problems :(
      // const skDirective = _.first(DirectiveSKOutpost.findInRoom(roomName));

      if (!(skDirective && skDirective.age > 2500)) {
        const keeperLairInfo = RoomIntel.getKeeperLairInfo(roomName);
        const chillPositions = compact(
          (keeperLairInfo || []).map((info) => info.chillPos),
        ) as RoomPosition[];
        MatrixLib.blockWithinRange(matrix, chillPositions, 3);
      }
    }

    // Block or soft-block portals
    const portalPositions = RoomIntel.getPortalInfo(roomName).map((portalInfo) => portalInfo.pos);
    if (opts.allowPortals) {
      MatrixLib.softBlock(matrix, portalPositions, roomName, MatrixLib.settings.portalCost);
    } else {
      MatrixLib.block(matrix, portalPositions);
    }

    // Block positions of structures you remember
    if (!opts.ignoreStructures) {
      const owner = RoomIntel.roomOwnedBy(roomName) || "_noOwner_";
      const info = RoomIntel.getImportantStructureInfo(roomName);
      if (info) {
        if (!isAlly(owner)) MatrixLib.block(matrix, info.rampartPositions);
        MatrixLib.block(matrix, info.wallPositions);
        MatrixLib.block(matrix, info.towerPositions);
        MatrixLib.block(matrix, info.spawnPositions);
        if (info.storagePos) MatrixLib.block(matrix, [info.storagePos]);
        if (info.terminalPos) MatrixLib.block(matrix, [info.terminalPos]);
      }
    }

    // Block any other obstacles that might be specified
    if (opts.obstacles.length > 0) {
      const obstacles = unpackPosList(opts.obstacles).filter((pos) => pos.roomName == roomName);
      MatrixLib.block(matrix, obstacles);
    }

    // Finally, as the very last step, we apply a smear to account for swarm size if greater than 1x1
    if (opts.swarmWidth > 1 || opts.swarmHeight > 1) {
      if (!opts.explicitTerrainCosts) {
        log.error(
          `Swarm matrix generation requires opts.explicitTerrainCosts! opts: ${JSON.stringify(opts)}`,
        );
      }
      MatrixLib.applyMovingMaxPool(matrix, opts.swarmWidth, opts.swarmHeight);
    }

    // Tada!
    return matrix;
  }

  /**
   * Adds two matrices in-place on the first matrix. This method modifies the first matrix and does not modify the
   * second matrix. This method accesses the non-api CostMatrix._bits property so it may break in the future if they
   * modify the mechanics of cost matrices. See this file for details:
   * https://github.com/screeps/engine/blob/master/src/game/path-finder.js
   */
  static addMatrices(matrixToModify: CostMatrix, addCosts: CostMatrix): CostMatrix {
    for (let i = 0; i < 2500; i++) {
      matrixToModify._bits[i] = Math.min(
        Math.max(0, matrixToModify._bits[i] + addCosts._bits[i]),
        255,
      );
    }
    return matrixToModify;
  }

  /**
   * Quickly fills an entire matrix with a value. This method accesses the non-api CostMatrix._bits property so
   * it may break in the future if they modify the mechanics of cost matrices. See this file for details:
   * https://github.com/screeps/engine/blob/master/src/game/path-finder.js
   */
  static fillMatrix(matrixToModify: CostMatrix, value: number): CostMatrix {
    value = Math.min(Math.max(0, value), 255);
    matrixToModify._bits.fill(value);
    return matrixToModify;
  }

  /**
   * Blocks all specified positions, setting their cost to 0xff
   */
  static block(matrix: CostMatrix, positions: (RoomPosition | HasPos)[]): CostMatrix {
    let pos: RoomPosition;
    for (let i = 0; i < positions.length; i++) {
      pos = normalizePos(positions[i]);
      matrix.set(pos.x, pos.y, 0xff);
    }
    return matrix;
  }

  /**
   * Sets the cost of all positions to a value if walls are not present and if the value is above the current value
   */
  static softBlock(
    matrix: CostMatrix,
    positions: (RoomPosition | HasPos)[],
    roomName: string,
    cost: number,
  ): CostMatrix {
    let pos: RoomPosition;
    const terrain = Game.map.getRoomTerrain(roomName);
    for (let i = 0; i < positions.length; i++) {
      pos = normalizePos(positions[i]);
      if (terrain.get(pos.x, pos.y) & TERRAIN_MASK_WALL) continue;
      matrix.set(pos.x, pos.y, Math.max(cost, matrix.get(pos.x, pos.y)));
    }
    return matrix;
  }

  /**
   * Blocks all squares within a range (inclusive) of a list of positions, setting their cost to 0xff
   */
  static blockWithinRange(
    matrix: CostMatrix,
    positions: RoomPosition[],
    range: number,
  ): CostMatrix {
    let x, y: number;
    let pos: RoomPosition;
    for (let i = 0; i < positions.length; i++) {
      pos = positions[i];
      for (let dx = -range; dx <= range; dx++) {
        x = pos.x + dx;
        if (x < 0 || x > 49) continue;
        for (let dy = -range; dy <= range; dy++) {
          y = pos.y + dy;
          if (y < 0 || y > 49) continue;
          matrix.set(x, y, 0xff);
        }
      }
    }
    return matrix;
  }

  /**
   * Sets impassible structure positions to 0xff
   */
  static blockImpassibleStructures(matrix: CostMatrix, room: Room): CostMatrix {
    const impassibleStuctures = room
      .find(FIND_STRUCTURES)
      .filter((s: Structure) => !isStructureWalkable(s));
    const blockPositions = impassibleStuctures.map((s) => s.pos);
    MatrixLib.block(matrix, blockPositions);
    return matrix;
  }

  /**
   * Adds a pyramid-shaped potential to the cost matrix centered around the target position and extending to a
   * specified range with a maximum cost. MaxCost must be divisible by range+1 or an error is thrown. If
   * includeTerrainCosts=true (by default) then if the cost for a square is zero, the terrain cost of the tile is
   * added using default costs of {plain: 1, swamp: 5}. For example, the relevant portion of the return matrix of
   * MatrixLib.addPyramidPotential(zeroMatrix, pos, range=2, maxCost=6) is:
   *
   *     0 0 0 0 0 0 0
   *     0 2 2 2 2 2 0
   *     0 2 4 4 4 2 0
   *     0 2 4 6 4 2 0
   *     0 2 4 4 4 2 0
   *     0 2 2 2 2 2 0
   *     0 0 0 0 0 0 0
   */
  static addPyramidPotential(
    matrix: CostMatrix,
    pos: RoomPosition | HasPos,
    range: number,
    maxCost: number,
    includeTerrain = true, // don't use includeTerrain with explicitTerrainCosts!
    terrainCosts: TerrainCosts = { plainCost: 1, swampCost: 5 },
  ): CostMatrix {
    if (Math.floor(maxCost / range) != maxCost / range) {
      log.error(`MatrixLib.addPyramidPotential: maxCost must be divisible by (range+1)!`);
      return matrix;
    }

    pos = normalizePos(pos);
    Game.map.getRoomTerrain(pos.roomName);

    const slope = maxCost / (range + 1);
    let x, y, dx, dy, r, cost: number;
    for (dx = -range; dx <= range; dx++) {
      x = pos.x + dx;
      if (x < 0 || x > 49) continue;
      for (dy = -range; dy <= range; dy++) {
        y = pos.y + dy;
        if (y < 0 || y > 49) continue;

        const terrain = Game.map.getRoomTerrain(pos.roomName);

        cost = matrix.get(x, y);
        if (includeTerrain) {
          if (cost === 0) {
            if (terrain.get(x, y) & TERRAIN_MASK_SWAMP) {
              cost += terrainCosts.swampCost;
            } else {
              cost += terrainCosts.plainCost;
            }
          }
        }

        r = Math.max(Math.abs(dx), Math.abs(dy));
        cost += slope * (range + 1 - r);
        matrix.set(x, y, cost); // cost can exceed 0xff since it is min-maxed in backend
      }
    }
    return matrix;
  }

  /**
   * Adds a square potential with a specified center and range. If includeTerrainCosts=true (by default) then if the
   * cost for a square is zero, the terrain cost of the tile is added using default costs of {plain: 1, swamp: 5}.
   */
  static addSquarePotential(
    matrix: CostMatrix,
    pos: RoomPosition | HasPos,
    range: number,
    addCost: number,
    includeTerrain = true, // don't use includeTerrain with explicitTerrainCosts!
    terrainCosts: TerrainCosts = { plainCost: 1, swampCost: 5 },
  ): CostMatrix {
    pos = normalizePos(pos);

    const terrain = Game.map.getRoomTerrain(pos.roomName);

    let x, y, dx, dy, cost: number;
    for (dx = -range; dx <= range; dx++) {
      x = pos.x + dx;
      if (x < 0 || x > 49) continue;
      for (dy = -range; dy <= range; dy++) {
        y = pos.y + dy;
        if (y < 0 || y > 49) continue;

        if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;

        cost = matrix.get(x, y);
        if (includeTerrain) {
          if (cost === 0) {
            if (terrain.get(x, y) & TERRAIN_MASK_SWAMP) {
              cost += terrainCosts.swampCost;
            } else {
              cost += terrainCosts.plainCost;
            }
          }
        }

        matrix.set(x, y, addCost + cost); // cost can exceed 0xff since it is min-maxed in backend
      }
    }
    return matrix;
  }

  /**
   * Transform a CostMatrix such that the cost at each point is transformed to the max of costs in a width x height
   * window (indexed from upper left corner). This is basically a 2D max-pool operation except that the pooling
   * window moves with the max-kernel.
   * -> This method requires that terrain be explicitly specified in the matrix!
   */
  static applyMovingMaxPool(matrix: CostMatrix, width: number, height: number): CostMatrix {
    // Since we're moving in increasing order of x, y, we don't need to clone the matrix
    let x, y, dx, dy: number;
    let maxCost, cost: number;
    for (x = 0; x <= 50 - width; x++) {
      for (y = 0; y <= 50 - height; y++) {
        maxCost = matrix.get(x, y);
        for (dx = 0; dx < width; dx++) {
          for (dy = 0; dy < height; dy++) {
            // Don't need 0 <= x,y <= 49 safety checks here since 0 <= x <= (50 - w + (w-1)) = 49
            cost = matrix.get(x + dx, y + dy);
            if (cost > maxCost) maxCost = cost;
          }
        }
        matrix.set(x, y, maxCost);
      }
    }
    return matrix;
  }

  /**
   * Blocks all specified positions for a swarm cost matrix that has already been "smeared" by
   * MatrixLib.applyMovingMaxPool().
   * -> Do not run additional passes of applyMovingMaxPool after doing this!
   * -> This method assumes that you have already added explicit terrian costs.
   */
  static blockAfterMaxPooling(
    matrix: CostMatrix,
    positions: (RoomPosition | HasPos)[],
    width: number,
    height: number,
  ): CostMatrix {
    let pos: RoomPosition;
    let x, y, dx, dy: number;
    for (let i = 0; i < positions.length; ++i) {
      pos = normalizePos(positions[i]);
      for (dx = 0; dx > -width; dx--) {
        x = pos.x + dx;
        if (x < 0 || x > 49) continue;
        for (dy = 0; dy > -height; dy--) {
          y = pos.y + dy;
          if (y < 0 || y > 49) continue;
          matrix.set(x, y, 0xff);
        }
      }
    }
    return matrix;
  }

  /**
   * Sets the effective cost of all specified positions for a swarm cost matrix that has already been "smeared" by
   * MatrixLib.applyMovingMaxPool(). The cost for each tile is the maximum of the set cost and the current cost.
   * -> Do not run additional passes of applyMovingMaxPool after doing this!
   * -> This method assumes that you have already added explicit terrain costs.
   * Example -----------------------------------------------------------------------------------------------------
   * Start       SetCost     MaxPool    |    Start       MaxPool     SetToMaxCostAfterMaxPooling
   * 0 0 0 0     0 0 0 0     1 5 5 0    |    0 0 0 0     1 2 2 0     1 5 5 0
   * 0 1 2 0     0 1 5 0     9 9 5 0    |    0 1 2 0     9 9 2 0     9 9 5 0
   * 0 9 0 0     0 9 5 0     9 9 5 1    |    0 9 0 0     9 9 1 1     9 9 5 1
   * 0 0 0 1     0 0 0 1     0 0 1 1    |    0 0 0 1     0 0 1 1     0 0 1 1
   */
  static setToMaxCostAfterMaxPooling(
    matrix: CostMatrix,
    positions: (RoomPosition | HasPos)[],
    width: number,
    height: number,
    cost: number,
  ): CostMatrix {
    let pos: RoomPosition;
    let x, y, dx, dy: number;
    for (let i = 0; i < positions.length; ++i) {
      pos = normalizePos(positions[i]);
      for (dx = 0; dx > -width; dx--) {
        x = pos.x + dx;
        if (x < 0 || x > 49) continue;
        for (dy = 0; dy > -height; dy--) {
          y = pos.y + dy;
          if (y < 0 || y > 49) continue;
          if (matrix.get(x, y) < cost) {
            matrix.set(x, y, cost);
          }
        }
      }
    }
    return matrix;
  }

  /**
   * Adds an extra cost to the effective specified positions for a swarm cost matrix that has already been "smeared"
   * by MatrixLib.applyMovingMaxPool(). The cost is added on top of what is already there to any tiles which have a
   * lower existing cost than the new value. Tiles in overlapping cost-adding windows will have the maximum of the
   * costs added to their value, not the total of the costs.
   * -> This method will not always produce the same results as setting the cost first and then smearing!
   * -> Do not run additional passes of applyMovingMaxPool after doing this!
   * -> This method assumes that you have already added explicit terrain costs.
   * Example -----------------------------------------------------------------------------------------------------
   * Start       AddCost     MaxPool    |    Start       MaxPool     AddCostAfterMaxPooling
   * 0 0 0 0     0 0 0 0     1 7 7 0    |    0 0 0 0     1 2 2 0     1 7 7 0
   * 0 1 2 0     0 1 7 0     9 9 7 0    |    0 1 2 0     9 9 2 0     9 9 7 0
   * 0 9 0 0     0 9 5 0     9 9 5 1    |    0 9 0 0     9 9 1 1     9 9 6 1
   * 0 0 0 1     0 0 0 1     0 0 1 1    |    0 0 0 1     0 0 1 1     0 0 1 1
   */
  static addCostAfterMaxPooling(
    matrix: CostMatrix,
    positions: (RoomPosition | HasPos)[],
    width: number,
    height: number,
    cost: number,
  ): CostMatrix {
    const addMatrix = new PathFinder.CostMatrix();
    MatrixLib.setToMaxCostAfterMaxPooling(addMatrix, positions, width, height, cost);
    MatrixLib.addMatrices(matrix, addMatrix);
    return matrix;
  }

  /**
   * Sets the cost of all walkable positions within range of a target position or object. If add=true, adds the cost
   * to the existing cost of the tile. If the cost for a square is zero, the terrain cost of the tile is added
   * using implicit costs of {plain: 1, swamp: 5}
   */
  static setInRange(
    matrix: CostMatrix,
    pos: RoomPosition | HasPos,
    range: number,
    cost: number,
    addDefaultTerrainCosts = false,
  ): CostMatrix {
    pos = normalizePos(pos);
    const terrain = Game.map.getRoomTerrain(pos.roomName);

    let x, y, dx, dy, currentCost: number;
    for (dx = -range; dx <= range; dx++) {
      x = pos.x + dx;
      if (x < 0 || x > 49) continue;
      for (dy = -range; dy <= range; dy++) {
        y = pos.y + dy;
        if (y < 0 || y > 49) continue;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;

        currentCost = matrix.get(x, y);
        if (currentCost === 0) {
          if (terrain.get(x, y) & TERRAIN_MASK_SWAMP) {
            currentCost += 10;
          } else {
            currentCost += 2;
          }
        }
        // if (currentCost >= 0xff || currentCost > cost) continue; // not necessary, done in backend
        matrix.set(x, y, addDefaultTerrainCosts ? cost + currentCost : cost);
      }
    }
    return matrix;
  }

  /**
   * Get a matrix of explicit terrain cost values for a room given specified movement costs. The matrix is stored
   * in the permacache. By default, a cloned matrix is returned which you may safely modify, but if you know what
   * you are doing, you can set skipClone=true.
   */
  static getTerrainMatrix(
    roomName: string,
    terrainCosts: TerrainCosts,
    skipClone = false,
  ): CostMatrix {
    const key = `${roomName}_${terrainCosts.plainCost}_${terrainCosts.swampCost}`;
    const cached = terrainMatrices.getOrInsertComputed(key, () => {
      // This takes about 0.2 to 0.4 CPU to generate
      const matrix = new PathFinder.CostMatrix();
      const terrain = Game.map.getRoomTerrain(roomName);
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          switch (terrain.get(x, y)) {
            case TERRAIN_MASK_SWAMP:
              matrix.set(x, y, terrainCosts.swampCost);
              break;
            case TERRAIN_MASK_WALL:
              matrix.set(x, y, 0xff);
              break;
            default: // plain
              matrix.set(x, y, terrainCosts.plainCost);
              break;
          }
        }
      }
      return matrix;
    });
    return skipClone ? cached : cached.clone();
  }

  /**
   * Get a cloned copy of the cost matrix for a room with specified options
   */
  static getSwarmTerrainMatrix(
    roomName: string,
    terrainCosts: TerrainCosts,
    width: number,
    height: number,
    exitCost = 10,
    skipClone = false,
  ): CostMatrix {
    const key = `s_${roomName}_${terrainCosts.plainCost}_${terrainCosts.swampCost}_${width}_${height}_${exitCost}`;
    const cached = terrainMatrices.getOrInsertComputed(key, () => {
      const terrainMatrix = MatrixLib.getTerrainMatrix(roomName, terrainCosts);
      MatrixLib.setExitCosts(terrainMatrix, roomName, exitCost);
      MatrixLib.applyMovingMaxPool(terrainMatrix, width, height);
      return terrainMatrix;
    });
    return skipClone ? cached : cached.clone();
  }

  /**
   * Adds the terrain costs to an existing cost matrix
   */
  static addTerrainCosts(
    matrix: CostMatrix,
    roomName: string,
    terrainCosts: TerrainCosts,
  ): CostMatrix {
    const terrainMatrix = MatrixLib.getTerrainMatrix(roomName, terrainCosts, true);
    MatrixLib.addMatrices(matrix, terrainMatrix);
    return matrix;
  }

  /**
   * Blocks all tiles at the edge of the room. If rangeToEdge is specified, block all tiles within that range of
   * the edge.
   */
  static blockExits(matrix: CostMatrix, rangeToEdge = 0): CostMatrix {
    for (let x = rangeToEdge; x < 50 - rangeToEdge; x += 49 - rangeToEdge * 2) {
      for (let y = rangeToEdge; y < 50 - rangeToEdge; y++) {
        matrix.set(x, y, 0xff);
      }
    }
    for (let x = rangeToEdge; x < 50 - rangeToEdge; x++) {
      for (let y = rangeToEdge; y < 50 - rangeToEdge; y += 49 - rangeToEdge * 2) {
        matrix.set(x, y, 0xff);
      }
    }
    return matrix;
  }

  /**
   * Sets the cost of all walkable tiles at the edge of the room. If rangeToEdge is specified, set the cost of
   * all walkable terrain tiles within that range of the edge.
   */
  static setExitCosts(
    matrix: CostMatrix,
    roomName: string,
    cost: number,
    rangeToEdge = 0,
  ): CostMatrix {
    const terrain = Game.map.getRoomTerrain(roomName);

    for (let x = rangeToEdge; x < 50 - rangeToEdge; x += 49 - rangeToEdge * 2) {
      for (let y = rangeToEdge; y < 50 - rangeToEdge; y++) {
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) {
          continue;
        }
        matrix.set(x, y, cost);
      }
    }
    for (let x = rangeToEdge; x < 50 - rangeToEdge; x++) {
      for (let y = rangeToEdge; y < 50 - rangeToEdge; y += 49 - rangeToEdge * 2) {
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) {
          continue;
        }
        matrix.set(x, y, cost);
      }
    }
    return matrix;
  }

  /**
   * Sets all creep positions to impassible
   */
  static blockMyCreeps(matrix: CostMatrix, room: Room) {
    getRoomCreeps(room).forEach((creep) => {
      matrix.set(creep.pos.x, creep.pos.y, 0xff);
    });
  }

  /**
   * Sets hostile creep positions to impassible
   */
  static blockHostileCreeps(matrix: CostMatrix, room: Room) {
    getRoomHostiles(room).forEach((hostile) => {
      matrix.set(hostile.pos.x, hostile.pos.y, 0xff);
    });
  }

  /**
   * Sets allied creep positions to impassible
   */
  static blockAlliedCreeps(matrix: CostMatrix, room: Room) {
    getRoomFriendlies(room).forEach((hostile) => {
      matrix.set(hostile.pos.x, hostile.pos.y, 0xff);
    });
  }

  /**
   * Sets all creep positions to impassible
   */
  static blockAllCreeps(matrix: CostMatrix, room: Room) {
    roomCreeps(room).forEach((creep) => {
      matrix.set(creep.pos.x, creep.pos.y, 0xff);
    });
  }

  /**
   * Sets road positions to 1 if cost is less than 0xfe
   */
  static preferRoads(matrix: CostMatrix, room: Room) {
    getRoomRoads(room).forEach((road) => {
      if (matrix.get(road.pos.x, road.pos.y) < 0xfe) {
        matrix.set(road.pos.x, road.pos.y, 1);
      }
    });
  }

  /**
   * Generates and caches a rampart mask for the room with 0x00 where there are ramparts and 0xff everywhere else.
   * If onlyMy=true, then only ramparts that are owned by me are counted.
   * -> This method does not take rampart walkability into account (if there are structures under the rampart)
   */
  private static getRampartMask(room: Room, onlyMy = true, _value = 0xff): CostMatrix {
    const key = `rampartMask_${room.name}_onlymy_${onlyMy}`;

    let matrix: CostMatrix | undefined;
    let expiration: number;
    let invalidateCondition: () => boolean;

    if (MatrixCache[key]) {
      expiration = MatrixCache[key].expiration || Infinity;
      invalidateCondition = MatrixCache[key].invalidateCondition || (() => false);
      if (Game.time >= expiration || invalidateCondition()) {
        delete MatrixCache[key];
        matrix = undefined;
      } else {
        matrix = MatrixCache[key].matrix;
      }
    }

    if (!matrix) {
      matrix = new PathFinder.CostMatrix();
      MatrixLib.fillMatrix(matrix, 0xff);
      const ramparts = onlyMy
        ? getRoomRamparts(room).filter((rampart) => rampart.my)
        : getRoomRamparts(room);
      for (const rampart of ramparts) {
        matrix.set(rampart.pos.x, rampart.pos.y, 0);
      }
    }

    const numRamparts = getRoomRamparts(room).length; // this doesn't account for onlyMy option but I think this is okay
    MatrixCache[key] = {
      matrix: matrix,
      generated: Game.time,
      expiration: Game.time + 100,
      invalidateCondition: () =>
        Game.rooms[room.name] && getRoomRamparts(Game.rooms[room.name]).length != numRamparts,
    };

    return MatrixCache[key].matrix;
  }

  /**
   * Sets walkable rampart positions to 1 if cost is less than 0xfe
   * TODO: maybe increasing cost elsewhere would be better than decreasing cost in ramparts
   */
  static setWalkableRampartCostToOne(matrix: CostMatrix, room: Room) {
    getRoomWalkableRamparts(room).forEach((rampart) => {
      if (matrix.get(rampart.pos.x, rampart.pos.y) < 0xfe) {
        matrix.set(rampart.pos.x, rampart.pos.y, 1);
      }
    });
  }

  /**
   * Blocks all non-rampart positions in the room. If onlyMy=true, then only my rampart positions are blocked
   */
  static blockNonRamparts(matrix: CostMatrix, room: Room, onlyMy = true) {
    const mask = MatrixLib.getRampartMask(room, onlyMy);
    MatrixLib.addMatrices(matrix, mask);
  }

  /**
   * Gets the rows of a CostMatrix and returns as a list of 50 Uint8Arrays
   */
  static getRows(matrix: CostMatrix): Uint8Array[] {
    const rows: Uint8Array[] = [];
    for (let y = 0; y < 50; ++y) {
      rows.push(new Uint8Array(50));
      for (let x = 0; x < 50; ++x) {
        rows[y][x] = matrix.get(x, y);
      }
    }
    return rows;
  }

  /**
   * Gets the columns of a CostMatrix and returns as a list of 50 Uint8Arrays
   */
  static getColumns(matrix: CostMatrix): Uint8Array[] {
    const columns: Uint8Array[] = [];
    for (let x = 0; x < 50; ++x) {
      columns.push(new Uint8Array(50));
      for (let y = 0; y < 50; ++y) {
        columns[x][y] = matrix.get(x, y);
      }
    }
    return columns;
  }

  /**
   * Returns the maximum value of any matrix element
   */
  static getMaxValue(matrix: CostMatrix): number {
    return max(matrix._bits) ?? -Infinity;
  }

  /**
   * Prints the values of a CostMatrix to the console. This is pretty expensive!
   */
  static print(matrix: CostMatrix, opts = { equalSpacing: true, useColorMap: true }): void {
    // Figure out how big the largest value in a column is so we can align them right
    const longestNumPerColumn: number[] = MatrixLib.getColumns(matrix).map(
      (column) => max(column.map((n) => n.toString().length)) ?? -Infinity,
    );
    if (opts.equalSpacing) {
      const longestNum = max(longestNumPerColumn) ?? -Infinity;
      for (let i = 0; i < longestNumPerColumn.length; ++i) {
        longestNumPerColumn[i] = longestNum;
      }
    }

    const maxVal = MatrixLib.getMaxValue(matrix);

    let msg = "";
    let num: number, percentOfMax: number, numAsStr: string;
    for (let y = 0; y < 50; ++y) {
      for (let x = 0; x < 50; ++x) {
        num = matrix.get(x, y);
        numAsStr = matrix
          .get(x, y)
          .toString()
          .padEnd(longestNumPerColumn[x] + 1);
        if (opts.useColorMap && maxVal > 0) {
          percentOfMax = Math.round((255 * num) / maxVal);
          msg += color(numAsStr, rgbToHex(255, 255 - percentOfMax, 255 - percentOfMax));
        } else {
          msg += numAsStr;
        }
      }
      msg += "\n";
    }

    console.log(msg);
  }

  static testMatrices: { [key: string]: () => CostMatrix } = {
    checkerboard: () => {
      const matrix = new PathFinder.CostMatrix();
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          matrix.set(x, y, (x + y) % 2);
        }
      }
      return matrix;
    },
    checkerboard2: () => {
      const matrix = new PathFinder.CostMatrix();
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          matrix.set(x, y, (x + y + 1) % 2);
        }
      }
      return matrix;
    },
    xIncreasing: () => {
      const matrix = new PathFinder.CostMatrix();
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          matrix.set(x, y, x);
        }
      }
      return matrix;
    },
    yIncreasing: () => {
      const matrix = new PathFinder.CostMatrix();
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          matrix.set(x, y, y);
        }
      }
      return matrix;
    },
    diagonalIncreasing: () => {
      const matrix = new PathFinder.CostMatrix();
      for (let y = 0; y < 50; ++y) {
        for (let x = 0; x < 50; ++x) {
          matrix.set(x, y, x + y);
        }
      }
      return matrix;
    },
  };
}

global.MatrixCache = MatrixCache;
global.MatrixLib = MatrixLib;
