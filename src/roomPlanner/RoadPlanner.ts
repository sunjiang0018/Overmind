import { getRoomPrint } from "../game/Room";
import { orderDevelopmentRoads } from "../utilities/outpostDevelopment";
import { isConstructionSiteWalkable } from "../game/Miscellaneous";
import { isStructureWalkable } from "../game/Structures";
import {
  getRoomPositionPrint,
  getRoomPositionReadableName,
  getRoomPositionRoom,
  isPositionOnEdge,
  roomPositionGetMultiRoomRangeTo,
  roomPositionLookForStructure,
} from "../game/RoomPosition";
import { $ } from "../caching/GlobalCache";
import { Colony, getAllColonies } from "../Colony";
import { log } from "../console/log";
import { Mem } from "../memory/Memory";
import { MatrixTypes, Pathing } from "../movement/Pathing";
import { profile } from "../profiler/decorator";
import { packCoord, packCoordList, unpackCoordListAsPosList } from "../utilities/packrat";
import { getCacheExpiration, onPublicServer, posFromReadableName } from "../utilities/utils";
import { RoomPlanner } from "./RoomPlanner";
import { shortestMineRoad } from "./mineRoad";
import { getPlannedMiningLinks, usesFinalRoadPlan } from "../~settings";
import { compact, memoize, remove, uniq } from "es-toolkit";
import { range, sortBy } from "es-toolkit/compat";

export interface RoadPlannerMemory {
  roadCoordsPacked: { [roomName: string]: string };
  /** Surveyed outpost lanes, including both branches when two mines share an entrance. */
  fixedOutpostRoads?: Record<string, string>;
  /** Packed tiles where automatic road construction has been cancelled. */
  excludedRoadCoords?: Record<string, string>;
  usedFinalRoadPlan?: boolean;
  /** Ordered steps from storage to each home-room pickup, keyed by destination. */
  localRoadRoutes?: Record<string, string>;
  /** A placement tick until the site appears, then its ID. Replacing a site at the same tile changes its ID. */
  automaticRoadSites?: Record<string, number | Id<ConstructionSite>>;
  /** Player-placed roads may be maintained without authorizing automatic placement on these tiles. */
  manualRoadsPacked?: string;
  // roadLookup: { [roomName: string]: { [roadCoordName: string]: boolean } };
  roadCoverage: number;
  roadCoverages: {
    [destination: string]: {
      roadCount: number;
      length: number;
      exp: number;
    };
  };
}

const ROAD_PLANNER_PLAIN_COST = 3;
const ROAD_PLANNER_SWAMP_COST = 4;
const ROAD_PLANNER_TUNNEL_COST = 15 * ROAD_PLANNER_PLAIN_COST;
const EXISTING_PATH_COST = ROAD_PLANNER_PLAIN_COST - 1;

const getDefaultRoadPlannerMemory: () => RoadPlannerMemory = () => ({
  roadCoordsPacked: {},
  roadCoverage: 0.0,
  roadCoverages: {},
});

@profile
export class RoadPlanner {
  private roomPlanner: RoomPlanner;
  private colony: Colony;
  private memory: RoadPlannerMemory;
  private roadPositions: RoomPosition[];
  private localRoadRoutes?: Record<string, string>;
  private costMatrices: { [roomName: string]: CostMatrix };
  private _roadLookup: ((pos: RoomPosition) => boolean) | undefined;

  static settings = {
    encourageRoadMerging: true,
    recalculateRoadNetworkInterval: onPublicServer() ? 1000 : 250, // recalculate road networks this often
    recomputeCoverageInterval: onPublicServer() ? 1000 : 500, // recompute coverage to each destination this often
    buildRoadsAtRCL: 4,
  };

  constructor(roomPlanner: RoomPlanner) {
    this.roomPlanner = roomPlanner;
    this.colony = roomPlanner.colony;
    this.memory = Mem.wrap(this.colony.memory, "roadPlanner", getDefaultRoadPlannerMemory);
    this.costMatrices = {};
    this.roadPositions = [];
  }

  refresh(): void {
    this.memory = Mem.wrap(this.colony.memory, "roadPlanner", getDefaultRoadPlannerMemory);
    this.costMatrices = {};
    this.roadPositions = [];
    this.localRoadRoutes = undefined;
  }

  get roadCoverage(): number {
    return this.memory.roadCoverage;
  }

  private recomputeRoadCoverages(storagePos: RoomPosition, ignoreInactiveRooms = true) {
    // Compute coverage for each path
    for (const destination of this.colony.destinations) {
      const destName = getRoomPositionReadableName(destination.pos);

      if (this.memory.roadCoordsPacked[destination.pos.roomName]) {
        if (
          !this.memory.roadCoverages[destName] ||
          Game.time > this.memory.roadCoverages[destName].exp
        ) {
          const roadCoverage = this.computeRoadCoverage(storagePos, destination.pos);

          if (roadCoverage != undefined) {
            // Set expiration to be longer if road is nearly complete
            const expiration =
              roadCoverage.roadCount / roadCoverage.length >= 0.75
                ? getCacheExpiration(RoadPlanner.settings.recomputeCoverageInterval)
                : getCacheExpiration(3 * RoadPlanner.settings.recomputeCoverageInterval);
            this.memory.roadCoverages[destName] = {
              roadCount: roadCoverage.roadCount,
              length: roadCoverage.length,
              exp: expiration,
            };
          } else {
            if (this.memory.roadCoverages[destName]) {
              // if you already have some data, use it for a little while
              const waitTime = onPublicServer() ? 500 : 200;
              this.memory.roadCoverages[destName].exp += waitTime;
            } else {
              // otherwise put in a placeholder
              const waitTime = onPublicServer() ? 300 : 100;
              this.memory.roadCoverages[destName] = {
                roadCount: 0,
                length: 1,
                exp: Game.time + waitTime,
              };
            }
          }

          log.debug(
            `Recomputing road coverage from ${getRoomPositionPrint(storagePos)} to ${getRoomPositionPrint(destination.pos)}... ` +
              `Coverage: ${JSON.stringify(roadCoverage)}`,
          );
        }
      }
    }
    // Store the aggregate roadCoverage score
    let totalRoadCount = 0;
    let totalPathLength = 0;
    for (const destName in this.memory.roadCoverages) {
      const destPos = posFromReadableName(destName)!;
      if (ignoreInactiveRooms && !this.colony.isRoomActive(destPos.roomName)) {
        continue;
      }
      const { roadCount, length } = this.memory.roadCoverages[destName];
      totalRoadCount += roadCount;
      totalPathLength += length;
    }
    this.memory.roadCoverage = totalRoadCount / totalPathLength;
  }

  private computeRoadCoverage(
    storagePos: RoomPosition,
    destination: RoomPosition,
  ): { roadCount: number; length: number } | undefined {
    const ret = Pathing.findPath(storagePos, destination, {
      terrainCosts: { plainCost: 2, swampCost: 10 },
    });
    const path = ret.path;
    const roomNames = uniq(path.map((pos) => pos.roomName));
    // If you have vision or cached vision of the room
    if (
      roomNames.every(
        (roomName) => Game.rooms[roomName] || $.costMatrixRecall(roomName, MatrixTypes.default),
      )
    ) {
      let roadCount = 0;
      for (const pos of path) {
        if (Game.rooms[pos.roomName]) {
          if (roomPositionLookForStructure(pos, STRUCTURE_ROAD)) {
            roadCount++;
          }
        } else {
          const mat = $.costMatrixRecall(pos.roomName, MatrixTypes.default);
          if (mat) {
            if (mat.get(pos.x, pos.y) == 1) {
              roadCount++;
            }
          } else {
            // shouldn't happen
            log.warning(`No vision or recalled cost matrix in room ${pos.roomName}! (Why?)`);
          }
        }
      }
      return { roadCount: roadCount, length: path.length };
    }
  }

  private recalculateRoadNetwork(storagePos: RoomPosition, obstacles: RoomPosition[]): void {
    if (this.buildRoadNetwork(storagePos, obstacles)) this.finalize();
  }

  // Connect commandCenter to hatchery, upgradeSites, and all miningSites, and place containers
  private buildRoadNetwork(storagePos: RoomPosition, obstacles: RoomPosition[]): boolean {
    this.costMatrices = {};
    this.roadPositions = [];
    const destinations = sortBy(this.colony.destinations, (destination) => destination.order);
    const homeRoutes: Record<string, string> = {};
    const finalRoadPlan = usesFinalRoadPlan(this.colony.name);
    const mines = finalRoadPlan ? Object.values(this.colony.miningSites) : [];
    // Connect commandCenter to each destination in colony
    for (const destination of destinations) {
      const pos = destination.pos;
      if (finalRoadPlan && pos.roomName === storagePos.roomName) {
        const key = packCoord(pos);
        const mine = mines.find((site) => site.pos.isEqualTo(pos));
        const pickup = mine?.overlords.mine?.container?.pos ?? pos;
        const previous =
          this.memory.localRoadRoutes?.[key] ?? this.memory.roadCoordsPacked[pos.roomName] ?? "";
        const path = shortestMineRoad(this.colony.room, storagePos, pickup, obstacles, previous);
        if (!path) {
          log.warning(`No walkable road from storage to ${getRoomPositionPrint(pickup)}`);
          return false;
        }
        this.roadPositions.push(...path);
        homeRoutes[key] = packCoordList(path);
      } else {
        this.planRoad(storagePos, pos, obstacles);
      }
    }
    this.localRoadRoutes = finalRoadPlan ? homeRoutes : undefined;
    this.formatRoadPositions();
    return true;
  }

  // Plan a road between two locations avoiding a list of planned obstacles; pos1 should be storage for best results
  private planRoad(pos1: RoomPosition, pos2: RoomPosition, obstacles: RoomPosition[]): void {
    // Find the shortest path, preferentially stepping on tiles with road routing flags on them
    const roadPath = this.generateRoadPath(pos1, pos2, obstacles);
    if (roadPath) {
      this.roadPositions = this.roadPositions.concat(roadPath);
    }
  }

  private generateRoadPlanningCostMatrix(roomName: string, obstacles: RoomPosition[]): CostMatrix {
    const matrix = new PathFinder.CostMatrix();
    const terrain = Game.map.getRoomTerrain(roomName);
    const fixedRoads = this.memory.fixedOutpostRoads?.[roomName];

    for (let y = 0; y < 50; ++y) {
      for (let x = 0; x < 50; ++x) {
        // Keep exits available to the multi-room search. Inside the outpost only the surveyed tiles may be paved.
        if (fixedRoads !== undefined && x > 0 && x < 49 && y > 0 && y < 49) {
          matrix.set(x, y, fixedRoads.includes(packCoord({ x, y })) ? 1 : 0xff);
          continue;
        }
        switch (terrain.get(x, y)) {
          case TERRAIN_MASK_SWAMP:
            matrix.set(x, y, ROAD_PLANNER_SWAMP_COST);
            break;
          case TERRAIN_MASK_WALL:
            if (x != 0 && y != 0 && x != 49 && y != 49) {
              // Can't tunnel through walls on edge tiles
              matrix.set(x, y, ROAD_PLANNER_TUNNEL_COST);
            }
            break;
          default: // plain
            matrix.set(x, y, ROAD_PLANNER_PLAIN_COST);
            break;
        }
      }
    }

    for (const pos of obstacles) {
      if (pos.roomName == roomName) {
        matrix.set(pos.x, pos.y, 0xff);
      }
    }

    const room = Game.rooms[roomName];
    if (room) {
      const impassibleStructures: Structure[] = [];
      room.find(FIND_STRUCTURES).forEach((s: Structure) => {
        if (!isStructureWalkable(s)) {
          impassibleStructures.push(s);
        }
      });
      impassibleStructures.forEach((s) => matrix.set(s.pos.x, s.pos.y, 0xff));
      // Set passability of construction sites
      room.find(FIND_MY_CONSTRUCTION_SITES).forEach((site: ConstructionSite) => {
        if (!isConstructionSiteWalkable(site)) {
          matrix.set(site.pos.x, site.pos.y, 0xff);
        }
      });
    }

    return matrix;
  }

  /* Generates a road path and modifies cost matrices to encourage merging with future roads */
  private generateRoadPath(
    origin: RoomPosition,
    destination: RoomPosition,
    obstacles: RoomPosition[],
  ): RoomPosition[] | undefined {
    const callback = (roomName: string): CostMatrix | boolean => {
      if (!this.colony.roomNames.includes(roomName)) {
        // only route through colony rooms
        return false;
      }
      if (
        Pathing.shouldAvoid(roomName) &&
        roomName != origin.roomName &&
        roomName != destination.roomName
      ) {
        return false;
      }
      if (!this.costMatrices[roomName]) {
        this.costMatrices[roomName] = this.generateRoadPlanningCostMatrix(roomName, obstacles);
      }
      return this.costMatrices[roomName];
    };

    const ret = PathFinder.search(
      origin,
      { pos: destination, range: 1 },
      { roomCallback: callback, maxOps: 40000 },
    );

    if (ret.incomplete) {
      log.warning(
        `Roadplanner for ${this.colony.print}: could not plan road path from ${getRoomPositionPrint(origin)} to ${getRoomPositionPrint(destination)} (ops ${ret.ops}/40000, partial length ${ret.path.length})`,
      );
      return;
    }

    // Reduce the cost of planned paths to encourage road overlap for future pathing
    if (RoadPlanner.settings.encourageRoadMerging) {
      for (const i of range(ret.path.length)) {
        const pos = ret.path[i];
        if (i % 2 == 0 && this.costMatrices[pos.roomName] && !isPositionOnEdge(pos)) {
          const matrix = this.costMatrices[pos.roomName];
          matrix.set(pos.x, pos.y, Math.min(matrix.get(pos.x, pos.y), EXISTING_PATH_COST));
        }
      }
    }
    // Return the pathfinder results
    return ret.path;
  }

  /* Ensure that the roads doesn't overlap with roads from this.map and that the positions are unique */
  private formatRoadPositions(): void {
    // Make road position list unique
    this.roadPositions = uniq(this.roadPositions);
    // Remove roads located on exit tiles
    remove(this.roadPositions, (pos) => isPositionOnEdge(pos));
    // Remove any roads duplicated in this.map
    const roomPlannerRoads = this.roomPlanner.plannedStructurePositions(STRUCTURE_ROAD);
    if (roomPlannerRoads != undefined) {
      remove(this.roadPositions, (pos) => roomPlannerRoads!.includes(pos));
    }
  }

  /* Write everything to memory after roomPlanner is closed */
  finalize(): void {
    // Collect all roads from this and from room planner
    let roomPlannerRoads: RoomPosition[];
    const finalRoadPlan = usesFinalRoadPlan(this.colony.name);
    if (
      (this.roomPlanner.active || !finalRoadPlan) &&
      Object.keys(this.roomPlanner.map ?? {}).length > 0
    ) {
      // use active map
      roomPlannerRoads = this.roomPlanner.map[STRUCTURE_ROAD];
    } else {
      // retrieve from memory
      if (this.roomPlanner.memory.bunkerData && this.roomPlanner.memory.bunkerData.anchor) {
        const layout = this.roomPlanner.getStructureMapForBunkerAt(
          this.roomPlanner.memory.bunkerData.anchor,
        );
        roomPlannerRoads = layout[STRUCTURE_ROAD];
      } else if (this.roomPlanner.memory.mapsByLevel) {
        roomPlannerRoads = (this.roomPlanner.memory.mapsByLevel[8][STRUCTURE_ROAD] || []).map(
          (protoPos) => derefRoomPosition(protoPos),
        );
      } else {
        log.error(
          `RoadPlanner@${getRoomPrint(this.colony.room)}: could not get road positions from room planner!`,
        );
        roomPlannerRoads = [];
      }
    }
    const allRoadPos: RoomPosition[] = compact(this.roadPositions.concat(roomPlannerRoads));
    const allRoadPosByRoomName = Map.groupBy(allRoadPos, (pos) => pos.roomName);
    this.memory.roadCoordsPacked = {};
    for (const [roomName, positions] of allRoadPosByRoomName) {
      this.memory.roadCoordsPacked[roomName] = packCoordList(positions);
    }
    // Keep the whole authorized lane through temporary loss of vision or an incomplete search.
    for (const [roomName, roads] of Object.entries(this.memory.fixedOutpostRoads ?? {})) {
      if (this.colony.roomNames.includes(roomName)) this.memory.roadCoordsPacked[roomName] = roads;
    }
    if (finalRoadPlan) {
      if (this.localRoadRoutes) this.memory.localRoadRoutes = this.localRoadRoutes;
      const required = this.colony.memory.roadsBeforeStorage;
      if (required) {
        const network = new Set(this.memory.roadCoordsPacked[this.colony.name]);
        // Migrate the RCL4 snapshot once. Later replans can retire tiles from that order.
        this.colony.memory.roadsBeforeStorage = this.memory.usedFinalRoadPlan
          ? [...required].filter((coord) => network.has(coord)).join("")
          : [...network].join("");
      }
      this.memory.usedFinalRoadPlan = true;
    }
    this._roadLookup = undefined;
  }

  init(): void {}

  static shouldBuild(structureType: BuildableStructureConstant, pos: RoomPosition): boolean {
    if (!getRoomPositionRoom(pos)) return false;
    const buildings = pos
      .lookFor(LOOK_STRUCTURES)
      .filter((s) => s && s.structureType == structureType);
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
    if (!buildings || buildings.length == 0) {
      if (!sites || sites.length == 0) {
        return true;
      }
    }
    return false;
  }

  /* Create construction sites for any buildings that need to be built */
  private buildMissing(): void {
    if (this.colony.defersRoadsForStorage) return;
    // Max buildings that can be placed each tick
    let count = RoomPlanner.settings.maxSitesPerColony - this.colony.constructionSites.length;
    // Build missing roads
    let roadPositions: RoomPosition[] = [];
    for (const roomName in this.memory.roadCoordsPacked) {
      roadPositions = roadPositions.concat(this.getRoadPositions(roomName));
    }
    const origin = (this.colony.storage || this.colony.hatchery || this.colony).pos;
    roadPositions = sortBy(roadPositions, (pos) => roomPositionGetMultiRoomRangeTo(pos, origin));
    const priorities = this.colony.priorityRoads.filter(
      (p) =>
        !this.colony.memory.pausedRoadRooms?.includes(p.roomName) &&
        !this.isRoadPlacementExcluded(p) &&
        (this.memory.fixedOutpostRoads?.[p.roomName]?.includes(packCoord(p)) ?? true),
    );
    if (priorities.length) {
      const planned = new Set(roadPositions.map((p) => `${p.roomName}:${p.x}:${p.y}`));
      roadPositions.push(
        ...priorities
          .filter((p) => !planned.has(`${p.roomName}:${p.x}:${p.y}`))
          .map((p) => new RoomPosition(p.x, p.y, p.roomName)),
      );
      roadPositions = orderDevelopmentRoads(roadPositions, priorities);
      const pending = priorities.some(
        (p) =>
          !Game.rooms[p.roomName] ||
          !roomPositionLookForStructure(new RoomPosition(p.x, p.y, p.roomName), STRUCTURE_ROAD),
      );
      if (pending) {
        const keys = new Set(priorities.map((p) => `${p.roomName}:${p.x}:${p.y}`));
        roadPositions = roadPositions.filter((p) => keys.has(`${p.roomName}:${p.x}:${p.y}`));
      }
    }
    let needsRoad = false;
    const miningLinks = getPlannedMiningLinks(this.colony.name);
    for (const pos of roadPositions) {
      if (this.colony.memory.pausedRoadRooms?.includes(pos.roomName)) continue;
      if (miningLinks.some((link) => link.isEqualTo(pos))) continue;
      if (!getRoomPositionRoom(pos)) {
        continue; // can't check if there is a road here if you can't see the room
      }
      const road = roomPositionLookForStructure(pos, STRUCTURE_ROAD);
      if (!road) {
        needsRoad = true;
        if (count > 0) {
          if (
            this.memory.usedFinalRoadPlan &&
            pos.roomName === this.colony.name &&
            pos.lookFor(LOOK_CONSTRUCTION_SITES).length
          )
            continue;
          const ret = pos.createConstructionSite(STRUCTURE_ROAD);
          if (ret != OK) {
            if (ret == ERR_NOT_OWNER) {
              if (Game.time % 50 == 0) {
                log.warning(
                  `${this.colony.print}: couldn't create road site at ${getRoomPositionPrint(pos)}; room ` +
                    `is reserved/owned by hostile forces!`,
                );
              }
            } else if (ret == ERR_FULL) {
              // For some reason, when you place a construction site, the last check they run to see if
              // you're already at max placed sites searches through EVERY SINGLE GAME OBJECT you have
              // access to, which is quite expensive! Don't try to make a bunch more of these or you'll
              // murder your CPU.
              log.warning(
                `${this.colony.print}: couldn't create road site at ${getRoomPositionPrint(pos)}, too many ` +
                  `construction sites!`,
              );
              break;
            } else {
              log.warning(
                `${this.colony.print}: couldn't create road site at ${getRoomPositionPrint(pos)} (${ret})`,
              );
            }
          } else {
            count--;
            if (pos.roomName === this.colony.name && this.memory.usedFinalRoadPlan) {
              (this.memory.automaticRoadSites ??= {})[packCoord(pos)] = Game.time;
            }
          }
        }
      }
    }
    if (needsRoad) {
      this.roomPlanner.requestRecheck(100);
    }
  }

  /**
   * Quick lookup for if a road should be in this position. Roads returning false won't be maintained.
   */
  roadShouldBeHere(pos: RoomPosition): boolean {
    if (this.isManualRoad(pos)) return true;
    if (this._roadLookup == undefined) {
      this._roadLookup = memoize((p: RoomPosition) =>
        (
          this.memory.fixedOutpostRoads?.[p.roomName] ??
          this.memory.roadCoordsPacked[p.roomName] ??
          ""
        ).includes(packCoord(p)),
      );
    }
    return this._roadLookup(pos);
  }

  isManualRoad(pos: RoomPosition): boolean {
    return (
      pos.roomName === this.colony.name && !!this.memory.manualRoadsPacked?.includes(packCoord(pos))
    );
  }

  isRoadPlacementExcluded(pos: ProtoPos): boolean {
    return this.memory.excludedRoadCoords?.[pos.roomName]?.includes(packCoord(pos)) ?? false;
  }

  private reconcileRoadSites(): void {
    const planned = this.memory.roadCoordsPacked[this.colony.name] ?? "";
    const previous = this.memory.automaticRoadSites ?? {};
    const automatic: NonNullable<RoadPlannerMemory["automaticRoadSites"]> = {};
    for (const site of this.colony.room.find(FIND_MY_CONSTRUCTION_SITES)) {
      if (site.structureType !== STRUCTURE_ROAD) continue;
      const coord = packCoord(site.pos);
      if (previous[coord] === site.id || previous[coord] === Game.time - 1) {
        if (
          planned.includes(coord) ||
          this.colony.memory.priorityRoads?.some(
            (p) => p.roomName === site.pos.roomName && packCoord(p) === coord,
          )
        ) {
          automatic[coord] = site.id;
        } else {
          site.remove();
        }
      } else if (!planned.includes(coord) && !this.isManualRoad(site.pos)) {
        this.memory.manualRoadsPacked = (this.memory.manualRoadsPacked ?? "") + coord;
      }
    }
    this.memory.automaticRoadSites = automatic;
  }

  /**
   * Enumerate the positions in a room which should have roads on them
   */
  getRoadPositions(roomName: string): RoomPosition[] {
    const roads =
      this.memory.fixedOutpostRoads?.[roomName] ?? this.memory.roadCoordsPacked[roomName] ?? "";
    const positions = unpackCoordListAsPosList(roads, roomName);
    return this.memory.excludedRoadCoords?.[roomName]
      ? positions.filter((pos) => !this.isRoadPlacementExcluded(pos))
      : positions;
  }

  /* Clean up leftover road coverage locations from remotes that aren't mined or old structures */
  private cleanRoadCoverage() {
    const colonyDestinations = this.colony.destinations.map(
      (dest) => `${dest.pos.roomName}:${dest.pos.x}:${dest.pos.y}`,
    );
    console.log(
      `Colony ${this.colony.print} has destinations of ${JSON.stringify(colonyDestinations)}`,
    );

    for (const roadCoverageKey of Object.keys(this.memory.roadCoverages)) {
      // console.log(`Colony ${this.colony.name} Road coverage of ${roadCoverageKey}`);
      if (colonyDestinations.includes(roadCoverageKey)) {
        // console.log(`Colony has destination of ${roadCoverageKey}`);
      } else {
        console.log(`Colony does not have destination of ${roadCoverageKey}, deleting.`);
        delete this.memory.roadCoverages[roadCoverageKey];
      }
    }
  }

  run(): void {
    if (this.roomPlanner.active) {
      if (this.roomPlanner.storagePos) {
        this.buildRoadNetwork(this.roomPlanner.storagePos, this.roomPlanner.getObstacles());
      }
    } else {
      // Once in a blue moon, recalculate the entire network and write to memory to keep it up to date
      const finalRoadPlan = usesFinalRoadPlan(this.colony.name);
      const needsFinalRoadPlan = finalRoadPlan && !this.memory.localRoadRoutes;
      if (
        needsFinalRoadPlan ||
        Game.time % RoadPlanner.settings.recalculateRoadNetworkInterval == this.colony.id
      ) {
        if (this.roomPlanner.storagePos) {
          this.cleanRoadCoverage();
          this.recalculateRoadNetwork(this.roomPlanner.storagePos, this.roomPlanner.getObstacles());
        }
      }
      if (finalRoadPlan && this.memory.usedFinalRoadPlan) this.reconcileRoadSites();
      // Recompute coverage to destinations
      if (Game.time % getAllColonies().length == this.colony.id && this.roomPlanner.storagePos) {
        this.recomputeRoadCoverages(this.roomPlanner.storagePos);
      }
      // Build missing roads
      if (
        this.colony.level >= RoadPlanner.settings.buildRoadsAtRCL &&
        (!finalRoadPlan || this.memory.usedFinalRoadPlan) &&
        this.roomPlanner.shouldRecheck(3)
      ) {
        this.buildMissing();
      }
    }
  }
}
