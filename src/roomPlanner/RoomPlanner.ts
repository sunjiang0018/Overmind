import { getStoredEnergy } from "../game/Structures";
import {
  getRoomBarriers,
  getRoomExtractor,
  getRoomMineral,
  getRoomSources,
  getRoomWalls,
} from "../game/RoomStructures";
import {
  getRoomPositionPrint,
  getRoomPositionRoom,
  roomPositionFindClosestByLimitedRange,
  roomPositionLookForStructure,
} from "../game/RoomPosition";
import { getRoomHostileStructures, getRoomPrint } from "../game/Room";
import { Colony, ColonyStage, getAllColonies } from "../Colony";
import { log } from "../console/log";
import {
  isOwnedStructure,
  isRampart,
  isSpawn,
  isStorage,
  isTerminal,
  isWall,
} from "../declarations/typeGuards";
import { DirectiveTerminalRebuildState } from "../directives/terminalState/terminalState_rebuild";
import { RoomIntel } from "../intel/RoomIntel";
import { Energetics } from "../logistics/Energetics";
import { Autonomy, getAutonomyLevel, Mem } from "../memory/Memory";
import { Pathing } from "../movement/Pathing";
import { BuildPriorities, DemolishStructurePriorities } from "../priorities/priorities_structures";
import { profile } from "../profiler/decorator";
import { bullet } from "../utilities/stringConstants";
import { hasMinerals, onPublicServer } from "../utilities/utils";
import {
  getPlannedMiningLinks,
  isRcl7SupportTarget,
  MY_USERNAME,
  RCL7_SUPPORT,
  usesFinalRoadPlan,
} from "../~settings";
import { BarrierPlanner } from "./BarrierPlanner";
import { bunkerLayout } from "./layouts/bunker";
import { commandCenterLayout } from "./layouts/commandCenter";
import { hatcheryLayout } from "./layouts/hatchery";
import { RoadPlanner } from "./RoadPlanner";
import { isBarrierDeferred, isColonyDefenseActive } from "../strategy/colonyDefense";
import { compact, flatten, mapValues, sum, sumBy, uniq } from "es-toolkit";
import { isEmpty, maxBy, sortBy } from "es-toolkit/compat";

export interface BuildingPlannerOutput {
  name?: string;
  shard?: string;
  rcl?: string | number;
  buildings: { [structureType: string]: { pos: Coord[] } };
}

export interface StructureLayout {
  [rcl: number]: BuildingPlannerOutput | undefined;

  data: {
    anchor: Coord;
    pointsOfInterest?: {
      [pointLabel: string]: Coord | Coord[];
    };
  };
}

export interface StructureMap {
  [structureType: string]: RoomPosition[];
}

export interface RoomPlan {
  [componentName: string]: {
    map: StructureMap;
    pos: RoomPosition;
    rotation: number;
  };
}

export interface RoomPlannerMemory {
  active: boolean;
  misplacedStructures?: boolean;
  relocating?: boolean;
  recheckStructuresAt?: number;
  bunkerData?: {
    anchor: ProtoPos;
  };
  lastGenerated?: number;
  mapsByLevel?: { [rcl: number]: { [structureType: string]: ProtoPos[] } };
  savedFlags: { secondaryColor: ColorConstant; pos: ProtoPos; memory: FlagMemory }[];
}

const getDefaultRoomPlannerMemory: () => RoomPlannerMemory = () => ({
  active: true,
  savedFlags: [],
});

export function getAllStructureCoordsFromLayout(layout: StructureLayout, rcl: number): Coord[] {
  if (!layout[rcl]) {
    return [];
  }
  const positionsByType = layout[rcl]!.buildings;
  const coords = new Map<number, Coord>();
  for (const structureType in positionsByType) {
    for (const coord of positionsByType[structureType].pos) {
      coords.getOrInsert(coord.x + 50 * coord.y, coord);
    }
  }
  return Array.from(coords.values());
}

export function translatePositions(positions: RoomPosition[], fromAnchor: Coord, toAnchor: Coord) {
  const dx = toAnchor.x - fromAnchor.x;
  const dy = toAnchor.y - fromAnchor.y;
  const newPositions = [];
  for (const pos of positions) {
    newPositions.push(new RoomPosition(pos.x + dx, pos.y + dy, pos.roomName));
  }
  return newPositions;
}

/**
 * The room planner handles structure placement within a room automatically or (in manual or semiautomatic mode) with
 * manual guidance from room planner flags.
 */
@profile
export class RoomPlanner {
  colony: Colony; // The colony this is for
  memory: RoomPlannerMemory;
  map: StructureMap; // Flattened {structureType: RoomPositions[]} for final structure placements
  placements: {
    // Used for generating the plan
    hatchery: RoomPosition | undefined;
    commandCenter: RoomPosition | undefined;
    bunker: RoomPosition | undefined;
  };
  plan: RoomPlan; // Contains maps, positions, and rotations of each hivecluster component
  barrierPlanner: BarrierPlanner;
  roadPlanner: RoadPlanner;

  static settings = {
    recheckAfter: 50,
    siteCheckFrequency: onPublicServer() ? 50 : 20, // how often to recheck for structures; multiplied by RCL
    linkCheckFrequency: 100,
    maxSitesPerColony: onPublicServer() ? 10 : 25,
    maxDismantleCount: 5,
  };

  constructor(colony: Colony) {
    this.colony = colony;
    this.memory = Mem.wrap(this.colony.memory, "roomPlanner", getDefaultRoomPlannerMemory);
    this.barrierPlanner = new BarrierPlanner(this);
    this.roadPlanner = new RoadPlanner(this);
    this.refresh();
  }

  refresh(): void {
    this.memory = Mem.wrap(this.colony.memory, "roomPlanner", getDefaultRoomPlannerMemory);
    this.placements = {
      hatchery: undefined,
      commandCenter: undefined,
      bunker: undefined,
    };
    this.plan = {};
    this.map = {};
    this.barrierPlanner.refresh();
    this.roadPlanner.refresh();
    if (this.active && Game.time % 25 == 0) {
      log.alert(
        `RoomPlanner for ${getRoomPrint(this.colony.room)} is still active! Close to save CPU.`,
      );
    }
  }

  get active(): boolean {
    return this.memory.active;
  }

  set active(active: boolean) {
    this.memory.active = active;
    if (active) {
      this.reactivate();
    }
  }

  /**
   * Recall or reconstruct the appropriate map from memory
   */
  private recallMap(level = this.colony.controller.level): void {
    if (this.memory.bunkerData && this.memory.bunkerData.anchor) {
      this.map = this.getStructureMapForBunkerAt(this.memory.bunkerData.anchor, level);
    } else if (this.memory.mapsByLevel) {
      this.map = mapValues(this.memory.mapsByLevel[level] ?? {}, (posArr) =>
        (posArr || []).map((protoPos) => derefRoomPosition(protoPos)),
      );
    }
  }

  /**
   * Return a list of room positions for planned structure locations at RCL8 (or undefined if plan isn't made yet)
   */
  plannedStructurePositions(structureType: StructureConstant): RoomPosition[] | undefined {
    if (this.map[structureType]) {
      return this.map[structureType];
    }
    if (this.memory.bunkerData && this.memory.bunkerData.anchor) {
      return this.getBunkerStructurePlacement(structureType, this.memory.bunkerData.anchor);
    }
    const roomMap = this.memory.mapsByLevel ? this.memory.mapsByLevel[8] : undefined;
    if (roomMap && roomMap[structureType]) {
      return (roomMap[structureType] || []).map((protoPos) => derefRoomPosition(protoPos));
    }
  }

  /**
   * Return the planned location of the storage structure
   */
  get storagePos(): RoomPosition | undefined {
    if (this.placements.commandCenter) {
      return this.placements.commandCenter;
    }
    const positions = this.plannedStructurePositions(STRUCTURE_STORAGE);
    if (positions) {
      return positions[0];
    }
  }

  /**
   * Return the planned location of the spawning structure
   */
  get hatcheryPos(): RoomPosition | undefined {
    if (this.placements.hatchery) {
      return this.placements.hatchery;
    }
    const positions = this.plannedStructurePositions(STRUCTURE_SPAWN);
    if (positions) {
      return positions[0];
    }
  }

  get bunkerPos(): RoomPosition | undefined {
    if (this.placements.bunker) {
      return this.placements.bunker;
    }
    if (this.memory.bunkerData && this.memory.bunkerData.anchor) {
      return new RoomPosition(
        this.memory.bunkerData.anchor.x,
        this.memory.bunkerData.anchor.y,
        this.colony.name,
      );
    }
  }

  private reactivate(): void {
    // Reinstantiate flags
    for (const protoFlag of this.memory.savedFlags) {
      const pos = derefRoomPosition(protoFlag.pos);
      const result = pos.createFlag(undefined, COLOR_WHITE, protoFlag.secondaryColor) as
        | number
        | string;
      if (typeof result == "string") {
        Memory.flags[result] = protoFlag.memory; // restore old memory
      }
    }
    this.memory.savedFlags = [];

    // Display the activation message
    const msg = [
      `Room planner activated for ${this.colony.name}. Reinstantiating flags from previous session on next tick.`,
      "Place colony components with room planner flags:",
      bullet + "Place bunker (recommended)  white/red",
      bullet + "Place hatchery:             white/green",
      bullet + "Place command center:       white/blue",
      // 'Set component rotation by writing an angle (0,90,180,270 or 0,1,2,3) to flag.memory.rotation.',
      "Finalize layout ",
    ];
    msg.forEach((command) => console.log(command));
  }

  /**
   * Run the room planner to generate a plan and map
   */
  private make(level = 8): void {
    // Reset everything
    this.plan = {};
    this.map = {};
    // Generate a plan, placing components by flags
    this.plan = this.generatePlan(level);
    // Flatten it into a map
    this.map = this.mapFromPlan(this.plan);
  }

  addComponent(
    componentName: "hatchery" | "commandCenter" | "bunker",
    pos: RoomPosition,
    _rotation = 0,
  ): void {
    this.placements[componentName] = pos;
  }

  /**
   * Switcher that takes a component name and returns a layout
   */
  private getLayout(name: string): StructureLayout | undefined {
    switch (name) {
      case "hatchery":
        return hatcheryLayout;
      case "commandCenter":
        return commandCenterLayout;
      case "bunker":
        return bunkerLayout;
    }
  }

  /**
   * Generate a plan of component placements for a given RCL
   */
  private generatePlan(level = 8): RoomPlan {
    const plan: RoomPlan = {};
    for (const name in this.placements) {
      const layout = this.getLayout(name);
      if (layout) {
        const anchor: Coord = layout.data.anchor;
        const pos = this.placements[<"hatchery" | "commandCenter" | "bunker">name];
        if (!pos) continue;
        const componentMap = this.parseLayout(layout, level);
        this.translateComponent(componentMap, anchor, pos!);
        plan[name] = {
          map: componentMap,
          pos: new RoomPosition(anchor.x, anchor.y, this.colony.name),
          rotation: 0,
        };
      }
    }
    return plan;
  }

  /**
   * Generate a map of (structure type: RoomPositions[]) for a given layout
   */
  private parseLayout(structureLayout: StructureLayout, level = 8): StructureMap {
    const map = {} as StructureMap;
    const layout = structureLayout[level];
    if (layout) {
      const buildings =
        structureLayout === bunkerLayout ? this.bunkerBuildings(level) : layout.buildings;
      for (const buildingName in buildings) {
        map[buildingName] = (buildings[buildingName].pos || []).map(
          (pos) => new RoomPosition(pos.x, pos.y, this.colony.name),
        );
      }
    }
    return map;
  }

  /**
   * Generate a flatened map from a plan
   */
  private mapFromPlan(plan: RoomPlan): StructureMap {
    const map: StructureMap = {};
    const componentMaps: StructureMap[] = Object.values(plan).map(
      (componentPlan) => componentPlan.map,
    );
    const structureNames: string[] = uniq(
      flatten(componentMaps.map((map) => Object.keys(map ?? {}))),
    );
    for (const name of structureNames) {
      map[name] = compact(flatten(componentMaps.map((map) => map[name])));
    }
    return map;
  }

  /**
   * Aligns the component position to the desired position; operations done in-place
   */
  private translateComponent(
    map: StructureMap,
    fromPos: RoomPosition | Coord,
    toPos: RoomPosition | Coord,
  ): void {
    const dx = toPos.x - fromPos.x;
    const dy = toPos.y - fromPos.y;
    for (const structureType in map) {
      for (const pos of map[structureType]) {
        pos.x += dx;
        pos.y += dy;
      }
    }
  }

  /** Apply room-specific factory placements without modifying the shared bunker layout. */
  private bunkerBuildings(level: number): BuildingPlannerOutput["buildings"] {
    const buildings = bunkerLayout[level]!.buildings;
    if (level < 7) return buildings;
    if (this.colony.name === "E38N46" && Game.shard.name === "shard3") {
      // The bunker anchor at (34,18) translates this slot to (29,22).
      return { ...buildings, [STRUCTURE_FACTORY]: { pos: [{ x: 20, y: 29 }] } };
    }
    if (!isRcl7SupportTarget(this.colony.name)) return buildings;
    // E37N46 uses the southern tower slot and moves that tower at RCL8.
    const { factory, rcl8Tower } = RCL7_SUPPORT;
    const towers = buildings[STRUCTURE_TOWER].pos.map((pos) =>
      pos.x === factory.x && pos.y === factory.y ? rcl8Tower : pos,
    );
    return {
      ...buildings,
      [STRUCTURE_TOWER]: { pos: towers },
      [STRUCTURE_FACTORY]: { pos: [factory] },
    };
  }

  getStructureMapForBunkerAt(anchor: { x: number; y: number }, level = 8): StructureMap {
    const dx = anchor.x - bunkerLayout.data.anchor.x;
    const dy = anchor.y - bunkerLayout.data.anchor.y;
    return mapValues(this.bunkerBuildings(level), (building) =>
      building.pos.map((coord) => new RoomPosition(coord.x + dx, coord.y + dy, this.colony.name)),
    );
  }

  /**
   * Get the placement for a single type of structure for bunker layout
   */
  getBunkerStructurePlacement(
    structureType: string,
    anchor: { x: number; y: number },
    level = 8,
  ): RoomPosition[] {
    const dx = anchor.x - bunkerLayout.data.anchor.x;
    const dy = anchor.y - bunkerLayout.data.anchor.y;
    return (this.bunkerBuildings(level)[structureType]?.pos ?? []).map(
      (coord) => new RoomPosition(coord.x + dx, coord.y + dy, this.colony.name),
    );
  }

  /**
   * Generates a list of impassible obstacles from this.map or from this.memory.map
   */
  getObstacles(): RoomPosition[] {
    let obstacles: RoomPosition[] = [];
    // Add sources and extractors to impassibles for tunnels
    obstacles = obstacles.concat(this.colony.sources.map((source) => source.pos));
    obstacles = obstacles.concat(this.colony.extractors.map((extr) => extr.pos));
    obstacles.push(this.colony.controller.pos);
    obstacles.push(...getPlannedMiningLinks(this.colony.name));
    const passableStructureTypes: string[] = [
      STRUCTURE_ROAD,
      STRUCTURE_CONTAINER,
      STRUCTURE_RAMPART,
    ];
    if (
      (this.active || !usesFinalRoadPlan(this.colony.name)) &&
      Object.keys(this.map ?? {}).length > 0
    ) {
      // if room planner has made the map, use that
      for (const structureType in this.map) {
        if (!passableStructureTypes.includes(structureType)) {
          obstacles = obstacles.concat(this.map[structureType]);
        }
      }
    } else {
      // else, serialize from memory
      if (this.memory.bunkerData && this.memory.bunkerData.anchor) {
        const structureMap = this.getStructureMapForBunkerAt(this.memory.bunkerData.anchor);
        for (const structureType in structureMap) {
          if (!passableStructureTypes.includes(structureType)) {
            obstacles = obstacles.concat(structureMap[structureType]);
          }
        }
      } else if (this.memory.mapsByLevel) {
        for (const structureType in this.memory.mapsByLevel[8]) {
          if (!passableStructureTypes.includes(structureType)) {
            obstacles = obstacles.concat(
              (this.memory.mapsByLevel[8][structureType] || []).map((protoPos) =>
                derefRoomPosition(protoPos),
              ),
            );
          }
        }
      }
    }
    return uniq(obstacles);
  }

  /**
   * Check to see if there are any structures that can't be built
   */
  private findCollision(ignoreRoads = false): RoomPosition | undefined {
    const terrain = Game.map.getRoomTerrain(this.colony.room.name);
    for (const structureType in this.map) {
      if (ignoreRoads && structureType == STRUCTURE_ROAD) {
        continue;
      }
      for (const pos of this.map[structureType]) {
        if (terrain.get(pos.x, pos.y) == TERRAIN_MASK_WALL) {
          return pos;
        }
      }
    }
  }

  /**
   * Write everything to memory at the end of activation. If ignoreRoads is set, it will allow collisions with
   * roads, but will continue to alert you every time it fails to build a road in the terrain pos (WIP)
   */
  finalize(ignoreRoads = false): void {
    const collision = this.findCollision(ignoreRoads);
    if (collision) {
      log.warning(`Invalid layout: collision detected at ${getRoomPositionPrint(collision)}!`);
      return;
    }
    const layoutIsValid: boolean =
      (!!this.placements.commandCenter && !!this.placements.hatchery) || !!this.placements.bunker;
    if (layoutIsValid) {
      // Write everything to memory
      // Generate maps for each rcl
      delete this.memory.bunkerData;
      delete this.memory.mapsByLevel;
      if (this.placements.bunker) {
        this.memory.bunkerData = {
          anchor: this.placements.bunker,
        };
      } else {
        this.memory.mapsByLevel = {};
        for (let rcl = 1; rcl <= 8; rcl++) {
          this.make(rcl);
          this.memory.mapsByLevel[rcl] = this.map;
        }
      }
      // Finalize the barrier planner
      this.barrierPlanner.finalize();
      // Finalize the road planner
      this.roadPlanner.finalize();
      // Save flags and remove them
      const flagsToWrite = this.colony.flags.filter((flag) => flag.color == COLOR_WHITE);
      for (const flag of flagsToWrite) {
        this.memory.savedFlags.push({
          secondaryColor: flag.secondaryColor,
          pos: flag.pos,
          memory: flag.memory,
        });
        flag.remove();
      }
      this.memory.lastGenerated = Game.time;
      console.log("Room layout and flag positions have been saved.");
      // Destroy needed buildings
      if (this.colony.level == 1) {
        // clear out room if setting in for first time
        this.demolishMisplacedStructures(true, true);
        // Demolish all barriers that aren't yours
        for (const barrier of getRoomBarriers(this.colony.room)) {
          if (barrier.structureType == STRUCTURE_WALL || !barrier.my) {
            barrier.destroy();
          }
        }
      }
      this.memory.recheckStructuresAt = Game.time + 3;
      this.active = false;
    } else {
      log.warning(
        "Not a valid room layout! Must have both hatchery and commandCenter placements " +
          "or bunker placement.",
      );
    }
  }

  /**
   * Whether a constructionSite should be placed at a position
   */
  static canBuild(structureType: BuildableStructureConstant, pos: RoomPosition): boolean {
    if (!getRoomPositionRoom(pos)) return false;
    const structure = roomPositionLookForStructure(pos, structureType);
    const constructionSite = pos.lookFor(LOOK_CONSTRUCTION_SITES)[0];
    return !structure && !constructionSite;
  }

  /**
   * Whether a structure (or constructionSite) of given type should be at location.
   */
  structureShouldBeHere(
    structureType: StructureConstant,
    pos: RoomPosition,
    level = this.colony.controller.level,
  ): boolean {
    if (structureType == STRUCTURE_ROAD) {
      return this.roadShouldBeHere(pos);
    } else if (structureType == STRUCTURE_RAMPART) {
      return this.barrierPlanner.barrierShouldBeHere(pos);
    } else if (structureType == STRUCTURE_WALL && this.barrierPlanner.wallShouldBeHere(pos)) {
      return true;
    } else if (structureType == STRUCTURE_EXTRACTOR) {
      return pos.lookFor(LOOK_MINERALS).length > 0;
    } else {
      if (isEmpty(this.map)) {
        this.recallMap(level);
      }
      const positions = this.map[structureType];
      if (positions && positions.find((p) => p.isEqualTo(pos))) {
        return true;
      }
      if (structureType == STRUCTURE_CONTAINER || structureType == STRUCTURE_LINK) {
        const sources = getRoomSources(this.colony.room);
        if (structureType == STRUCTURE_LINK) {
          const planned = getPlannedMiningLinks(pos.roomName);
          if (
            planned.length &&
            !pos.inRangeTo(this.colony.controller.pos, 3) &&
            sources.some((source) => pos.inRangeTo(source.pos, 2))
          ) {
            return planned.some((linkPos) => pos.isEqualTo(linkPos));
          }
        }
        const thingsBuildingLinksAndContainers = [
          ...sources,
          getRoomMineral(this.colony.room)!,
          this.colony.controller,
        ].map((thing) => thing.pos);
        return pos.findInRange(thingsBuildingLinksAndContainers, 4).length > 0;
      }
    }
    return false;
  }

  /**
   * Demolish all hostile structures in the room
   */
  private demolishHostileStructures(destroyStorageUnits = false) {
    for (const wall of getRoomWalls(this.colony.room)) {
      if (!this.barrierPlanner.wallShouldBeHere(wall.pos)) wall.destroy();
    }
    for (const structure of getRoomHostileStructures(this.colony.room).filter(Boolean)) {
      if (
        (structure.structureType != STRUCTURE_STORAGE &&
          structure.structureType != STRUCTURE_TERMINAL) ||
        destroyStorageUnits
      ) {
        structure.destroy();
      }
    }
  }

  /**
   * Remove all hostile constructionSites and ones which are misplaced
   */
  private removeMisplacedConstructionSites() {
    for (const site of this.colony.room.find(FIND_CONSTRUCTION_SITES)) {
      if (site.owner.username != MY_USERNAME) {
        site.remove();
      } else if (site.structureType === STRUCTURE_ROAD && usesFinalRoadPlan(site.pos.roomName)) {
        // Players can place roads outside the automatic network.
        continue;
      } else if (!this.structureShouldBeHere(site.structureType, site.pos)) {
        site.remove();
      }
    }
  }

  /**
   * Create construction sites for any buildings that need to be built
   */
  private demolishMisplacedStructures(skipRamparts = true, destroyAllStructureTypes = false): void {
    this.demolishHostileStructures();
    this.removeMisplacedConstructionSites();

    if (getAllColonies().length <= 1 && !this.colony.storage) {
      return; // Not safe to move structures until you have multiple colonies or a storage
    }

    // Create a terminal rebuilding directive if terminal needs to be relocated
    if (this.colony.terminal) {
      if (
        (this.colony.storage &&
          !this.structureShouldBeHere(STRUCTURE_STORAGE, this.colony.storage.pos)) ||
        !this.structureShouldBeHere(STRUCTURE_TERMINAL, this.colony.terminal.pos)
      ) {
        DirectiveTerminalRebuildState.createIfNotPresent(this.colony.terminal.pos, "pos");
      }
    }

    // Recall the appropriate map
    this.recallMap();
    if (!this.map || isEmpty(this.map)) {
      // in case a map hasn't been generated yet
      log.info(
        this.colony.name + " does not have a room plan yet! Unable to demolish errant structures.",
      );
    }

    // Destroy extractor if needed
    const extractor = getRoomExtractor(this.colony.room);
    if (extractor && !extractor.my) {
      extractor.destroy();
    }

    // Demolish any structures that are misplaced
    this.memory.relocating = false;
    this.memory.misplacedStructures = false;
    for (const priority of DemolishStructurePriorities) {
      const structureType = priority.structureType;

      // // don't demolish bunker baby ramparts until the new ones are sufficiently big
      // if (structureType == STRUCTURE_RAMPART && this.colony.layout == 'bunker') {
      // 	let bunkerBarriers = _.filter(this.colony.room.barriers, b => insideBunkerBounds(b.pos, this.colony));
      // 	let avgBarrierHits = (_.sum(bunkerBarriers, barrier => barrier.hits) / bunkerBarriers.length) || 0;
      // 	if (avgBarrierHits < 1e+6) continue;
      // }

      const maxRemoved = priority.maxRemoved || Infinity;
      let removeCount = 0;
      let structures: Structure[] = this.colony.room
        .find(FIND_STRUCTURES)
        .filter((s) => s.structureType == structureType);
      if (structureType == STRUCTURE_WALL) {
        // Novice zone walls have hits undefined, so filter them out
        structures = structures.filter((wall) => wall.hits != undefined);
      }

      // Loop through all structures and conditionally remove ones which are misplaced
      for (const structure of structures) {
        if (
          !this.structureShouldBeHere(structureType, structure.pos) ||
          (isOwnedStructure(structure) && !structure.my)
        ) {
          // Don't demolish your own ramparts, just let them decay
          if (skipRamparts && !destroyAllStructureTypes && isRampart(structure) && structure.my) {
            continue;
          }

          // remove misplaced structures or hostile owned structures, with exceptions below
          this.memory.misplacedStructures = true;

          if (this.colony.level < 4 && (isStorage(structure) || isTerminal(structure))) {
            break; // don't destroy terminal or storage when under RCL4 - can use energy inside
          }
          if (this.colony.level < 6 && isTerminal(structure) && hasMinerals(structure.store)) {
            break; // don't destroy terminal when under RCL6 if there are resources available.
          }
          if (!isWall(structure) && !isRampart(structure)) {
            this.memory.relocating = true;
          }

          // Don't remove the terminal until you have rebuilt storage
          if (this.colony.level >= 6 && isTerminal(structure)) {
            if (!this.colony.storage) {
              log.info(`${this.colony.name}: waiting until storage is built to remove terminal`);
              return;
            } else if (
              this.colony.terminal &&
              sum(Object.values(this.colony.terminal.store)) -
                getStoredEnergy(this.colony.terminal) >
                1000
            ) {
              log.info(
                `${this.colony.name}: waiting on resources to evacuate before removing terminal`,
              );
              return;
            } else if (
              this.colony.storage &&
              this.structureShouldBeHere(STRUCTURE_STORAGE, this.colony.storage.pos) &&
              getStoredEnergy(this.colony.storage) <
                Energetics.settings.storage.energy.destroyTerminalThreshold
            ) {
              log.info(
                `${this.colony.name}: waiting to move energy to storage before removing terminal`,
              );
              return;
            }
          }

          // Only remove a maximum number of structures at a time
          const amountMissing =
            CONTROLLER_STRUCTURES[structureType][this.colony.level] -
            structures.length +
            removeCount;
          if (amountMissing < maxRemoved) {
            if (isSpawn(structure) && this.colony.spawns.length == 1) {
              const spawnCost = 15000;
              if (this.colony.assets[RESOURCE_ENERGY] < spawnCost) {
                log.warning(
                  `${this.colony.print}: Unsafe to destroy misplaced spawn: ${this.colony.assets[RESOURCE_ENERGY]}/${spawnCost} energy available`,
                );
                if (!destroyAllStructureTypes) {
                  return;
                }
              }
              const workTicksNeeded = 15000 / BUILD_POWER;
              const workTicksAvailable = sumBy(
                this.colony.overlords.work.workers,
                (worker) => worker.getActiveBodyparts(WORK) * (worker.ticksToLive || 0),
              );
              if (workTicksAvailable < workTicksNeeded) {
                log.warning(
                  `${this.colony.print}: Unsafe to destroy misplaced spawn: ` +
                    `${workTicksAvailable}/${workTicksNeeded} [WORK * ticks] available`,
                );
                if (!destroyAllStructureTypes) {
                  return;
                }
              }
            }
            // TODO: adding this for safety for now; remove later
            const result: any = "destroy() disabled"; // structure.destroy();
            if (result != OK) {
              log.warning(
                `${this.colony.name}: couldn't destroy structure of type ` +
                  `"${structureType}" at ${getRoomPositionPrint(structure.pos)}. Result: ${result}`,
              );
            } else {
              log.info(
                `${this.colony.name}: destroyed ${structureType} at ${getRoomPositionPrint(structure.pos)}`,
              );
            }
            removeCount++;
            this.memory.recheckStructuresAt = Game.time + RoomPlanner.settings.recheckAfter;
          }
        }
      }

      if (this.memory.relocating && !destroyAllStructureTypes) {
        return;
      }
    }
  }

  /**
   * Create construction sites for any buildings that need to be built
   */
  private buildMissingStructures(): void {
    // A backlog of outpost roads must not block the second spawn at level seven.
    const occupied = this.colony.overlords.rcl7Support?.building
      ? this.colony.room.find(FIND_MY_CONSTRUCTION_SITES).length
      : this.colony.constructionSites.length;
    let remainingSites = RoomPlanner.settings.maxSitesPerColony - occupied;
    // Recall the appropriate map
    this.recallMap();
    if (!this.map || isEmpty(this.map)) {
      // in case a map hasn't been generated yet
      log.info(
        this.colony.name + " does not have a room plan yet! Unable to build missing structures.",
      );
    }
    // Build missing structures from room plan
    for (const structureType of BuildPriorities) {
      if (!this.map[structureType]) continue;
      if (structureType === STRUCTURE_ROAD && usesFinalRoadPlan(this.colony.name)) continue;
      for (const pos of this.map[structureType]) {
        if (structureType === STRUCTURE_ROAD && this.roadPlanner.isRoadPlacementExcluded(pos))
          continue;
        if (structureType == STRUCTURE_RAMPART && isBarrierDeferred(this.colony, pos)) continue;
        if (RoomPlanner.canBuild(structureType, pos) && remainingSites > 0) {
          // Don't build defensive structures while the room is in safe mode if you are at low RCL
          if (
            structureType == STRUCTURE_TOWER ||
            structureType == STRUCTURE_RAMPART ||
            structureType == STRUCTURE_WALL
          ) {
            if (
              this.colony.stage == ColonyStage.Larva &&
              !isColonyDefenseActive(this.colony) &&
              (this.colony.controller.safeMode || 0) > 2500
            ) {
              continue;
            }
          }

          // Otherwise create the construction site
          const result = pos.createConstructionSite(structureType);
          if (result == OK) {
            remainingSites--;
            this.memory.recheckStructuresAt = Game.time + RoomPlanner.settings.recheckAfter;
          }

          // If we've run into a problem then we might need to remove something
          else {
            log.warning(
              `${this.colony.print}: couldn't create site of type "${structureType}" at ${getRoomPositionPrint(pos)}. Result: ${result}`,
            );
            const destroyResult = this.destroyStructurePreventingBuildingAtPos(pos);
            if (destroyResult == OK) {
              log.info(
                `${this.colony.print}: destroyed ${structureType} at ${getRoomPositionPrint(pos)}`,
              );
              this.memory.recheckStructuresAt = Game.time + RoomPlanner.settings.recheckAfter;
            } else {
              log.warning(
                `${this.colony.print}: couldn't destroy ${structureType} at ${getRoomPositionPrint(pos)}! Result: ${destroyResult}`,
              );
            }
          }
        }
      }
    }

    // Build extractor on mineral deposit if not already present
    const mineral = this.colony.room.find(FIND_MINERALS)[0];
    if (mineral) {
      const extractor = roomPositionLookForStructure(mineral.pos, STRUCTURE_EXTRACTOR);
      if (!extractor) {
        mineral.pos.createConstructionSite(STRUCTURE_EXTRACTOR);
      }
    }
  }

  private destroyStructurePreventingBuildingAtPos(pos: RoomPosition): number | string {
    const structures = pos.lookFor(LOOK_STRUCTURES);
    for (const structure of structures) {
      const safeTypes: string[] = [STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_SPAWN];
      // Destroy the structure if it is less important and not protected
      if (!this.structureShouldBeHere(structure.structureType, pos)) {
        if (safeTypes.includes(structure.structureType)) {
          // TODO
          return `${structure.structureType} is safe type!`;
        } else {
          return "destroy() disabled"; // structure.destroy();
        }
      }
    }
    log.error(`destroyStructurePreventingBuildingAtPos shouldn't be called here`);
    return `destroyStructurePreventingBuildingAtPos shouldn't be called here`;
  }

  /**
   * Calculate where the link will be built
   */
  private calculateLinkPos(anchor: RoomPosition): RoomPosition | undefined {
    if (anchor.isEqualTo(this.colony.controller.pos)) {
      return this.calculateUpgradeSiteLinkPos();
    }
    let originPos: RoomPosition | undefined;
    if (this.colony.storage) {
      originPos = this.colony.storage.pos;
    } else if (this.storagePos) {
      originPos = this.storagePos;
    }
    if (originPos) {
      const path = Pathing.findShortestPath(anchor, originPos).path;
      return path.find((pos) => anchor.getRangeTo(pos) == 2);
    }
  }

  /**
   * Calculate where the link will be built for this site
   */
  private calculateUpgradeSiteLinkPos(): RoomPosition | undefined {
    let originPos: RoomPosition | undefined;
    if (this.colony.storage) {
      originPos = this.colony.storage.pos;
    } else if (this.storagePos) {
      originPos = this.storagePos;
    }
    if (originPos && this.colony.upgradeSite.batteryPos) {
      // Build link at last location on path from origin to battery
      const path = Pathing.findShortestPath(this.colony.upgradeSite.batteryPos, originPos).path;
      return path[0];
    }
  }

  private nextNeededLinkPos(): RoomPosition | undefined {
    const linksEtAl = (<(StructureLink | ConstructionSite)[]>[])
      .concat(
        this.colony.links,
        this.colony.constructionSites.filter((site) => site.structureType == STRUCTURE_LINK),
      )
      .map((s) => s.pos);
    // UpgradeSite goes first
    const upgradeLink = roomPositionFindClosestByLimitedRange(
      this.colony.controller.pos,
      linksEtAl,
      3,
    );
    let anchor = this.colony.controller.pos;
    if (upgradeLink) {
      const planned = getPlannedMiningLinks(this.colony.name);
      if (planned.length) {
        return planned.find((linkPos) => !linksEtAl.some((pos) => pos.isEqualTo(linkPos)));
      }

      // MiningSites by decreasing distance
      const origin = (
        this.colony.storage ||
        this.colony.terminal ||
        this.colony.spawns[0] ||
        this.colony
      ).pos;
      const source = sortBy(
        getRoomSources(this.colony.room),
        (source) => -1 * (Pathing.distance(origin, source.pos) || Infinity),
      ).find((source) => !roomPositionFindClosestByLimitedRange(source.pos, linksEtAl, 2));
      if (!source) return;
      anchor = source.pos;
    }
    const pos = this.calculateLinkPos(anchor);
    if (!pos) {
      log.warning(
        `Could not calculate link position for anchor at ${getRoomPositionPrint(anchor)}!`,
      );
    }
    return pos;
  }

  /**
   * Builds links as they become available. UpgradeSite gets link first, then miningSites by distance.
   */
  private buildNeededLinks() {
    const numLinks =
      this.colony.links.length +
      this.colony.constructionSites.filter((site) => site.structureType == STRUCTURE_LINK).length;
    const numLinksAllowed = CONTROLLER_STRUCTURES.link[this.colony.level];
    if (
      numLinksAllowed > numLinks &&
      (this.colony.bunker || (this.colony.hatchery && this.colony.hatchery.link)) &&
      this.colony.commandCenter &&
      this.colony.commandCenter.link
    ) {
      this.nextNeededLinkPos()?.createConstructionSite(STRUCTURE_LINK);
    }
  }

  /**
   * Quick lookup for if a road should be in this position. Roads returning false won't be maintained.
   */
  roadShouldBeHere(pos: RoomPosition): boolean {
    return this.roadPlanner.roadShouldBeHere(pos);
  }

  init(): void {
    if (this.active) {
      Overmind.overseer.notifier.alert(`Room planner active!`, this.colony.room.name);
    }
    if (this.memory.misplacedStructures) {
      Overmind.overseer.notifier.alert(`Misplaced structures!`, this.colony.room.name);
    }
    if (this.active && getAutonomyLevel() == Autonomy.Automatic && !this.memory.bunkerData) {
      let bunkerAnchor: RoomPosition;
      if (this.colony.spawns.length > 0) {
        // in case of very first spawn
        const lowerRightSpawn = maxBy(this.colony.spawns, (s) => 50 * s.pos.y + s.pos.x)!;
        const spawnPos = lowerRightSpawn.pos;
        bunkerAnchor = new RoomPosition(spawnPos.x - 4, spawnPos.y, spawnPos.roomName);
      } else {
        const expansionData = RoomIntel.getExpansionData(this.colony.room.name);
        if (expansionData) {
          bunkerAnchor = expansionData.bunkerAnchor;
        } else {
          log.error(
            `Cannot determine anchor! No spawns or expansionData.bunkerAnchor for ` +
              `${this.colony.print}!`,
          );
          return;
        }
      }
      this.addComponent("bunker", bunkerAnchor);
    }
    this.barrierPlanner.init();
    this.roadPlanner.init();
  }

  requestRecheck(ticksFromNow = 1): void {
    this.memory.recheckStructuresAt = Game.time + ticksFromNow;
  }

  shouldRecheck(offset = 0): boolean {
    if (Game.time == (this.memory.recheckStructuresAt || Infinity) + offset) {
      return true;
    } else {
      const checkFreq = RoomPlanner.settings.siteCheckFrequency * this.colony.level;
      return Game.time % checkFreq == (2 * this.colony.id + offset) % checkFreq;
    }
  }

  run(): void {
    if (this.active) {
      this.make();
    } else {
      // Build missing structures from the layout
      if (this.shouldRecheck()) {
        this.demolishMisplacedStructures();
      } else if (
        this.shouldRecheck(1) ||
        (this.colony.overlords.rcl7Support?.needsSites && Game.time % 5 === 0)
      ) {
        // A full batch can outlast its scheduled recheck. Refill without running demolition.
        this.buildMissingStructures();
      }
      // Build missing links as needed
      if (Game.time % RoomPlanner.settings.linkCheckFrequency == 3) {
        this.buildNeededLinks();
      }
    }
    // Run the barrier planner
    this.barrierPlanner.run();
    // Run the road planner
    this.roadPlanner.run();
    if (this.active && getAutonomyLevel() == Autonomy.Automatic) {
      if (this.placements.bunker) {
        this.finalize();
      } else {
        log.warning(`No bunker placement!`);
      }
    }
  }
}
