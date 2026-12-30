import type { Colony } from "../../Colony";
import { log } from "../../console/log";
import { Setups } from "../../creepSetups/setups";
import { getPositionDrops } from "../../game/drops";
import { getRoomDangerousHostiles } from "../../game/Room";
import { roomPositionLookForStructure } from "../../game/RoomPosition";
import { MEM } from "../../memory/MemoryKeys";
import { Pathing } from "../../movement/Pathing";
import { PowerDrillOverlord } from "../../overlords/powerMining/PowerDrill";
import { PowerHaulingOverlord } from "../../overlords/powerMining/PowerHauler";
import { profile } from "../../profiler/decorator";
import {
  planPowerHaul,
  planPowerMine,
  powerBoostWait,
  powerHaulerCapacity,
  powerMineDamage,
  powerSpawnTime,
  type PowerMineBoosts,
  type PowerMinePlan,
  type PowerMoveBoost,
} from "../../strategy/powerMining";
import { highwayMineRCL, requestHighwayVision } from "../../strategy/highwayMining";
import { Directive } from "../Directive";

// Keep the existing flag state numbers across global resets.
export enum PowerMineState {
  init = 0,
  miningStarted = 1,
  haulingStarted = 2,
  miningDone = 3,
  haulingComplete = 4,
}

interface DirectivePowerMineMemory extends FlagMemory {
  state: PowerMineState;
  totalCollected: number;
  totalResources?: number;
  bankId?: Id<StructurePowerBank>;
  hits?: number;
  decayAt?: number;
  travel?: number;
  retryPathAt?: number;
  waitingSince?: number;
  boosts?: PowerMineBoosts;
  moveBoost?: PowerMoveBoost;
}

/** A yellow/red flag owns one bank, the power on its tile and the return trip. */
@profile
export class DirectivePowerMine extends Directive {
  static directiveName = "powerMine";
  static color = COLOR_YELLOW;
  static secondaryColor = COLOR_RED;
  static requiredRCL = highwayMineRCL;

  memory: DirectivePowerMineMemory;
  drill: PowerDrillOverlord;
  haul: PowerHaulingOverlord;
  powerBank?: StructurePowerBank;
  ruin?: Ruin;
  drop?: Resource;
  needsScout = false;

  static plan(colony: Colony, bank: StructurePowerBank, travel: number) {
    return planPowerMine(colony, bank.hits, bank.ticksToDecay, travel, bank.power);
  }

  static start(
    home: Colony,
    bank: StructurePowerBank,
    travel: number,
    plan: PowerMinePlan,
  ): boolean {
    const memory: DirectivePowerMineMemory = {
      [MEM.COLONY]: home.name,
      state: PowerMineState.miningStarted,
      bankId: bank.id,
      totalCollected: 0,
      totalResources: bank.power,
      hits: bank.hits,
      decayAt: Game.time + bank.ticksToDecay,
      travel,
      boosts: plan.boosts,
      moveBoost: plan.moveBoost,
    };
    return typeof this.create(bank.pos, { memory }) === "string";
  }

  constructor(flag: Flag) {
    super(flag, (colony) => colony.level >= highwayMineRCL);
    this.memory.state ??= PowerMineState.init;
    this.memory.totalCollected ??= 0;
  }

  spawnMoarOverlords() {
    // Both rosters must be live when a phase changes between Overmind rebuilds.
    this.drill = this.overlords.powerMine = new PowerDrillOverlord(this);
    this.haul = this.overlords.powerHaul = new PowerHaulingOverlord(this);
  }

  get travel(): number {
    return this.memory.travel ?? 0;
  }

  get mining(): boolean {
    return (
      this.memory.travel != null &&
      this.memory.state < PowerMineState.miningDone &&
      !!this.memory.hits &&
      (this.memory.decayAt ?? 0) > Game.time
    );
  }

  get hauling(): boolean {
    return (
      this.memory.travel != null &&
      (this.memory.state === PowerMineState.haulingStarted ||
        this.memory.state === PowerMineState.miningDone)
    );
  }

  get remainingPower(): number {
    if (this.mining) return this.memory.totalResources ?? 0;
    return (this.ruin?.store.power || 0) + (this.drop?.amount || 0);
  }

  get breakIn(): number {
    const damage = this.drill.activeDamage ?? powerMineDamage(this.colony, this.memory.boosts);
    return damage ? Math.ceil((this.memory.hits ?? 0) / damage) : Infinity;
  }

  /** Wait for enough nearby free capacity, but never lose the bank to decay or a dying drill. */
  canFinish(drillLife: number): boolean {
    if (this.haul.stagedCapacity >= this.remainingPower) return true;
    const since = (this.memory.waitingSince ??= Game.time);
    return (
      (this.memory.decayAt ?? 0) - Game.time <= 10 ||
      drillLife <= 5 ||
      Game.time - since >= this.travel + CREEP_SPAWN_TIME * MAX_CREEP_SIZE
    );
  }

  private observe() {
    this.powerBank = undefined;
    this.ruin = undefined;
    this.drop = undefined;
    this.needsScout = false;
    const memory = this.memory;
    if (memory.state === PowerMineState.haulingComplete) return;
    if (!this.room) {
      // Losing vision while a wave is on the road is not evidence of destruction.
      if (Game.time >= (memory.decayAt ?? this.memory[MEM.TICK]! + POWER_BANK_DECAY)) {
        memory.state = PowerMineState.haulingComplete;
        return;
      }
      if (
        !requestHighwayVision(this.colony, this.pos.roomName) &&
        !memory.hits &&
        !this.haul.haulers.length
      ) {
        this.needsScout = true;
      }
      return;
    }

    if (getRoomDangerousHostiles(this.room).length) {
      memory.state = PowerMineState.haulingComplete;
      return;
    }
    const bank = roomPositionLookForStructure(this.pos, STRUCTURE_POWER_BANK) as
      | StructurePowerBank
      | undefined;
    if (bank && (!memory.bankId || bank.id === memory.bankId)) {
      this.powerBank = bank;
      memory.bankId = bank.id;
      memory.totalResources = bank.power;
      memory.hits = bank.hits;
      memory.decayAt = Game.time + bank.ticksToDecay;
      if (memory.state === PowerMineState.init) memory.state = PowerMineState.miningStarted;
      return;
    }

    this.ruin = this.pos
      .lookFor(LOOK_RUINS)
      .find(
        (ruin) =>
          ruin.structure.structureType === STRUCTURE_POWER_BANK &&
          (!memory.bankId || ruin.structure.id === memory.bankId) &&
          ruin.store.power > 0,
      );
    this.drop = getPositionDrops(this.pos)[RESOURCE_POWER]?.[0];
    memory.hits = 0;
    memory.state = PowerMineState.miningDone;
    memory.totalResources ??= this.remainingPower;
    if (!this.remainingPower) memory.state = PowerMineState.haulingComplete;
  }

  init(): void {
    this.observe();
    const memory = this.memory;
    if (memory.state === PowerMineState.haulingComplete) return;
    if (memory.travel == null) {
      if (Game.time >= (memory.retryPathAt ?? 0)) {
        memory.travel = Pathing.distance(this.colony.pos, this.pos);
        if (memory.travel == null) memory.retryPathAt = Game.time + 25;
        else delete memory.retryPathAt;
      }
      if (memory.travel == null) {
        this.needsScout = false;
        return;
      }
    }
    if (this.mining) {
      const remaining = memory.decayAt! - Game.time;
      // Manual flags and queued missions use the same deadline. Never change compounds mid-wave.
      if (!this.drill.drills.length && !this.drill.coolant.length) {
        const plan = planPowerMine(
          this.colony,
          memory.hits!,
          remaining,
          this.travel,
          this.remainingPower,
        );
        if (!plan) {
          memory.state = PowerMineState.haulingComplete;
          return;
        }
        memory.boosts = plan.boosts;
        if (!this.haul.haulers.length) memory.moveBoost = plan.moveBoost;
      }
      if (memory.boosts && !this.drill.prepareBoosts(memory.boosts)) {
        log.warning(`${this.print} could not finish boosting before departure`);
        memory.state = PowerMineState.haulingComplete;
        return;
      }
      const breakIn = this.breakIn;
      if (breakIn >= remaining) {
        memory.state = PowerMineState.haulingComplete;
        return;
      }
      const count = Math.ceil(this.remainingPower / powerHaulerCapacity(this.colony));
      const body = Setups.transporters.default.create(this.colony, true).body;
      const lead =
        powerSpawnTime(body.length, count, this.colony.spawns.length) +
        this.travel +
        75 +
        (memory.moveBoost ? powerBoostWait : 0);
      if (breakIn <= lead && (!memory.moveBoost || this.drill.arrivalIn + breakIn <= lead)) {
        memory.state = PowerMineState.haulingStarted;
      }
    }
    if (this.hauling) {
      // Stocks can change between dispatch and the convoy's spawn window. Pin one compound once spawning starts.
      if (!this.haul.haulers.length && this.remainingPower) {
        const plan = planPowerHaul(this.colony, this.remainingPower, this.travel);
        if (!plan) {
          memory.state = PowerMineState.haulingComplete;
          return;
        }
        memory.moveBoost = plan.moveBoost;
      }
      if (memory.moveBoost && !this.haul.prepareBoosts(memory.moveBoost)) {
        log.warning(`${this.print} could not finish boosting the power convoy`);
        memory.state = PowerMineState.haulingComplete;
        return;
      }
    }
    this.alert(
      `Power ${memory.totalCollected}/${memory.totalResources ?? "?"} · ${PowerMineState[memory.state]}`,
    );
  }

  run(): void {
    if (
      this.memory.state !== PowerMineState.haulingComplete ||
      this.memory.persistent ||
      this.drill.hasCrew ||
      this.haul.haulers.length
    )
      return;
    log.info(
      `${this.print} returned ${this.memory.totalCollected} of ${this.memory.totalResources ?? 0} power`,
    );
    this.remove();
  }
}
