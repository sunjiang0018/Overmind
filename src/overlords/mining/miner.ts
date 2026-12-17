import { maxBy, minBy } from "es-toolkit/compat";
import { getRoomDroppedEnergy, getRoomPrint, getRoomStructures } from "../../game/Room";
import {
  getStoredEnergy,
  getEnergyCapacity,
  isControllerReservedByMe,
  isStructureWalkable,
} from "../../game/Structures";
import { getRoomContainers, getRoomMineral, getRoomSources } from "../../game/RoomStructures";
import {
  getRoomPositionPrint,
  roomPositionAvailableNeighbors,
  roomPositionFindClosestByLimitedRange,
  roomPositionGetPositionAtDirection,
  roomPositionGetPositionsInRange,
  roomPositionInRangeToPos,
  roomPositionIsWalkable,
  roomPositionLookForStructure,
} from "../../game/RoomPosition";
import { $ } from "../../caching/GlobalCache";
import { ColonyStage } from "../../Colony";
import { log } from "../../console/log";
import { bodyCost, CreepSetup } from "../../creepSetups/CreepSetup";
import { Roles, Setups } from "../../creepSetups/setups";
import { DirectiveOutpost } from "../../directives/colony/outpost";
import { DirectiveHarvest } from "../../directives/resource/harvest";
import { Pathing } from "../../movement/Pathing";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canWorkKeeperSite, retreatFromKeeperSite } from "../../strategy/keeperMining";
import { Cartographer, ROOMTYPE_SOURCEKEEPER } from "../../utilities/Cartographer";
import { getCacheExpiration } from "../../utilities/utils";
import { Zerg } from "../../zerg/Zerg";
import { getPlannedMiningLinks, isSharedKeeperRoom } from "../../~settings";
import { Overlord, OverlordMemory } from "../Overlord";
import { compact, sum, sumBy, uniq } from "es-toolkit";

export const StandardMinerSetupCost = bodyCost(
  Setups.drones.miners.standard.generateBody(Infinity),
);

export const DoubleMinerSetupCost = bodyCost(Setups.drones.miners.double.generateBody(Infinity));

const BUILD_OUTPUT_FREQUENCY = 15;
const SUICIDE_CHECK_FREQUENCY = 3;
const MINER_SUICIDE_THRESHOLD = 200;
const DISMANTLE_CHECK_FREQUENCY = 1500;

const DISMANTLE_CHECK = "dc";

interface MiningOverlordMemory extends OverlordMemory {
  doubleSource?: boolean;
  [DISMANTLE_CHECK]?: number;
  dismantleNeeded?: boolean;
}

/**
 * Spawns miners to harvest from remote, owned, or sourcekeeper energy deposits. Standard mining actions have been
 * heavily CPU-optimized
 */
@profile
export class MiningOverlord extends Overlord {
  memory: MiningOverlordMemory;

  room: Room | undefined;
  distance: number;
  source: Source | undefined;
  secondSource: Source | undefined;
  isDisabled: boolean;
  container: StructureContainer | undefined;
  link: StructureLink | undefined;
  constructionSite: ConstructionSite | undefined;
  harvestPos: RoomPosition | undefined;
  miners: Zerg[];
  energyPerTick: number;
  miningPowerNeeded: number;
  mode: "early" | "SK" | "link" | "standard" | "double";
  setup: CreepSetup;
  minersNeeded: number;
  allowDropMining: boolean;

  private nearbyHarvestPos: RoomPosition | undefined;
  private plannedLinkPos: RoomPosition | undefined;
  private dismantlePositions: RoomPosition[] | undefined;

  static settings = {
    minLinkDistance: 10,
    dropMineUntilRCL: 3,
  };

  constructor(directive: DirectiveHarvest, priority: number) {
    super(directive, "mine", priority);
    this.distance = directive.distance;

    this.priority += this.outpostIndex * OverlordPriority.remoteRoom.roomIncrement;
    this.miners = this.zerg(Roles.drone);

    // Populate structures
    this.populateStructures();

    // Check if dismantling is needed
    if (Cartographer.roomType(this.pos.roomName) === ROOMTYPE_SOURCEKEEPER) {
      // Keeper lairs next to a source are permanent, never dismantling targets.
      delete this.memory.dismantleNeeded;
    } else if (this.memory.dismantleNeeded || Game.time > (this.memory[DISMANTLE_CHECK] || 0)) {
      if (this.room) {
        this.dismantlePositions = this.getDismantlePositions();
        if (this.dismantlePositions.length > 0) {
          this.memory.dismantleNeeded = true;
          this.dismantlePositions = this.getDismantlePositions();
        } else {
          this.memory[DISMANTLE_CHECK] = getCacheExpiration(
            DISMANTLE_CHECK_FREQUENCY,
            DISMANTLE_CHECK_FREQUENCY / 5,
          );
        }
      }
    }

    // Compute energy output
    if (Cartographer.roomType(this.pos.roomName) == ROOMTYPE_SOURCEKEEPER) {
      this.energyPerTick = SOURCE_ENERGY_KEEPER_CAPACITY / ENERGY_REGEN_TIME;
    } else if (this.colony.level >= DirectiveOutpost.settings.canSpawnReserversAtRCL) {
      this.energyPerTick = SOURCE_ENERGY_CAPACITY / ENERGY_REGEN_TIME;
    } else {
      this.energyPerTick = SOURCE_ENERGY_NEUTRAL_CAPACITY / ENERGY_REGEN_TIME;
    }
    this.miningPowerNeeded = Math.ceil(this.energyPerTick / HARVEST_POWER) + 1;

    // this.checkForNearbyMines();

    // Decide operating mode
    if (Cartographer.roomType(this.pos.roomName) == ROOMTYPE_SOURCEKEEPER) {
      this.mode = "SK";
      this.setup = Setups.drones.miners.sourceKeeper;
    } else if (this.colony.room.energyCapacityAvailable < StandardMinerSetupCost) {
      this.mode = "early";
      this.setup = Setups.drones.miners.default;
    }
    // else if (this.isDoubleSource() && this.colony.room.energyCapacityAvailable > DoubleMinerSetupCost) {
    // 	this.mode = 'double';
    // 	this.setup = Setups.drones.miners.double;
    // }
    else if (this.link) {
      this.mode = "link";
      if (this.colony.assets.energy >= 100000) {
        this.setup = Setups.drones.miners.linkOptimized;
      } else {
        this.setup = Setups.drones.miners.default;
      }
    } else {
      this.mode = "standard";
      // this.setup = Game.cpu.bucket < 9500 ? Setups.drones.miners.standardCPU : Setups.drones.miners.standard;
      this.setup = Setups.drones.miners.standard;
      // todo: double miner condition
    }

    const miningPowerEach = this.setup.getBodyPotential(WORK, this.colony);
    // this.minersNeeded = this.isDisabled ? 0 : Math.min(Math.ceil(this.miningPowerNeeded / miningPowerEach),
    // 							 this.pos.availableNeighbors(true).length);
    this.minersNeeded = Math.min(
      Math.ceil(this.miningPowerNeeded / miningPowerEach),
      roomPositionAvailableNeighbors(this.pos, true).length,
    );
    this.minersNeeded = this.isDisabled ? 0 : this.minersNeeded;
    // Allow drop mining at low levels
    this.allowDropMining = this.colony.level < MiningOverlord.settings.dropMineUntilRCL;
    if (this.mode != "early" && !this.allowDropMining) {
      if (this.nearbyHarvestPos) {
        this.harvestPos = this.nearbyHarvestPos;
      } else if (this.container) {
        this.harvestPos = this.container.pos;
      } else if (this.link) {
        this.harvestPos = roomPositionAvailableNeighbors(this.link.pos, true).find(
          (pos) => pos.getRangeTo(this) == 1,
        )!;
      } else {
        this.harvestPos = this.calculateContainerPos();
      }
    }
  }

  /**
   * Calculates if this source has another one very nearby that should be handled by the same miner
   * TODO: plug in
   */
  private isDoubleSource(): boolean {
    if (this.memory.doubleSource !== undefined) {
      return this.memory.doubleSource;
    }
    const room = Game.rooms[this.pos.roomName];
    if (room) {
      this.source = this.source || getRoomSources(room)[0];
      const otherSource = this.source.pos
        .findInRange(FIND_SOURCES, 2)
        .find((source) => source.id != (this.source ? this.source.id : ""));
      if (otherSource) {
        this.secondSource = otherSource;
        // If its over 1 spot away, is there spot in between to mine?
        if (this.source.pos.getRangeTo(this.secondSource) > 1) {
          const miningPos = roomPositionGetPositionAtDirection(
            this.source.pos,
            this.source.pos.getDirectionTo(this.secondSource.pos),
          );
          if (!roomPositionIsWalkable(miningPos)) {
            // console.log(`Double mining found but there is no spot between ${this.secondSource}
            // ${this.secondSource.pos.print} isWalkable ${miningPos}`);
            return false;
          }
        }
        // Disable mining from the source with greater id
        if (this.source.id > this.secondSource.id) {
          // console.log(`This is a disabled mining ${this.directive.name} via source id`);
          this.isDisabled = true;
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Checks if dismantling is needed in the operating room
   */
  private getDismantlePositions(): RoomPosition[] {
    const dismantleStructures: Structure[] = [];
    if (this.room) {
      const targets = compact([...getRoomSources(this.room), this.room.controller]) as RoomObject[];
      for (const target of targets) {
        // Add blocking structures
        const blockingStructure = this.findBlockingStructure(target);
        if (blockingStructure) {
          dismantleStructures.push(blockingStructure);
        }
        // Add unwalkable structures with low hits in 2 range
        for (const pos of roomPositionGetPositionsInRange(target.pos, 2, false, false)) {
          const unwalkableStructure = pos
            .lookFor(LOOK_STRUCTURES)
            .find((s) => !isStructureWalkable(s));
          if (unwalkableStructure && !(<OwnedStructure>unwalkableStructure).my) {
            dismantleStructures.push(unwalkableStructure);
          }
        }
      }
    } else {
      log.error(
        `MiningOverlord.getDismantleStructures() called with no vision in room ${this.pos.roomName}!`,
      );
    }
    return uniq(dismantleStructures.map((s) => s.pos));
  }

  /**
   * Finds the structure which is blocking access to a source or controller
   */
  private findBlockingStructure(target: RoomObject): Structure | undefined {
    if (!this.room) return;
    const pos = Pathing.findBlockingPos(
      this.colony.pos,
      target.pos,
      getRoomStructures(this.room).filter((s) => !isStructureWalkable(s)),
    );
    if (pos) {
      const structure = pos.lookFor(LOOK_STRUCTURES).find((s) => !isStructureWalkable(s));
      return (
        structure ||
        log.error(`${this.print}: no structure at blocking pos ${getRoomPositionPrint(pos)}!`)
      );
    }
  }

  private assignNearbyHarvestPosition(
    room: Room,
    sources: Source[],
    plannedLinks: RoomPosition[],
  ): RoomPosition | undefined {
    const blockers = compact([...sources, getRoomMineral(room), room.controller]);
    const containers = getRoomContainers(room);
    const containerSites = room
      .find(FIND_MY_CONSTRUCTION_SITES)
      .filter((site) => site.structureType == STRUCTURE_CONTAINER);
    const links = this.colony.availableLinks;
    const preference = (pos: RoomPosition) => {
      if (containers.some((container) => pos.isEqualTo(container.pos))) return 0;
      if (containerSites.some((site) => pos.isEqualTo(site.pos))) return 1;
      if (links.some((link) => pos.isNearTo(link.pos))) return 2;
      return sources.filter((source) => pos.isNearTo(source.pos)).length + 2;
    };
    const mines = sources
      .map((source) => {
        const linkPos = plannedLinks.find((pos) => pos.inRangeTo(source.pos, 2));
        const positions = roomPositionAvailableNeighbors(source.pos, true)
          .filter((pos) => !linkPos || pos.getRangeTo(linkPos) == 1)
          .filter((pos) => !blockers.some((blocker) => pos.isEqualTo(blocker.pos)))
          .sort((a, b) => preference(a) - preference(b));
        return { source, positions };
      })
      .sort(
        (a, b) => a.positions.length - b.positions.length || a.source.id.localeCompare(b.source.id),
      );

    const assigned = new Map<Id<Source>, RoomPosition>();
    const claimPosition = (mine: (typeof mines)[number], visited: Set<Id<Source>>): boolean => {
      visited.add(mine.source.id);
      const free = mine.positions.find(
        (pos) => !mines.some(({ source }) => assigned.get(source.id)?.isEqualTo(pos)),
      );
      if (free) {
        assigned.set(mine.source.id, free);
        return true;
      }
      // If every tile is claimed, try moving an earlier mine to another valid tile.
      for (const pos of mine.positions) {
        const owner = mines.find(({ source }) => assigned.get(source.id)?.isEqualTo(pos));
        if (owner && !visited.has(owner.source.id) && claimPosition(owner, visited)) {
          assigned.set(mine.source.id, pos);
          return true;
        }
      }
      return false;
    };
    for (const mine of mines) {
      claimPosition(mine, new Set());
    }
    return this.source && assigned.get(this.source.id);
  }

  private populateStructures() {
    const room = Game.rooms[this.pos.roomName];
    if (!room) return;

    this.source = this.pos.lookFor(LOOK_SOURCES)[0];
    const sources = getRoomSources(room);
    const plannedLinks = getPlannedMiningLinks(this.pos.roomName);
    const linkPos = plannedLinks.find((pos) => pos.inRangeTo(this.pos, 2));
    this.plannedLinkPos = linkPos;
    const harvestPos =
      linkPos ||
      sources.some((source) => {
        const range = source.pos.getRangeTo(this.pos);
        return range > 0 && range <= 2;
      })
        ? this.assignNearbyHarvestPosition(room, sources, plannedLinks)
        : undefined;
    this.nearbyHarvestPos = harvestPos;
    const sites = this.pos.findInRange(FIND_MY_CONSTRUCTION_SITES, 2);
    const plannedLinkSite =
      linkPos &&
      sites.find((site) => site.structureType == STRUCTURE_LINK && site.pos.isEqualTo(linkPos));
    this.constructionSite =
      plannedLinkSite ??
      sites.find((site) => {
        if (site.structureType == STRUCTURE_CONTAINER) {
          return !harvestPos || site.pos.isEqualTo(harvestPos);
        }
        return (
          !linkPos &&
          site.structureType == STRUCTURE_LINK &&
          (!harvestPos || site.pos.isNearTo(harvestPos))
        );
      });
    const containers = getRoomContainers(room);
    this.container = harvestPos
      ? containers.find((container) => container.pos.isEqualTo(harvestPos))
      : roomPositionFindClosestByLimitedRange(this.pos, containers, 1);
    this.link = roomPositionFindClosestByLimitedRange(this.pos, this.colony.availableLinks, 2, {
      filter: (link: StructureLink) =>
        (!linkPos || link.pos.isEqualTo(linkPos)) && (!harvestPos || link.pos.isNearTo(harvestPos)),
    });
  }

  refresh() {
    if (!this.room && Game.rooms[this.pos.roomName]) {
      // if you just gained vision of this room
      this.populateStructures();
      if (this.nearbyHarvestPos && this.mode != "early" && !this.allowDropMining) {
        this.harvestPos = this.nearbyHarvestPos;
      }
    }
    super.refresh();
    // Refresh your references to the objects
    $.refresh(this, "source", "container", "link", "constructionSite");
  }

  /**
   * Calculate where the container output will be built for this site
   */
  private calculateContainerPos(): RoomPosition {
    if (this.nearbyHarvestPos) return this.nearbyHarvestPos;

    // log.debug(`Computing container position for mining overlord at ${this.pos.print}...`);
    let originPos: RoomPosition | undefined;
    if (this.colony.storage) {
      originPos = this.colony.storage.pos;
    } else if (this.colony.roomPlanner.storagePos) {
      originPos = this.colony.roomPlanner.storagePos;
    }
    if (originPos) {
      const path = Pathing.findShortestPath(this.pos, originPos).path;
      const pos = path.find((pos) => pos.getRangeTo(this) == 1);
      if (pos) return pos;
    }
    // Shouldn't ever get here
    log.warning(`Last resort container position calculation for ${this.print}!`);
    return roomPositionAvailableNeighbors(this.pos, true)[0];
  }

  /**
   * Add or remove containers as needed to keep exactly one of container | link
   */
  private addRemoveContainer(): void {
    if (this.allowDropMining) {
      return; // only build containers in reserved, owned, or SK rooms
    }
    // Create container if there is not already one being built and no link
    if (!this.container && !this.constructionSite && !this.link) {
      const containerPos = this.calculateContainerPos();
      if (!containerPos) {
        log.error(`${this.print}: can't build container at ${this.room}`);
        return;
      }
      const container = containerPos
        ? (roomPositionLookForStructure(containerPos, STRUCTURE_CONTAINER) as
            | StructureContainer
            | undefined)
        : undefined;
      if (container) {
        log.warning(
          `${this.print}: this.container out of sync at ${getRoomPositionPrint(containerPos)}`,
        );
        this.container = container;
        return;
      }
      log.info(`${this.print}: building container at ${getRoomPositionPrint(containerPos)}`);
      const result = containerPos.createConstructionSite(STRUCTURE_CONTAINER);
      if (result != OK) {
        log.error(
          `${this.print}: cannot build container at ${getRoomPositionPrint(containerPos)}! Result: ${result}`,
        );
      }
      return;
    }
    // Destroy container if link is nearby
    if (this.container && this.link) {
      // safety checks
      if (
        this.colony.hatchery &&
        this.container.pos.getRangeTo(this.colony.hatchery) > 2 &&
        this.container.pos.getRangeTo(this.colony.upgradeSite) > 3
      ) {
        log.info(
          `${this.print}: container and link present; destroying container at ${getRoomPositionPrint(this.container.pos)}`,
        );
        this.container.destroy();
      }
    }
  }

  private registerEnergyRequests(): void {
    const container = this.container;
    if (container) {
      const transportCapacity = 200 * this.colony.level;
      const threshold = this.colony.stage > ColonyStage.Larva ? 0.8 : 0.5;
      if (
        this.source &&
        this.colony.storage &&
        this.pos.roomName != this.colony.name &&
        !this.link &&
        Number.isFinite(this.distance) &&
        container.store.getUsedCapacity() == container.store.energy
      ) {
        const source = this.source;
        const harvestRate = sumBy(this.miners, (miner) =>
          !miner.spawning && miner.pos.isNearTo(source.pos)
            ? miner.getActiveBodyparts(WORK) * HARVEST_POWER
            : 0,
        );
        const drop = getRoomDroppedEnergy(source.room).find((resource) =>
          resource.pos.isEqualTo(container.pos),
        );
        this.colony.logisticsNetwork.requestOutput(container, {
          resourceType: RESOURCE_ENERGY,
          mine: {
            container,
            homeDistance: this.distance,
            drop,
            stock: {
              stored: container.store.energy,
              capacity: container.store.getCapacity(),
              dropped: drop?.amount ?? 0,
              harvestRate,
              sourceEnergy: source.energy,
              sourceCapacity: source.energyCapacity,
              regeneration: source.ticksToRegeneration ?? ENERGY_REGEN_TIME,
            },
          },
        });
      } else if (sum(Object.values(container.store)) > threshold * transportCapacity) {
        this.colony.logisticsNetwork.requestOutput(container, {
          resourceType: "all",
          dAmountdt: this.energyPerTick,
        });
      }
    }
    if (this.link) {
      // If the link will be full with next deposit from the miner
      const minerCapacity = 150;
      if (getStoredEnergy(this.link) + minerCapacity > getEnergyCapacity(this.link)) {
        this.colony.linkNetwork.requestTransmit(this.link);
      }
    }
  }

  init() {
    if (!canWorkKeeperSite(this.pos)) return;
    // Do not replace miners while harvesting is blocked by another user's reservation.
    const controller = this.room?.controller;
    if (!controller?.reservation || isControllerReservedByMe(controller)) {
      const prioritizeOutpost =
        this.colony.prioritizesEnergyIncome &&
        this.pos.roomName !== this.colony.name &&
        this.colony.isRoomActive(this.pos.roomName);
      let priority = this.priority;
      if (isSharedKeeperRoom(this.pos.roomName)) {
        priority = prioritizeOutpost
          ? OverlordPriority.remoteSKRoom.recoveryMine
          : OverlordPriority.remoteSKRoom.priorityMine;
      } else if (prioritizeOutpost) priority = OverlordPriority.ownedRoom.recoveryOutpostMine;
      this.wishlist(this.minersNeeded, this.setup, { priority });
    }
    this.registerEnergyRequests();
  }

  /**
   * Actions for handling mining at early RCL, when multiple miners and drop mining are used
   */
  private earlyMiningActions(miner: Zerg) {
    // Don't use goToMiningSite() here because miners will push each other around and waste CPU
    if (!roomPositionInRangeToPos(miner.pos, this.pos, 1)) {
      return miner.goTo(this);
    }

    // Container mining
    if (this.container) {
      if (
        this.container.hits < this.container.hitsMax &&
        miner.store.energy >=
          Math.min(miner.store.getCapacity(), REPAIR_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.goRepair(this.container);
      } else {
        if (sum(Object.values(miner.store)) < miner.store.getCapacity()) {
          return miner.goHarvest(this.source!);
        } else {
          return miner.goTransfer(this.container);
        }
      }
    }

    // Build output site
    if (this.constructionSite) {
      if (
        miner.store.energy >=
        Math.min(miner.store.getCapacity(), BUILD_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.goBuild(this.constructionSite);
      } else {
        return miner.goHarvest(this.source!);
      }
    }

    // Drop mining
    if (this.allowDropMining) {
      miner.goHarvest(this.source!);
      if (miner.store.energy > 0.8 * miner.store.getCapacity()) {
        // try to drop on top of largest drop if full
        const biggestDrop = maxBy(
          miner.pos.findInRange(getRoomDroppedEnergy(miner.room), 1),
          (drop) => drop.amount,
        );
        if (biggestDrop) {
          miner.goDrop(biggestDrop.pos, RESOURCE_ENERGY);
        }
      }
      return;
    }
  }

  /**
   * Suicide outdated miners when their replacements arrive
   */
  private suicideOldMiners(): boolean {
    if (this.miners.length > this.minersNeeded && this.source) {
      // if you have multiple miners and the source is visible
      const targetPos = this.harvestPos || this.source.pos;
      const minersNearSource = this.miners.filter(
        (miner) => miner.pos.getRangeTo(targetPos) <= SUICIDE_CHECK_FREQUENCY,
      );
      if (minersNearSource.length > this.minersNeeded) {
        // if you have more miners by the source than you need
        const oldestMiner = minBy(minersNearSource, (miner) => miner.ticksToLive || 9999);
        if (oldestMiner && (oldestMiner.ticksToLive || 9999) < MINER_SUICIDE_THRESHOLD) {
          // if the oldest miner will die sufficiently soon
          oldestMiner.suicide();
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Actions for handling link mining
   */
  private linkMiningActions(miner: Zerg) {
    if (this.nearbyHarvestPos && this.goToMiningSite(miner)) return;

    // Sleep until your source regens
    if (this.isSleeping(miner)) return;

    // Link mining
    if (this.link) {
      const res = miner.harvest(this.source!);
      if (res == ERR_NOT_IN_RANGE) {
        // approach mining site
        if (this.goToMiningSite(miner)) return;
      }
      if (miner.store.energy > 0.9 * miner.store.getCapacity()) {
        miner.transfer(this.link, RESOURCE_ENERGY);
      }
      // If for whatever reason there's no reciever link, you can get stuck in a bootstrapping loop, so
      // occasionally check for this and drop energy on the ground if needed
      if (Game.time % 10 == 0) {
        const commandCenterLink = this.colony.commandCenter
          ? this.colony.commandCenter.link
          : undefined;
        if (!commandCenterLink) {
          miner.drop(RESOURCE_ENERGY);
        }
      }
    } else {
      log.warning(`${this.print}: Link miner ${miner.print} has no link! (Why?)`);
    }
  }

  /**
   * Actions for handling mining at RCL high enough to spawn ideal miner body to saturate source
   */
  private standardMiningActions(miner: Zerg) {
    // TODO reeval to do mining first, try intent and if fail then more for cpu gain

    // Approach mining site
    if (this.goToMiningSite(miner)) return;

    // Sleep until your source regens
    if (this.isSleeping(miner)) return;

    // At this point the miner is in the room so we have vision of the source
    const source = this.source as Source;

    // Help finish the planned link even with a working container underfoot.
    const buildingPlannedLink =
      this.constructionSite?.structureType === STRUCTURE_LINK && this.plannedLinkPos;
    if (this.container && !buildingPlannedLink) {
      if (
        this.container.hits < this.container.hitsMax &&
        miner.store.energy >=
          Math.min(miner.store.getCapacity(), REPAIR_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.repair(this.container);
      } else {
        return this.harvestOrSleep(miner, source);
      }
    }

    // Build output site
    if (this.constructionSite) {
      if (
        miner.store.energy >=
        Math.min(miner.store.getCapacity(), BUILD_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.build(this.constructionSite);
      } else {
        return this.harvestOrSleep(miner, source);
      }
    }

    // Drop mining
    if (this.allowDropMining || this.nearbyHarvestPos) {
      this.harvestOrSleep(miner, source);
      if (!this.harvestPos && miner.store.energy > 0.8 * miner.store.getCapacity()) {
        // move over the drop when you're close to full
        const biggestDrop = maxBy(
          miner.pos.findInRange(getRoomDroppedEnergy(miner.room), 1),
          (drop) => drop.amount,
        );
        if (biggestDrop) {
          miner.goTo(biggestDrop);
        }
      }
      if (miner.store.energy == miner.store.getCapacity()) {
        // drop when you are full
        miner.drop(RESOURCE_ENERGY);
      }
      return;
    }
  }

  /**
   * Actions for handling mining in source keeper rooms
   */
  private skMiningActions(miner: Zerg) {
    // Approach mining site
    if (this.goToMiningSite(miner, isSharedKeeperRoom(this.pos.roomName))) return;

    // Sleep until your source regens
    if (this.isSleeping(miner)) return;

    // At this point the miner is in the room so we have vision of the source
    const source = this.source as Source;

    // Container mining
    if (this.container) {
      if (
        this.container.hits < this.container.hitsMax &&
        miner.store.energy >=
          Math.min(miner.store.getCapacity(), REPAIR_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.repair(this.container);
      } else {
        return this.harvestOrSleep(miner, source);
      }
    }

    // Build output site
    if (this.constructionSite) {
      // standard miners won't have both a container and a construction site
      if (
        miner.store.energy >=
        Math.min(miner.store.getCapacity(), BUILD_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.build(this.constructionSite);
      } else {
        return this.harvestOrSleep(miner, source);
      }
    }

    // Drop mining
    if (this.allowDropMining || this.nearbyHarvestPos) {
      this.harvestOrSleep(miner, source);
      if (!this.harvestPos && miner.store.energy > 0.8 * miner.store.getCapacity()) {
        // move over the drop when you're close to full
        const biggestDrop = maxBy(
          miner.pos.findInRange(getRoomDroppedEnergy(miner.room), 1),
          (drop) => drop.amount,
        );
        if (biggestDrop) {
          miner.goTo(biggestDrop);
        }
      }
      if (miner.store.energy == miner.store.getCapacity()) {
        // drop when you are full
        miner.drop(RESOURCE_ENERGY);
      }
      return;
    }
  }

  /**
   * Actions for handling double mining TODO: plug this in
   */
  private doubleMiningActions(miner: Zerg) {
    // Approach mining site
    if (this.goToMiningSite(miner)) return;

    // Link mining
    if (this.link) {
      if (this.source && this.source.energy > 0) {
        miner.harvest(this.source!);
      } else {
        miner.harvest(this.secondSource!);
      }
      if (miner.store.energy > 0.9 * miner.store.getCapacity()) {
        miner.transfer(this.link, RESOURCE_ENERGY);
      }
      return;
    } else {
      log.warning(`Link miner ${miner.print} has no link!`);
    }

    // Container mining
    if (this.container) {
      if (
        this.container.hits < this.container.hitsMax &&
        miner.store.energy >=
          Math.min(miner.store.getCapacity(), REPAIR_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.repair(this.container);
      } else if (this.source && this.source.energy > 0) {
        return miner.harvest(this.source!);
      } else {
        return miner.harvest(this.secondSource!);
      }
    }

    // Build output site
    if (this.constructionSite) {
      if (
        miner.store.energy >=
        Math.min(miner.store.getCapacity(), BUILD_POWER * miner.getActiveBodyparts(WORK))
      ) {
        return miner.build(this.constructionSite);
      } else {
        return miner.harvest(this.source!);
      }
    }

    // Drop mining
    if (this.allowDropMining) {
      miner.harvest(this.source!);
      if (miner.store.energy > 0.8 * miner.store.getCapacity()) {
        // move over the drop when you're close to full
        const biggestDrop = maxBy(
          miner.pos.findInRange(getRoomDroppedEnergy(miner.room), 1),
          (drop) => drop.amount,
        );
        if (biggestDrop) {
          miner.goTo(biggestDrop);
        }
      }
      if (miner.store.energy == miner.store.getCapacity()) {
        // drop when you are full
        miner.drop(RESOURCE_ENERGY);
      }
      return;
    }
  }

  /**
   * Actions for handling mining at RCL high enough to spawn ideal miner body to saturate source
   */
  private dismantleActions(miner: Zerg): any {
    // Go to the room
    if (!miner.safelyInRoom(this.pos.roomName)) {
      return miner.goToRoom(this.pos.roomName);
    }

    // We're done if there are no dismantle positions left
    if (!this.dismantlePositions || this.dismantlePositions.length == 0) {
      log.info(`Miner dismantling completed in room ${getRoomPrint(miner.room)}`);
      delete this.memory.dismantleNeeded;
      this.memory[DISMANTLE_CHECK] = getCacheExpiration(
        DISMANTLE_CHECK_FREQUENCY,
        DISMANTLE_CHECK_FREQUENCY / 5,
      );
      return;
    }

    // Find the first reachable position to dismantle stuff
    const dismantlePos = this.dismantlePositions.find((pos) =>
      Pathing.isReachable(
        miner.pos,
        pos,
        getRoomStructures(miner.room).filter((s) => !isStructureWalkable(s)),
      ),
    );
    if (dismantlePos) {
      // Find the first blocking structure on the target position
      const dismantleTarget = dismantlePos
        .lookFor(LOOK_STRUCTURES)
        .find((s) => !isStructureWalkable(s) && !(<OwnedStructure>s).my);
      // Dismantle it
      if (dismantleTarget) {
        if (dismantleTarget.hits > 1000 && Game.time % 10 == 0) {
          log.alert(`${miner.print} attempting to dismantle large structure!`);
        }
        return miner.goDismantle(dismantleTarget);
      }
      // Otherwise reclaculate dismantle positions and call again to get next target
      else {
        this.dismantlePositions = this.getDismantlePositions();
        return this.dismantleActions(miner);
      }
    } else {
      log.warning(`No reachable dismantle positions for ${miner.print}!`);
    }
  }

  /**
   * Move onto harvesting position or near to source
   */
  private goToMiningSite(miner: Zerg, avoidSK = true): boolean {
    if (this.harvestPos) {
      if (!roomPositionInRangeToPos(miner.pos, this.harvestPos, 0)) {
        miner.goTo(this.harvestPos, { range: 0, pathOpts: { avoidSK: avoidSK } });
        return true;
      }
    } else {
      if (!roomPositionInRangeToPos(miner.pos, this.pos, 1)) {
        miner.goTo(this.pos, { range: 1, pathOpts: { avoidSK: avoidSK } });
        return true;
      }
    }
    return false;
  }

  private isSleeping(miner: Zerg): boolean {
    if (miner.memory.sleepUntil) {
      if (Game.time >= miner.memory.sleepUntil) {
        delete miner.memory.sleepUntil;
        return false;
      }
      return true;
    }
    return false;
  }

  /**
   * Harvests from a source and sleeps the creep until regeneration if needed. This method doesn't run many safety
   * checks, so the creep will need to be in range
   */
  private harvestOrSleep(miner: Zerg, source: Source, allowSuicide = true): void {
    const ret = miner.harvest(source);
    if (ret != OK) {
      switch (ret) {
        case ERR_NOT_ENOUGH_RESOURCES: // energy depleted
          if (allowSuicide && source.ticksToRegeneration > (miner.ticksToLive || Infinity)) {
            miner.suicide();
          } else {
            miner.memory.sleepUntil = Game.time + source.ticksToRegeneration;
          }
          break;
        case ERR_NO_BODYPART:
          if (allowSuicide) {
            miner.suicide();
          }
          break;
        case ERR_NOT_OWNER:
          if (Game.time % 20 == 0) {
            log.alert(`${miner.print}: room is reserved by hostiles!`);
          }
          break;
        default:
          log.error(`${miner.print}: unhandled miner.harvest() exception: ${ret}`);
          break;
      }
    }
  }

  private handleMiner(miner: Zerg) {
    // Stay safe out there!
    if (miner.avoidDanger({ timer: 10, dropEnergy: true })) {
      return;
    }

    // Check if stuff needs to be dismantled to clean up the room
    if (this.memory.dismantleNeeded) {
      return this.dismantleActions(miner);
    }

    // Run the appropriate mining actions
    switch (this.mode) {
      case "early":
        return this.earlyMiningActions(miner);
      case "link":
        return this.linkMiningActions(miner);
      case "standard":
        return this.standardMiningActions(miner);
      case "SK":
        return this.skMiningActions(miner);
      case "double":
        return this.doubleMiningActions(miner);
      default:
        log.error(`UNHANDLED MINER STATE FOR ${miner.print} (MODE: ${this.mode})`);
    }
  }

  run() {
    if (retreatFromKeeperSite(this.pos, this.miners, this.colony.name)) return;
    for (const miner of this.miners) {
      this.handleMiner(miner);
    }
    if (this.room && Game.time % BUILD_OUTPUT_FREQUENCY == 1) {
      this.addRemoveContainer();
    }
    if (Game.time % SUICIDE_CHECK_FREQUENCY == 0) {
      this.suicideOldMiners();
    }
  }
}
