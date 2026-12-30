import type { Colony } from "../../Colony";
import { Setups } from "../../creepSetups/setups";
import { getRoomDangerousHostiles } from "../../game/Room";
import { MEM } from "../../memory/MemoryKeys";
import { Pathing } from "../../movement/Pathing";
import { DepositMiningOverlord } from "../../overlords/mining/depositMiner";
import { profile } from "../../profiler/decorator";
import {
  canSendHighwayCrew,
  highwayMineRCL,
  requestHighwayVision,
} from "../../strategy/highwayMining";
import { Directive } from "../Directive";

interface DepositMineMemory extends FlagMemory {
  automatic?: boolean;
  depositId?: Id<Deposit>;
  resource?: DepositConstant;
  decayAt?: number;
  travel?: number;
  retryPathAt?: number;
  closing?: boolean;
}

function hasFactory(colony: Colony): boolean {
  return colony.level >= highwayMineRCL && !!colony.factory?.my && colony.factory.isActive();
}

function stock(colony: Colony, resource: DepositConstant): number {
  return (
    (colony.storage?.store[resource] || 0) +
    (colony.terminal?.store[resource] || 0) +
    (colony.factory?.store[resource] || 0)
  );
}

function canDispatch(colony: Colony, travel: number, lifetime: number): boolean {
  const parts = Setups.depositMiner.create(colony, true).body.length;
  return (
    parts > 0 &&
    parts * CREEP_SPAWN_TIME + travel + 50 < lifetime &&
    2 * travel + 100 < CREEP_LIFE_TIME
  );
}

/** One yellow/green flag tracks one deposit through scouting, harvesting and final unloading. */
@profile
export class DirectiveDepositMine extends Directive {
  static directiveName = "depositMine";
  static color = COLOR_YELLOW;
  static secondaryColor = COLOR_GREEN;

  memory: DepositMineMemory;
  crew: DepositMiningOverlord;
  deposit?: Deposit;
  needsScout = false;
  needsMiner = false;

  /** Reject unsuitable factories before requesting a route or distance search. */
  static canCollect(colony: Colony, deposit: Deposit): boolean {
    return (
      hasFactory(colony) &&
      !!(colony.storage?.store.getFreeCapacity() || colony.terminal?.store.getFreeCapacity()) &&
      stock(colony, deposit.depositType) < Memory.settings.depositCollection.maxStock
    );
  }

  static plan(colony: Colony, deposit: Deposit, travel: number) {
    return canDispatch(colony, travel, deposit.ticksToDecay) ? { tier: 0 } : undefined;
  }

  static start(colony: Colony, deposit: Deposit, travel: number): boolean {
    const memory: DepositMineMemory = {
      [MEM.COLONY]: colony.name,
      automatic: true,
      depositId: deposit.id,
      resource: deposit.depositType,
      decayAt: Game.time + deposit.ticksToDecay,
      travel,
    };
    return typeof this.create(deposit.pos, { memory }) === "string";
  }

  constructor(flag: Flag) {
    super(flag, hasFactory);
  }

  spawnMoarOverlords() {
    this.crew = this.overlords.depositMining = new DepositMiningOverlord(this);
  }

  get remainingStock(): number {
    const resource = this.memory.resource;
    return resource ? Memory.settings.depositCollection.maxStock - stock(this.colony, resource) : 0;
  }

  init() {
    this.deposit = undefined;
    this.needsScout = this.needsMiner = false;
    const memory = this.memory;
    const settings = Memory.settings.depositCollection;
    if (memory.closing) return;
    if (
      (memory.automatic && !settings.enabled) ||
      !hasFactory(this.colony) ||
      !canSendHighwayCrew(this.colony) ||
      (this.room && getRoomDangerousHostiles(this.room).length)
    ) {
      memory.closing = true;
      return;
    }

    if (this.room) {
      const deposit = this.pos.lookFor(LOOK_DEPOSITS)[0];
      if (
        !deposit ||
        (memory.depositId && deposit.id !== memory.depositId) ||
        deposit.lastCooldown > settings.maxCooldown
      ) {
        memory.closing = true;
        return;
      }
      this.deposit = deposit;
      memory.depositId = deposit.id;
      memory.resource = deposit.depositType;
      memory.decayAt = Game.time + deposit.ticksToDecay;
    } else if (Game.time >= (memory.decayAt ?? memory[MEM.TICK]! + CREEP_LIFE_TIME)) {
      memory.closing = true;
      return;
    }

    if (memory.travel == null) {
      if (Game.time < (memory.retryPathAt ?? 0)) return;
      memory.travel = Pathing.distance(this.colony.pos, this.pos);
      if (memory.travel == null) {
        memory.retryPathAt = Game.time + 25;
        return;
      }
      delete memory.retryPathAt;
    }
    if (!memory.resource) {
      this.needsScout = !requestHighwayVision(this.colony, this.pos.roomName);
      return;
    }
    if (this.remainingStock <= 0) {
      memory.closing = true;
      return;
    }
    if (!this.crew.miners.length) {
      // A single observer sighting is enough to launch, even after losing vision.
      if (!canDispatch(this.colony, memory.travel, memory.decayAt! - Game.time)) {
        memory.closing = true;
        return;
      }
      this.needsMiner = true;
    }
    this.alert(`Deposit ${memory.resource} · ${this.colony.name}`);
  }

  run() {
    if (this.memory.closing && !this.crew.miners.length && !this.crew.scouts.length) this.remove();
  }
}
