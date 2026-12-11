import { MEM } from "./memory/MemoryKeys";
import type { ColonyDefenseSettings } from "./strategy/colonyDefense";
import { getStoredEnergy } from "./game/Structures";
import { orderOutposts } from "./utilities/outpostDevelopment";
import { roomPositionGetMultiRoomRangeTo, roomPositionLookForStructure } from "./game/RoomPosition";
import { getRoomObjectRef } from "./game/RoomObject";
import {
  getRoomBarriers,
  getRoomExtensions,
  getRoomExtractor,
  getRoomFactory,
  getRoomLabs,
  getRoomLinks,
  getRoomNuker,
  getRoomObserver,
  getRoomPowerSpawn,
  getRoomRechargeables,
  getRoomRepairables,
  getRoomSources,
  getRoomSpawns,
  getRoomTowers,
} from "./game/RoomStructures";
import {
  getRoomConstructionSites,
  getRoomDangerousHostiles,
  getRoomDrops,
  getRoomPrint,
  getRoomStructures,
  getRoomTombstones,
  isRoomMine,
} from "./game/Room";
import { assimilationLocked } from "./assimilation/decorator";
import { $ } from "./caching/GlobalCache";
import { log } from "./console/log";
import { Roles } from "./creepSetups/setups";
// import {DirectivePraise} from './directives/colony/praise';
import { DirectiveExtract } from "./directives/resource/extract";
import { DirectiveHarvest, HARVEST_MEM } from "./directives/resource/harvest";
import { HiveCluster } from "./hiveClusters/_HiveCluster";
import { CommandCenter } from "./hiveClusters/commandCenter";
import { EvolutionChamber } from "./hiveClusters/evolutionChamber";
import { Hatchery } from "./hiveClusters/hatchery";
import { SporeCrawler } from "./hiveClusters/sporeCrawler";
import { UpgradeSite } from "./hiveClusters/upgradeSite";
import { CONTROLLER_FOCUS_ROOMS } from "./~settings";
import { CombatIntel } from "./intel/CombatIntel";
import { Energetics } from "./logistics/Energetics";
import { LinkNetwork } from "./logistics/LinkNetwork";
import { LogisticsNetwork } from "./logistics/LogisticsNetwork";
import { RoadLogistics } from "./logistics/RoadLogistics";
import { SpawnGroup } from "./logistics/SpawnGroup";
import { TransportRequestGroup } from "./logistics/TransportRequestGroup";
import { DefaultOverlord } from "./overlords/core/default";
import { TransportOverlord } from "./overlords/core/transporter";
import { WorkerOverlord } from "./overlords/core/worker";
import { RandomWalkerScoutOverlord } from "./overlords/scouting/randomWalker";
import { profile } from "./profiler/decorator";
import { ALL_ZERO_ASSETS } from "./resources/map_resources";
import { bunkerLayout, getPosFromBunkerCoord } from "./roomPlanner/layouts/bunker";
import { RoomPlanner } from "./roomPlanner/RoomPlanner";
import { LOG_STATS_INTERVAL, Stats } from "./stats/stats";
import {
  ColonyExpansionData,
  EXPANSION_EVALUATION_FREQ,
  ExpansionEvaluator,
} from "./strategy/ExpansionEvaluator";
import { Cartographer, ROOMTYPE_CONTROLLER } from "./utilities/Cartographer";
import { packCoord, unpackCoordListAsPosList } from "./utilities/packrat";
import { mergeSum } from "./utilities/utils";
import { Zerg } from "./zerg/Zerg";
import { clone, compact, flatten, sumBy } from "es-toolkit";
import { defaultsDeep, maxBy, minBy, sortBy } from "es-toolkit/compat";

export enum ColonyStage {
  Larva = 0, // No storage and no incubator
  Pupa = 1, // Has storage but RCL < 8
  Adult = 2, // RCL 8 room
}

export enum DEFCON {
  safe = 0,
  invasionNPC = 1,
  boostedInvasionNPC = 2,
  playerInvasion = boostedInvasionNPC,
  bigPlayerInvasion = 3,
}

export function getAllColonies(): Colony[] {
  return Object.values(Overmind.colonies ?? {});
}

export interface BunkerData {
  anchor: RoomPosition;
  topSpawn: StructureSpawn | undefined;
  coreSpawn: StructureSpawn | undefined;
  rightSpawn: StructureSpawn | undefined;
}

export interface ColonyMemory {
  colonyDefense?: ColonyDefenseSettings;
  defcon: {
    level: number;
    tick: number;
  };
  expansionData: ColonyExpansionData;
  maxLevel: number;
  outposts: { [roomName: string]: OutpostData };
  outpostOrder?: string[];
  priorityRoads?: ProtoPos[];
  /** Packed home-room coordinates that must have finished roads before storage construction resumes. */
  roadsBeforeStorage?: string;
  /** One-time order to finish storage before placing or building roads. */
  storageBeforeRoads?: boolean;
  pausedRoadRooms?: string[];
  suspend?: boolean;
  debug?: boolean;
}

// Outpost that is currently not being maintained
export interface OutpostData {
  active: boolean;
  suspendReason?: OutpostDisableReason;
  [MEM.EXPIRATION]?: number; // Tick to recalculate
}

export enum OutpostDisableReason {
  active = "active",
  inactiveCPU = "i_cpu", // CPU limitations
  inactiveUpkeep = "i_upkeep", // room can't sustain this remote because rebooting, spawn pressure, etc
  inactiveHarassment = "i_harassment",
  inactiveStronghold = "i_stronghold",
}

const getDefaultColonyMemory: () => ColonyMemory = () => ({
  defcon: {
    level: DEFCON.safe,
    tick: -Infinity,
  },
  expansionData: {
    possibleExpansions: {},
    expiration: 0,
  },
  maxLevel: 0,
  outposts: {},
});

export interface Assets {
  energy: number;
  power: number;
  ops: number;

  [resourceType: string]: number;
}

/**
 * Colonies are the highest-level object other than the global Overmind. A colony groups together all rooms, structures,
 * creeps, utilities, etc. which are run from a single owned room.
 */
@profile
@assimilationLocked
export class Colony {
  // Colony memory
  memory: ColonyMemory; // Memory.colonies[name]
  // Room associations
  name: string; // Name of the primary colony room
  room: Room; // Primary (owned) room of the colony
  ref: string;
  id: number; // Order in which colony is instantiated from Overmind
  roomNames: string[]; // The names of all rooms including the primary room
  outposts: Room[]; // Rooms for remote resource collection
  // abandonedOutposts: AbandonedOutpost[];				// Outposts that are not currently maintained, not used for now
  rooms: Room[]; // All rooms including the primary room
  pos: RoomPosition;
  assets: Assets;
  // Physical colony structures and roomObjects
  controller: StructureController; // These are all duplicated from room properties
  spawns: StructureSpawn[]; // |
  extensions: StructureExtension[]; // |
  storage: StructureStorage | undefined; // |
  links: StructureLink[]; // |
  availableLinks: StructureLink[]; // | links available to claim
  terminal: StructureTerminal | undefined; // |
  factory: StructureFactory | undefined; // |
  towers: StructureTower[]; // |
  labs: StructureLab[]; // |
  powerSpawn: StructurePowerSpawn | undefined; // |
  nuker: StructureNuker | undefined; // |
  observer: StructureObserver | undefined; // |
  drops: { [resourceType: string]: Resource[] }; // | Dropped resources in all colony rooms
  sources: Source[]; // | Sources in all colony rooms
  extractors: StructureExtractor[]; // | All extractors in owned and remote rooms
  flags: Flag[]; // | Flags assigned to the colony
  constructionSites: ConstructionSite[]; // | Construction sites in all colony rooms
  repairables: Structure[]; // | Repairable structures, discounting barriers and roads
  rechargeables: rechargeObjectType[]; // | Things that can be recharged from
  // obstacles: RoomPosition[]; 							// | List of other obstacles, e.g. immobile creeps
  destinations: { pos: RoomPosition; order: number }[];
  // Hive clusters
  hiveClusters: HiveCluster[]; // List of all hive clusters
  commandCenter: CommandCenter | undefined; // Component with logic for non-spawning structures
  hatchery: Hatchery | undefined; // Component to encapsulate spawner logic
  spawnGroup: SpawnGroup | undefined;
  evolutionChamber: EvolutionChamber | undefined; // Component for mineral processing
  upgradeSite: UpgradeSite; // Component to provide upgraders with uninterrupted energy
  sporeCrawler: SporeCrawler;
  // miningSites: { [sourceID: string]: MiningSite };	// Component with logic for mining and hauling
  // extractionSites: { [extractorID: string]: ExtractionSite };
  miningSites: { [flagName: string]: DirectiveHarvest }; // Component with logic for mining and hauling
  extractionSites: { [flagName: string]: DirectiveExtract };
  // praiseSite: PraiseSite | undefined;
  // Operational state
  level: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8; // Level of the colony's main room
  stage: number; // The stage of the colony "lifecycle"
  defcon: number; //
  state: {
    bootstrapping?: boolean; // Whether colony is bootstrapping or recovering from crash
    isIncubating?: boolean; // If the colony is incubating
    lowPowerMode?: boolean; // Activate if RCL8 and full energy
    isRebuilding?: boolean; // If colony is doing major reconstruction (e.g. moving in room)
    isEvacuating?: boolean; // If we're clearing the terminal if colony is about to fail
    isBeingNuked?: boolean;
  };
  // terminalState: TerminalState | undefined;
  layout: "twoPart" | "bunker"; // Which room design colony uses
  bunker: BunkerData | undefined; // The center tile of the bunker, else undefined
  // Creeps and subsets
  creeps: Creep[]; // Creeps bound to the colony
  creepsByRole: { [roleName: string]: Creep[] | undefined }; // Creeps hashed by their role name
  // Resource requests
  linkNetwork: LinkNetwork;
  logisticsNetwork: LogisticsNetwork;
  transportRequests: TransportRequestGroup;
  // Overlords
  overlords: {
    default: DefaultOverlord;
    work: WorkerOverlord;
    logistics: TransportOverlord;
    scout?: RandomWalkerScoutOverlord;
  };
  // Road network
  roadLogistics: RoadLogistics;
  // Room planner
  roomPlanner: RoomPlanner;
  // abathur: Abathur;

  static settings = {
    remoteSourcesByLevel: {
      1: 1,
      2: 2,
      3: 3,
      4: 4,
      5: 5,
      6: 6,
      7: 7,
      8: 9,
    },
    maxSourceDistance: 100,
  };

  constructor(id: number, roomName: string, outposts: string[]) {
    // Primitive colony setup
    this.id = id;
    this.name = roomName;
    this.ref = roomName;
    // A reclaimed room can retain defense settings without the rest of its colony memory.
    this.memory = defaultsDeep((Memory.colonies[roomName] ??= {}), getDefaultColonyMemory());
    // Format outpost state memory
    outposts.forEach((outpost) => {
      if (!this.memory.outposts[outpost]) {
        this.memory.outposts[outpost] = { active: true };
      }
    });
    Object.keys(this.memory.outposts).forEach((roomName) => {
      if (!outposts.includes(roomName)) {
        delete this.memory.outposts[roomName];
      }
    });
    // Register colony globally to allow 'W1N1' and 'w1n1' to refer to Overmind.colonies.W1N1
    global[this.name] = this;
    global[this.name.toLowerCase()] = this;
    // Build the colony
    this.build(roomName, outposts);
  }

  get prioritizesController(): boolean {
    return CONTROLLER_FOCUS_ROOMS[Game.shard.name]?.includes(this.name) ?? false;
  }

  get prioritizesEnergyIncome(): boolean {
    return (
      this.name === "E37N46" &&
      Game.shard.name === "shard3" &&
      !!this.storage &&
      this.storage.store.energy < this.upgradeSite.operatingReserve
    );
  }

  get priorityRoads(): ProtoPos[] {
    const permanent = this.memory.priorityRoads ?? [];
    const required = this.memory.roadsBeforeStorage;
    if (!required) return permanent;
    const additional = new Set(required);
    for (const pos of permanent) {
      if (pos.roomName === this.name) additional.delete(packCoord(pos));
    }
    return permanent.concat(unpackCoordListAsPosList([...additional].join(""), this.name));
  }

  get defersStorageForRoads(): boolean {
    if (this.defersRoadsForStorage) return false;
    const required = this.memory.roadsBeforeStorage;
    if (!required) return false;
    const built = new Set(
      getRoomStructures(this.room)
        .filter((s) => s.structureType === STRUCTURE_ROAD)
        .map((s) => packCoord(s.pos)),
    );
    for (const coord of required) {
      if (!built.has(coord)) return true;
    }
    delete this.memory.roadsBeforeStorage;
    return false;
  }

  get defersRoadsForStorage(): boolean {
    if (!this.memory.storageBeforeRoads) return false;
    delete this.memory.roadsBeforeStorage;
    if (!this.room.storage?.my) return true;
    delete this.memory.storageBeforeRoads;
    return false;
  }

  get tombstones(): Tombstone[] {
    return this.rooms.flatMap(getRoomTombstones);
  }

  /**
   * Pretty-print the colony name in the console
   */
  get print(): string {
    return (
      '<a href="#!/room/' + Game.shard.name + "/" + this.room.name + '">[' + this.name + "]</a>"
    );
  }

  /**
   * Pretty-print the colony name right-padded with spaces to fit E**S** in the console
   */
  get printAligned(): string {
    const msg =
      '<a href="#!/room/' + Game.shard.name + "/" + this.room.name + '">[' + this.name + "]</a>";
    const extraSpaces = "E12S34".length - this.room.name.length;
    return msg + " ".repeat(extraSpaces);
  }

  toString(): string {
    return this.print;
  }

  protected debug(...args: any[]) {
    if (this.memory.debug) {
      log.alert(this.print, args);
    }
  }

  /**
   * Builds the colony object
   */
  build(roomName: string, outposts: string[]): void {
    outposts = orderOutposts(outposts, this.memory.outpostOrder);
    // Register rooms
    this.room = Game.rooms[roomName];
    this.roomNames = [roomName].concat(outposts);
    // Register outposts
    this.outposts = compact(outposts.map((outpost) => Game.rooms[outpost]));
    this.rooms = [this.room].concat(this.outposts);
    this.miningSites = {}; // filled in by harvest directives
    this.extractionSites = {}; // filled in by extract directives
    // this.praiseSite = undefined;
    // Register creeps
    this.creeps = Overmind.cache.creepsByColony[this.name] || [];
    this.creepsByRole = Object.groupBy(this.creeps, (creep) => creep.memory.role);
    // Register the rest of the colony components; the order in which these are called is important!
    this.registerRoomObjects_cached(); // Register real colony components
    this.registerOperationalState(); // Set the colony operational state
    this.registerUtilities(); // Register logistics utilities, room planners, and layout info
    this.registerHiveClusters(); // Build the hive clusters
    /* Colony.spawnMoarOverlords() gets called from Overmind.ts, along with Directive.spawnMoarOverlords() */
  }

  /**
   * Refreshes the state of the colony object
   */
  refresh(): void {
    this.memory = Memory.colonies[this.room.name];
    // Refresh rooms
    this.room = Game.rooms[this.room.name];
    const outpostRoomNames = this.roomNames.filter((roomName) => this.room.name != roomName);
    this.outposts = compact(outpostRoomNames.map((outpost) => Game.rooms[outpost]));
    this.rooms = [this.room].concat(this.outposts);
    // refresh creeps
    this.creeps = Overmind.cache.creepsByColony[this.name] || [];
    this.creepsByRole = Object.groupBy(this.creeps, (creep) => creep.memory.role);
    // Register the rest of the colony components; the order in which these are called is important!
    this.refreshRoomObjects();
    this.registerOperationalState();
    this.refreshUtilities();
    this.refreshHiveClusters();
  }

  // /**
  //  * This is used at low levels to request for resources to be dropped in a common pile before containers
  //  * and storage are built
  //  */
  // private registerEnergyReqeusts(): void {
  // 	if (this.stage == ColonyStage.Larva) {
  // 		// If there are no containers, request to drop energy at the location that would be the storagePos
  // 		// if there are also construction sites present in the hatchery
  // 		const realStructureSites = _.filter(this.constructionSites,
  // 											c => c.structureType != STRUCTURE_CONTAINER && c.structureType != STRUCTURE_ROAD);
  // 		if (realStructureSites.length > 0) {
  // 			if (this.room.containers.length == 0 && !this.storage) {
  // 				const dropPos = this.roomPlanner.storagePos;
  // 				if (dropPos) {
  //
  // 				}
  // 			}
  // 		} else {
  // 			if (!this.upgradeSite.battery) {
  // 				const dropPos = this.upgradeSite.batteryPos;
  // 				if (dropPos) {
  //
  // 				}
  // 			}
  // 		}
  //
  // 	}
  // }

  /**
   * Merges per-room drop dictionaries into a single resourceType -> drops dictionary
   */
  private computeDrops(): { [resourceType: string]: Resource[] } {
    const drops: { [resourceType: string]: Resource[] } = {};
    for (const room of this.rooms) {
      const roomDrops = getRoomDrops(room);
      for (const resourceType of Object.keys(roomDrops)) {
        const roomDrop = roomDrops[resourceType];
        if (roomDrop && roomDrop.length > 0) {
          const existing = drops[resourceType];
          if (existing) {
            existing.push(...roomDrop);
          } else {
            drops[resourceType] = roomDrop.slice();
          }
        }
      }
    }
    return drops;
  }

  /**
   * Registers physical game objects to the colony
   */
  private registerRoomObjects(): void {
    // Create placeholder arrays for remaining properties to be filled in by the Overmind
    this.flags = []; // filled in by directives
    this.destinations = []; // filled in by various hive clusters and directives
    // Register room objects across colony rooms
    this.controller = this.room.controller!; // must be controller since colonies are based in owned rooms
    this.spawns = sortBy(
      getRoomSpawns(this.room).filter((spawn) => spawn.my && spawn.isActive()),
      (spawn) => getRoomObjectRef(spawn),
    );
    this.extensions = getRoomExtensions(this.room);
    this.storage =
      this.room.storage && this.room.storage.isActive() ? this.room.storage : undefined;
    this.links = getRoomLinks(this.room);
    this.availableLinks = clone(getRoomLinks(this.room));
    this.terminal =
      this.room.terminal && this.room.terminal.isActive() ? this.room.terminal : undefined;
    const factory = getRoomFactory(this.room);
    this.factory = factory?.isActive() ? factory : undefined;
    this.towers = getRoomTowers(this.room);
    this.labs = sortBy(
      getRoomLabs(this.room).filter((lab) => lab.my && lab.isActive()),
      (lab) => 50 * lab.pos.y + lab.pos.x,
    ); // Labs are sorted in reading order of positions
    this.powerSpawn = getRoomPowerSpawn(this.room);
    this.nuker = getRoomNuker(this.room);
    this.observer = getRoomObserver(this.room);
    this.pos = (this.storage || this.terminal || this.spawns[0] || this.controller).pos;
    // Register physical objects across all rooms in the colony
    this.sources = sortBy(flatten(this.rooms.map((room) => getRoomSources(room))), (source) =>
      roomPositionGetMultiRoomRangeTo(source.pos, this.pos),
    );
    this.extractors = sortBy(
      compact(this.rooms.map((room) => getRoomExtractor(room))).filter(
        (extractor) =>
          (extractor.my && isRoomMine(extractor.room)) ||
          Cartographer.roomType(extractor.room.name) != ROOMTYPE_CONTROLLER,
      ),
      (extractor) => roomPositionGetMultiRoomRangeTo(extractor.pos, this.pos),
    );
    this.constructionSites = flatten(this.rooms.map((room) => getRoomConstructionSites(room)));
    this.drops = this.computeDrops();
    this.repairables = flatten(this.rooms.map((room) => getRoomRepairables(room)));
    this.rechargeables = flatten(this.rooms.map((room) => getRoomRechargeables(room)));
    // Register assets
    this.assets = this.computeAssets();
  }

  /**
   * Version of Colony.registerRoomObjects with additional caching functionality
   */
  private registerRoomObjects_cached(): void {
    // Create placeholder arrays for remaining properties to be filled in by the Overmind
    this.flags = []; // filled in by directives
    this.destinations = []; // filled in by various hive clusters and directives
    // Register room objects across colony rooms
    this.controller = this.room.controller!; // must be controller since colonies are based in owned rooms
    this.extensions = getRoomExtensions(this.room);
    this.links = getRoomLinks(this.room);
    this.availableLinks = this.links.slice();
    this.towers = getRoomTowers(this.room);
    this.powerSpawn = getRoomPowerSpawn(this.room);
    this.nuker = getRoomNuker(this.room);
    this.observer = getRoomObserver(this.room);
    $.set(this, "spawns", () =>
      sortBy(
        getRoomSpawns(this.room).filter((spawn) => spawn.my && spawn.isActive()),
        (spawn) => getRoomObjectRef(spawn),
      ),
    );
    $.set(this, "storage", () =>
      this.room.storage && this.room.storage.isActive() ? this.room.storage : undefined,
    );
    $.set(this, "terminal", () =>
      this.room.terminal && this.room.terminal.isActive() ? this.room.terminal : undefined,
    );
    $.set(this, "factory", () => {
      const factory = getRoomFactory(this.room);
      return factory?.isActive() ? factory : undefined;
    });
    $.set(this, "labs", () =>
      sortBy(
        getRoomLabs(this.room).filter((lab) => lab.my && lab.isActive()),
        (lab) => 50 * lab.pos.y + lab.pos.x,
      ),
    );
    this.pos = (this.storage || this.terminal || this.spawns[0] || this.controller).pos;
    // Register physical objects across all rooms in the colony
    $.set(this, "sources", () =>
      sortBy(flatten(this.rooms.map((room) => getRoomSources(room))), (source) =>
        roomPositionGetMultiRoomRangeTo(source.pos, this.pos),
      ),
    );
    $.set(this, "extractors", () =>
      sortBy(
        compact(this.rooms.map((room) => getRoomExtractor(room))).filter(
          (e) =>
            (e.my && isRoomMine(e.room)) ||
            Cartographer.roomType(e.room.name) != ROOMTYPE_CONTROLLER,
        ),
        (e) => roomPositionGetMultiRoomRangeTo(e.pos, this.pos),
      ),
    );
    $.set(this, "repairables", () => flatten(this.rooms.map((room) => getRoomRepairables(room))));
    $.set(this, "rechargeables", () =>
      flatten(this.rooms.map((room) => getRoomRechargeables(room))),
    );
    $.set(
      this,
      "constructionSites",
      () => flatten(this.rooms.map((room) => getRoomConstructionSites(room))),
      10,
    );
    this.drops = this.computeDrops();
    // Register assets
    this.assets = this.computeAssets();
  }

  /**
   * Refresh the state of all physical game objects in the colony
   */
  private refreshRoomObjects(): void {
    $.refresh(
      this,
      "controller",
      "extensions",
      "links",
      "towers",
      "powerSpawn",
      "nuker",
      "observer",
      "spawns",
      "storage",
      "terminal",
      "factory",
      "labs",
      "sources",
      "extractors",
      "constructionSites",
      "repairables",
      "rechargeables",
    );
    $.set(
      this,
      "constructionSites",
      () => flatten(this.rooms.map((room) => getRoomConstructionSites(room))),
      10,
    );
    this.drops = this.computeDrops();
    // Re-compute assets
    this.assets = this.computeAssets();
  }

  /**
   * Registers the operational state of the colony, computing things like colony maturity, DEFCON level, etc.
   */
  private registerOperationalState(): void {
    this.level = this.controller.level as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
    // Set colony stage
    if (this.storage && this.spawns[0]) {
      // TODO: remove colony stage
      if (this.controller.level == 8) {
        this.stage = ColonyStage.Adult;
      } else {
        this.stage = ColonyStage.Pupa;
      }
    } else {
      this.stage = ColonyStage.Larva;
    }
    // Set DEFCON level TODO: finish this
    let defcon = DEFCON.safe;
    const defconDecayTime = 200;
    if (getRoomDangerousHostiles(this.room).length > 0 && !this.controller.safeMode) {
      const effectiveHostileCount = sumBy(getRoomDangerousHostiles(this.room), (hostile) =>
        CombatIntel.uniqueBoosts(hostile).length > 0 ? 2 : 1,
      );
      if (effectiveHostileCount >= 3) {
        defcon = DEFCON.boostedInvasionNPC;
      } else {
        defcon = DEFCON.invasionNPC;
      }
    }
    if (this.memory.defcon) {
      if (defcon < this.memory.defcon.level) {
        // decay defcon level over time if defcon less than memory value
        if (this.memory.defcon.tick + defconDecayTime < Game.time) {
          this.memory.defcon.level = defcon;
          this.memory.defcon.tick = Game.time;
        }
      } else if (defcon > this.memory.defcon.level) {
        // refresh defcon time if it increases by a level
        this.memory.defcon.level = defcon;
        this.memory.defcon.tick = Game.time;
      }
    } else {
      this.memory.defcon = {
        level: defcon,
        tick: Game.time,
      };
    }
    this.defcon = this.memory.defcon.level;

    // Set colony state to blank - other directives can modify this
    this.state = {};
    if (Energetics.lowPowerMode(this)) {
      this.state.lowPowerMode = true;
    }
  }

  /**
   * Registers utility classes such as logistics networks
   */
  private registerUtilities(): void {
    // Resource requests
    this.linkNetwork = new LinkNetwork(this);
    this.logisticsNetwork = new LogisticsNetwork(this);
    this.transportRequests = new TransportRequestGroup();
    // Register a room planner
    this.roomPlanner = new RoomPlanner(this);
    if (this.roomPlanner.memory.bunkerData?.anchor) {
      this.layout = "bunker";
      const anchor = derefRoomPosition(this.roomPlanner.memory.bunkerData.anchor);
      // log.debug(JSON.stringify(`anchor for ${this.name}: ${anchor}`));
      const spawnPositions = (bunkerLayout[8]!.buildings.spawn.pos || []).map((c) =>
        getPosFromBunkerCoord(c, this),
      );
      // log.debug(JSON.stringify(`spawnPositions for ${this.name}: ${spawnPositions}`));
      const rightSpawnPos = maxBy(spawnPositions, (pos) => pos.x) as RoomPosition;
      const topSpawnPos = minBy(spawnPositions, (pos) => pos.y) as RoomPosition;
      const coreSpawnPos = anchor.findClosestByRange(spawnPositions) as RoomPosition;
      // log.debug(JSON.stringify(`spawnPoses: ${rightSpawnPos}, ${topSpawnPos}, ${coreSpawnPos}`));
      this.bunker = {
        anchor: anchor,
        topSpawn: roomPositionLookForStructure(topSpawnPos, STRUCTURE_SPAWN) as
          | StructureSpawn
          | undefined,
        coreSpawn: roomPositionLookForStructure(coreSpawnPos, STRUCTURE_SPAWN) as
          | StructureSpawn
          | undefined,
        rightSpawn: roomPositionLookForStructure(rightSpawnPos, STRUCTURE_SPAWN) as
          | StructureSpawn
          | undefined,
      };
    } else {
      this.layout = "twoPart";
    }
    // Register road network
    this.roadLogistics = new RoadLogistics(this);
    // // "Organism Abathur with you."
    // this.abathur = new Abathur(this);
    // Add colony to TerminalNetwork if applicable
    if (this.terminal) {
      Overmind.terminalNetwork.addColony(this);
    }
  }

  /**
   * Calls utility.refresh() for each registered utility
   */
  private refreshUtilities(): void {
    this.linkNetwork.refresh();
    this.logisticsNetwork.refresh();
    this.transportRequests.refresh();
    this.roomPlanner.refresh();
    if (this.bunker) {
      if (this.bunker.topSpawn) {
        this.bunker.topSpawn = Game.getObjectById(this.bunker.topSpawn.id) as
          | StructureSpawn
          | undefined;
      }
      if (this.bunker.coreSpawn) {
        this.bunker.coreSpawn = Game.getObjectById(this.bunker.coreSpawn.id) as
          | StructureSpawn
          | undefined;
      }
      if (this.bunker.rightSpawn) {
        this.bunker.rightSpawn = Game.getObjectById(this.bunker.rightSpawn.id) as
          | StructureSpawn
          | undefined;
      }
    }
    this.roadLogistics.refresh();
    // this.abathur.refresh();
  }

  /**
   * Builds hive clusters for each structural group in a colony
   */
  private registerHiveClusters(): void {
    this.hiveClusters = [];
    // Instantiate the command center if there is storage in the room - this must be done first!
    if (this.storage) {
      this.commandCenter = new CommandCenter(this, this.storage);
    }
    // Instantiate the hatchery - the incubation directive assignes hatchery to incubator's hatchery if none exists
    if (this.spawns[0]) {
      this.hatchery = new Hatchery(this, this.spawns[0]);
    }
    // Instantiate evolution chamber once there are three labs all in range 2 of each other
    if (
      this.terminal &&
      this.labs.filter((lab) => this.labs.every((otherLab) => lab.pos.inRangeTo(otherLab, 2)))
        .length >= 3
    ) {
      this.evolutionChamber = new EvolutionChamber(this, this.terminal);
    }
    // Instantiate the upgradeSite
    this.upgradeSite = new UpgradeSite(this, this.controller);
    // Instantiate spore crawlers to wrap towers
    if (this.towers[0]) {
      this.sporeCrawler = new SporeCrawler(this, this.towers[0]);
    }
    // Reverse the hive clusters for correct order for init() and run()
    this.hiveClusters.reverse();
  }

  /**
   * Refreshes the state of each hive cluster
   */
  private refreshHiveClusters(): void {
    for (let i = this.hiveClusters.length - 1; i >= 0; i--) {
      this.hiveClusters[i].refresh();
    }
  }

  /**
   * Returns whether a room is part of this colony and is actively being maintained
   */
  isRoomActive(roomName: string): boolean {
    if (roomName == this.room.name) {
      return true;
    } else if (!this.roomNames.includes(roomName)) {
      return false;
    } else {
      return this.memory.outposts[roomName] && this.memory.outposts[roomName].active;
    }
  }

  /**
   * Deactivates an outpost and suspends operations in that room
   */
  suspendOutpost(roomName: string, reason: OutpostDisableReason, duration: number): void {
    this.memory.outposts[roomName] = {
      active: false,
      suspendReason: reason,
      [MEM.EXPIRATION]: Game.time + duration,
    };
  }

  private handleReactivatingOutposts(): void {
    for (const roomName in this.memory.outposts) {
      const outpostData = this.memory.outposts[roomName];
      if (!outpostData.active && Game.time >= (outpostData[MEM.EXPIRATION] || Infinity)) {
        this.memory.outposts[roomName] = { active: true };
      }
    }
  }

  /**
   * Instantiate all overlords for the colony
   */
  spawnMoarOverlords(): void {
    this.overlords = {
      default: new DefaultOverlord(this),
      work: new WorkerOverlord(this),
      logistics: new TransportOverlord(this),
    };
    if (!this.observer) {
      this.overlords.scout = new RandomWalkerScoutOverlord(this);
    }
    for (const hiveCluster of this.hiveClusters) {
      hiveCluster.spawnMoarOverlords();
    }
  }

  /**
   * Get a list of creeps in the colony which have a specified role name
   */
  getCreepsByRole(roleName: string): Creep[] {
    return this.creepsByRole[roleName] || [];
  }

  /**
   * Get a list of zerg in the colony which have a specified role name
   */
  getZergByRole(roleName: string): (Zerg | undefined)[] {
    return this.getCreepsByRole(roleName).map((creep) => Overmind.zerg[creep.name]);
  }

  /**
   * Summarizes the total of all resources in colony store structures, labs, and some creeps. Will always return
   * 0 for an asset that it has none of (not undefined)
   */
  private computeAssets(verbose = false): Assets {
    // Include storage structures, lab contents, and manager carry
    const assetStructures = compact([this.storage, this.terminal, this.factory, ...this.labs]);
    const assetCreeps = [
      ...this.getCreepsByRole(Roles.queen),
      ...this.getCreepsByRole(Roles.manager),
    ];
    const assetStores = [...assetStructures, ...assetCreeps].map((thing) => thing!.store);

    const allAssets = mergeSum([...assetStores, ALL_ZERO_ASSETS]) as Assets;

    if (verbose) log.debug(`${getRoomPrint(this.room)} assets: ` + JSON.stringify(allAssets));
    return allAssets;
  }

  /**
   * Initializes the state of the colony each tick
   */
  init(): void {
    this.hiveClusters.forEach((hiveCluster) => hiveCluster.init()); // Initialize each hive cluster
    this.roadLogistics.init(); // Initialize the road network
    this.linkNetwork.init(); // Initialize link network
    this.roomPlanner.init(); // Initialize the room planner
    if (Game.time % EXPANSION_EVALUATION_FREQ == 5 * this.id) {
      // Re-evaluate expansion data if needed
      ExpansionEvaluator.refreshExpansionData(this.memory.expansionData, this.room.name);
    }
  }

  /**
   * Runs the colony, performing state-changing actions each tick
   */
  run(): void {
    this.hiveClusters.forEach((hiveCluster) => hiveCluster.run()); // Run each hive cluster
    this.linkNetwork.run(); // Run the link network
    this.roadLogistics.run(); // Run the road network
    this.roomPlanner.run(); // Run the room planner
    this.stats(); // Log stats per tick
  }

  /**
   * Register colony-wide statistics
   */
  stats(): void {
    if (Game.time % LOG_STATS_INTERVAL == 0) {
      // Log energy and rcl
      Stats.log(
        `colonies.${this.name}.storage.energy`,
        this.storage ? getStoredEnergy(this.storage) : undefined,
      );
      Stats.log(`colonies.${this.name}.rcl.level`, this.controller.level);
      Stats.log(`colonies.${this.name}.rcl.progress`, this.controller.progress);
      Stats.log(`colonies.${this.name}.rcl.progressTotal`, this.controller.progressTotal);
      // Log average miningSite usage and uptime and estimated colony energy income
      const numSites = Object.keys(this.miningSites ?? {}).length;
      const avgDowntime =
        sumBy(Object.values(this.miningSites), (site) => site.memory[HARVEST_MEM.DOWNTIME]) /
        numSites;
      const avgUsage =
        sumBy(Object.values(this.miningSites), (site) => site.memory[HARVEST_MEM.USAGE]) / numSites;
      const energyInPerTick = sumBy(
        Object.values(this.miningSites),
        (site) => site.overlords.mine.energyPerTick * site.memory[HARVEST_MEM.USAGE],
      );
      Stats.log(`colonies.${this.name}.miningSites.avgDowntime`, avgDowntime);
      Stats.log(`colonies.${this.name}.miningSites.avgUsage`, avgUsage);
      Stats.log(`colonies.${this.name}.miningSites.energyInPerTick`, energyInPerTick);
      Stats.log(`colonies.${this.name}.assets`, this.assets);
      // Log defensive properties
      Stats.log(`colonies.${this.name}.defcon`, this.defcon);
      Stats.log(`colonies.${this.name}.threatLevel`, this.room.threatLevel);
      const avgBarrierHits =
        sumBy(getRoomBarriers(this.room), (barrier) => barrier.hits) /
        getRoomBarriers(this.room).length;
      Stats.log(`colonies.${this.name}.avgBarrierHits`, avgBarrierHits);
    }
  }
}
