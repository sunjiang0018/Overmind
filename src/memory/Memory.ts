import { isPositionVisible, roomPositionLookForStructure } from "../game/RoomPosition";
import { isRoomMine } from "../game/Room";
import { log } from "../console/log";
import { profile } from "../profiler/decorator";
import { Stats } from "../stats/stats";
import { isIVM } from "../utilities/utils";
import {
  DEFAULT_OPERATION_MODE,
  DEFAULT_OVERMIND_SIGNATURE,
  MY_USERNAME,
  PROFILER_COLONY_LIMIT,
  USE_SCREEPS_PROFILER,
  usesFinalRoadPlan,
} from "../~settings";
import { defaultsDeep, isEmpty } from "es-toolkit/compat";

export enum Autonomy {
  Manual = 0,
  SemiAutomatic = 1,
  Automatic = 2,
}

export function getAutonomyLevel(): number {
  switch (Memory.settings.operationMode) {
    case "manual":
      return Autonomy.Manual;
    case "semiautomatic":
      return Autonomy.SemiAutomatic;
    case "automatic":
      return Autonomy.Automatic;
    default:
      log.warning(
        `ERROR: ${Memory.settings.operationMode} is not a valid operation mode! ` +
          `Defaulting to ${DEFAULT_OPERATION_MODE}; use setMode() to change.`,
      );
      Memory.settings.operationMode = DEFAULT_OPERATION_MODE;
      return getAutonomyLevel();
  }
}

let lastMemory: any;
let lastTime: number = 0;

const BUCKET_RECOVERY_THRESHOLD = 100;
const HEAP_CLEAN_FREQUENCY = 200;
const QUICK_GC_HEAP_FRACTION = 0.5;
const BUCKET_CLEAR_CACHE = 7000;

/**
 * This module contains a number of low-level memory clearing and caching functions
 */
@profile
export class Mem {
  static shouldRun(): boolean {
    let shouldRun: boolean = true;
    if (!isIVM()) {
      log.warning(
        `Overmind requires isolated-VM to run. Change settings at screeps.com/a/#!/account/runtime`,
      );
      shouldRun = false;
    }
    if (USE_SCREEPS_PROFILER && Game.time % 10 == 0) {
      log.warning(
        `Profiling is currently enabled; only ${PROFILER_COLONY_LIMIT} colonies will be run!`,
      );
    }
    // Discard resets scheduled by older code. Keep the VM warm while CPU replenishes.
    delete Memory.haltTick;
    if (Game.cpu.bucket < BUCKET_RECOVERY_THRESHOLD) {
      Memory.resetBucket = true;
      log.info(
        `Operation suspended until bucket recovery. Bucket: ${Game.cpu.bucket}/${BUCKET_RECOVERY_THRESHOLD}`,
      );
      shouldRun = false;
    } else {
      delete Memory.resetBucket;
    }
    return shouldRun;
  }

  /**
   * Attempt to load the parsed memory from a previous tick to avoid parsing costs
   */
  static load() {
    if (lastTime && lastMemory && Game.time == lastTime + 1) {
      delete global.Memory;
      global.Memory = lastMemory;
      RawMemory._parsed = lastMemory;
    } else {
      void Memory.rooms; // Accessing Memory forces Screeps to parse RawMemory.
      lastMemory = RawMemory._parsed;
      Memory.stats.persistent.lastMemoryReset = Game.time;
    }
    lastTime = Game.time;
    // Handle global time
    if (!global.GLOBAL_AGE) {
      global.GLOBAL_AGE = 0;
    }
    global.GLOBAL_AGE++;
    Memory.stats.persistent.globalAge = global.GLOBAL_AGE;
  }

  static garbageCollect(quick?: boolean) {
    if (global.gc) {
      // Leave routine collection to V8 when a rebuild has plenty of heap headroom.
      // Keep explicit full collections and the old fallback when telemetry is unavailable.
      if (quick) {
        const heap = Game.cpu.getHeapStatistics?.();
        if (
          heap &&
          heap.used_heap_size + heap.externally_allocated_size <
            heap.heap_size_limit * QUICK_GC_HEAP_FRACTION
        )
          return;
      }
      const start = Game.cpu.getUsed();
      global.gc(quick);
      log.debug(
        `Running ${quick ? "quick" : "FULL"} garbage collection. ` +
          `Elapsed time: ${Game.cpu.getUsed() - start}.`,
      );
    } else {
      log.debug(`Manual garbage collection is unavailable on this server.`);
    }
  }

  /**
   * Wrap a parent memory object with a key name and set the default properties for the child memory object if needed
   */
  static wrap(
    memory: any,
    memName: string,
    getDefaults: () => { [key: string]: any } = () => ({}),
  ) {
    if (memory[memName] === undefined) {
      memory[memName] = getDefaults();
    } else if (Game.time == LATEST_GLOBAL_RESET_TICK) {
      // mem defaults would only change with a global reset
      defaultsDeep(memory[memName], getDefaults());
    }
    // if (deep) {
    // 	_.defaultsDeep(memory[memName], defaults);
    // } else {
    // 	_.defaults(memory[memName], defaults);
    // }
    return memory[memName];
  }

  /**
   * Set a value of an object given a dot-separated key, adding intermediate properties as necessary
   * Ex: Mem.setDeep(Memory.colonies, 'E1S1.miningSites.siteID.stats.uptime', 0.5)
   */
  static setDeep(object: any, keyString: string, value: any): void {
    const keys = keyString.split(".");
    for (let i = 0; i < keys.length - 1; i++) {
      object = object[keys[i]] ||= {};
    }
    object[keys[keys.length - 1]] = value;
  }

  private static getDefaultMemory(): Memory {
    return {
      tick: Game.time,
      build: 0,
      assimilator: {},
      Overmind: {},
      combatPlanner: {},
      profiler: {},
      overseer: {},
      segmenter: {},
      roomIntel: {},
      colonies: {},
      rooms: {},
      creeps: {},
      powerCreeps: {},
      flags: {},
      spawns: {},
      pathing: { distances: {} },
      constructionSites: {},
      stats: {
        persistent: {},
      },
      playerCreepTracker: {},
      settings: {
        signature: DEFAULT_OVERMIND_SIGNATURE,
        operationMode: DEFAULT_OPERATION_MODE,
        log: {},
        resourceCollectionMode: 0,
        allies: [MY_USERNAME],
        powerCollection: {
          enabled: false,
          maxRange: 5,
          minPower: 5000,
        },
        depositCollection: {
          enabled: false,
          maxRange: 5,
          maxCooldown: 50,
          maxStock: 3000,
        },
        autoPoison: {
          enabled: false,
          maxRange: 4,
          maxConcurrent: 1,
        },
      },
    };
  }

  static format() {
    // Format the memory as needed, done once every global reset
    defaultsDeep(Memory, Mem.getDefaultMemory());
    // Increment build counter (if global reset is due to CPU halt, the count will have been decremented)
    Memory.build++;
    // Make global memory
    this.initGlobalMemory();
  }

  private static initGlobalMemory() {
    const defaultGlobalCache: IGlobalCache = {
      accessed: {},
      expiration: {},
      structures: {},
      numbers: {},
      lists: {},
      costMatrices: {},
      roomPositions: {},
      things: {},
    };
    global._cache = defaultGlobalCache;
  }

  static clean() {
    // Clean the memory of non-existent objects every tick
    this.cleanHeap();
    this.cleanCreeps();
    this.cleanFlags();
    this.cleanColonies();
    this.cleanPathingMemory();
    this.cleanConstructionSites();
    Stats.clean();
  }

  /**
   * Attempt to clear some things out of the global heap to prevent increasing CPU usage
   */
  private static cleanHeap(): void {
    if (Game.time % HEAP_CLEAN_FREQUENCY == HEAP_CLEAN_FREQUENCY - 3) {
      if (Game.cpu.bucket < BUCKET_CLEAR_CACHE) {
        delete global._cache;
        this.initGlobalMemory();
      }
    }
  }

  private static cleanCreeps() {
    // Clear memory for non-existent creeps
    for (const name in Memory.creeps) {
      if (!Game.creeps[name]) {
        delete Memory.creeps[name];
        delete global[name];
      }
    }
  }

  private static cleanFlags() {
    // Clear memory for non-existent flags
    for (const name in Memory.flags) {
      if (!Game.flags[name]) {
        delete Memory.flags[name];
        delete global[name];
      }
    }
  }

  private static cleanColonies() {
    // Clear memory of dead colonies
    for (const name in Memory.colonies) {
      const room = Game.rooms[name];
      if (!(room && isRoomMine(room))) {
        // Delete only if "persistent" is not set - use case: praise rooms
        if (!Memory.colonies[name].persistent) {
          delete Memory.colonies[name];
          delete global[name];
        }
      }
    }
  }

  private static cleanConstructionSites() {
    // Remove ancient construction sites
    if (Game.time % 20 == 0) {
      const CONSTRUCTION_SITE_TIMEOUT = 100000; // sites time out after this long
      const UNBUILT_CONSTRUCTION_SITE_TIMEOUT = 1000; // sites that haven't made any progress time out
      // Add constructionSites to memory and remove really old ones
      for (const id in Game.constructionSites) {
        const site = Game.constructionSites[id];
        if (site.structureType === STRUCTURE_ROAD && usesFinalRoadPlan(site.pos.roomName)) continue;
        if (!Memory.constructionSites[id]) {
          Memory.constructionSites[id] = Game.time;
        } else if (Game.time - Memory.constructionSites[id] >= CONSTRUCTION_SITE_TIMEOUT) {
          site.remove();
        } else if (
          site.progress == 0 &&
          Game.time - Memory.constructionSites[id] >= UNBUILT_CONSTRUCTION_SITE_TIMEOUT
        ) {
          site.remove();
        }
        // Remove duplicate construction sites that get placed on top of existing structures due to caching
        if (
          site &&
          isPositionVisible(site.pos) &&
          roomPositionLookForStructure(site.pos, site.structureType)
        ) {
          site.remove();
        }
      }
      // Remove dead constructionSites from memory
      for (const id in Memory.constructionSites) {
        if (!Game.constructionSites[id]) {
          delete Memory.constructionSites[id];
        }
      }
    }
  }

  private static cleanPathingMemory() {
    const CLEAN_FREQUENCY = 5;
    if (Game.time % CLEAN_FREQUENCY == 0) {
      const distanceCleanProbability = 0.001 * CLEAN_FREQUENCY;

      // Randomly clear some cached path lengths
      for (const pos1Name in Memory.pathing.distances) {
        if (isEmpty(Memory.pathing.distances[pos1Name])) {
          delete Memory.pathing.distances[pos1Name];
        } else {
          for (const pos2Name in Memory.pathing.distances[pos1Name]) {
            if (Math.random() < distanceCleanProbability) {
              delete Memory.pathing.distances[pos1Name][pos2Name];
            }
          }
        }
      }

      // // Randomly clear weighted distances
      // for (const pos1Name in Memory.pathing.weightedDistances) {
      // 	if (_.isEmpty(Memory.pathing.weightedDistances[pos1Name])) {
      // 		delete Memory.pathing.weightedDistances[pos1Name];
      // 	} else {
      // 		for (const pos2Name in Memory.pathing.weightedDistances[pos1Name]) {
      // 			if (Math.random() < weightedDistanceCleanProbability) {
      // 				delete Memory.pathing.weightedDistances[pos1Name][pos2Name];
      // 			}
      // 		}
      // 	}
      // }
    }
  }
}
