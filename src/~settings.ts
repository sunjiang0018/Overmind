// Global settings file containing player information

import {
  getMyUsername,
  getReinforcementLearningTrainingVerbosity,
  onPublicServer,
  onTrainingEnvironment,
} from "./utilities/utils";

/**
 * My Screeps username; used for a variety of updating and communications purposes. (Changing this might break things.)
 */
export const MUON = "Muon";

/**
 * Your username - you shouldn't need to change this.
 */
export const MY_USERNAME: string = getMyUsername();

/**
 * Enable this to build from source including screeps-profiler. (This is separate from Overmind-Profiler.)
 */
export const USE_SCREEPS_PROFILER: boolean = false;

/**
 * Profiling is incredibly expensive and can cause the script to time out. By setting this option, you can limit the
 * number of colonies that will be handled while profiling. Colonies above this limit do not get run.
 */
export const PROFILER_COLONY_LIMIT = Math.ceil(Game.gcl.level / 2);

/**
 * While profiling, ensure these colonies are included in the randomly chosen ones specified by PROFILER_COLONY_LIMIT.
 */
export const PROFILER_INCLUDE_COLONIES: string[] = [];

/**
 * Enable this to wrap evaluations of constructor, init, and run phase for each colony in try...catch statemenets.
 */
export const USE_TRY_CATCH: boolean = true;

/**
 * Enable this to suppress alerts of invalid flag color codes. (Don't do this unless you know what you're doing.)
 */
export const SUPPRESS_INVALID_DIRECTIVE_ALERTS: boolean = false;

/**
 * Default controller signature. Use setSignature() to choose another signature.
 */
export const OVERMIND_SMALL_CAPS = "\u1D0F\u1D20\u1D07\u0280\u1D0D\u026A\u0274\u1D05";
export const DEFAULT_OVERMIND_SIGNATURE = "星海为途，长路有光";
global.__DEFAULT_OVERMIND_SIGNATURE__ = DEFAULT_OVERMIND_SIGNATURE;

/**
 * If this is enabled, Memory.bot will default to true. This will not change the mode if already set - use setMode().
 */
export const DEFAULT_OPERATION_MODE: operationMode = "automatic";

/**
 * Limit how many rooms you can claim (for any shard)
 */
export const MAX_OWNED_ROOMS = Infinity;

/**
 * If you are running on shard3 (CPU limit 20), only claim this many rooms
 */
export const SHARD3_MAX_OWNED_ROOMS = 3;

/**
 * The amount of credits that Overmind will try to keep in the bank. Default:
 * Private servers: 1,000 (will spend aggressively)
 * Public servers: 100,000 if you are below RCL 10, otherwise 1,000,000.
 */
export const RESERVE_CREDITS = onPublicServer() ? (Game.gcl.level >= 10 ? 1e6 : 1e5) : 1000;

/**
 * The global Overmind object will be re-instantiated after this many ticks. In the meantime, refresh() is used.
 */
export const NEW_OVERMIND_INTERVAL = onPublicServer() ? 20 : 5;

/** Random roaming scouts per colony. Zero retires existing scouts and stops replacement spawning. */
export const RANDOM_SCOUT_COUNT = 0;

/** Colonies that spend their operating surplus on their own controller. */
export const CONTROLLER_FOCUS_ROOMS: Record<string, readonly string[]> = {
  shard3: ["E38N46", "E37N46"],
};

/** The four-truck colony shares its upgrade surplus between links and deliveries. */
export function shouldBatchUpgradeSupply(roomName: string): boolean {
  return roomName === "E38N46" && Game.shard.name === "shard3";
}

/** One-time construction support. The recipient supplies all energy after spawning. */
export const RCL7_SUPPORT = {
  shard: "shard3",
  donor: "E38N46",
  target: "E37N46",
  workers: 2,
  reserve: 20000,
  // Bunker coordinates, translated from (25,25) to the room anchor at (24,23).
  factory: { x: 25, y: 27 }, // (24,25), originally the southern RCL8 tower
  rcl8Tower: { x: 21, y: 20 }, // (20,18), on the northwest side
} as const;

export function isRcl7SupportTarget(roomName: string): boolean {
  return roomName === RCL7_SUPPORT.target && Game.shard.name === RCL7_SUPPORT.shard;
}

export const OXYGEN_OUTPOST = {
  room: "E35N46",
  mineral: { x: 42, y: 5 },
  resource: RESOURCE_OXYGEN,
  returnTicks: 130,
} as const;

export const KEANIUM_OUTPOST = {
  room: "E35N44",
  stagingRoom: "E35N45",
  mineral: { x: 17, y: 34 },
  resource: RESOURCE_KEANIUM,
  returnTicks: 330,
  // Observed on shard3 before the first patrol. Subsequent cycles use the live mineral.
  firstRegeneration: 85027998,
  switchReserve: 5000,
} as const;

type MineralOutpost = typeof OXYGEN_OUTPOST | typeof KEANIUM_OUTPOST;

/** A null plan uses the usual all-sources and mineral policy. */
export const KEEPER_ROOMS: Record<
  string,
  { sourceOrder: readonly Coord[]; storageThreshold: number } | MineralOutpost | null
> = {
  E36N46: null,
  E36N45: {
    sourceOrder: [
      { x: 40, y: 7 },
      { x: 5, y: 11 },
      { x: 3, y: 35 },
    ],
    storageThreshold: 20000,
  },
  [OXYGEN_OUTPOST.room]: OXYGEN_OUTPOST,
  [KEANIUM_OUTPOST.room]: KEANIUM_OUTPOST,
};

/** Each SK flag commands its own patrol. Workers and freight belong to the mining colony. */
export const KEEPER_OUTPOST = {
  shard: "shard3",
  mining: "E37N46",
  defense: "E38N46",
} as const;

export function isSharedKeeperRoom(roomName: string): boolean {
  return Object.hasOwn(KEEPER_ROOMS, roomName) && Game.shard.name === KEEPER_OUTPOST.shard;
}

export function mineralOutpost(roomName: string): MineralOutpost | undefined {
  const plan = isSharedKeeperRoom(roomName) && KEEPER_ROOMS[roomName];
  return plan && "mineral" in plan ? plan : undefined;
}

/** K needs an explicit time slot. O owns the rotation by default, including after a reset. */
export function isRemoteMiningPaused(roomName: string): boolean {
  if (mineralOutpost(roomName)) {
    const oxygenDone = Memory.rooms[OXYGEN_OUTPOST.room]?.mineralBatch?.completedAt !== undefined;
    if (roomName === OXYGEN_OUTPOST.room) return oxygenDone;
    const batch = Memory.rooms[roomName]?.mineralBatch;
    return !oxygenDone || !batch?.stopAt || batch.completedAt !== undefined;
  }
  const pausedByDefault = roomName === "E37N48" || roomName === "E37N49";
  if (!pausedByDefault && roomName !== "E36N45") return false;
  return (
    Game.shard.name === "shard3" &&
    !Game.rooms[roomName]?.controller?.my &&
    (Memory.rooms[roomName]?.remoteMiningPaused ?? pausedByDefault)
  );
}

/** Use the RCL8 road network for automatic construction and honor player-placed road sites. */
export function usesFinalRoadPlan(roomName: string): boolean {
  return roomName === "E37N46" && Game.shard.name === "shard3";
}

/** Fixed mining links in build order. Each serves the sources within two tiles. */
export function getPlannedMiningLinks(roomName: string): RoomPosition[] {
  if (Game.shard.name === "shard3") {
    if (roomName === "E37N46") {
      return [new RoomPosition(6, 7, roomName), new RoomPosition(40, 36, roomName)];
    }
    if (roomName === "E38N46") return [new RoomPosition(25, 8, roomName)];
  }
  return [];
}

/**
 * If this is set to true, a stripped-down version of Overmind suitable for training with my python screeps environment
 * will be run instead. The main loop will be disabled and creeps will be controlled based on serialized actions
 * communicated to them from the RL model through memory.
 * WARNING: enabling RL_TRAINING_MODE will wipe the contents of your memory!
 */
export const RL_TRAINING_MODE = onTrainingEnvironment();

/**
 * Configure how much stuff gets logged to console
 * 0: no logging
 * 1: log every 100th, 101th tick
 * 2: log every tick
 */
export const RL_TRAINING_VERBOSITY = getReinforcementLearningTrainingVerbosity();
