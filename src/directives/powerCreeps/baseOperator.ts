import { log } from "../../console/log";
import { roomPositionInRangeToPos } from "../../game/RoomPosition";
import { profile } from "../../profiler/decorator";
import { Directive } from "../Directive";
import { operatorTarget, reserveTarget } from "./operatorPowers";

interface DirectiveBaseOperatorMemory extends FlagMemory {
  powerPriorities?: PowerConstant[];
}

const renewBelow = 900;
const minimumBucket = 5000;
const priorities: PowerConstant[] = [
  PWR_OPERATE_TOWER,
  PWR_OPERATE_FACTORY,
  PWR_GENERATE_OPS,
  PWR_OPERATE_EXTENSION,
  PWR_REGEN_SOURCE,
  PWR_REGEN_MINERAL,
  PWR_OPERATE_STORAGE,
  PWR_OPERATE_SPAWN,
  PWR_OPERATE_LAB,
];

// Earlier versions wrote this list into every new flag, including flags with no user overrides.
const legacyDefaults = [
  PWR_GENERATE_OPS,
  PWR_REGEN_SOURCE,
  PWR_OPERATE_TOWER,
  PWR_OPERATE_STORAGE,
  PWR_OPERATE_LAB,
  PWR_OPERATE_SPAWN,
  PWR_OPERATE_EXTENSION,
  PWR_REGEN_MINERAL,
];

function approach(creep: PowerCreep, target: RoomObject, range: number): boolean {
  if (roomPositionInRangeToPos(creep.pos, target.pos, range)) return false;
  creep.moveTo(target, { range, ignoreRoads: true, swampCost: 1, reusePath: 5 });
  return true;
}

/** A cyan/purple flag assigns an existing operator by name to an owned room. */
@profile
export class DirectiveBaseOperator extends Directive {
  static directiveName = "BaseOperator";
  static color = COLOR_CYAN;
  static secondaryColor = COLOR_PURPLE;

  memory: DirectiveBaseOperatorMemory;

  private get powerPriorities(): PowerConstant[] {
    const saved = this.memory.powerPriorities;
    if (Array.isArray(saved)) {
      const legacy =
        saved.length === legacyDefaults.length &&
        saved.every((power, index) => power === legacyDefaults[index]);
      if (!legacy) return saved;
    }
    return this.name === "BaseDefender" ? [PWR_OPERATE_TERMINAL, ...priorities] : priorities;
  }

  private get operator(): PowerCreep | undefined {
    const creep = Game.powerCreeps[this.name];
    if (
      !creep?.my ||
      creep.deleteTime ||
      !this.room?.controller?.my ||
      this.colony.name !== this.pos.roomName ||
      (creep.shard && creep.shard !== Game.shard.name)
    )
      return;
    return creep;
  }

  spawnMoarOverlords() {}

  init(): void {
    const creep = this.operator;
    if (!creep || !this.colony.factoryProduction) return;
    const skill = creep.powers[PWR_OPERATE_FACTORY];
    if (
      !skill?.level ||
      skill.cooldown ||
      !creep.ticksToLive ||
      creep.ticksToLive < renewBelow ||
      Game.cpu.bucket < minimumBucket ||
      creep.room?.name !== this.pos.roomName ||
      !this.room?.controller?.isPowerEnabled ||
      !this.powerPriorities.includes(PWR_OPERATE_FACTORY)
    )
      return;

    const { storage, terminal, factoryProduction } = this.colony;
    const held = creep.store.ops || 0;
    const available = (storage?.store.ops || 0) + (terminal?.store.ops || 0);
    if (
      held + Math.min(available, creep.store.getFreeCapacity()) >=
      POWER_INFO[PWR_OPERATE_FACTORY].ops
    ) {
      factoryProduction.offerOperator(creep.name, skill.level);
    }
  }

  private report(action: string, result: ScreepsReturnCode) {
    if (result !== OK && Game.time % 20 === 0) {
      log.warning(`${this.print} ${action} failed (${result})`);
    }
  }

  /** Return false when no supply is available so cheaper powers can still run. */
  private replenish(creep: PowerCreep, missing: number): boolean {
    for (const source of [this.colony.storage, this.colony.terminal]) {
      const amount = Math.min(missing, creep.store.getFreeCapacity(), source?.store.ops || 0);
      if (!source || !amount) continue;
      if (!approach(creep, source, 1)) {
        this.report("withdraw ops", creep.withdraw(source, RESOURCE_OPS, amount));
      }
      return true;
    }
    return false;
  }

  private depositSurplus(creep: PowerCreep) {
    const held = creep.store.ops || 0;
    if (held < creep.store.getCapacity() * 0.9) return;
    const reserve = Math.min(
      POWER_INFO[PWR_OPERATE_FACTORY].ops,
      Math.floor(creep.store.getCapacity() / 2),
    );
    for (const destination of [this.colony.storage, this.colony.terminal]) {
      if (!destination) continue;
      const amount = Math.min(held - reserve, destination.store.getFreeCapacity());
      if (amount <= 0) continue;
      if (!approach(creep, destination, 1)) {
        this.report("deposit ops", creep.transfer(destination, RESOURCE_OPS, amount));
      }
      return;
    }
  }

  private runPowers(creep: PowerCreep) {
    for (const power of this.powerPriorities) {
      const skill = creep.powers[power];
      if (!skill?.level || skill.cooldown) continue;
      if (power === PWR_GENERATE_OPS) {
        if (creep.store.getFreeCapacity() < POWER_INFO[power].effect[skill.level - 1]) continue;
        this.report("generate ops", creep.usePower(power));
        return;
      }
      const target = operatorTarget(this.colony, creep.name, power);
      if (!target) continue;
      const { ops, range }: (typeof POWER_INFO)[number] = POWER_INFO[power];
      if (!range) continue;
      const cost = Array.isArray(ops) ? ops[skill.level - 1] : (ops ?? 0);
      const missing = cost - (creep.store.ops || 0);
      if (missing > 0) {
        if (this.replenish(creep, missing)) return;
        continue;
      }
      if (approach(creep, target, range)) return;
      const result = creep.usePower(power, target);
      if (result === OK) reserveTarget(target, power);
      this.report(`use power ${power}`, result);
      return;
    }
    this.depositSurplus(creep);
  }

  run(): void {
    const creep = this.operator;
    const controller = this.room?.controller;
    if (!creep || !controller) return;
    const spawn = this.colony.powerSpawn;
    const canSpawn = spawn?.my && spawn.isActive();
    // Survival takes priority over CPU throttling, room activation and all powers.
    if (creep.ticksToLive && creep.ticksToLive < renewBelow && canSpawn) {
      if (!approach(creep, spawn, 1)) this.report("renew", creep.renew(spawn));
      return;
    }
    if (Game.cpu.bucket < minimumBucket) return;
    if (!creep.ticksToLive) {
      if (!creep.shard && !creep.spawnCooldownTime && canSpawn) {
        this.report("spawn", creep.spawn(spawn));
      }
      return;
    }
    if (!controller.isPowerEnabled) {
      if (!approach(creep, controller, 1)) this.report("enable room", creep.enableRoom(controller));
      return;
    }
    if (creep.room?.name !== this.pos.roomName) {
      approach(creep, this.flag, 1);
      return;
    }
    this.runPowers(creep);
  }
}
