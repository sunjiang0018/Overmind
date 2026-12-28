import { getRoomObjectRef } from "../../game/RoomObject";
import { getRoomRuins } from "../../game/Room";
import { roomPositionFindClosestByMultiRoomRange } from "../../game/RoomPosition";
import { Colony } from "../../Colony";
import type { CreepSetup } from "../../creepSetups/CreepSetup";
import { MEM } from "../../memory/MemoryKeys";
import type { DirectiveHaul } from "../../directives/resource/haul";
import { log } from "../../console/log";
import { Roles, Setups } from "../../creepSetups/setups";
import {
  isAnyZerg,
  isDirective,
  isResource,
  isRuin,
  isTombstone,
} from "../../declarations/typeGuards";
import {
  ALL_RESOURCE_TYPE_ERROR,
  BufferTarget,
  LogisticsRequest,
  type MineRoute,
} from "../../logistics/LogisticsNetwork";
import { Pathing } from "../../movement/Pathing";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canWorkKeeperSite } from "../../strategy/keeperMining";
import { TaskCollectMine } from "../../tasks/instances/collectMine";
import { Tasks } from "../../tasks/Tasks";
import { Zerg } from "../../zerg/Zerg";
import { isRemoteMiningPaused, isManagedKeeperRoom } from "../../~settings";
import { DEFAULT_PRESPAWN, Overlord, OverlordMemory } from "../Overlord";
import { compact, sum, sumBy } from "es-toolkit";

export interface TransportOverlordMemory extends OverlordMemory {
  transporterSaturation: number;
}

const getDefaultTransportOverlordMemory: () => TransportOverlordMemory = () => ({
  transporterSaturation: 0.1,
});

/**
 * The transport overlord handles energy transport throughout a colony
 */
@profile
export class TransportOverlord extends Overlord {
  memory: TransportOverlordMemory;

  transporters: Zerg[];
  private normalFleet = 0;

  constructor(colony: Colony, priority = OverlordPriority.ownedRoom.transport) {
    super(colony, "logistics", priority, getDefaultTransportOverlordMemory);
    this.transporters = this.zerg(Roles.transport);
  }

  private get ruinOrders(): DirectiveHaul[] {
    return (Overmind.overseer.getDirectivesOfType("haul") as DirectiveHaul[]).filter(
      (order) =>
        order.memory.roomRuinHaulers &&
        !order.overlords.haul.isSuspended &&
        (order.colony === this.colony
          ? order.totalResources > 0
          : order.memory.energyAssist?.colony === this.colony.name && order.hasAssistEnergy),
    );
  }

  /**
   * Returns the total number of CARRY bodyparts needed to fully saturate all energy sources in the colony
   */
  private neededTransportPower(): number {
    if (
      !this.colony.storage &&
      !(this.colony.hatchery && this.colony.hatchery.batteries.length > 0) &&
      !this.colony.upgradeSite.battery
    ) {
      return 0;
    }

    let transportPower = 0;
    const scaling = 2; // this.colony.stage == ColonyStage.Larva ? 1.5 : 2.0; // aggregate round-trip multiplier

    // Add contributions to transport power from hauling energy from mining sites
    for (const flagName in this.colony.miningSites) {
      const miningOverlord = this.colony.miningSites[flagName].overlords.mine;
      if (!miningOverlord.isSuspended && miningOverlord.miners.length > 0) {
        // Only count sites which have a container output and which have at least one miner present
        // (this helps in difficult "rebooting" situations)
        if ((miningOverlord.container && !miningOverlord.link) || miningOverlord.allowDropMining) {
          transportPower += miningOverlord.energyPerTick * scaling * miningOverlord.distance;
        }
      }
    }

    // Add transport power needed to move to upgradeSite
    if (this.colony.upgradeSite.battery) {
      const site = this.colony.upgradeSite;
      const workToSupply = this.colony.prioritizesController
        ? Math.min(
            site.upgradePowerNeeded,
            sumBy(site.overlord.upgraders, (u) => u.getActiveBodyparts(WORK)),
          )
        : site.upgradePowerNeeded;
      transportPower +=
        UPGRADE_CONTROLLER_POWER *
        workToSupply *
        scaling *
        (Pathing.distance(this.colony.pos, this.colony.upgradeSite.battery.pos) || 0);
    }

    if (this.colony.state.lowPowerMode) {
      // Reduce needed transporters when colony is in low power mode
      transportPower *= 0.5;
    }

    return transportPower / CARRY_CAPACITY;
  }

  private ruinFleetLimit(setup: CreepSetup, normalFleet: number, order: DirectiveHaul): number {
    const home = this.colony;
    const assist = order.memory.energyAssist!;
    if (!home.spawns.length || home.upgradeSite.surplusEnergy < home.room.energyCapacityAvailable)
      return normalFleet;

    const body = setup.generateBody(home.room.energyCapacityAvailable);
    const spawnTicks = body.length * CREEP_SPAWN_TIME;
    const load = body.filter((part) => part === CARRY).length * CARRY_CAPACITY;
    const distance = Pathing.distance(home.pos, order.pos) ?? Infinity;
    if (!load || (assist.energyUntil ?? 0) - Game.time <= spawnTicks + distance) return normalFleet;

    // Reserve 5% for bursts. Count every other role this hatchery replaces, including units sent to other colonies.
    let available = 0.95 * home.spawns.length;
    for (const creep of Object.values(Game.creeps)) {
      if ((creep.memory.data?.origin ?? creep.memory[MEM.COLONY]) !== home.name) continue;
      if (creep.memory[MEM.OVERLORD] === this.ref && creep.memory.role === Roles.transport)
        continue;
      const life = creep.body.some((part) => part.type === CLAIM)
        ? CREEP_CLAIM_LIFE_TIME
        : CREEP_LIFE_TIME;
      available -= (creep.body.length * CREEP_SPAWN_TIME) / (life - DEFAULT_PRESPAWN);
    }
    const sustainable = Math.floor((available * (CREEP_LIFE_TIME - DEFAULT_PRESPAWN)) / spawnTicks);
    const room = Game.rooms[order.pos.roomName];
    const recoverableEnergy = room
      ? sumBy(getRoomRuins(room), (ruin) =>
          ruin.ticksToDecay > spawnTicks + distance ? ruin.store.energy || 0 : 0,
        )
      : (assist.energyRemaining ?? 0);
    const remainingLoads = Math.floor(recoverableEnergy / load);
    return Math.max(normalFleet, Math.min(sustainable, normalFleet + remainingLoads));
  }

  private get hasCappedFleet(): boolean {
    return this.colony.name === "E38N46" && Game.shard.name === "shard3";
  }

  init() {
    const ROAD_COVERAGE_THRESHOLD = 0.75; // switch from 1:1 to 2:1 transporters above this coverage threshold
    const setup =
      this.colony.roomPlanner.roadPlanner.roadCoverage < ROAD_COVERAGE_THRESHOLD
        ? Setups.transporters.early
        : Setups.transporters.default;

    const transportPowerEach = setup.getBodyPotential(CARRY, this.colony);
    const neededTransportPower = this.neededTransportPower();

    const currentTransportPower = sumBy(this.transporters, (t) => t.bodypartCounts[CARRY]);
    this.memory.transporterSaturation = currentTransportPower / neededTransportPower;

    const estimatedFleet = Math.ceil((1.2 * neededTransportPower) / transportPowerEach + 0.1);
    const recoveryFleet = this.colony.prioritizesEnergyIncome ? 2 : 0;
    const normalFleet = this.hasCappedFleet
      ? Math.min(estimatedFleet, 4)
      : Math.max(estimatedFleet, recoveryFleet);
    this.normalFleet = normalFleet;
    if (recoveryFleet) {
      const viable = this.lifetimeFilter(this.transporters).length;
      if (viable < recoveryFleet) {
        this.wishlist(recoveryFleet, setup, {
          priority:
            viable === 0
              ? OverlordPriority.ownedRoom.firstTransport
              : OverlordPriority.ownedRoom.recoveryTransport,
          spawnOneAtATime: true,
        });
        return;
      }
    }
    const orders = this.ruinOrders;
    let numTransporters = normalFleet;
    const spareCapacityOrders: DirectiveHaul[] = [];
    for (const order of orders) {
      if (order.colony === this.colony) {
        numTransporters = Math.max(numTransporters, order.memory.roomRuinHaulers!);
      } else if (order.memory.energyAssist?.useSpareSpawnCapacity) {
        spareCapacityOrders.push(order);
      } else {
        numTransporters = Math.max(
          numTransporters,
          normalFleet + order.memory.energyAssist!.extraTransporters,
        );
      }
    }

    if (this.transporters.length == 0) {
      this.wishlist(numTransporters, setup, {
        priority: OverlordPriority.ownedRoom.firstTransport,
      });
    } else if (
      spareCapacityOrders.length > 0 &&
      this.lifetimeFilter(this.transporters).length >= numTransporters
    ) {
      const target = Math.max(
        numTransporters,
        ...spareCapacityOrders.map((order) => this.ruinFleetLimit(setup, normalFleet, order)),
      );
      this.wishlist(target, setup, {
        priority: OverlordPriority.tasks.haul,
        spawnOneAtATime: true,
      });
    } else {
      this.wishlist(numTransporters, setup);
    }
  }

  private supplyWithoutStorage(transporter: Zerg): boolean {
    if (this.colony.storage || !transporter.store.energy) return false;

    const spawnTargets = [...this.colony.spawns, ...this.colony.extensions].filter(
      (target) => target.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
    );
    const workers = this.colony.creeps.filter(
      (creep) =>
        !creep.spawning &&
        creep.pos.roomName == this.colony.name &&
        [Roles.worker, Roles.pioneer, Roles.upgrader].includes(creep.memory.role) &&
        creep.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
        creep.store.energy < 25 * creep.getActiveBodyparts(WORK),
    );
    const targets: (StructureSpawn | StructureExtension | Creep)[] =
      spawnTargets.length > 0 ? spawnTargets : workers;
    const target = roomPositionFindClosestByMultiRoomRange(transporter.pos, targets);
    if (!target) return false;
    transporter.task = Tasks.transfer(target, RESOURCE_ENERGY);
    return true;
  }

  /** Factory orders are bounded batches. Never dump a whole carry or empty a staged ingredient. */
  private haulFactory(
    truck: Zerg,
    factory: StructureFactory,
    resource: ResourceConstant,
    amount: number,
    pickupRef: string,
  ): boolean {
    const space = truck.store.getFreeCapacity();
    if (amount > 0) {
      const carried = truck.store[resource] || 0;
      const source = this.colony.logisticsNetwork.buffers.find((buffer) => buffer.id === pickupRef);
      const take = Math.min(space, Math.max(0, amount - carried), source?.store[resource] || 0);
      const deliver = Math.min(amount, carried + take);
      if (!deliver) return false;
      const transfer = Tasks.transfer(factory, resource, deliver);
      truck.task =
        source && take ? transfer.fork(Tasks.withdraw(source, resource, take)) : transfer;
    } else {
      const buffers = this.colony.logisticsNetwork.buffers;
      const destination =
        buffers.find((buffer) => buffer.store.getFreeCapacity() >= Math.min(space, -amount)) ??
        buffers.find((buffer) => buffer.store.getFreeCapacity() > 0);
      if (!destination || !space) return false;
      const take = Math.min(-amount, space, destination.store.getFreeCapacity());
      truck.task = Tasks.transfer(destination, resource, take).fork(
        Tasks.withdraw(factory, resource, take),
      );
    }
    return true;
  }

  private handleTransporter(
    transporter: Zerg,
    request: LogisticsRequest | undefined,
    route?: MineRoute,
  ) {
    if ((!request || request.resourceType == RESOURCE_ENERGY) && transporter.hasMineralsInCarry) {
      const buffers = compact([this.colony.storage, this.colony.terminal]).filter(
        (buffer) => buffer.store.getFreeCapacity() > 0,
      );
      const delivery = request && request.amount > 0 ? request.target : undefined;
      const deposit =
        buffers.find((buffer) => buffer === delivery) ??
        roomPositionFindClosestByMultiRoomRange(transporter.pos, buffers);
      if (deposit) {
        transporter.task = Tasks.transferAll(deposit, !!delivery && deposit !== delivery);
        if (request) this.colony.logisticsNetwork.invalidateCache(transporter, request);
        return;
      }
    }
    if (request?.mine) {
      const storage = this.colony.storage;
      if (route && storage) {
        const pickup = Tasks.transferAll(storage).fork(
          new TaskCollectMine(request.mine.container, route.dQ),
        );
        transporter.task =
          route.targetRef == storage.id ? pickup.fork(Tasks.transferAll(storage)) : pickup;
      } else {
        this.handleTransporter(transporter, undefined);
      }
      return;
    }
    if (request) {
      const choices = this.colony.logisticsNetwork.bufferChoices(transporter, request);
      // Break equal rates in favor of the last buffer.
      let bestChoice: (typeof choices)[number] | undefined;
      let bestRate = -Infinity;
      for (const choice of choices) {
        const rate = (request.multiplier * choice.dQ) / Math.max(choice.dt, 0.5);
        if (rate >= bestRate) {
          bestChoice = choice;
          bestRate = rate;
        }
      }
      const amount = this.colony.logisticsNetwork.predictedRequestAmount(transporter, request);
      if (amount == 0 || !bestChoice || bestChoice.dQ <= 0) {
        // A listed request may already be covered, or have no available resources/capacity.
        // Finish carrying resources home instead of parking with a full load or visiting an empty buffer.
        this.handleTransporter(transporter, undefined);
        this.colony.logisticsNetwork.invalidateCache(transporter, request);
        return;
      }
      if (request.target === this.colony.factory && request.resourceType !== "all") {
        if (
          this.haulFactory(
            transporter,
            request.target,
            request.resourceType,
            amount,
            bestChoice.targetRef,
          )
        ) {
          // The factory is the second target of a supply trip and enters the target cache next tick.
          request.amount = 0;
        } else {
          this.handleTransporter(transporter, undefined);
        }
        this.colony.logisticsNetwork.invalidateCache(transporter, request);
        return;
      }
      let task = null;
      // Target is requesting input
      if (amount > 0) {
        if (isResource(request.target) || isTombstone(request.target) || isRuin(request.target)) {
          log.warning(
            `Improper logistics request: should not request input for resource or tombstone or ruin!`,
          );
          return;
        } else if (request.resourceType == "all") {
          log.error(`${this.print}: cannot request 'all' as input!`);
          return;
        } else if (isDirective(request.target)) {
          task = Tasks.drop(request.target, request.resourceType);
        } else if (isAnyZerg(request.target)) {
          task = Tasks.transfer(request.target.creep, request.resourceType);
        } else {
          task = Tasks.transfer(request.target, request.resourceType);
        }
        if (bestChoice.targetRef != getRoomObjectRef(request.target)) {
          // If we need to go to a buffer first to get more stuff
          const buffer = deref(bestChoice.targetRef) as BufferTarget;
          const shortage =
            "structureType" in request.target &&
            request.target.structureType === STRUCTURE_CONTAINER &&
            request.resourceType === RESOURCE_ENERGY
              ? Math.max(0, Math.ceil(amount - transporter.store.energy))
              : amount;
          const withdrawAmount = Math.min(
            buffer.store[request.resourceType] || 0,
            transporter.store.getCapacity() - sum(Object.values(transporter.store)),
            shortage,
          );
          if (withdrawAmount > 0)
            task = task.fork(Tasks.withdraw(buffer, request.resourceType, withdrawAmount));
          if (transporter.hasMineralsInCarry && request.resourceType == RESOURCE_ENERGY) {
            task = task.fork(Tasks.transferAll(buffer));
          }
        }
      }
      // Target is requesting output
      else if (amount < 0) {
        if (isResource(request.target)) {
          task = Tasks.pickup(request.target);
        } else {
          if (isDirective(request.target)) {
            log.error(`Directive ${request.target} cannot be used for output request`);
          } else if (isAnyZerg(request.target)) {
            log.error(
              `Zerg ${request.target} cannot be used for output request (WIP, maybe future)`,
            );
          } else {
            if (request.resourceType == "all") {
              if (isResource(request.target)) {
                log.error(this.print + ALL_RESOURCE_TYPE_ERROR);
                return;
              }
              task = Tasks.withdrawAll(request.target);
            } else {
              task = Tasks.withdraw(request.target, request.resourceType);
            }
          }
        }
        if (task && bestChoice.targetRef != getRoomObjectRef(request.target)) {
          // If we need to go to a buffer first to deposit stuff
          const buffer = deref(bestChoice.targetRef) as BufferTarget;
          task = task.fork(Tasks.transferAll(buffer));
        }
      } else {
        // console.log(`${transporter.name} chooses a store with 0 amount!`);
        transporter.park();
      }
      // Assign the task to the transporter
      transporter.task = task;
      this.colony.logisticsNetwork.invalidateCache(transporter, request);
    } else {
      if (this.supplyWithoutStorage(transporter)) return;
      // If nothing to do, put everything in a store structure
      if (transporter.store.getUsedCapacity() > 0) {
        const storage = this.colony.storage;
        if (storage && transporter.store.energy > 0 && storage.store.getFreeCapacity() > 0) {
          transporter.task = Tasks.transfer(storage);
        }
      } else {
        for (const order of this.ruinOrders) {
          if (order.colony !== this.colony && order.memory.energyAssist?.useSpareSpawnCapacity) {
            const localTrucks = this.transporters.filter((t) => !t.spawning && !t.memory.ruinHaul);
            if (localTrucks.length <= this.normalFleet) continue;
          }
          if (order.assignRuinTrip(transporter, this.colony)) return;
        }
        let parkingSpot = transporter.pos;
        if (this.colony.storage) {
          parkingSpot = this.colony.storage.pos;
        } else if (this.colony.roomPlanner.storagePos) {
          parkingSpot = this.colony.roomPlanner.storagePos;
        }
        transporter.park(parkingSpot);
      }
    }
    // console.log(JSON.stringify(transporter.memory.task));
  }

  /* Handles small transporters, which don't do well with the logisticsNetwork's stable matching system */
  private handleSmolTransporter(smolTransporter: Zerg) {
    const network = this.colony.logisticsNetwork;
    if (smolTransporter.memory.collectMoreEnergy) {
      const truck = smolTransporter;
      const hasRuinOrder = this.ruinOrders.some((order) => order.pos.roomName === truck.room.name);
      const next = network.nextEnergyPickup(truck, hasRuinOrder ? getRoomRuins(truck.room) : []);
      if (next) {
        // Re-evaluate after every pickup, including a partially stocked mine.
        if (next.mine) truck.task = new TaskCollectMine(next.mine.container);
        else if (isResource(next.target)) truck.task = Tasks.pickup(next.target);
        else truck.task = Tasks.withdraw(next.target, RESOURCE_ENERGY);
        return;
      }
      delete truck.memory.collectMoreEnergy;
      if (truck.store.energy && this.colony.storage?.store.getFreeCapacity()) {
        this.handleTransporter(truck, undefined);
        return;
      }
    }
    // Let the last idle truck cover an open home battery request before leaving the room.
    const protectBatteries =
      this.hasCappedFleet &&
      smolTransporter.pos.roomName === this.colony.name &&
      !smolTransporter.memory.ruinHaul &&
      !this.transporters.some(
        (other) =>
          other !== smolTransporter &&
          !other.spawning &&
          other.pos.roomName === this.colony.name &&
          !other.memory.task &&
          !other.memory.ruinHaul,
      );
    const { request: bestRequest, mineRoute } = network.bestDispatch(
      smolTransporter,
      protectBatteries,
    );
    const orderName = smolTransporter.memory.ruinHaul;
    if (orderName) {
      const order = this.ruinOrders.find((directive) => directive.name === orderName);
      if (
        order &&
        smolTransporter.pos.roomName === order.pos.roomName &&
        !smolTransporter.store.getUsedCapacity()
      ) {
        const recoverLocalCargo =
          bestRequest &&
          isTombstone(bestRequest.target) &&
          bestRequest.target.pos.roomName === order.pos.roomName &&
          network.predictedRequestAmount(smolTransporter, bestRequest) < 0;
        if (!recoverLocalCargo && order.assignRuinTrip(smolTransporter, this.colony)) return;
      }
      delete smolTransporter.memory.ruinHaul;
    }
    this.handleTransporter(smolTransporter, bestRequest, mineRoute);
  }

  private checkRemoteTrip(transporter: Zerg): void {
    const task = transporter.memory.task;
    const target = task?._target._pos;
    const life = transporter.ticksToLive ?? CREEP_LIFE_TIME;
    if (
      task?.name === "withdraw" &&
      (life < 50 || (task.data.amount ?? Infinity) < LINK_CAPACITY) &&
      task.data.resourceType === RESOURCE_ENERGY &&
      task._parent?.name === "transfer" &&
      target?.roomName === this.colony.name &&
      transporter.pos.roomName === this.colony.name &&
      (task._target.ref === this.colony.storage?.id ||
        task._target.ref === this.colony.terminal?.id)
    ) {
      const { ref, _pos: dest } = task._parent._target;
      // Another truck may have secured a full load while this truck walked back
      // to the warehouse. Reconsider only empty trucks about to take a small top-up.
      if (
        (task.data.amount ?? Infinity) < Math.min(LINK_CAPACITY, transporter.store.getCapacity()) &&
        task._parent.data.resourceType === RESOURCE_ENERGY &&
        ref === this.colony.upgradeSite.battery?.id &&
        !transporter.store.getUsedCapacity() &&
        Math.abs(transporter.pos.x - target.x) <= 1 &&
        Math.abs(transporter.pos.y - target.y) <= 1 &&
        this.colony.logisticsNetwork.upgradeRefillCovered(transporter, ref)
      ) {
        transporter.task = null;
      } else if (life < 50) {
        // At most 49 tiles separate two local positions, plus the withdrawal tick.
        const range = Math.max(
          Math.abs(dest.x - transporter.pos.x),
          Math.abs(dest.y - transporter.pos.y),
        );
        if (
          dest.roomName === this.colony.name &&
          life < Math.max(2, range + 1) &&
          (this.colony.upgradeSite.battery?.id === ref ||
            this.colony.hatchery?.batteries.some((battery) => battery.id === ref))
        ) {
          transporter.task = null;
        }
      }
    }
    // A pickup can outlive the patrol that made it safe. Keep any cargo already aboard.
    if (
      target &&
      isManagedKeeperRoom(target.roomName) &&
      !canWorkKeeperSite(derefRoomPosition(target))
    ) {
      transporter.task = null;
    }
    if (
      !transporter.memory.task &&
      (isRemoteMiningPaused(transporter.pos.roomName) || !canWorkKeeperSite(transporter.pos))
    ) {
      delete transporter.memory.collectMoreEnergy;
      transporter.task = Tasks.goToRoom(this.colony.name);
    }
  }

  run() {
    for (const transporter of this.transporters) this.checkRemoteTrip(transporter);
    this.autoRun(this.transporters, (transporter) => this.handleSmolTransporter(transporter));
  }
}
