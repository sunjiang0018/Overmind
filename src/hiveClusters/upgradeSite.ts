import { getStoredEnergy, isStructureEmpty } from "../game/Structures";
import { getRoomConstructionSites } from "../game/Room";
import {
  getRoomPositionPrint,
  roomPositionAvailableNeighbors,
  roomPositionFindClosestByLimitedRange,
  roomPositionGetPositionsAtRange,
  roomPositionIsWalkable,
} from "../game/RoomPosition";
import { getRoomContainers } from "../game/RoomStructures";
import { $ } from "../caching/GlobalCache";
import { Colony, ColonyStage, DEFCON } from "../Colony";
import { Roles, Setups } from "../creepSetups/setups";
import { log } from "../console/log";
import { Mem } from "../memory/Memory";
import { UpgradingOverlord } from "../overlords/core/upgrader";
import { profile } from "../profiler/decorator";
import { Stats } from "../stats/stats";
import { hasMinerals } from "../utilities/utils";
import { shouldBatchUpgradeSupply } from "../~settings";
import { HiveCluster } from "./_HiveCluster";
import { max, defaults as nativeDefaults } from "es-toolkit/compat";
import { sumBy } from "es-toolkit";

interface UpgradeSiteMemory {
  stats: { downtime: number };
  speedFactor: number; // Multiplier on upgrade parts for fast growth
}

/**
 * Upgrade sites group upgrade-related structures around a controller, such as an input link and energy container
 */
@profile
export class UpgradeSite extends HiveCluster {
  memory: UpgradeSiteMemory;
  controller: StructureController; // The controller for the site
  upgradePowerNeeded: number;
  link: StructureLink | undefined; // The primary object receiving energy for the site
  battery: StructureContainer | undefined; // The container to provide an energy buffer
  batteryPos: RoomPosition | undefined;
  overlord: UpgradingOverlord;
  // energyPerTick: number;

  static settings = {
    energyBuffer: 100000, // Number of upgrader parts scales with energy minus this value
    // This much excess energy adds one extra body repetition.
    // TODO: scaling needs to increase with the new storage/terminal system.
    energyPerBodyUnit: 20000,
    minLinkDistance: 10, // Required distance to build link
    linksRequestBelow: 200, // Links request energy when less than this amount
  };

  constructor(colony: Colony, controller: StructureController) {
    super(colony, controller, "upgradeSite");
    this.controller = controller;
    this.memory = Mem.wrap(this.colony.memory, "upgradeSite");
    // Register bettery
    $.set(this, "battery", () => {
      const allowableContainers = getRoomContainers(this.room).filter(
        (container) => container.pos.findInRange(FIND_SOURCES, 1).length == 0,
      ); // only count containers that aren't near sources
      return roomPositionFindClosestByLimitedRange(this.pos, allowableContainers, 3);
    });
    this.batteryPos = $.pos(this, "batteryPos", () => {
      if (this.battery) {
        return this.battery.pos;
      }
      const inputSite = this.findInputConstructionSite();
      if (inputSite) {
        return inputSite.pos;
      }
      return (
        this.calculateBatteryPos() ||
        log.alert(`Upgrade site at ${getRoomPositionPrint(this.pos)}: no batteryPos!`)
      );
    });
    if (this.batteryPos) this.colony.destinations.push({ pos: this.batteryPos, order: 0 });
    // Register link
    $.set(this, "link", () =>
      roomPositionFindClosestByLimitedRange(this.pos, colony.availableLinks, 3),
    );
    this.colony.linkNetwork.claimLink(this.link);
    this.upgradePowerNeeded = this.getUpgradePowerNeeded();
    // // Energy per tick is sum of upgrader body parts and nearby worker body parts
    // this.energyPerTick = $.number(this, 'energyPerTick', () =>
    // 	_.sum(this.overlord.upgraders, upgrader => upgrader.getActiveBodyparts(WORK)) +
    // 	_.sum(_.filter(this.colony.getCreepsByRole(WorkerSetup.role), worker =>
    // 			  worker.pos.inRangeTo((this.link || this.battery || this).pos, 2)),
    // 		  worker => worker.getActiveBodyparts(WORK)));
    // Compute stats
    this.stats();
  }

  refresh() {
    this.memory = Mem.wrap(this.colony.memory, "upgradeSite");
    $.refreshRoom(this);
    $.refresh(this, "controller", "battery", "link");
    if (this.colony.prioritizesController) this.upgradePowerNeeded = this.getUpgradePowerNeeded();
  }

  spawnMoarOverlords() {
    // Register overlord
    this.overlord = new UpgradingOverlord(this);
  }

  findInputConstructionSite(): ConstructionSite | undefined {
    const nearbyInputSites = this.pos.findInRange(getRoomConstructionSites(this.room), 4, {
      filter: (s: ConstructionSite) =>
        s.structureType == STRUCTURE_CONTAINER || s.structureType == STRUCTURE_LINK,
    });
    return nearbyInputSites[0];
  }

  get operatingReserve(): number {
    return Math.max(5000, 2 * this.room.energyCapacityAvailable);
  }

  private availableEnergy(staged: number): number {
    if (this.colony.state.bootstrapping || this.colony.defcon > DEFCON.safe) return 0;
    return Math.max(0, (this.colony.storage?.store.energy ?? 0) + staged - this.operatingReserve);
  }

  get surplusEnergy(): number {
    return this.availableEnergy(0);
  }

  private getUpgradePowerNeeded(): number {
    if (this.colony.prioritizesController) {
      const surplus = this.surplusEnergy;
      if (!surplus) return 0;
      const target = Math.ceil(surplus / CREEP_LIFE_TIME);
      if (this.controller.level === 8) return Math.min(target, CONTROLLER_MAX_UPGRADE_PER_TICK);
      const input = this.link ?? this.battery;
      const slots = input
        ? $.number(
            this,
            "upgradeSlots:" + input.id,
            () =>
              roomPositionAvailableNeighbors(input.pos, true).filter((pos) =>
                pos.inRangeTo(this.controller, 3),
              ).length,
          )
        : 1;
      const workPerUpgrader = Setups.upgraders.default.getBodyPotential(WORK, this.colony);
      return Math.min(target, Math.max(1, slots) * workPerUpgrader);
    }
    return $.number(this, "upgradePowerNeeded", () => {
      if (this.room.storage) {
        // Workers perform upgrading until storage is set up
        const amountOver = Math.max(
          this.colony.assets.energy - UpgradeSite.settings.energyBuffer,
          0,
        );
        let upgradePower = 1 + Math.floor(amountOver / UpgradeSite.settings.energyPerBodyUnit);
        if (amountOver > 800000) {
          upgradePower *= 4; // double upgrade power if we have lots of surplus energy
        } else if (amountOver > 500000) {
          upgradePower *= 2;
        }
        if (this.controller.level == 8) {
          if (this.colony.assets.energy < 30000) {
            upgradePower = 0;
          } else {
            upgradePower = Math.min(upgradePower, 15); // don't go above 15 work parts at RCL 8
          }
        } else if (this.controller.level >= 6) {
          // Can set a room to upgrade at an accelerated rate manually
          upgradePower =
            this.memory.speedFactor != undefined
              ? upgradePower * this.memory.speedFactor
              : upgradePower;
        }
        return upgradePower;
      } else {
        return 0;
      }
    });
  }

  init(): void {
    // Register energy requests
    let budget =
      this.colony.prioritizesController &&
      this.colony.storage &&
      this.controller.ticksToDowngrade >= 500
        ? this.surplusEnergy
        : Infinity;
    const batch =
      Number.isFinite(budget) &&
      this.colony.stage !== ColonyStage.Larva &&
      shouldBatchUpgradeSupply(this.colony.name) &&
      !this.colony.state.isRebuilding &&
      !this.colony.state.isEvacuating;
    if (this.link && getStoredEnergy(this.link) < UpgradeSite.settings.linksRequestBelow) {
      const source = batch ? this.colony.commandCenter?.link : undefined;
      // A manager may need several trips to fill the link. Don't cancel and empty
      // a partly funded send just because its first load has left storage.
      const staged = source ? getStoredEnergy(source) : 0;
      if (
        budget >= LINK_CAPACITY ||
        (staged > 0 && this.availableEnergy(staged) >= LINK_CAPACITY)
      ) {
        this.colony.linkNetwork.requestReceive(this.link);
        // Keep the unfinished part of this send out of simultaneous truck orders.
        if (
          source &&
          source.cooldown <= 1 &&
          this.colony
            .getCreepsByRole(Roles.manager)
            .some((manager) => !manager.spawning && manager.pos.isNearTo(source.pos))
        ) {
          budget -= LINK_CAPACITY - staged;
        }
      }
    }
    const inThreshold = this.colony.stage == ColonyStage.Larva ? 0.75 : 0.5;
    if (this.battery) {
      if (this.colony.stage == ColonyStage.Larva) {
        if (getStoredEnergy(this.battery) < inThreshold * this.battery.store.getCapacity()) {
          const workers = this.colony.overlords.work.workers;
          const energyPerTick =
            UPGRADE_CONTROLLER_POWER * sumBy(workers, (worker) => worker.getBodyparts(WORK));
          this.colony.logisticsNetwork.requestInput(this.battery, { dAmountdt: energyPerTick });
        }
      } else {
        if (
          budget > 0 &&
          getStoredEnergy(this.battery) < inThreshold * this.battery.store.getCapacity()
        ) {
          const energyPerTick = UPGRADE_CONTROLLER_POWER * this.upgradePowerNeeded;
          const capacity = this.battery.store.getCapacity();
          this.colony.logisticsNetwork.requestInput(this.battery, {
            amount: Math.min(budget, this.battery.store.getFreeCapacity(RESOURCE_ENERGY)),
            dAmountdt: budget >= capacity ? energyPerTick : 0,
            ...(batch && {
              bufferedEnergy:
                getStoredEnergy(this.battery) + (this.link ? getStoredEnergy(this.link) : 0),
            }),
          });
        }
      }
      if (hasMinerals(this.battery.store)) {
        // get rid of any minerals in the container if present
        this.colony.logisticsNetwork.requestOutputMinerals(this.battery);
      }
    }
  }

  /**
   * Calculate where the input will be built for this site
   */
  private calculateBatteryPos(): RoomPosition | undefined {
    let originPos: RoomPosition | undefined;
    if (this.colony.storage) {
      originPos = this.colony.storage.pos;
    } else if (this.colony.roomPlanner.storagePos) {
      originPos = this.colony.roomPlanner.storagePos;
    } else {
      return;
    }
    // Find all positions at range 2 from controller
    let inputLocations: RoomPosition[] = [];
    for (const pos of roomPositionGetPositionsAtRange(this.pos, 2)) {
      if (roomPositionIsWalkable(pos, true)) {
        inputLocations.push(pos);
      }
    }
    // Try to find locations where there is maximal standing room
    const maxNeighbors =
      max(inputLocations.map((pos) => roomPositionAvailableNeighbors(pos, true).length)) ??
      -Infinity;
    inputLocations = inputLocations.filter(
      (pos) => roomPositionAvailableNeighbors(pos, true).length >= maxNeighbors,
    );
    // Return location closest to storage by path
    const inputPos = originPos.findClosestByPath(inputLocations);
    if (inputPos) {
      return inputPos;
    }
  }

  /**
   * Build a container output at the optimal location
   */
  private buildBatteryIfMissing(): void {
    if (!this.battery && !this.findInputConstructionSite()) {
      const buildHere = this.batteryPos;
      if (buildHere) {
        const result = buildHere.createConstructionSite(STRUCTURE_CONTAINER);
        if (result == OK) {
          return;
        } else {
          log.warning(
            `Upgrade site at ${getRoomPositionPrint(this.pos)}: cannot build battery! Result: ${result}`,
          );
        }
      }
    }
  }

  private stats() {
    const defaults = {
      downtime: 0,
    };
    if (!this.memory.stats) this.memory.stats = defaults;
    nativeDefaults(this.memory.stats, defaults);
    // Compute downtime
    this.memory.stats.downtime =
      (this.memory.stats.downtime * (CREEP_LIFE_TIME - 1) +
        (this.battery ? +isStructureEmpty(this.battery) : 0)) /
      CREEP_LIFE_TIME;
    Stats.log(`colonies.${this.colony.name}.upgradeSite.downtime`, this.memory.stats.downtime);
  }

  run(): void {
    if (Game.time % 25 == 7 && this.colony.level >= 2) {
      this.buildBatteryIfMissing();
    }
  }
}
