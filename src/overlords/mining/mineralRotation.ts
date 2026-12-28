import { Roles, Setups } from "../../creepSetups/setups";
import {
  getRoomConstructionSites,
  getRoomDangerousHostiles,
  getRoomDangerousPlayerHostiles,
  getRoomDrops,
  getRoomRuins,
  getRoomTombstones,
} from "../../game/Room";
import {
  roomPositionAvailableNeighbors,
  roomPositionGetPositionsInRange,
} from "../../game/RoomPosition";
import { isTerminalReady, sendTerminalResources } from "../../game/Structures";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import {
  avoidMiningDanger,
  canWorkKeeperSite,
  shelterFromKeeper,
} from "../../strategy/keeperMining";
import type { Zerg } from "../../zerg/Zerg";
import { isRemoteMiningPaused, KEANIUM_OUTPOST, mineralOutpost } from "../../~settings";
import { ExtractorOverlord } from "./extractor";

// Allow for traffic and replacement spawns on the longer K route.
const unboostedTripTicks = 525;
const boostWaitTicks = 35;
type GuardedAccess = { mine: RoomPosition; haul: RoomPosition; obstacles: RoomPosition[] };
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
    const donor = Game.rooms[KEANIUM_OUTPOST.boostDonor]?.terminal;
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
    const mining =
      !this.closing &&
      batch.remaining > 0 &&
      this.extractor &&
      (this.container || this.site === KEANIUM_OUTPOST);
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
        // Until there is a buffer, the first carrier is part of the mining crew.
        priority:
          mining && !this.container && !this.carriers.length
            ? OverlordPriority.remoteSKRoom.firstMineral
            : OverlordPriority.ownedRoom.transport + 1,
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

  private get containerSite() {
    if (!this.room || this.container || this.site !== KEANIUM_OUTPOST) return;
    return getRoomConstructionSites(this.room).find(
      (site) => site.structureType === STRUCTURE_CONTAINER && this.pos.isNearTo(site),
    );
  }

  /** Spend extractor cooldowns on construction and upkeep without leaving the mining tile. */
  private maintainOutput(unit: Zerg, site?: ConstructionSite) {
    const box = this.container;
    if (!this.room || (!site && !box)) return;
    if (unit.store.energy) {
      if (site) unit.build(site);
      else if (box && box.hits < box.hitsMax) unit.repair(box);
      else if (box?.store.getFreeCapacity()) unit.transfer(box, RESOURCE_ENERGY);
      else unit.drop(RESOURCE_ENERGY);
      return;
    }
    if (!unit.store.getFreeCapacity() || (box && box.hitsMax - box.hits < CONTAINER_DECAY)) return;
    if (box?.store.energy) {
      unit.withdraw(box, RESOURCE_ENERGY);
      return;
    }
    const drop = getRoomDrops(this.room)[RESOURCE_ENERGY]?.find((d) => unit.pos.isNearTo(d));
    if (drop) unit.pickup(drop);
    else {
      const tomb = getRoomTombstones(this.room).find((t) => t.store.energy && unit.pos.isNearTo(t));
      if (tomb) unit.withdraw(tomb, RESOURCE_ENERGY);
    }
  }

  private mineBeforeContainer(unit: Zerg, mineral: Mineral, extractor: StructureExtractor) {
    const site = this.containerSite;
    if (site ? !unit.pos.isEqualTo(site.pos) : !unit.pos.isNearTo(mineral)) {
      unit.goTo(site ?? mineral, { range: site ? 0 : 1, pathOpts: { avoidSK: true } });
      return;
    }
    const carrier = this.carriers.find((c) => !c.spawning && unit.pos.isNearTo(c));
    if (unit.store.K && carrier?.store.getFreeCapacity()) {
      unit.transfer(carrier, RESOURCE_KEANIUM);
    } else if (
      !extractor.cooldown &&
      (unit.ticksToLive ?? CREEP_LIFE_TIME) > 1 &&
      unit.store.getFreeCapacity() >=
        Math.min(mineral.mineralAmount, unit.getActiveBodyparts(WORK) * HARVEST_MINERAL_POWER)
    ) {
      unit.harvest(mineral);
      return;
    } else if (unit.store.K && !unit.store.energy && !extractor.cooldown) {
      // The carrier already collects loose ore. Keep mining while it is on its way.
      unit.drop(RESOURCE_KEANIUM);
      return;
    }
    if (site && !unit.store.energy && carrier?.store.energy && unit.store.getFreeCapacity()) {
      carrier.transfer(unit, RESOURCE_ENERGY);
    } else if (site) this.maintainOutput(unit, site);
  }

  // A brief patrol gap should not undo the entire outbound trip. Keep the last crossing closed.
  private waitForPatrol(unit: Zerg) {
    const { stagingRoom } = KEANIUM_OUTPOST;
    const staging = Game.rooms[stagingRoom];
    if (
      this.site !== KEANIUM_OUTPOST ||
      this.closing ||
      !this.batch.remaining ||
      isRemoteMiningPaused(this.pos.roomName) ||
      unit.pos.roomName === this.pos.roomName ||
      unit.store.K ||
      (staging && getRoomDangerousHostiles(staging).length)
    )
      return this.returnHome(unit);
    if (!unit.safelyInRoom(stagingRoom))
      unit.goToRoom(stagingRoom, { pathOpts: { avoidSK: true } });
  }

  /** Use a neighboring tile when the patrol is holding a melee creep beside the container. */
  private guardedAccess(): GuardedAccess | undefined {
    if (this.site !== KEANIUM_OUTPOST || !this.room || !this.container) return;
    const [enemy] = getRoomDangerousPlayerHostiles(this.room);
    if (!enemy || !canWorkKeeperSite(this.pos, enemy)) return;
    if (
      this.drones.some((d) => d.pos.isNearTo(enemy)) ||
      this.carriers.some((c) => c.pos.isNearTo(enemy))
    )
      return;

    const box = this.container.pos;
    const mine = !box.isNearTo(enemy)
      ? box
      : roomPositionAvailableNeighbors(this.pos, true).find(
          (tile) => tile.isNearTo(box) && !tile.isNearTo(enemy),
        );
    if (!mine) return;
    const haul = roomPositionAvailableNeighbors(box, true).find(
      (tile) => !tile.isEqualTo(mine) && !tile.isEqualTo(this.pos) && !tile.isNearTo(enemy),
    );
    if (!haul) return;
    return { mine, haul, obstacles: roomPositionGetPositionsInRange(enemy.pos, 1, true, true) };
  }

  private mine(unit: Zerg, safe: boolean, access?: GuardedAccess) {
    if (unit.spawning) return;
    const { container, mineral, extractor } = this;
    const onShift =
      !this.closing && mineral?.mineralType === this.site.resource && mineral.mineralAmount > 0;
    if (unit.store[this.site.resource] && container && unit.pos.isNearTo(container)) {
      // A movement intent can run alongside the previous tick's harvest transfer.
      unit.transfer(container, this.site.resource);
      if (!safe && !(onShift && shelterFromKeeper(this.pos, unit))) unit.goToRoom(this.colony.name);
      return;
    }
    if (onShift && !access && unit.pos.roomName === this.pos.roomName) {
      if (!safe && shelterFromKeeper(this.pos, unit)) return;
      if (safe && unit.hits < unit.hitsMax && avoidMiningDanger(this.pos, unit)) return;
    }
    if (!safe) return this.waitForPatrol(unit);
    if (
      !container &&
      this.site === KEANIUM_OUTPOST &&
      mineral?.mineralAmount &&
      extractor &&
      !this.closing
    ) {
      return this.mineBeforeContainer(unit, mineral, extractor);
    }
    if (!container || !mineral || !extractor || unit.store[this.site.resource]) {
      return this.returnHome(unit);
    }
    const destination = access?.mine ?? container.pos;
    if (this.closing || !mineral.mineralAmount) {
      this.returnHome(unit, true);
    } else if (!unit.pos.isEqualTo(destination)) {
      const occupied = this.drones.some(
        (other) => other !== unit && other.pos.isEqualTo(destination),
      );
      unit.goTo(destination, {
        range: occupied ? 1 : 0,
        pathOpts: { avoidSK: true, obstacles: access?.obstacles },
      });
    } else if (
      this.site === KEANIUM_OUTPOST &&
      (unit.store.energy || (extractor.cooldown && container.hits < container.hitsMax))
    ) {
      this.maintainOutput(unit);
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

  private haul(unit: Zerg, safe: boolean, access?: GuardedAccess) {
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
      done ||
      shortLife ||
      !unit.store.getFreeCapacity() ||
      (!atSite && unit.store[this.site.resource])
    ) {
      return this.returnHome(unit, shortLife || done);
    }
    // Bring construction energy on the empty outbound leg, leaving space for the first ore.
    const site = this.containerSite;
    const storage = this.colony.storage;
    if (
      (site || (this.site === KEANIUM_OUTPOST && !this.room && !this.container)) &&
      !isRemoteMiningPaused(this.pos.roomName) &&
      !this.closing &&
      this.batch.remaining &&
      atHome &&
      !unit.store.energy &&
      storage?.store.energy
    ) {
      const amount = Math.min(
        Math.floor(unit.store.getFreeCapacity() / 2),
        storage.store.energy,
        site ? site.progressTotal - site.progress : CONSTRUCTION_COST[STRUCTURE_CONTAINER],
      );
      if (amount > 0) {
        if (!unit.pos.isNearTo(storage)) unit.goTo(storage, { range: 1 });
        else unit.withdraw(storage, RESOURCE_ENERGY, amount);
        return;
      }
    }
    if (!safe) return this.waitForPatrol(unit);
    if (access && !unit.pos.isEqualTo(access.haul)) {
      unit.goTo(access.haul, {
        range: 0,
        pathOpts: { avoidSK: true, obstacles: access.obstacles },
      });
      return;
    }
    if (
      this.site === KEANIUM_OUTPOST &&
      this.container &&
      unit.store.energy &&
      this.container.store.getFreeCapacity() &&
      unit.pos.isNearTo(this.container)
    ) {
      unit.transfer(this.container, RESOURCE_ENERGY);
      return;
    }
    const target = access ? this.pickups.find((item) => unit.pos.isNearTo(item)) : this.pickups[0];
    if (!target) {
      if (!this.container && this.site === KEANIUM_OUTPOST) {
        const miner = this.drones.find((d) => !d.spawning && d.pos.isNearTo(this.pos));
        const destination = miner ?? site ?? this.pos;
        const range = miner || site ? 1 : 2;
        if (!unit.pos.inRangeTo(destination, range))
          unit.goTo(destination, { range, pathOpts: { avoidSK: true } });
      } else if (this.container && !unit.pos.isNearTo(this.container))
        unit.goTo(this.container, { range: 1 });
      return;
    }
    if (!unit.pos.isNearTo(target)) unit.goTo(target, { range: 1, pathOpts: { avoidSK: true } });
    else if ("amount" in target) unit.pickup(target);
    else unit.withdraw(target, this.site.resource);
  }

  run() {
    const access = this.guardedAccess();
    const safe =
      !!this.room &&
      this.mineral?.mineralType === this.site.resource &&
      (!!access || canWorkKeeperSite(this.pos));
    if (safe && !this.closing && this.batch.remaining && !this.container && Game.time % 15 === 2)
      this.buildOutputIfNeeded();
    for (const drone of this.drones) this.mine(drone, safe, access);
    for (const carrier of this.carriers) this.haul(carrier, safe, access);
  }
}
