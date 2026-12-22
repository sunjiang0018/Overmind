import { Roles, Setups } from "../../creepSetups/setups";
import { getRoomDrops, getRoomRuins, getRoomTombstones } from "../../game/Room";
import { isTerminalReady, sendTerminalResources } from "../../game/Structures";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { canWorkKeeperSite } from "../../strategy/keeperMining";
import type { Zerg } from "../../zerg/Zerg";
import { KEEPER_OUTPOST, mineralOutpost } from "../../~settings";
import { ExtractorOverlord } from "./extractor";

// Allow for traffic and replacement spawns on the longer K route.
const unboostedTripTicks = 525;
const boostWaitTicks = 35;
type Pickup = StructureContainer | Resource | Tombstone | Ruin;

/** One mining post and a dedicated carrier. Keep the patrol until the final delivery settles. */
export class RotatingMineralOverlord extends ExtractorOverlord {
  private carriers = this.zerg(Roles.transport);
  private pickups: Pickup[] = [];

  private get site() {
    return mineralOutpost(this.pos.roomName)!;
  }

  private get batch(): NonNullable<RoomMemory["mineralBatch"]> {
    const memory = (Memory.rooms[this.pos.roomName] ??= {});
    return (memory.mineralBatch ??= {
      remaining: 0,
      awaitingPickup: 0,
      inTransit: 0,
      delivered: 0,
    });
  }

  private get closing() {
    return this.batch.stopAt !== undefined && Game.time >= this.batch.stopAt;
  }

  private prepareBoost(unit: Zerg) {
    const batch = this.batch;
    if (
      !unit.spawning ||
      !batch.stopAt ||
      batch.stopAt - Game.time < 650 ||
      unit.memory.needBoosts?.length
    )
      return;
    batch.haulStartedAt ??= Game.time;
    const parts = unit.bodypartCounts[CARRY];
    const capacity = parts * CARRY_CAPACITY;
    const pending = batch.remaining + batch.awaitingPickup;
    if (!parts || pending <= capacity || !this.colony.evolutionChamber) return;
    // Allow for the first miner to arrive before measuring delivered throughput.
    const observed =
      batch.delivered >= 4 * capacity
        ? ((Game.time - batch.haulStartedAt) * capacity) / batch.delivered
        : 0;
    const estimate = Math.ceil(pending / capacity) * Math.max(unboostedTripTicks, observed);
    if (Game.time + estimate <= batch.stopAt) return;

    const boost = RESOURCE_KEANIUM_HYDRIDE;
    const { storage, terminal } = this.colony;
    const local = (storage?.store[boost] ?? 0) + (terminal?.store[boost] ?? 0);
    const missing = parts * LAB_BOOST_MINERAL - local;
    if (missing <= 0) {
      unit.memory.needBoosts = [boost];
      return;
    }
    // Request a complete set from the other colony, then wait for confirmed stock.
    const donor = Game.rooms[KEEPER_OUTPOST.defense]?.terminal;
    const amount = Math.max(TERMINAL_MIN_SEND, missing);
    if (
      donor &&
      terminal &&
      isTerminalReady(donor) &&
      donor.store[boost] >= amount &&
      terminal.store.getFreeCapacity() >= amount
    )
      sendTerminalResources(donor, boost, amount, this.colony.name, "K haul");
  }

  preInit() {
    for (const unit of this.carriers) this.prepareBoost(unit);
    super.preInit();
  }

  private observe() {
    const batch = this.batch;
    this.pickups = [];
    batch.inTransit = 0;
    for (const unit of [...this.drones, ...this.carriers]) {
      const load = unit.store[this.site.resource] ?? 0;
      batch.inTransit += load;
      // Transfer intents only take effect on the next tick. Count partial unloads too.
      const deposit = unit.memory.mineralDeposit ?? unit.memory.oxygenDeposit;
      if (deposit !== undefined) {
        batch.delivered += Math.max(0, deposit - load);
        delete unit.memory.mineralDeposit;
        delete unit.memory.oxygenDeposit;
      }
    }

    const { room, mineral, container } = this;
    if (!room || !mineral || mineral.mineralType !== this.site.resource) return false;
    batch.observedAt = Game.time;
    batch.remaining = mineral.mineralAmount;
    if (!batch.remaining) {
      if (mineral.ticksToRegeneration)
        batch.regeneratesAt = Game.time + mineral.ticksToRegeneration;
      else batch.regeneratesAt ??= Game.time + MINERAL_REGEN_TIME;
    }
    const loose = [
      ...(getRoomDrops(room)[this.site.resource] ?? []),
      ...getRoomTombstones(room).filter((t) => t.store[this.site.resource]),
      ...getRoomRuins(room).filter((r) => r.store[this.site.resource]),
    ].filter((item) => this.pos.inRangeTo(item, 7));
    this.pickups.push(...loose);
    if (container?.store[this.site.resource]) this.pickups.push(container);
    batch.awaitingPickup = this.pickups.reduce(
      (sum, item) => sum + ("amount" in item ? item.amount : item.store[this.site.resource]),
      0,
    );
    return true;
  }

  init() {
    if (!this.observe()) return;
    const batch = this.batch;
    if ((this.closing || !batch.remaining) && !batch.awaitingPickup && !batch.inTransit) {
      batch.completedAt = Game.time;
      Overmind.shouldBuild = true;
      return;
    }
    if (!canWorkKeeperSite(this.pos)) return;
    const mining = !this.closing && batch.remaining > 0 && this.extractor && this.container;
    // The K road takes almost a third of a miner's life including spawn time.
    // Start the next shift on the road before the old one retires, except near shutdown.
    const replaceEarly =
      batch.stopAt !== undefined && batch.stopAt - Game.time > 650 && batch.remaining > 2400;
    if (mining)
      this.wishlist(1, Setups.drones.extractor, {
        priority: OverlordPriority.remoteSKRoom.firstMineral,
        noLifetimeFilter: !replaceEarly,
        prespawn: 170,
      });
    if (mining || batch.awaitingPickup)
      this.wishlist(1, Setups.transporters.default, {
        priority: OverlordPriority.ownedRoom.transport + 1,
        noLifetimeFilter: !replaceEarly,
        prespawn: 100,
      });
  }

  private returnHome(unit: Zerg, recycle = false) {
    const load = unit.store[this.site.resource];
    if (load) {
      const sink = [this.colony.terminal, this.colony.storage].find((s) =>
        s?.store.getFreeCapacity(),
      );
      if (sink) {
        if (!unit.pos.isNearTo(sink)) unit.goTo(sink, { range: 1 });
        else if (unit.transfer(sink, this.site.resource) === OK) unit.memory.mineralDeposit = load;
        return;
      }
    }
    const spawn = this.colony.spawns[0];
    if (recycle && spawn && !load) {
      if (unit.pos.isNearTo(spawn)) spawn.recycleCreep(unit.creep);
      else unit.goTo(spawn, { range: 1 });
    } else if (!unit.safelyInRoom(this.colony.name)) unit.goToRoom(this.colony.name);
  }

  private mine(unit: Zerg, safe: boolean) {
    if (unit.spawning) return;
    const { container, mineral, extractor } = this;
    if (unit.store[this.site.resource] && container && unit.pos.isNearTo(container)) {
      // A movement intent can run alongside the previous tick's harvest transfer.
      unit.transfer(container, this.site.resource);
      if (!safe) unit.goToRoom(this.colony.name);
      return;
    }
    if (!safe || !container || !mineral || !extractor || unit.store[this.site.resource]) {
      return this.returnHome(unit);
    }
    if (this.closing || !mineral.mineralAmount) {
      this.returnHome(unit, true);
    } else if (!unit.pos.isEqualTo(container.pos)) {
      const occupied = this.drones.some(
        (other) => other !== unit && other.pos.isEqualTo(container.pos),
      );
      unit.goTo(container, { range: occupied ? 1 : 0, pathOpts: { avoidSK: true } });
    } else if (
      !extractor.cooldown &&
      (unit.ticksToLive ?? CREEP_LIFE_TIME) > 1 &&
      container.store.getFreeCapacity() >=
        Math.min(mineral.mineralAmount, unit.getActiveBodyparts(WORK) * HARVEST_MINERAL_POWER)
    ) {
      // A harvest settles next tick. Leave time and space for the full transfer.
      unit.harvest(mineral);
    }
  }

  private haul(unit: Zerg, safe: boolean) {
    if (unit.spawning) return;
    const ttl = unit.ticksToLive ?? CREEP_LIFE_TIME;
    const atSite = unit.pos.roomName === this.pos.roomName;
    const atHome = unit.pos.roomName === this.colony.name;
    const done =
      safe &&
      (this.closing || !this.batch.remaining) &&
      !this.pickups.length &&
      !this.drones.some((drone) => drone.store[this.site.resource]);
    if (unit.memory.needBoosts?.length) {
      if (
        atHome &&
        !this.closing &&
        !done &&
        ttl > CREEP_LIFE_TIME - boostWaitTicks &&
        unit.needsBoosts
      ) {
        if (!unit.hasValidTask) this.handleBoosting(unit);
        unit.run();
        return;
      }
      unit.memory.needBoosts = [];
    }
    if (unit.memory.task?.name === "getBoosted") unit.task = null;
    const shortLife =
      ttl < this.site.returnTicks + (atHome ? Math.min(this.site.returnTicks, 200) : 0);
    if (
      !safe ||
      done ||
      shortLife ||
      !unit.store.getFreeCapacity() ||
      (!atSite && unit.store[this.site.resource])
    ) {
      return this.returnHome(unit, shortLife || done);
    }
    const target = this.pickups[0];
    if (!target) {
      if (this.container && !unit.pos.isNearTo(this.container))
        unit.goTo(this.container, { range: 1 });
      return;
    }
    if (!unit.pos.isNearTo(target)) unit.goTo(target, { range: 1, pathOpts: { avoidSK: true } });
    else if ("amount" in target) unit.pickup(target);
    else unit.withdraw(target, this.site.resource);
  }

  run() {
    const safe =
      !!this.room &&
      this.mineral?.mineralType === this.site.resource &&
      canWorkKeeperSite(this.pos);
    if (safe && !this.closing && this.batch.remaining && !this.container && Game.time % 15 === 2)
      this.buildOutputIfNeeded();
    for (const drone of this.drones) this.mine(drone, safe);
    for (const carrier of this.carriers) this.haul(carrier, safe);
  }
}
