import { getRoomPrint } from "../game/Room";
import {
  getEnergyCapacity,
  getGhodiumCapacity,
  getPowerCapacity,
  getStoredGhodium,
  getStoredEnergy,
  getStoredOps,
  getStoredPower,
} from "../game/Structures";
import {
  getRoomPositionNeighbors,
  roomPositionFindClosestByLimitedRange,
} from "../game/RoomPosition";
import { $ } from "../caching/GlobalCache";
import { Colony } from "../Colony";
import { log } from "../console/log";
import { TransportRequestGroup } from "../logistics/TransportRequestGroup";
import { Mem } from "../memory/Memory";
import { CommandCenterOverlord } from "../overlords/core/manager";
import { Priority } from "../priorities/priorities";
import { profile } from "../profiler/decorator";
import {
  depositScanSettings,
  nextHighwayObservation,
  powerBankScanSettings,
} from "../strategy/highwayMining";
import { Cartographer } from "../utilities/Cartographer";
import { HiveCluster } from "./_HiveCluster";
import { compact } from "es-toolkit";

export const MAX_OBSERVE_DISTANCE = 4;

interface CommandCenterMemory {
  idlePos?: ProtoPos;
}

/**
 * The command center groups the high-level structures at the core of the bunker together, including storage, terminal,
 * link, power spawn, observer, and nuker.
 */
@profile
export class CommandCenter extends HiveCluster {
  memory: CommandCenterMemory;
  storage: StructureStorage; // The colony storage, also the instantiation object
  link: StructureLink | undefined; // Link closest to storage
  terminal: StructureTerminal | undefined; // The colony terminal
  towers: StructureTower[]; // Towers within range 3 of storage are part of cmdCenter
  powerSpawn: StructurePowerSpawn | undefined; // Colony Power Spawn
  nuker: StructureNuker | undefined; // Colony nuker
  observer: StructureObserver | undefined; // Colony observer
  transportRequests: TransportRequestGroup; // Box for energy requests

  private observeRoom: string | undefined;

  static settings = {
    enableIdleObservation: true,
    linksTransmitAt: LINK_CAPACITY - 100,
    refillTowersBelow: 750,
    powerEnergyReserve: 300000,
  };

  constructor(colony: Colony, storage: StructureStorage) {
    super(colony, storage, "commandCenter");
    this.memory = Mem.wrap(this.colony.memory, "commandCenter");
    // Register physical components
    this.storage = storage;
    this.terminal = colony.terminal;
    this.powerSpawn = colony.powerSpawn;
    this.nuker = colony.nuker;
    this.observer = colony.observer;
    if (this.colony.bunker) {
      this.link = roomPositionFindClosestByLimitedRange(
        this.colony.bunker.anchor,
        colony.availableLinks,
        1,
      );
      this.colony.linkNetwork.claimLink(this.link);
      this.towers = this.colony.bunker.anchor.findInRange(colony.towers, 1);
    } else {
      this.link = roomPositionFindClosestByLimitedRange(this.pos, colony.availableLinks, 2);
      this.colony.linkNetwork.claimLink(this.link);
      this.towers = this.pos.findInRange(colony.towers, 3);
    }
    this.transportRequests = new TransportRequestGroup(); // commandCenter always gets its own request group
    this.observeRoom = undefined;
  }

  refresh() {
    this.memory = Mem.wrap(this.colony.memory, "commandCenter");
    $.refreshRoom(this);
    $.refresh(this, "storage", "terminal", "powerSpawn", "nuker", "observer", "link", "towers");
    this.transportRequests.refresh();
    this.observeRoom = undefined;
  }

  spawnMoarOverlords() {
    if (this.link || this.terminal) {
      this.overlord = new CommandCenterOverlord(this);
    }
  }

  // Idle position
  get idlePos(): RoomPosition {
    if (this.colony.bunker) {
      return this.colony.bunker.anchor;
    }
    if (!this.memory.idlePos || Game.time % 25 == 0) {
      this.memory.idlePos = this.findIdlePos();
    }
    return derefRoomPosition(this.memory.idlePos);
  }

  /* Find the best idle position */
  private findIdlePos(): RoomPosition {
    // Try to match as many other structures as possible
    const proximateStructures: Structure[] = compact([
      this.link!,
      this.terminal!,
      this.powerSpawn!,
      this.nuker!,
      ...this.towers,
    ]);
    const neighbors = getRoomPositionNeighbors(this.storage.pos);
    let best = neighbors[0];
    let mostNearby = -1;
    for (const pos of neighbors) {
      let nearby = 0;
      for (const structure of proximateStructures) {
        if (structure.pos.isNearTo(pos) && !structure.pos.isEqualTo(pos)) nearby++;
      }
      if (nearby >= mostNearby) {
        best = pos;
        mostNearby = nearby;
      }
    }
    return best;
  }

  /* Register a link transfer store if the link is sufficiently full */
  private registerLinkTransferRequests(): void {
    if (this.link) {
      if (getStoredEnergy(this.link) > CommandCenter.settings.linksTransmitAt) {
        this.colony.linkNetwork.requestTransmit(this.link);
      }
    }
  }

  private registerRequests(): void {
    // Refill core spawn (only applicable to bunker layouts)
    if (this.colony.bunker?.coreSpawn) {
      if (
        getStoredEnergy(this.colony.bunker.coreSpawn) <
        getEnergyCapacity(this.colony.bunker.coreSpawn)
      ) {
        this.transportRequests.requestInput(this.colony.bunker.coreSpawn, Priority.Normal);
      }
    }

    // If the link has energy and nothing needs it, empty it
    if (this.link && getStoredEnergy(this.link) > 0) {
      if (this.colony.linkNetwork.receive.length == 0 || this.link.cooldown > 3) {
        this.transportRequests.requestOutput(this.link, Priority.High);
      }
    }

    // Nothing else should request if you're trying to start a room back up again
    if (this.colony.state.bootstrapping) {
      return;
    }

    // Supply requests:

    // If the link is empty and can send energy and something needs energy, fill it up
    if (
      this.link &&
      getStoredEnergy(this.link) < 0.9 * getEnergyCapacity(this.link) &&
      this.link.cooldown <= 1
    ) {
      if (this.colony.linkNetwork.receive.length > 0) {
        // If something wants energy
        this.transportRequests.requestInput(this.link, Priority.Critical);
      }
    }
    // Refill towers as needed with variable priority
    const refillTowers = this.towers.filter(
      (tower) => getStoredEnergy(tower) < CommandCenter.settings.refillTowersBelow,
    );
    refillTowers.forEach((tower) => this.transportRequests.requestInput(tower, Priority.High));

    this.registerPowerSpawnRequests();

    // Refill nuker with low priority
    if (this.nuker) {
      if (
        !this.colony.prioritizesController &&
        getStoredEnergy(this.nuker) < getEnergyCapacity(this.nuker) &&
        ((getStoredEnergy(this.storage) > 200000 && this.nuker.cooldown <= 1000) ||
          getStoredEnergy(this.storage) > 800000)
      ) {
        this.transportRequests.requestInput(this.nuker, Priority.Low);
      }
      if (
        getStoredGhodium(this.nuker) < getGhodiumCapacity(this.nuker) &&
        this.colony.assets[RESOURCE_GHODIUM] >= LAB_MINERAL_CAPACITY
      ) {
        this.transportRequests.requestInput(this.nuker, Priority.Low, {
          resourceType: RESOURCE_GHODIUM,
        });
      }
    }

    if (this.storage && this.terminal) {
      if (getStoredOps(this.storage) < 3000 && getStoredOps(this.terminal) > 100) {
        this.transportRequests.requestInput(this.storage, Priority.Normal, {
          resourceType: RESOURCE_OPS,
        });
      }
    }
  }

  requestRoomObservation(roomName: string) {
    this.observeRoom = roomName;
  }

  private runObserver(): void {
    if (this.observer) {
      if (this.observeRoom) {
        this.observer.observeRoom(this.observeRoom);
        return;
      }
      if (CommandCenter.settings.enableIdleObservation && Game.time % 1000 < 100) {
        const axisLength = MAX_OBSERVE_DISTANCE * 2 + 1;
        const dx = (Game.time % axisLength) - MAX_OBSERVE_DISTANCE;
        const dy = Math.floor((Game.time % axisLength ** 2) / axisLength) - MAX_OBSERVE_DISTANCE;
        if (dx == 0 && dy == 0) {
          return;
        }
        const roomToObserve = Cartographer.findRelativeRoomName(this.pos.roomName, dx, dy);
        this.observer.observeRoom(roomToObserve);
        return;
      }
      const radius = Math.max(
        powerBankScanSettings()?.maxRange ?? 0,
        depositScanSettings()?.maxRange ?? 0,
      );
      if (radius && this.observer.my && this.observer.isActive()) {
        const target = nextHighwayObservation(this.colony.name, radius);
        if (target) this.observer.observeRoom(target);
      }
    }
  }

  // Only count energy the manager can withdraw. Other colony assets include labs and factory stock.
  private get powerEnergySurplus(): number {
    return (
      (this.storage.store.energy ?? 0) +
      (this.terminal?.store.energy ?? 0) -
      CommandCenter.settings.powerEnergyReserve
    );
  }

  private get activePowerSpawn(): StructurePowerSpawn | undefined {
    const { state } = this.colony;
    if (
      !this.powerSpawn?.my ||
      !this.storage ||
      state.bootstrapping ||
      state.isEvacuating ||
      state.isRebuilding ||
      this.powerEnergySurplus < 0 ||
      !this.powerSpawn.isActive()
    )
      return;
    return this.powerSpawn;
  }

  private registerPowerSpawnRequests(): void {
    const spawn = this.activePowerSpawn;
    if (!spawn) return;
    const power = getStoredPower(spawn) ?? 0;
    const energy = getStoredEnergy(spawn) ?? 0;
    const surplus = this.powerEnergySurplus;
    // Fuel only the power already delivered, including a partial final load.
    const energyCapacity = getEnergyCapacity(spawn);
    const energyTarget = Math.min(energyCapacity, power * POWER_SPAWN_ENERGY_RATIO);
    if (energy < energyTarget && energy < energyCapacity / 2) {
      this.transportRequests.requestInput(spawn, Priority.NormalLow, {
        amount: Math.min(energyTarget - energy, surplus),
      });
      return;
    }

    const powerCapacity = getPowerCapacity(spawn);
    if (power >= powerCapacity / 2 || energy + surplus < POWER_SPAWN_ENERGY_RATIO) return;
    const available = (getStoredPower(this.storage) ?? 0) + (this.terminal?.store.power ?? 0);
    if (available > 0) {
      this.transportRequests.requestInput(spawn, Priority.NormalLow, {
        resourceType: RESOURCE_POWER,
        amount: Math.min(available, powerCapacity - power),
      });
    }
  }

  private runPowerSpawn(): void {
    const spawn = this.activePowerSpawn;
    if (!spawn || !spawn.store.power || spawn.store.energy < POWER_SPAWN_ENERGY_RATIO) return;
    const result = spawn.processPower();
    if (Game.time % 20 === 0) {
      if (result === OK) log.info(`Processing power in ${getRoomPrint(this.room)}`);
      else log.warning(`Could not process power in ${getRoomPrint(this.room)} (${result})`);
    }
  }

  // Initialization and operation ====================================================================================

  init(): void {
    this.registerLinkTransferRequests();
    this.registerRequests();
  }

  run(): void {
    this.runObserver();
    this.runPowerSpawn();
  }
}
