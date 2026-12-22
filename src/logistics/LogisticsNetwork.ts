import {
  chooseMineTrip,
  haulLifetime,
  minePickupPriority,
  mineWaitBudget,
  type MineStock,
  type MineArrival,
} from "./minePickup";
import { getStoreContents } from "../game/Structures";
import { getRoomTombstones } from "../game/Room";
import { getRoomObjectRef, getTargetedBy } from "../game/RoomObject";
import {
  getRoomPositionPrint,
  getRoomPositionPrintPlain,
  roomPositionGetMultiRoomRangeTo,
} from "../game/RoomPosition";

import columnify from "columnify";
import { Matcher } from "../algorithms/galeShapley";
import { Colony } from "../Colony";
import { log } from "../console/log";
import { Roles } from "../creepSetups/setups";
import {
  isAnyZerg,
  isDirective,
  isResource,
  isRuin,
  isTombstone,
} from "../declarations/typeGuards";
import { DirectiveDrop } from "../directives/logistics/drop";
import { Mem } from "../memory/Memory";
import { Pathing } from "../movement/Pathing";
import { profile } from "../profiler/decorator";
import { canWorkKeeperSite } from "../strategy/keeperMining";
import { isRemoteMiningPaused } from "../~settings";
import { Zerg } from "../zerg/Zerg";
import { clamp, compact, mapValues, remove, sum, sumBy } from "es-toolkit";
import { defaults, sortBy } from "es-toolkit/compat";

export type LogisticsTarget =
  | StructureContainer
  | StructureExtension
  | StructureFactory
  | StructureLab
  | StructureLink
  | StructureNuker
  | StructurePowerSpawn
  | StructureSpawn
  | StructureStorage
  | StructureTerminal
  | StructureTower
  | Ruin
  | Tombstone
  | Resource
  | DirectiveDrop
  | Zerg;

export const ALL_RESOURCE_TYPE_ERROR = `Improper logistics request: 'all' can only be used for store structure or tombstone!`;

export type BufferTarget = StructureStorage | StructureTerminal;

interface MineRequest {
  container: StructureContainer;
  homeDistance: number;
  stock: MineStock;
  drop?: Resource;
}

export interface MineRoute {
  dQ: number;
  dt: number;
  targetRef: string;
  fullAt: number;
}

// Valid for one synchronous choice only. The very next truck can change every reservation.
interface MineScan {
  reservations?: { truck: Zerg; target: RoomObject | string; amount?: number }[];
  storageDistance?: number;
  capacity?: { warehouseSpace: number; space: number; cargo: number; canUnload: boolean };
}

export interface LogisticsRequest {
  bufferedEnergy?: number; // On-site energy that can cover a deferred upgrade refill.
  mine?: MineRequest;
  id: string; // ID of the request; used for matching purposes
  target: LogisticsTarget; // Target making the request
  amount: number; // Amount to request
  dAmountdt: number; // Optional value showing how fast it fills up / empties (e.g. mining rates)
  resourceType: ResourceConstant | "all"; // Resource type being requested
  multiplier: number; // Multiplier to prioritize important requests
}

interface RequestOptions {
  bufferedEnergy?: number;
  mine?: MineRequest;
  amount?: number;
  dAmountdt?: number; // Always pass a positive value for this; sign is determined by function call
  resourceType?: ResourceConstant | "all";
  multiplier?: number;
}

interface LogisticsNetworkMemory {
  transporterCache: {
    [transporterName: string]: {
      nextAvailability: [number, RoomPosition];
      predictedTransporterCarry: ResourceAmounts;
      tick: number;
    };
  };
}

const getDefaultLogisticsMemory: () => LogisticsNetworkMemory = () => ({
  transporterCache: {},
});

/**
 * Logistics network: efficiently partners resource requests with transporters using a stable matching algorithm to
 * provide general-purpose resource transport. For a better explanation of how this system works, see my blog post:
 * https://bencbartlett.wordpress.com/2018/03/28/screeps-4-hauling-is-np-hard/
 */
@profile
export class LogisticsNetwork {
  memory: LogisticsNetworkMemory;
  requests: LogisticsRequest[];
  // transporters: Zerg[];
  buffers: BufferTarget[];
  colony: Colony;
  private targetToRequest: { [targetRef: string]: number };
  private _matching: { [creepName: string]: LogisticsRequest | undefined } | undefined;
  // private logisticPositions: { [roomName: string]: RoomPosition[] };
  private readonly cache = {
    nextAvailability: new Map<string, [number, RoomPosition]>(),
    predictedTransporterCarry: new Map<string, ResourceAmounts>(),
    resourceChangeRate: new Map<string, Map<string, number>>(),
  };
  static settings = {
    flagDropAmount: 1000,
    rangeToPathHeuristic: 1.1, // findClosestByRange * this ~= findClosestByPos except in pathological cases
    carryThreshold: 800, // only do stable matching on transporters at least this big (RCL4+)
    droppedEnergyThreshold: 200, // ignore dropped energy below this amount
  };

  constructor(colony: Colony) {
    this.memory = Mem.wrap(colony.memory, "logisticsNetwork", getDefaultLogisticsMemory);
    this.requests = [];
    this.targetToRequest = {};
    this.colony = colony;
    // this.transporters = _.filter(colony.getCreepsByRole(TransporterSetup.role),
    // 							 creep => !creep.spawning &&
    // 									  creep.carryCapacity >= LogisticsNetwork.settings.carryThreshold);
    this.buffers = compact([colony.storage!, colony.terminal!]);
    // this.logisticPositions = {};
    // for (let room of this.colony.rooms) {
    // 	this.logisticPositions[room.name] = _.map([...room.storageUnits, ...room.links], s => s.pos);
    // }
  }

  refresh(): void {
    this.memory = Mem.wrap(this.colony.memory, "logisticsNetwork", getDefaultLogisticsMemory);
    this.buffers = compact([this.colony.storage, this.colony.terminal]);
    this.requests = [];
    this.targetToRequest = {};
    this._matching = undefined;
    this.cache.nextAvailability.clear();
    this.cache.predictedTransporterCarry.clear();
    this.cache.resourceChangeRate.clear();
  }

  // Request and provide functions ===================================================================================

  /**
   * Request for resources to be deposited into this target
   */
  requestInput(target: LogisticsTarget, opts = {} as RequestOptions): void {
    defaults(opts, {
      resourceType: RESOURCE_ENERGY,
      multiplier: 1,
      dAmountdt: 0,
    });
    if (target.room != this.colony.room) {
      log.warning(
        `${getRoomObjectRef(target)} at ${getRoomPositionPrint(target.pos)} is outside colony room; shouldn't request!`,
      );
      return;
    }
    if (opts.resourceType == "all") {
      log.warning(`Logistics request error: 'all' can only be used for output requests`);
      return;
    }
    if (!opts.amount) {
      opts.amount = this.getInputAmount(target, opts.resourceType!);
    }
    // Register the request
    const requestID = this.requests.length;
    const req: LogisticsRequest = {
      id: requestID.toString(),
      target: target,
      amount: opts.amount,
      dAmountdt: opts.dAmountdt!,
      resourceType: opts.resourceType!,
      multiplier: opts.multiplier!,
    };
    if (opts.bufferedEnergy !== undefined) req.bufferedEnergy = opts.bufferedEnergy;
    this.requests.push(req);
    this.targetToRequest[getRoomObjectRef(req.target)] = requestID;
  }

  /**
   * Request for resources to be withdrawn from this target
   */
  requestOutput(target: LogisticsTarget, opts = {} as RequestOptions): void {
    defaults(opts, {
      resourceType: RESOURCE_ENERGY,
      multiplier: 1,
      dAmountdt: 0,
    });
    if (opts.resourceType == "all" && !isResource(target)) {
      if (sum(Object.values(target.store)) == target.store.energy) {
        opts.resourceType = RESOURCE_ENERGY; // convert "all" requests to energy if that's all they have
      }
    }
    if (!opts.amount) {
      opts.amount = this.getOutputAmount(target, opts.resourceType!);
    }
    opts.amount *= -1;
    opts.dAmountdt! *= -1;
    // Register the request
    const requestID = this.requests.length;
    const req: LogisticsRequest = {
      id: requestID.toString(),
      target: target,
      mine: opts.mine,
      amount: opts.amount,
      dAmountdt: opts.dAmountdt!,
      resourceType: opts.resourceType!,
      multiplier: opts.multiplier!,
    };
    this.requests.push(req);
    this.targetToRequest[getRoomObjectRef(req.target)] = requestID;
  }

  /**
   * Requests output for every mineral in a requestor object
   */
  requestOutputMinerals(
    target: Exclude<LogisticsTarget, Resource>,
    opts = {} as RequestOptions,
  ): void {
    for (const [resourceType, amount] of getStoreContents(target.store)) {
      if (resourceType == RESOURCE_ENERGY) continue;
      if (amount > 0) {
        opts.resourceType = <ResourceConstant>resourceType;
        this.requestOutput(target, opts);
      }
    }
  }

  private getInputAmount(target: LogisticsTarget, resourceType: ResourceConstant): number {
    // if (target instanceof DirectivePickup) {
    // 	return target.storeCapacity - _.sum(target.store);
    // } else
    if (isResource(target) || isTombstone(target) || isRuin(target)) {
      log.error(`Improper logistics request: should not request input for resource or tombstone!`);
      return 0;
    } else if (isDirective(target)) {
      return target.memory.amount - (target.store[resourceType] || 0);
    } else {
      return target.store.getFreeCapacity(resourceType) || 0;
    }

    // else if (isStoreStructure(target)) {
    // 	return target.storeCapacity - _.sum(target.store);
    // } else if (isEnergyStructure(target) && resourceType == RESOURCE_ENERGY) {
    // 	return target.energyCapacity - target.energy;
    // }
    // // else if (target instanceof Zerg) {
    // // 	return target.carryCapacity - _.sum(target.carry);
    // // }
    // else {
    // 	if (target instanceof StructureLab) {
    // 		if (resourceType == target.mineralType) {
    // 			return target.mineralCapacity - target.mineralAmount;
    // 		} else if (resourceType == RESOURCE_ENERGY) {
    // 			return target.energyCapacity - target.energy;
    // 		}
    // 	} else if (target instanceof StructureNuker) {
    // 		if (resourceType == RESOURCE_GHODIUM) {
    // 			return target.ghodiumCapacity - target.ghodium;
    // 		} else if (resourceType == RESOURCE_ENERGY) {
    // 			return target.energyCapacity - target.energy;
    // 		}
    // 	} else if (target instanceof StructurePowerSpawn) {
    // 		if (resourceType == RESOURCE_POWER) {
    // 			return target.powerCapacity - target.power;
    // 		} else if (resourceType == RESOURCE_ENERGY) {
    // 			return target.energyCapacity - target.energy;
    // 		}
    // 	}
    // }
    // log.warning('Could not determine input amount!');
    // return 0;
  }

  private getOutputAmount(target: LogisticsTarget, resourceType: ResourceConstant | "all"): number {
    if (resourceType == "all") {
      if (isResource(target)) {
        log.error(ALL_RESOURCE_TYPE_ERROR);
        return 0;
      } else {
        // @ts-ignore
        return target.store.getUsedCapacity();
      }
    } else {
      if (isResource(target)) {
        return target.amount;
      } else {
        // @ts-ignore
        return target.store.getUsedCapacity(resourceType);
      }

      // Legacy code
      // else if (isTombstone(target)) {
      // 	return target.store[resourceType] || 0;
      // } else if (isStoreStructure(target)) {
      // 	return target.store[resourceType] || 0;
      // } else if (isEnergyStructure(target) && resourceType == RESOURCE_ENERGY) {
      // 	return target.energy;
      // }
      // // else if (target instanceof Zerg) {
      // // 	return target.carry[resourceType]!;
      // // }
      // else {
      // 	if (target instanceof StructureLab) {
      // 		if (resourceType == target.mineralType) {
      // 			return target.mineralAmount;
      // 		} else if (resourceType == RESOURCE_ENERGY) {
      // 			return target.energy;
      // 		}
      // 	} else if (target instanceof StructureNuker) {
      // 		if (resourceType == RESOURCE_GHODIUM) {
      // 			return target.ghodium;
      // 		} else if (resourceType == RESOURCE_ENERGY) {
      // 			return target.energy;
      // 		}
      // 	} else if (target instanceof StructurePowerSpawn) {
      // 		if (resourceType == RESOURCE_POWER) {
      // 			return target.power;
      // 		} else if (resourceType == RESOURCE_ENERGY) {
      // 			return target.energy;
      // 		}
      // 	}
      // }
    }
    // log.warning('Could not determine output amount!');
    // return 0;
  }

  // Transporter availability and predictive functions ===============================================================

  private computeNextAvailability(transporter: Zerg): [number, RoomPosition] {
    if (transporter.task) {
      let approximateDistance = transporter.task.eta;
      let pos = transporter.pos;
      const targetPositions = transporter.task.targetPosManifest;
      // If there is a well-defined task ETA, use that as the first leg, else set dist to zero and use range
      if (approximateDistance) {
        for (const targetPos of targetPositions.slice(1)) {
          // The path lengths between any two logistics targets should be well-memorized
          approximateDistance += Math.ceil(
            roomPositionGetMultiRoomRangeTo(pos, targetPos) *
              LogisticsNetwork.settings.rangeToPathHeuristic,
          );
          // approximateDistance += Pathing.distance(pos, targetPos);
          pos = targetPos;
        }
      } else {
        // This probably shouldn't happen...
        approximateDistance = 0;
        for (const targetPos of targetPositions) {
          approximateDistance += Math.ceil(
            roomPositionGetMultiRoomRangeTo(pos, targetPos) *
              LogisticsNetwork.settings.rangeToPathHeuristic,
          );
          // approximateDistance += Pathing.distance(pos, targetPos);
          pos = targetPos;
        }
      }
      return [approximateDistance, pos];
    } else {
      // Report the transporter as being near a logistics target so that Pathing.distance() won't waste CPU
      // let nearbyLogisticPositions = transporter.pos.findInRange(this.logisticPositions[transporter.room.name], 2);
      return [0, transporter.pos];
    }
  }

  /**
   * Number of ticks until the transporter is available and where it will be
   */
  private nextAvailability(transporter: Zerg): [number, RoomPosition] {
    return this.cache.nextAvailability.getOrInsertComputed(transporter.name, () =>
      this.computeNextAvailability(transporter),
    );
  }

  static targetingTransporters(target: LogisticsTarget, excludedTransporter?: Zerg): Zerg[] {
    const targetingTransporters: Zerg[] = [];
    for (const name of getTargetedBy(target)) {
      const zerg = Overmind.zerg[name];
      if (zerg.roleName === Roles.transport && zerg.name !== excludedTransporter?.name) {
        targetingTransporters.push(zerg);
      }
    }
    return targetingTransporters;
  }

  /**
   * Returns the predicted state of the transporter's carry after completing its current task
   */
  private computePredictedTransporterCarry(
    transporter: Zerg,
    nextAvailability?: [number, RoomPosition],
  ): {
    [resourceType in ResourceConstant]?: number;
  } {
    if (transporter.task && transporter.task.target) {
      const requestID = this.targetToRequest[getRoomObjectRef(transporter.task.target)];
      if (requestID != undefined) {
        const request = this.requests[requestID];
        if (request) {
          // Predict on a copy: Screeps Store properties are read-only, and forecasts must not alter live cargo.
          const carry = { ...transporter.store } as ResourceAmounts;
          const remainingCapacity = transporter.store.getCapacity() - sum(Object.values(carry));
          const resourceAmount =
            -1 * this.predictedRequestAmount(transporter, request, nextAvailability);
          // ^ need to multiply amount by -1 since transporter is doing complement of what request needs
          if (request.resourceType == "all") {
            if (isResource(request.target)) {
              log.error(ALL_RESOURCE_TYPE_ERROR);
              return { energy: 0 };
            }
            const stored = sum(Object.values(request.target.store));
            const pickup = clamp(resourceAmount, 0, Math.max(0, remainingCapacity));
            for (const [resourceType, storeAmt] of getStoreContents(request.target.store)) {
              const resourceFraction = stored > 0 ? storeAmt / stored : 0;
              carry[resourceType] = (carry[resourceType] || 0) + pickup * resourceFraction;
            }
          } else {
            const current = carry[request.resourceType] || 0;
            carry[request.resourceType] = clamp(
              current + resourceAmount,
              0,
              Math.max(0, current + remainingCapacity),
            );
          }
          return carry;
        }
      }
    }
    return { ...transporter.store };
  }

  /**
   * Returns the predicted state of the transporter's carry after completing its task
   */
  private predictedTransporterCarry(transporter: Zerg): ResourceAmounts {
    return this.cache.predictedTransporterCarry.getOrInsertComputed(transporter.name, () =>
      this.computePredictedTransporterCarry(transporter),
    );
  }

  /** Count a battery supply chain once, including the tick between each intent and its result. */
  private incomingEnergy(container: StructureContainer, excluded: Zerg): number {
    let total = 0;
    // The target index only registers the first leg of a newly assigned task until next tick.
    for (const truck of this.colony.overlords.logistics.transporters) {
      if (truck === excluded || truck.spawning) continue;
      const active = truck.storeIntent ?? truck.memory.task;
      if (!active) continue;
      const pickup = active.name === "withdraw" ? active : undefined;
      // The transfer may have been canceled after the withdrawal succeeded.
      const delivery = pickup ? (truck.storeIntent ? truck.memory.task : pickup._parent) : active;
      if (!delivery || delivery._target.ref !== container.id) continue;
      const carried = truck.store.energy;
      if (delivery.name === "transferAll" && !delivery.data.skipEnergy) {
        total += carried;
        continue;
      }
      if (delivery.name !== "transfer" || delivery.data.resourceType !== RESOURCE_ENERGY) continue;
      let incoming = carried;
      if (pickup && pickup.data.resourceType === RESOURCE_ENERGY) {
        const source = this.buffers.find((buffer) => buffer.id === pickup._target.ref);
        const available = Math.min(truck.store.getFreeCapacity(), source?.store.energy ?? 0);
        // A fixed-size withdrawal fails if the buffer no longer holds the promised load.
        const amount = pickup.data.amount ?? available;
        if (amount <= available) incoming += amount;
      }
      const promised = delivery.data.amount ?? incoming;
      if (promised <= incoming) total += promised;
    }
    return total;
  }

  /** Recheck a queued withdrawal against the current tick's upgrade request. */
  upgradeRefillCovered(transporter: Zerg, targetRef: string): boolean {
    const request = this.requests[this.targetToRequest[targetRef]];
    const battery = this.colony.upgradeSite.battery;
    if (!battery || request?.target !== battery || request.bufferedEnergy === undefined)
      return false;
    return request.bufferedEnergy + this.incomingEnergy(battery, transporter) >= LINK_CAPACITY;
  }

  /**
   * Returns the effective amount that a transporter will see upon arrival, accounting for other targeting creeps
   */
  predictedRequestAmount(
    transporter: Zerg,
    request: LogisticsRequest,
    nextAvailability?: [number, RoomPosition],
  ): number {
    if (request.mine) return -(this.mineChoice(transporter, request.mine)?.dQ ?? 0);
    // Figure out when/where the transporter will be free
    let busyUntil: number;
    let newPos: RoomPosition;
    if (!nextAvailability) {
      [busyUntil, newPos] = this.nextAvailability(transporter);
    } else {
      [busyUntil, newPos] = nextAvailability;
    }
    // let eta = busyUntil + Pathing.distance(newPos, request.target.pos);
    const eta =
      busyUntil +
      LogisticsNetwork.settings.rangeToPathHeuristic *
        roomPositionGetMultiRoomRangeTo(newPos, request.target.pos);
    const predictedDifference = request.dAmountdt * eta; // dAmountdt has same sign as amount
    if (request.amount > 0) {
      // input state, resources into target
      let predictedAmount = request.amount + predictedDifference;
      // if (isStoreStructure(request.target)) { 	// cap predicted amount at storeCapacity
      // 	predictedAmount = Math.min(predictedAmount, request.target.storeCapacity);
      // } else if (isEnergyStructure(request.target)) {
      // 	predictedAmount = Math.min(predictedAmount, request.target.energyCapacity);
      // }

      if (!isResource(request.target)) {
        predictedAmount = clamp(
          predictedAmount,
          0,
          // @ts-ignore
          request.target.store.getCapacity(request.resourceType) ?? 0,
        );
      }
      const resourceInflux =
        request.resourceType === RESOURCE_ENERGY &&
        "structureType" in request.target &&
        request.target.structureType === STRUCTURE_CONTAINER
          ? this.incomingEnergy(request.target, transporter)
          : sumBy(
              LogisticsNetwork.targetingTransporters(request.target, transporter),
              (other) => other.store[<ResourceConstant>request.resourceType] || 0,
            );
      predictedAmount = Math.max(predictedAmount - resourceInflux, 0);
      return predictedAmount;
    } else {
      // output state, resources withdrawn from target
      let predictedAmount = request.amount + predictedDifference;
      if (!isResource(request.target) && !isDirective(request.target)) {
        const resource = request.resourceType === "all" ? undefined : request.resourceType;
        const store = request.target.store;
        // Tombstones have stock but no capacity limit. Growing sources still use their capacity.
        const limit = store.getCapacity(resource) ?? store.getUsedCapacity(resource) ?? 0;
        predictedAmount = clamp(predictedAmount, -limit, 0);
      }
      const resourceOutflux = sumBy(
        LogisticsNetwork.targetingTransporters(request.target, transporter),
        (other) => other.store.getCapacity() - sum(Object.values(other.store)),
      );
      predictedAmount = Math.min(predictedAmount + resourceOutflux, 0);
      return predictedAmount;
    }
  }

  private mineTravelTime(transporter: Zerg, mine: MineRequest): number {
    if (transporter.pos.isNearTo(mine.container.pos)) return 0;
    const task = transporter.task;
    if (task && task.tick < Game.time) {
      const target = task.target;
      if (target === mine.container || (mine.drop && target === mine.drop)) {
        const eta = task.eta;
        if (eta !== undefined) return eta;
      }
    }
    // Idle vehicles usually depart from the same storage or service tiles. Pathing caches these pairs.
    return Pathing.distance(transporter.pos, mine.container.pos) ?? Infinity;
  }

  mineWaitTime(truck: Zerg, container: StructureContainer, wanted: number): number {
    const mine = this.requests[this.targetToRequest[container.id]]?.mine;
    if (!mine) return 0;
    const waiting = mineWaitBudget(
      mine.stock,
      wanted,
      truck.store.getCapacity(),
      mine.homeDistance,
      haulLifetime(
        truck.ticksToLive ?? CREEP_LIFE_TIME,
        mine.homeDistance,
        container.pos.roomName !== this.colony.name,
      ),
    );
    if (!waiting) return 0;
    if (
      this.colony.overlords.logistics.transporters.some((other) => {
        const task = other.task;
        if (other == truck || !task) return false;
        return (
          (task.name == "collectMine" && task.target == container) ||
          (task._parent?.name == "collectMine" && task._parent._target.ref == container.id) ||
          (["withdraw", "withdrawAll", "pickup"].includes(task.name) &&
            (task.target == container || (!!mine.drop && task.target == mine.drop)))
        );
      })
    )
      return 0;
    return waiting;
  }

  private mineReservations(transporter: Zerg, storage: StructureStorage) {
    const reservations: NonNullable<MineScan["reservations"]> = [];
    for (const truck of this.colony.overlords.logistics.transporters) {
      if (truck === transporter) continue;
      const task = truck.task;
      if (!task || (task.data.collectedAt !== undefined && task.data.collectedAt < Game.time))
        continue;
      if (task.name === "transferAll") {
        // A trip via storage still reserves the parent mine.
        if (task._parent?.name === "collectMine" && task.target === storage)
          reservations.push({ truck, target: task._parent._target.ref });
      } else if (
        task.name === "collectMine" ||
        task.name === "withdraw" ||
        task.name === "withdrawAll" ||
        task.name === "pickup"
      ) {
        const target = task.target;
        if (target) reservations.push({ truck, target, amount: task.data.amount });
      }
    }
    return reservations;
  }

  private distanceToStorage(truck: Zerg, storage: StructureStorage): number {
    return truck.pos.isNearTo(storage.pos)
      ? 0
      : (Pathing.distance(truck.pos, storage.pos) ?? Infinity);
  }

  private mineCapacity(transporter: Zerg, storage: StructureStorage, directOnly: boolean) {
    const warehouseSpace = storage.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0;
    const space = transporter.store.getFreeCapacity();
    const cargo = transporter.store.energy;
    const canUnload =
      !directOnly &&
      cargo > 0 &&
      transporter.pos.roomName === storage.pos.roomName &&
      warehouseSpace >= cargo + transporter.store.getCapacity() &&
      !transporter.hasMineralsInCarry;
    return { warehouseSpace, space, cargo, canUnload };
  }

  private mineChoice(
    transporter: Zerg,
    mine: MineRequest,
    directOnly = false,
    scan: MineScan = {},
  ): MineRoute | undefined {
    const storage = this.colony.storage;
    const life = haulLifetime(
      transporter.ticksToLive ?? CREEP_LIFE_TIME,
      mine.homeDistance,
      mine.container.pos.roomName !== this.colony.name,
    );
    // Even a truck already at the mine needs time to collect, return and unload.
    if (!storage || mine.homeDistance + 2 >= life) return;
    const { warehouseSpace, space, cargo, canUnload } = (scan.capacity ??= this.mineCapacity(
      transporter,
      storage,
      directOnly,
    ));
    if (!warehouseSpace || (!space && !canUnload)) return;
    const bookings: MineArrival[] = [];
    const reservations = (scan.reservations ??= this.mineReservations(transporter, storage));
    // Keep the fleet order for simultaneous arrivals at a container and its dropped pile.
    for (const { truck, target, amount } of reservations) {
      const viaStorage = target === mine.container.id;
      if (!viaStorage && target !== mine.container && target !== mine.drop) continue;
      const eta = viaStorage
        ? this.distanceToStorage(truck, storage) + 1 + mine.homeDistance
        : this.mineTravelTime(truck, mine);
      if (eta >= (truck.ticksToLive ?? CREEP_LIFE_TIME)) continue;
      const free = truck.store.getFreeCapacity();
      bookings.push({
        eta,
        capacity: viaStorage
          ? free + Math.min(truck.store.energy, warehouseSpace)
          : Math.min(free, amount ?? Infinity),
      });
    }
    // A collecting truck can take a partial load, but only from stock already on hand.
    const plan = chooseMineTrip(
      directOnly ? { ...mine.stock, harvestRate: 0 } : mine.stock,
      bookings,
      space ? this.mineTravelTime(transporter, mine) : Infinity,
      space,
      mine.homeDistance,
      life,
      canUnload
        ? {
            eta:
              (scan.storageDistance ??= this.distanceToStorage(transporter, storage)) +
              1 +
              mine.homeDistance,
            capacity: space + cargo,
          }
        : undefined,
    );
    if (!plan) return;
    return {
      dQ: plan.load,
      dt: plan.eta + 1,
      targetRef: plan.unloadFirst ? storage.id : mine.container.id,
      fullAt: plan.fullAt,
    };
  }

  /** Continue a recovery trip without unloading first or competing for another truck's load. */
  nextEnergyPickup(truck: Zerg, localRuins: Ruin[] = []) {
    const space = truck.store.getFreeCapacity();
    if (!space || !truck.store.energy) return;
    const home = this.colony.storage?.pos ?? this.colony.pos;
    const travel = (a: RoomPosition, b: RoomPosition) =>
      Math.ceil(
        roomPositionGetMultiRoomRangeTo(a, b) * LogisticsNetwork.settings.rangeToPathHeuristic,
      );
    let best:
      | { target: AnyStoreStructure | Resource; mine?: MineRequest; score: number; local: boolean }
      | undefined;
    const scan: MineScan = {};
    const consider = (target: AnyStoreStructure | Resource, request?: LogisticsRequest) => {
      const local = target.pos.roomName === truck.pos.roomName;
      if (!local && best?.local) return;
      const energy = isResource(target) ? target.amount : target.store.energy || 0;
      const stock = energy + (request?.mine?.drop?.amount ?? 0);
      if (!stock || isRemoteMiningPaused(target.pos.roomName) || !canWorkKeeperSite(target.pos))
        return;
      const eta = travel(truck.pos, target.pos);
      const returnTicks = travel(target.pos, home);
      const life = haulLifetime(
        truck.ticksToLive ?? CREEP_LIFE_TIME,
        returnTicks,
        target.pos.roomName !== home.roomName,
      );
      if (eta + returnTicks + 2 >= life) return;
      if ((isTombstone(target) || isRuin(target)) && target.ticksToDecay <= eta) return;
      if (isResource(target) && energy <= eta * Math.ceil(energy / ENERGY_DECAY)) return;

      let available: number;
      if (request?.mine) {
        available = this.mineChoice(truck, request.mine, true, scan)?.dQ ?? 0;
      } else if (request) {
        available = -this.predictedRequestAmount(truck, request);
      } else {
        available = stock;
        for (const other of LogisticsNetwork.targetingTransporters(target, truck))
          available -= other.store.getFreeCapacity();
      }
      const load = Math.min(space, stock, available);
      if (load <= 0) return;
      const score = (load * (request?.multiplier ?? 1)) / Math.max(1, eta);
      if (!best || (local && !best.local) || score > best.score)
        best = { target, mine: request?.mine, score, local };
    };
    for (const request of this.requests) {
      const { target, amount, resourceType } = request;
      if (amount >= 0 && !request.mine) continue;
      // Opportunistic pickups take a whole load and could strip a staged factory recipe.
      if (target === this.colony.factory) continue;
      if (resourceType !== RESOURCE_ENERGY && resourceType !== "all") continue;
      if (isDirective(target) || isAnyZerg(target)) continue;
      consider(target, request);
    }
    // Small tombstones below the dispatch threshold are worth collecting once already in the room.
    for (const target of [...getRoomTombstones(truck.room), ...localRuins]) {
      if (this.targetToRequest[target.id] === undefined) consider(target);
    }
    return best;
  }

  // Functions for computing resource change rate ====================================================================

  /**
   * Consider all possibilities of buffer structures to visit on the way to fulfilling the request
   */
  bufferChoices(
    transporter: Zerg,
    request: LogisticsRequest,
  ): {
    dQ: number; // Absolute value of amount of resource transported with the choice
    dt: number; // Amount of time to execute the choice
    targetRef: string; // Reference of the immediate target
  }[] {
    if (request.mine) {
      const choice = this.mineChoice(transporter, request.mine);
      return choice ? [choice] : [];
    }
    const [ticksUntilFree, newPos] = this.nextAvailability(transporter);
    const choices: { dQ: number; dt: number; targetRef: string }[] = [];
    const amount = this.predictedRequestAmount(transporter, request, [ticksUntilFree, newPos]);
    let carry: ResourceAmounts;
    if (!transporter.task || transporter.task.target != request.target) {
      // If you are not targeting the requestor, use predicted carry after completing current task
      carry = this.predictedTransporterCarry(transporter);
    } else {
      // If you are targeting the requestor, use current carry for computations
      carry = transporter.store;
    }

    // requestInput instance, needs refilling
    if (amount > 0) {
      if (request.resourceType == "all") {
        log.warning(
          `Improper resourceType in bufferChoices! Type 'all' is only allowable for outputs!`,
        );
        return [];
      }
      // Change in resources if transporter goes straight to the input
      const dQ_direct = Math.min(amount, carry[request.resourceType] || 0);
      // let dt_direct = Pathing.distance(newPos, request.target.pos) + ticksUntilFree;
      const dt_direct =
        ticksUntilFree +
        roomPositionGetMultiRoomRangeTo(newPos, request.target.pos) *
          LogisticsNetwork.settings.rangeToPathHeuristic;
      choices.push({
        dQ: dQ_direct,
        dt: dt_direct,
        targetRef: getRoomObjectRef(request.target),
      });
      if (
        (carry[request.resourceType] || 0) > amount ||
        sum(Object.values(carry)) == transporter.store.getCapacity()
      ) {
        return choices; // Return early if you already have enough resources to go direct or are already full
      }
      // Defer a small warehouse trip only if a link load is already covered
      // on site or in transit. Direct cargo and urgent partial refills still qualify.
      if (
        request.bufferedEnergy !== undefined &&
        amount < Math.min(LINK_CAPACITY, transporter.store.getCapacity()) &&
        request.bufferedEnergy + Math.max(0, request.amount - amount) >= LINK_CAPACITY
      )
        return choices;
      // Change in resources if transporter picks up resources from a buffer first
      const refill =
        request.resourceType === RESOURCE_ENERGY &&
        "structureType" in request.target &&
        request.target.structureType === STRUCTURE_CONTAINER;
      let viaStorage: (typeof choices)[number] | undefined;
      for (const buffer of this.buffers) {
        const dQ_buffer = Math.min(
          amount,
          transporter.store.getCapacity(),
          buffer.store[request.resourceType] || 0,
        );
        const range = roomPositionGetMultiRoomRangeTo(newPos, buffer.pos);
        const distance = Pathing.distance(buffer.pos, request.target.pos) || Infinity;
        const dt_buffer =
          range * LogisticsNetwork.settings.rangeToPathHeuristic + distance + ticksUntilFree;
        // Keep direct delivery available even if a detour to collect more cannot finish.
        if (
          refill &&
          ticksUntilFree + Math.max(0, range - 1) + distance + 2 >=
            (transporter.ticksToLive ?? CREEP_LIFE_TIME)
        )
          continue;
        // Avoid draining the terminal float when storage offers the same load
        // just as quickly. A faster terminal or a short-lived truck can still use it.
        if (
          request.bufferedEnergy !== undefined &&
          buffer === this.colony.terminal &&
          viaStorage &&
          viaStorage.dQ >= dQ_buffer &&
          viaStorage.dt <= dt_buffer
        )
          continue;
        const choice = {
          dQ: dQ_buffer,
          dt: dt_buffer,
          targetRef: getRoomObjectRef(buffer),
        };
        if (request.bufferedEnergy !== undefined && buffer === this.colony.storage)
          viaStorage = choice;
        choices.push(choice);
      }
    }

    // requestOutput instance, needs pickup
    else if (amount < 0) {
      // Change in resources if transporter goes straight to the output
      const remainingCarryCapacity = transporter.store.getCapacity() - sum(Object.values(carry));
      const dQ_direct = Math.min(Math.abs(amount), remainingCarryCapacity);
      const dt_direct =
        roomPositionGetMultiRoomRangeTo(newPos, request.target.pos) *
          LogisticsNetwork.settings.rangeToPathHeuristic +
        ticksUntilFree;
      // Loose cargo has no MineRequest. Budget its trip home before committing a truck.
      const home = this.colony.storage?.pos;
      let pickupDeadline = Infinity;
      if (
        home &&
        request.target.pos.roomName !== home.roomName &&
        (isTombstone(request.target) || isRuin(request.target) || isResource(request.target))
      ) {
        const returnTicks = Math.ceil(
          roomPositionGetMultiRoomRangeTo(request.target.pos, home) *
            LogisticsNetwork.settings.rangeToPathHeuristic,
        );
        pickupDeadline =
          haulLifetime(transporter.ticksToLive ?? CREEP_LIFE_TIME, returnTicks, true) -
          returnTicks -
          2;
      }
      if (pickupDeadline <= ticksUntilFree) return choices;
      if (Math.ceil(dt_direct) < pickupDeadline) {
        choices.push({
          dQ: dQ_direct,
          dt: dt_direct,
          targetRef: getRoomObjectRef(request.target),
        });
      }
      if (
        remainingCarryCapacity >= Math.abs(amount) ||
        remainingCarryCapacity == transporter.store.getCapacity()
      ) {
        return choices; // Return early you have sufficient free space or are empty
      }
      // Change in resources if transporter drops off resources at a buffer first
      for (const buffer of this.buffers) {
        const dQ_buffer = Math.min(
          Math.abs(amount),
          transporter.store.getCapacity(),
          buffer.store.getCapacity() - sum(Object.values(buffer.store)),
        );
        const dt_buffer =
          roomPositionGetMultiRoomRangeTo(newPos, buffer.pos) *
            LogisticsNetwork.settings.rangeToPathHeuristic +
          (Pathing.distance(buffer.pos, request.target.pos) || Infinity) +
          ticksUntilFree;
        if (Math.ceil(dt_buffer) + 1 >= pickupDeadline) continue;
        choices.push({
          dQ: dQ_buffer,
          dt: dt_buffer,
          targetRef: getRoomObjectRef(buffer),
        });
      }
      // if (store.resourceType == RESOURCE_ENERGY) {
      // 	// Only for when you're picking up more energy: check to see if you can put to available links
      // 	for (let link of this.colony.dropoffLinks) {
      // 		let linkDeltaResource = Math.min(Math.abs(amount), transporter.carryCapacity,
      // 			2 * link.energyCapacity);
      // 		let ticksUntilDropoff = Math.max(Pathing.distance(newPos, link.pos),
      // 										 this.colony.linkNetwork.getDropoffAvailability(link));
      // 		let linkDistance = ticksUntilDropoff +
      // 						   Pathing.distance(link.pos, store.target.pos) + ticksUntilFree;
      // 		choices.push({
      // 						 deltaResource: linkDeltaResource,
      // 						 deltaTicks   : linkDistance,
      // 						 targetRef    : link.ref
      // 					 });
      // 	}
      // }
    }
    return choices;
  }

  private mineRate(request: LogisticsRequest, route: MineRoute | undefined): number {
    // Compare time to overflow with time to arrival. Urgent mines should compete with nearby work.
    return route ? request.multiplier * minePickupPriority(route.dQ, route.fullAt, route.dt) : 0;
  }

  /** Compute the best possible value of |dResource / dt|. */
  private resourceChangeRate(transporter: Zerg, request: LogisticsRequest): number {
    if (request.mine) return this.mineRate(request, this.mineChoice(transporter, request.mine));
    const rates = this.cache.resourceChangeRate.getOrInsertComputed(request.id, () => new Map());
    const cached = rates.get(transporter.name);
    if (cached !== undefined) return cached;
    let best = -Infinity;
    for (const { dQ, dt } of this.bufferChoices(transporter, request)) {
      const rate = (request.multiplier * dQ) / Math.max(dt, 0.1);
      if (rate > best) best = rate;
    }
    // A covered request can become available again after another assignment.
    if (best !== 0) rates.set(transporter.name, best);
    return best;
  }

  /**
   * Generate requestor preferences in terms of transporters
   */
  requestPreferences(request: LogisticsRequest, transporters: Zerg[]): Zerg[] {
    // Requestors priortize transporters by change in resources per tick until pickup/delivery
    return sortBy(
      transporters,
      (transporter) => -1 * this.resourceChangeRate(transporter, request),
    ); // -1 -> desc
  }

  /** Keep both the stable ranking's winner and the exact route that earned its score. */
  bestDispatch(transporter: Zerg, protectBatteries = false) {
    let battery: LogisticsRequest | undefined;
    let batteryRate = 0;
    let best: LogisticsRequest | undefined;
    let mineRoute: MineRoute | undefined;
    let bestRate = NaN;
    const scan: MineScan = {};
    for (const request of this.requests) {
      const route = request.mine
        ? this.mineChoice(transporter, request.mine, false, scan)
        : undefined;
      const rate = request.mine
        ? this.mineRate(request, route)
        : this.resourceChangeRate(transporter, request);
      if (
        protectBatteries &&
        request.amount > 0 &&
        request.resourceType === RESOURCE_ENERGY &&
        rate > batteryRate &&
        (request.target === this.colony.upgradeSite.battery ||
          this.colony.hatchery?.batteries.some((target) => target === request.target))
      ) {
        battery = request;
        batteryRate = rate;
      }
      if (!best || rate > bestRate || (Number.isNaN(bestRate) && !Number.isNaN(rate))) {
        best = request;
        bestRate = rate;
        mineRoute = route;
      }
    }
    // Only defer a new outbound mine trip. Do not override defense, recovery or local work.
    if (battery && best?.mine && best.mine.container.pos.roomName !== this.colony.name) {
      return { request: battery, mineRoute: undefined };
    }
    return { request: best, mineRoute };
  }

  bestRequest(transporter: Zerg): LogisticsRequest | undefined {
    return this.bestDispatch(transporter).request;
  }

  /**
   * Generate transporter preferences in terms of store structures
   */
  transporterPreferences(transporter: Zerg): LogisticsRequest[] {
    // Transporters prioritize requestors by change in resources per tick until pickup/delivery
    return sortBy(this.requests, (request) => -1 * this.resourceChangeRate(transporter, request)); // -1 -> desc
  }

  /**
   * Invalidates relevant portions of the cache once a transporter is assigned to a task
   */
  invalidateCache(transporter: Zerg, request: LogisticsRequest): void {
    this.cache.nextAvailability.delete(transporter.name);
    this.cache.predictedTransporterCarry.delete(transporter.name);
    // A singleton preference list need not score its request, so its rate cache may not exist yet.
    if (request.amount > 0) this.cache.resourceChangeRate.delete(request.id);
    else this.cache.resourceChangeRate.get(request.id)?.delete(transporter.name);
  }

  /**
   * Logs the output of the stable matching result
   */
  summarizeMatching(): void {
    const requests = this.requests.slice();
    const transporters = this.colony
      .getCreepsByRole(Roles.transport)
      .filter((creep) => !creep.spawning);
    const matchedTransporters = new Set(Object.keys(this._matching ?? {}));
    const matchedRequests = new Set(Object.values(this._matching ?? {}));
    const unmatchedTransporters = remove(
      transporters,
      (transporter) => !matchedTransporters.has(transporter.name),
    );
    const unmatchedRequests = remove(requests, (request) => !matchedRequests.has(request));
    console.log(`Stable matching for ${this.colony.name} at ${Game.time}`);
    for (const transporter of transporters) {
      const transporterStr = transporter.name + " " + transporter.pos;
      const request = this._matching![transporter.name]!;
      const requestStr =
        getRoomObjectRef(request.target) + " " + getRoomPositionPrint(request.target.pos);
      console.log(`${transporterStr.padEnd(30)} : ${requestStr}`);
    }
    for (const transporter of unmatchedTransporters) {
      const transporterStr = transporter.name + " " + transporter.pos;
      console.log(`${transporterStr.padEnd(30)} : ${""}`);
    }
    for (const request of unmatchedRequests) {
      const requestStr = getRoomObjectRef(request.target) + " " + request.target.pos;
      console.log(`${"".padEnd(30)} : ${requestStr}`);
    }
    console.log();
  }

  /**
   * Logs the current state of the logistics group to the console; useful for debugging
   */
  summarize(): void {
    // console.log(`Summary of logistics group for ${this.colony.name} at time ${Game.time}`);
    let info = [];
    for (const request of this.requests) {
      let targetType: string;
      if (isDirective(request.target)) {
        targetType = "directive";
      } else if (isAnyZerg(request.target)) {
        targetType = "zerg";
      } else if (isResource(request.target)) {
        targetType = "resource";
      } else if (isTombstone(request.target)) {
        targetType = "tombstone";
      } else if (isRuin(request.target)) {
        targetType = "ruin";
      } else {
        targetType = request.target.structureType;
      }
      let amount = 0;
      if (isResource(request.target)) {
        amount = request.target.amount;
      } else {
        if (request.resourceType == "all") {
          if (!isResource(request.target)) {
            amount = sum(Object.values(request.target.store));
          } else {
            amount = -0.001;
          }
        } else {
          if (isResource(request.target)) {
            amount = request.target.amount;
          } else {
            amount = request.target.store[request.resourceType] || 0;
          }
        }
      }
      const targetingTprtrNames = LogisticsNetwork.targetingTransporters(request.target).map(
        (c) => c.name,
      );
      info.push({
        target: targetType,
        resourceType: request.resourceType,
        requestAmount: request.amount,
        currentAmount: amount,
        targetedBy: targetingTprtrNames,
        pos: getRoomPositionPrint(request.target.pos),
      });
    }
    console.log("Requests: \n" + columnify(info) + "\n");
    info = [];
    for (const transporter of this.colony.overlords.logistics.transporters) {
      const task = transporter.task ? transporter.task.name : "none";
      const target = transporter.task
        ? transporter.task.proto._target.ref +
          " " +
          getRoomPositionPrintPlain(transporter.task.targetPos)
        : "none";
      const nextAvailability = this.nextAvailability(transporter);
      info.push({
        creep: transporter.name,
        pos: getRoomPositionPrintPlain(transporter.pos),
        task: task,
        target: target,
        availability: `available in ${nextAvailability[0]} ticks at ${getRoomPositionPrint(nextAvailability[1])}`,
      });
    }
    console.log("Transporters: \n" + columnify(info) + "\n");
  }

  get matching(): { [creepName: string]: LogisticsRequest | undefined } {
    if (!this._matching) {
      this._matching = this.stableMatching(this.colony.overlords.logistics.transporters);
    }
    return this._matching;
  }

  /**
   * Generate a stable matching of transporters to requests with Gale-Shapley algorithm
   */
  private stableMatching(transporters: Zerg[]): {
    [creepName: string]: LogisticsRequest | undefined;
  } {
    const tPrefs: { [transporterName: string]: string[] } = {};
    for (const transporter of transporters) {
      tPrefs[transporter.name] = this.transporterPreferences(transporter).map(
        (request) => request.id,
      );
    }
    const rPrefs: { [requestID: string]: string[] } = {};
    for (const request of this.requests) {
      rPrefs[request.id] = this.requestPreferences(request, transporters).map(
        (transporter) => transporter.name,
      );
    }
    const stableMatching = new Matcher(tPrefs, rPrefs).match();
    const requestMatch = mapValues(stableMatching, (reqID) =>
      this.requests.find((request) => request.id == reqID),
    );
    return requestMatch;
  }
}
