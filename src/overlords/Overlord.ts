import { MEM } from "../memory/MemoryKeys";
import { getRoomPositionPrint } from "../game/RoomPosition";
import { Colony } from "../Colony";
import { log } from "../console/log";
import { CombatCreepSetup } from "../creepSetups/CombatCreepSetup";
import { CreepSetup } from "../creepSetups/CreepSetup";
import { SpawnRequest, SpawnRequestOptions } from "../hiveClusters/hatchery";
import { SpawnGroup } from "../logistics/SpawnGroup";
import { Mem } from "../memory/Memory";
import { Pathing } from "../movement/Pathing";
import { profile } from "../profiler/decorator";
import { Abathur } from "../resources/Abathur";
import { Tasks } from "../tasks/Tasks";
import { getOverlord, setOverlord } from "../zerg/AnyZerg";
import { CombatZerg } from "../zerg/CombatZerg";
import { Zerg } from "../zerg/Zerg";
import { resolveAssignments, synchronizeUnits } from "../utilities/creepUtils";
import { mapValues, partition } from "es-toolkit";

export interface OverlordInitializer {
  ref: string;
  room: Room | undefined;
  pos: RoomPosition;
  colony: Colony;
  memory: any;
  waypoints?: RoomPosition[];
}

export function hasColony(
  initializer: OverlordInitializer | Colony,
): initializer is OverlordInitializer {
  return (<OverlordInitializer>initializer).colony != undefined;
}

export const DEFAULT_PRESPAWN = 40;
export const MAX_SPAWN_REQUESTS = 100; // this stops division by zero or related errors from sending infinite requests

export interface CreepRequestOptions {
  reassignIdle?: boolean;
  spawnOneAtATime?: boolean;
  noLifetimeFilter?: boolean;
  prespawn?: number;
  priority?: number;
  partners?: (CreepSetup | CombatCreepSetup)[];
  options?: SpawnRequestOptions;
}

export interface ZergOptions {
  notifyWhenAttacked?: boolean;
}

export interface OverlordStats {
  start: number;
  end?: number;
  cpu: number;
  spawnCost: number;
  deaths: number; // TODO: track deaths
}

export interface OverlordSuspendOptions {
  endTick?: number;
  condition?: {
    fn: string; // stringified function with signature () => boolean;
    freq: number; // how often to check if the condition is met
  };
}

export interface OverlordMemory {
  suspend?: OverlordSuspendOptions;
  [MEM.STATS]?: OverlordStats;
  debug?: boolean;
}

// Private servers can report a newborn as not spawning before ticksToLive is set.
function survivesReplacement(creep: Creep | Zerg, leadTime: number): boolean {
  return (
    !creep.ticksToLive ||
    creep.spawning ||
    creep.ticksToLive > CREEP_SPAWN_TIME * creep.body.length + leadTime
  );
}

const getDefaultOverlordMemory: () => OverlordMemory = () => ({});

/**
 * An Overlord is roughly analogous to a process in an OS: it is a generalization of a set of related things that need
 * to be done in a colony, like mining from a site, bootstrapping a new colony, guarding against invaders, or building
 * construction sites. Overlords handle spawning or obtaining suitable creeps to do these things and contain the actual
 * implementation of doing them.
 */
@profile
export abstract class Overlord {
  protected initializer: OverlordInitializer | Colony;
  memory: OverlordMemory;
  room: Room | undefined;
  priority: number; // priority can be changed in constructor phase but not after
  name: string;
  ref: string;
  pos: RoomPosition;
  colony: Colony;
  spawnGroup: SpawnGroup | undefined;
  private _creeps: { [roleName: string]: Creep[] };
  private _zerg: { [roleName: string]: Zerg[] };
  private _combatZerg: { [roleName: string]: CombatZerg[] };
  // private boosts: { [roleName: string]: ResourceConstant[] | undefined };
  creepUsageReport: { [roleName: string]: [number, number] | undefined };
  private shouldSpawnAt?: number;

  constructor(
    initializer: OverlordInitializer | Colony,
    name: string,
    priority: number,
    memDefaults: () => OverlordMemory = getDefaultOverlordMemory,
  ) {
    this.initializer = initializer;
    this.memory = Mem.wrap(initializer.memory, name, memDefaults);
    this.room = initializer.room;
    this.priority = priority;
    this.name = name;
    this.ref = initializer.ref + ">" + name;
    this.pos = initializer.pos;
    this.colony = hasColony(initializer) ? initializer.colony : initializer;
    this.spawnGroup = undefined;

    // Calculate the creeps associated with this overlord and group by roles
    this._creeps = {};
    this._zerg = {};
    this._combatZerg = {};
    this.recalculateCreeps();
    this.creepUsageReport = mapValues(this._creeps, (_creep) => undefined);

    // Register the overlord on the colony overseer and on the overmind
    Overmind.overlords[this.ref] = this;
    Overmind.overseer.registerOverlord(this);
  }

  get print(): string {
    return (
      '<a href="#!/room/' + Game.shard.name + "/" + this.pos.roomName + '">[' + this.ref + "]</a>"
    );
  }

  debug(...args: any[]) {
    if (this.memory.debug) {
      log.alert(this.print, args);
    }
  }

  /**
   * Refreshes overlord, recalculating creeps and refreshing existing Zerg. New creeps are automatically added,
   * and the corresponding role groups (e.g. 'queens') are automatically updated. Child methods do not need to
   * refresh their zerg properties or their memories, only other room objects stored on the Overlord.
   */
  refresh(): void {
    // Refresh memory
    this.memory = Mem.wrap(this.initializer.memory, this.name);
    // Refresh room
    this.room = Game.rooms[this.pos.roomName];
    // Refresh zerg
    this.recalculateCreeps();
    for (const role in this._creeps) {
      for (const creep of this._creeps[role]) {
        const zerg = Overmind.zerg[creep.name];
        if (zerg) {
          zerg.refresh(creep);
        } else {
          log.warning(`${this.print}: could not find and refresh zerg with name ${creep.name}!`);
        }
      }
    }
  }

  recalculateCreeps(): void {
    this._creeps = resolveAssignments(Overmind.cache.overlords[this.ref], Game.creeps);
    for (const role in this._zerg) {
      this.synchronizeZerg(role);
    }
    for (const role in this._combatZerg) {
      this.synchronizeCombatZerg(role);
    }
  }

  /**
   * Returns whether the overlord is currently suspended
   */
  get isSuspended(): boolean {
    if (this.memory.suspend) {
      if (this.memory.suspend.endTick) {
        if (Game.time < this.memory.suspend.endTick) {
          return true;
        } else {
          delete this.memory.suspend;
          return false;
        }
      }
      if (this.memory.suspend.condition) {
        log.error("NOT IMPLEMENTED"); // TODO
        const { fn, freq } = this.memory.suspend.condition;
        if (Game.time % freq == 0) {
          new Function(fn);
          // TODO - finish this
        }
      }
    }
    return false;
  }

  suspendFor(ticks: number): void {
    this.memory.suspend = {
      endTick: Game.time + ticks,
    };
  }

  suspendUntil(endTick: number): void {
    this.memory.suspend = {
      endTick: endTick,
    };
  }

  /**
   * Check if profiling is active, also shuts it down if it is past end tick
   */
  get profilingActive(): boolean {
    if (this.memory[MEM.STATS]) {
      if (this.memory[MEM.STATS]!.end) {
        if (Game.time > this.memory[MEM.STATS]!.end!) {
          this.finishProfiling();
          return false;
        }
      }
      return true;
    }
    return false;
  }

  /**
   * Starts profiling on this overlord and initializes memory to defaults
   */
  startProfiling(ticks?: number): void {
    if (!this.memory[MEM.STATS]) {
      this.memory[MEM.STATS] = {
        start: Game.time,
        cpu: 0,
        spawnCost: 0,
        deaths: 0,
      };
      if (ticks) {
        this.memory[MEM.STATS]!.end = Game.time + ticks;
      }
    } else {
      log.alert(`Overlord ${this.print} is already being profiled!`);
    }
  }

  /**
   * Finishes profiling this overlord and deletes the memory objects
   */
  finishProfiling(verbose = true): void {
    if (!this.memory[MEM.STATS]) {
      log.error(`Overlord ${this.print} is not being profiled, finishProfiling() invalid!`);
      return;
    }
    if (verbose) {
      log.alert(
        `Profiling finished for overlord ${this.print}. Results:\n` +
          JSON.stringify(this.memory[MEM.STATS]),
      );
    }
    delete this.memory[MEM.STATS];
  }

  /**
   * Wraps all creeps of a given role to Zerg objects and updates the contents in future ticks to avoid having to
   * explicitly refresh groups of Zerg
   */
  protected zerg(role: string, opts: ZergOptions = {}): Zerg[] {
    if (!this._zerg[role]) {
      this._zerg[role] = [];
      this.synchronizeZerg(role, opts.notifyWhenAttacked);
    }
    return this._zerg[role];
  }

  private synchronizeZerg(role: string, notifyWhenAttacked?: boolean): void {
    const registry = Overmind.zerg;
    synchronizeUnits(this._zerg[role], this._creeps[role], (creep) => {
      const current = registry[creep.name];
      return current && Object.hasOwn(registry, creep.name)
        ? current
        : new Zerg(creep, notifyWhenAttacked);
    });
  }

  getAllZerg(): Zerg[] {
    const allZerg: Zerg[] = [];
    for (const role in this._creeps) {
      for (const zerg of this.zerg(role)) {
        allZerg.push(zerg);
      }
    }
    return allZerg;
  }

  /**
   * Wraps all creeps of a given role to CombatZerg objects and updates the contents in future ticks
   */
  protected combatZerg(role: string, opts: ZergOptions = {}): CombatZerg[] {
    if (!this._combatZerg[role]) {
      this._combatZerg[role] = [];
      this.synchronizeCombatZerg(role, opts.notifyWhenAttacked);
    }
    return this._combatZerg[role];
  }

  private synchronizeCombatZerg(role: string, notifyWhenAttacked?: boolean): void {
    const registry = Overmind.zerg;
    synchronizeUnits(this._combatZerg[role], this._creeps[role], (creep) => {
      const current = registry[creep.name] as CombatZerg | undefined;
      return current?.isCombatZerg ? current : new CombatZerg(creep, notifyWhenAttacked);
    });
  }

  getAllCombatZerg(): CombatZerg[] {
    const allCombatZerg: CombatZerg[] = [];
    for (const role in this._creeps) {
      for (const combatZerg of this.combatZerg(role)) {
        allCombatZerg.push(combatZerg);
      }
    }
    return allCombatZerg;
  }

  /**
   * Gets the "ID" of the outpost this overlord is operating in. 0 for owned rooms, >= 1 for outposts, -1 for other
   */
  get outpostIndex(): number {
    return this.colony.roomNames.findIndex((roomName) => roomName == this.pos.roomName);
  }

  // TODO: make this potentially colony independent
  protected reassignIdleCreeps(role: string, maxPerTick = 1): boolean {
    // Find all creeps without an overlord
    const idleCreeps = this.colony.getCreepsByRole(role).filter((creep) => !getOverlord(creep));
    // Reassign them all to this flag
    let reassigned = 0;
    for (const creep of idleCreeps) {
      // TODO: check range of creep from overlord
      setOverlord(creep, this);
      reassigned++;
      if (reassigned >= maxPerTick) {
        break;
      }
    }
    return reassigned > 0;
  }

  protected creepReport(role: string, currentAmt: number, neededAmt: number) {
    this.creepUsageReport[role] = [currentAmt, neededAmt];
  }

  /**
   * Requests a group of (2-3) creeps from a hatchery to be spawned at the same time. Using this with low-priority
   * operations can result in a long time
   */
  protected requestSquad(
    setups: (CreepSetup | CombatCreepSetup)[],
    opts = {} as CreepRequestOptions,
  ) {
    log.warning(`Overlord.requestSquad() is not finished yet!`); // TODO: finish
    opts.priority ??= this.priority;
    opts.prespawn ??= DEFAULT_PRESPAWN;
    const spawner = this.spawnGroup || this.colony.spawnGroup || this.colony.hatchery;
    if (spawner) {
      if (setups.length > 3) {
        log.warning(`Requesting squads of >3 is not advisable`);
      }
      const request: SpawnRequest = {
        setup: setups[0],
        overlord: this,
        priority: opts.priority,
        partners: setups.slice(1),
      };
      if (opts.options) {
        request.options = opts.options;
      }
      spawner.enqueue(request);
    } else {
      if (Game.time % 100 == 0) {
        log.warning(`Overlord ${this.ref} @ ${getRoomPositionPrint(this.pos)}: no spawner object!`);
      }
    }
  }

  /**
   * Create a creep setup and enqueue it to the Hatchery; does not include automatic reporting
   */
  protected requestCreep(setup: CreepSetup | CombatCreepSetup, opts = {} as CreepRequestOptions) {
    opts.priority ??= this.priority;
    opts.prespawn ??= DEFAULT_PRESPAWN;
    const spawner = this.spawnGroup || this.colony.spawnGroup || this.colony.hatchery;
    if (spawner) {
      const request: SpawnRequest = {
        setup: setup,
        overlord: this,
        priority: opts.priority,
      };
      if (opts.partners) {
        request.partners = opts.partners;
      }
      if (opts.options) {
        request.options = opts.options;
      }
      spawner.enqueue(request);
    } else {
      if (Game.time % 100 == 0) {
        log.warning(`Overlord ${this.ref} @ ${getRoomPositionPrint(this.pos)}: no spawner object!`);
      }
    }
  }

  private spawnDistance(): number {
    let distance = 0;
    if (this.spawnGroup) {
      // Average the two nearest spawns, including ties, without sorting all candidates.
      let first = Infinity,
        second = Infinity;
      const distances = this.spawnGroup.memory.distances;
      for (const name in distances) {
        const value = distances[name];
        if (value < first) {
          second = first;
          first = value;
        } else if (value < second) {
          second = value;
        }
      }
      if (second < Infinity) distance = (first + second) / 2;
      else if (first < Infinity) distance = first;
    } else if (this.colony.hatchery) {
      distance = Pathing.distance(this.pos, this.colony.hatchery.pos) || 0;
    }
    if (this.colony.state.isIncubating && this.colony.spawnGroup) {
      distance += this.colony.spawnGroup.stats.avgDistance;
    }
    return distance;
  }

  lifetimeFilter(
    creeps: (Creep | Zerg)[],
    prespawn = DEFAULT_PRESPAWN,
    spawnDistance?: number,
  ): (Creep | Zerg)[] {
    if (!creeps.length) return [];
    const leadTime = (spawnDistance || this.spawnDistance()) + prespawn;
    return creeps.filter((creep) => survivesReplacement(creep, leadTime));
  }

  /**
   * Wishlist of creeps to simplify spawning logic; includes automatic reporting
   */
  protected wishlist(
    quantity: number,
    setup: CreepSetup | CombatCreepSetup,
    opts = {} as CreepRequestOptions,
  ): void {
    opts.priority ??= this.priority;
    opts.prespawn ??= DEFAULT_PRESPAWN;
    opts.reassignIdle ??= false;

    // TODO Don't spawn if spawning is halted
    if (this.shouldSpawnAt && this.shouldSpawnAt > Game.time) {
      log.info(
        `Disabled spawning for ${this.print} for another ${this.shouldSpawnAt - Game.time} ticks`,
      );
      return;
    }

    const assigned = this._creeps[setup.role];
    let creepQuantity = assigned?.length ?? 0;
    if (creepQuantity && !opts.noLifetimeFilter) {
      const distance = Object.hasOwn(this.initializer, "waypoints") ? 500 : this.spawnDistance();
      const leadTime = distance + opts.prespawn;
      for (const creep of assigned) {
        if (!survivesReplacement(creep, leadTime)) creepQuantity--;
      }
    }

    let spawnQuantity = quantity - creepQuantity;
    if (opts.reassignIdle && spawnQuantity > 0) {
      const idleCreeps = this.colony
        .getCreepsByRole(setup.role)
        .filter((creep) => !getOverlord(creep));
      for (let i = 0; i < Math.min(idleCreeps.length, spawnQuantity); i++) {
        setOverlord(idleCreeps[i], this);
        spawnQuantity--;
      }
    }

    // A bug in outpostDefenseOverlord caused infinite requests and cost me two botarena rounds before I found it...
    if (spawnQuantity > MAX_SPAWN_REQUESTS) {
      log.error(
        `Too many requests for ${setup.role}s submitted by ${this.print}! (Check for errors.)`,
      );
    } else {
      for (let i = 0; i < spawnQuantity; i++) {
        if (i >= 1 && opts.spawnOneAtATime) break;
        this.requestCreep(setup, opts);
      }
    }

    this.creepReport(setup.role, creepQuantity, quantity);
  }

  /**
   * Requests that should be handled for all overlords prior to the init() phase
   */
  preInit(): void {
    this.requestBoostsForRoles(this._zerg);
    this.requestBoostsForRoles(this._combatZerg);
  }

  private requestBoostsForRoles(groups: Record<string, Zerg[]>): void {
    for (const role in groups) {
      for (const zerg of groups[role]) {
        if (!zerg.needsBoosts) continue;
        Overmind.colonies[zerg.room.name]?.evolutionChamber?.requestBoosts(zerg.getNeededBoosts());
      }
    }
  }

  abstract init(): void;

  abstract run(): void;

  /**
   * Contains logic for shutting down the overlord
   */
  finish(_successful: boolean): void {
    for (const zerg of this.getAllZerg()) {
      zerg.reassign(this.colony.overlords.default);
    }
    // TODO: CombatOverlord
  }

  /**
   * Handle boosting of a creep; should be called during run()
   */
  protected handleBoosting(zerg: Zerg | CombatZerg): void {
    const colony = Overmind.colonies[zerg.room.name] as Colony | undefined;
    const evolutionChamber = colony ? colony.evolutionChamber : undefined;

    if (evolutionChamber) {
      if (!zerg.needsBoosts) {
        log.error(`Overlord.handleBoosting() called for ${zerg.print}, but no boosts needed!`);
      }

      const neededBoosts = zerg.getNeededBoosts();
      const neededBoostResources = Object.keys(neededBoosts ?? {});

      const [moveBoosts, nonMoveBoosts] = partition(neededBoostResources, (resource) =>
        Abathur.isMoveBoost(<ResourceConstant>resource),
      );

      for (const boost of [...moveBoosts, ...nonMoveBoosts]) {
        // try to get move boosts first if they're available
        const boostLab = evolutionChamber.boostLabFor(boost as ResourceConstant);
        if (boostLab) {
          zerg.task = Tasks.getBoosted(boostLab, <ResourceConstant>boost);
          return;
        }
      }
    }
  }

  /**
   * Standard sequence of actions for running task-based creeps
   */
  autoRun(
    roleCreeps: Zerg[],
    taskHandler: (creep: Zerg) => void,
    fleeCallback?: (creep: Zerg) => boolean,
  ) {
    for (const creep of roleCreeps) {
      if (creep.spawning) {
        continue;
      }
      if (fleeCallback) {
        if (fleeCallback(creep)) continue;
      }
      if (creep.isIdle) {
        if (creep.needsBoosts) {
          this.handleBoosting(creep);
        } else {
          taskHandler(creep);
        }
      }
      creep.run();
    }
  }
}
