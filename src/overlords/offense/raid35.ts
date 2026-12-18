import { travel, walk } from "./raid35Route";
import { closestPickup, energyAt, energySources, type Loot } from "./raid35Loot";
import type { Colony } from "../../Colony";
import { CreepSetup } from "../../creepSetups/CreepSetup";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import type { Zerg } from "../../zerg/Zerg";
import { Overlord, type OverlordMemory } from "../Overlord";

const home = "E37N46";
const target = "E35N43";
const owner = "Haashi";
const healer = RESOURCE_LEMERGIUM_ALKALIDE;
const ranged = RESOURCE_KEANIUM_ALKALIDE;

// One tower deals at most 600. 17 LHO2 HEAL parts restore 612 even at point blank.
// Keep HEAL last so a missed tick doesn't immediately reduce healing power.
class RaidRanger extends CreepSetup {
  create() {
    const body: BodyPartConstant[] = [
      ...Array(19).fill(MOVE),
      RANGED_ATTACK,
      RANGED_ATTACK,
      ...Array(17).fill(HEAL),
    ];
    return { body, boosts: [healer, ranged] };
  }
}
const ranger = new RaidRanger("raid35Ranger");
const carrier = new CreepSetup("raid35Hauler", { pattern: [CARRY, MOVE], sizeLimit: 25 });
const capacity = 25 * CARRY_CAPACITY;
// The surveyed trip takes ~220 ticks empty and ~245 loaded. Allow for traffic and loading.
const roundTrip = 510;
const returnReserve = 270;

export interface RaidMemory extends OverlordMemory {
  started?: number;
  phase?:
    | "mobilize"
    | "boost"
    | "march"
    | "tower"
    | "spawn"
    | "haul"
    | "return"
    | "blocked"
    | "complete";
  reason?: string;
  attempts?: number;
  unit?: string;
  seen?: number;
  tower?: number;
  towerDownAt?: number;
  firstStock?: number;
  towerEnergy?: number;
  spawn?: number;
  storage?: number;
  safeUntil?: number;
  remaining?: number;
  inTransit?: number;
  delivered?: number;
  trips?: number;
  lastDelivery?: number;
  clearedAt?: number;
  completedAt?: number;
  haulers?: number;
  lastPickup?: number;
}

/** One explicitly armed operation. Persistent state is owned by the receiving colony. */
export class Raid35Overlord extends Overlord {
  declare memory: RaidMemory;
  private rangers: Zerg[];
  private haulers: Zerg[];
  private loot: Loot[] = [];

  static register(colony: Colony) {
    if (
      Game.shard.name === "shard3" &&
      colony.name === home &&
      colony.memory.raid35?.started &&
      colony.memory.raid35.phase !== "complete"
    )
      new Raid35Overlord(colony);
  }

  constructor(colony: Colony) {
    super(colony, "raid35", OverlordPriority.offense.siege);
    this.haulers = this.zerg(carrier.role);
    this.rangers = this.zerg(ranger.role, { notifyWhenAttacked: false });
  }

  private block(reason: string) {
    this.memory.phase = "blocked";
    this.memory.reason = reason;
  }

  private observe(room: Room) {
    const m = this.memory;
    m.seen = Game.time;
    if (room.controller?.owner?.username !== owner) {
      this.block("owner changed");
      return;
    }
    if (room.controller.safeMode) {
      m.safeUntil = Game.time + room.controller.safeMode;
      this.block("safe mode");
      return;
    }
    const structures = room.find(FIND_HOSTILE_STRUCTURES);
    const towers = structures.filter((s) => s.structureType === STRUCTURE_TOWER);
    const spawn = structures.find((s) => s.structureType === STRUCTURE_SPAWN);
    const tower = towers[0];
    if (!tower && m.tower) m.towerDownAt = Game.time;
    m.tower = tower?.hits ?? 0;
    m.towerEnergy = tower?.store.energy ?? 0;
    m.spawn = spawn?.hits ?? 0;
    m.storage = room.storage?.store.energy ?? 0;
    if (towers.length > 1) {
      this.block("multiple towers");
      return;
    }
    const objective = tower ?? spawn;
    if (
      objective &&
      (objective.owner.username !== owner ||
        structures.some(
          (s) => s.structureType === STRUCTURE_RAMPART && s.pos.isEqualTo(objective.pos),
        ))
    ) {
      this.block("protected target");
      return;
    }
    delete m.reason;
    m.phase = tower ? "tower" : spawn ? "spawn" : "haul";
    if (!objective) {
      m.clearedAt ??= Game.time;
      this.loot = energySources(room, owner);
      m.remaining = this.loot.reduce((total, item) => total + energyAt(item), 0);
      m.firstStock ??= m.remaining;
      // Only a visible, empty room can end collection. No vision keeps the last order.
      if (!m.remaining) m.phase = "return";
    }
    return objective;
  }

  private objective?: Structure;

  init() {
    const m = this.memory;
    if (!m.started || m.phase === "complete") return;
    m.haulers = this.haulers.length;
    m.inTransit = this.haulers.reduce((total, h) => total + h.creep.store.energy, 0);
    if (m.phase === "blocked" && !m.safeUntil) return;
    if (m.safeUntil && Game.time >= m.safeUntil && m.reason === "safe mode") {
      delete m.safeUntil;
      delete m.reason;
      m.phase = m.clearedAt ? "haul" : "mobilize";
    }
    this.loot = [];
    const room = Game.rooms[target];
    this.objective = room ? this.observe(room) : undefined;
    this.planHaul();
    if (m.phase === "blocked" || m.phase === "haul" || m.phase === "return") return;
    if (this.rangers.length) {
      const unit = this.rangers[0].creep;
      if (m.unit !== unit.id) {
        m.unit = unit.id;
        m.attempts = (m.attempts ?? 0) + 1;
      }
      return;
    }
    if ((m.attempts ?? 0) >= 2) {
      this.block("assault limit");
      return;
    }
    m.phase = "mobilize";
    const donor = Overmind.colonies.E38N46;
    if (
      !donor?.hatchery ||
      !donor.evolutionChamber ||
      donor.defcon ||
      donor.state.bootstrapping ||
      donor.room.energyCapacityAvailable < 5500 ||
      (donor.storage?.store.energy ?? 0) < 7500 ||
      !(donor.assets[healer] >= 510 && donor.assets[ranged] >= 60)
    )
      return;
    donor.hatchery.enqueue({ setup: ranger, overlord: this, priority: this.priority });
  }

  private fight(unit: Zerg) {
    const c = unit.creep,
      m = this.memory;
    if (c.spawning) return;
    if (m.phase === "blocked" || m.phase === "complete" || m.phase === "return") {
      if (c.hits < c.hitsMax) c.heal(c);
      if (c.room.name === home) this.retire(c);
      else travel(c, true);
      return;
    }
    if (c.room.name === "E38N46") {
      if (unit.needsBoosts) {
        m.phase = "boost";
        if (!unit.hasValidTask) this.handleBoosting(unit);
        unit.run();
        return;
      }
      if (unit.boostCounts[healer] !== 17) {
        this.block("incomplete healing boost");
        return;
      }
      if (!Game.rooms[target] && m.phase !== "haul") m.phase = "march";
    }
    if (unit.memory?.task?.name === "getBoosted") unit.task = null;
    if ((c.room.name === target && m.phase !== "haul") || c.hits < c.hitsMax) c.heal(c);
    if (c.room.name !== target) {
      travel(c);
      return;
    }
    const objective = this.objective;
    if (!objective) {
      // Keep the storage access tiles open while maintaining vision for the first convoy.
      const post = new RoomPosition(20, 26, target);
      if (!c.pos.inRangeTo(post, 1)) walk(c, post, 1);
      return;
    }
    if (c.pos.inRangeTo(objective, 3)) c.rangedAttack(objective);
    else walk(c, objective.pos, 3);
  }

  private get staging() {
    const phase = this.memory.phase;
    return phase === "march" || phase === "tower" || phase === "spawn";
  }

  private planHaul() {
    const m = this.memory,
      c = this.colony;
    const firstWave = this.staging;
    if (!firstWave && m.phase !== "haul") return;
    if (
      !c.hatchery ||
      c.state.bootstrapping ||
      c.defcon ||
      !c.storage ||
      c.storage.store.energy < 10000 ||
      c.storage.store.getFreeCapacity() < (m.inTransit ?? 0) + capacity ||
      Game.cpu.bucket < 500 ||
      c.room.energyCapacityAvailable < 2500
    )
      return;
    const fleet = Game.cpu.bucket >= 2000 ? 8 : Game.cpu.bucket >= 1000 ? 5 : 2;
    const wanted = firstWave ? 1 : Math.min(fleet, Math.ceil((m.remaining ?? 0) / capacity));
    const available = this.haulers.filter(
      (h) =>
        h.spawning ||
        (h.ticksToLive ?? CREEP_LIFE_TIME) > roundTrip ||
        (!h.creep.store.energy && h.room.name !== home),
    ).length;
    // Do not keep replacing convoys lost en route.
    if (
      m.clearedAt &&
      Game.time - (m.lastPickup ?? m.clearedAt) > 2200 &&
      !m.inTransit &&
      this.haulers.length
    ) {
      this.block("no pickup for 2200 ticks");
      return;
    }
    if (available < wanted)
      c.hatchery.enqueue({
        setup: carrier,
        overlord: this,
        priority: OverlordPriority.outpostDefense.guard + 1,
      });
  }

  private unload(c: Creep) {
    const sink = [this.colony.storage, this.colony.terminal].find(
      (s) => s && s.store.getFreeCapacity() > 0,
    );
    if (!sink) return;
    if (!c.pos.isNearTo(sink)) walk(c, sink.pos, 1);
    else if (c.transfer(sink, RESOURCE_ENERGY) === OK) {
      // An OK intent can still lose a race for capacity. Count the observed change next tick.
      c.memory.raidDeposit = c.store.energy;
    }
  }

  private retire(c: Creep) {
    const spawn = c.pos.findClosestByRange(this.colony.spawns);
    if (!spawn) return;
    if (c.pos.isNearTo(spawn)) spawn.recycleCreep(c);
    else walk(c, spawn.pos, 1);
  }

  private haul(c: Creep) {
    if (c.spawning) return;
    const m = this.memory,
      cargo = c.store.energy,
      ttl = c.ticksToLive ?? CREEP_LIFE_TIME;
    if (c.memory.raidDeposit !== undefined) {
      const amount = c.memory.raidDeposit - cargo;
      delete c.memory.raidDeposit;
      if (amount > 0) {
        m.delivered = (m.delivered ?? 0) + amount;
        m.lastDelivery = Game.time;
        if (!cargo) m.trips = (m.trips ?? 0) + 1;
      }
    }
    const staging = this.staging;
    const recall = m.phase !== "haul" && !staging;
    if (c.room.name === home) {
      if (cargo) {
        this.unload(c);
        return;
      }
      if (recall || (ttl < roundTrip && !c.memory.raidDeparting)) {
        this.retire(c);
        return;
      }
      if ((this.colony.storage?.store.getFreeCapacity() ?? 0) < capacity) return;
      c.memory.raidDeparting = true;
    } else {
      delete c.memory.raidDeparting;
    }
    if (
      recall ||
      (cargo && c.room.name !== target) ||
      ttl <= returnReserve ||
      (staging && c.room.name === target)
    ) {
      travel(c, true);
      return;
    }
    if (c.room.name !== target) {
      if (staging && c.room.name === "E35N44") {
        const rally = new RoomPosition(21, 45, "E35N44");
        if (!c.pos.inRangeTo(rally, 1)) walk(c, rally, 1);
      } else travel(c);
      return;
    }
    if (!c.store.getFreeCapacity() || !this.loot.length) {
      travel(c, true);
      return;
    }
    // Nearby extensions first within a priority class. Avoid crisscrossing the bunker.
    const index = closestPickup(c.pos, this.loot);
    const item = this.loot[index];
    if (!c.pos.isNearTo(item)) {
      walk(c, item.pos, 1);
      return;
    }
    const result = "amount" in item ? c.pickup(item) : c.withdraw(item, RESOURCE_ENERGY);
    if (result === ERR_NOT_OWNER) {
      this.block("protected stores");
      return;
    }
    if (result === OK) {
      m.lastPickup = Game.time;
      // Reserve a small pickup for this creep until the end of the tick.
      if (energyAt(item) <= c.store.getFreeCapacity()) this.loot.splice(index, 1);
    }
  }

  run() {
    const m = this.memory;
    for (const unit of this.rangers) this.fight(unit);
    for (const unit of this.haulers) this.haul(unit.creep);
    if (m.phase === "return" && !this.haulers.length && !this.rangers.length) {
      m.completedAt = Game.time;
      m.phase = "complete";
    }
  }
}
