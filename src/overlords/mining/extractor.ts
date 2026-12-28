import { getRoomAllConstructionSites } from "../../game/Room";
import { getRoomContainers } from "../../game/RoomStructures";
import {
  getRoomPositionPrint,
  isPositionOnEdge,
  roomPositionAvailableNeighbors,
  roomPositionFindClosestByLimitedRange,
  roomPositionInRangeToPos,
  roomPositionLookForStructure,
} from "../../game/RoomPosition";
import { $ } from "../../caching/GlobalCache";
import { log } from "../../console/log";
import { Roles, Setups } from "../../creepSetups/setups";
import { DirectiveExtract } from "../../directives/resource/extract";
import { Pathing } from "../../movement/Pathing";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import {
  avoidMiningDanger,
  canWorkKeeperSite,
  retreatFromKeeperSite,
} from "../../strategy/keeperMining";
import { Zerg } from "../../zerg/Zerg";
import { isManagedKeeperRoom } from "../../~settings";
import { Overlord } from "../Overlord";

const BUILD_OUTPUT_FREQUENCY = 15;

/**
 * Spawns extractors to harvest minerals in an owned or sourcekeeper room
 */
@profile
export class ExtractorOverlord extends Overlord {
  directive: DirectiveExtract;
  room: Room | undefined;
  extractor: StructureExtractor | undefined;
  mineral: Mineral | undefined;
  container: StructureContainer | undefined;
  drones: Zerg[];

  static settings = {
    maxDrones: 2,
  };

  constructor(directive: DirectiveExtract, priority: number) {
    super(directive, "mineral", priority);
    this.directive = directive;
    this.priority += this.outpostIndex * OverlordPriority.remoteSKRoom.roomIncrement;
    this.drones = this.zerg(Roles.drone);
    // Populate structures
    this.populateStructures();
  }

  // If mineral is ready to be mined, make a container
  private shouldHaveContainer() {
    return (
      this.mineral &&
      (this.mineral.mineralAmount > 0 || (this.mineral.ticksToRegeneration || 0) < 2000)
    );
  }

  private populateStructures() {
    if (Game.rooms[this.pos.roomName]) {
      this.extractor = roomPositionLookForStructure(this.pos, STRUCTURE_EXTRACTOR) as
        | StructureExtractor
        | undefined;
      this.mineral = this.pos.lookFor(LOOK_MINERALS)[0];
      this.container = roomPositionFindClosestByLimitedRange(
        this.pos,
        getRoomContainers(Game.rooms[this.pos.roomName]),
        1,
      );
    }
  }

  refresh() {
    if (!this.room && Game.rooms[this.pos.roomName]) {
      // if you just gained vision of this room
      this.populateStructures();
    }
    super.refresh();
    $.refresh(this, "extractor", "mineral", "container");
  }

  private registerOutputRequests(): void {
    if (this.container) {
      const outputThreshold = this.drones.length == 0 ? this.container.store.getCapacity() : 0;
      if (this.container.store.getUsedCapacity() > outputThreshold) {
        this.colony.logisticsNetwork.requestOutput(this.container, { resourceType: "all" });
      }
    }
  }

  protected buildOutputIfNeeded(): void {
    if (!this.room || this.container || !this.shouldHaveContainer()) return;
    const sites = getRoomAllConstructionSites(this.room).filter((site) => this.pos.isNearTo(site));
    if (sites.some((site) => site.my && site.structureType === STRUCTURE_CONTAINER)) return;

    const candidates = roomPositionAvailableNeighbors(this.pos, true).filter(
      (pos) => !sites.some((site) => pos.isEqualTo(site.pos)),
    );
    if (!candidates.length) return;

    // Prefer the return route, but a walkable tile can still be unavailable for construction.
    const home = this.colony.storage?.pos ?? this.colony.roomPlanner.storagePos;
    if (home && candidates.length > 1) {
      const firstStep = Pathing.findShortestPath(this.pos, home).path[0];
      const preferred = firstStep ? candidates.findIndex((pos) => pos.isEqualTo(firstStep)) : -1;
      if (preferred > 0) candidates.unshift(...candidates.splice(preferred, 1));
    }
    for (const pos of candidates) {
      const result = pos.createConstructionSite(STRUCTURE_CONTAINER);
      if (result === ERR_INVALID_TARGET) continue;
      if (result === OK) {
        log.info(`${this.print}: building container at ${getRoomPositionPrint(pos)}`);
      } else if (result !== ERR_FULL) {
        log.error(
          `${this.print}: cannot build container at ${getRoomPositionPrint(pos)}! Result: ${result}`,
        );
      }
      return;
    }
  }

  init() {
    if (!canWorkKeeperSite(this.pos)) return;
    this.registerOutputRequests();

    const amount =
      this.mineral && this.mineral.mineralAmount > 0 && this.extractor && this.container
        ? Math.min(
            roomPositionAvailableNeighbors(this.mineral.pos).length,
            ExtractorOverlord.settings.maxDrones,
          )
        : 0;
    if (amount && !this.drones.length && isManagedKeeperRoom(this.pos.roomName)) {
      this.wishlist(1, Setups.drones.extractor, {
        priority: OverlordPriority.remoteSKRoom.firstMineral,
      });
    } else {
      this.wishlist(amount, Setups.drones.extractor);
    }
  }

  private handleDrone(drone: Zerg) {
    // Stay safe out there!
    if (avoidMiningDanger(this.pos, drone)) {
      return;
    }
    // Ensure you are in the assigned room
    if (drone.room == this.room && !isPositionOnEdge(drone.pos)) {
      if (this.mineral && !roomPositionInRangeToPos(drone.pos, this.mineral.pos, 1)) {
        return drone.goTo(this.mineral.pos);
      }
      if (this.mineral) {
        // Do harvest first - needs to check if in range anyway so this is more CPU efficient
        const ret = drone.harvest(this.mineral);
        if (ret == ERR_NOT_IN_RANGE) {
          return drone.goTo(this.mineral);
        }
        if (this.container) {
          // Transfer to container if you need to (can do at same tick as harvest)
          if (drone.store.getUsedCapacity() > 0.9 * drone.store.getCapacity()) {
            const transfer = drone.transferAll(this.container);
            if (transfer == ERR_NOT_IN_RANGE) {
              return drone.goTo(this.container, { range: 1 });
            }
          }
          // Move onto the container pos if you need to
          if (this.drones.length == 1 && !drone.pos.isEqualTo(this.container.pos)) {
            return drone.goTo(this.container, { range: 0 });
          }
        }
      } else {
        log.error(`${this.print}: room defined and no mineral! (Why?)`);
      }
    } else {
      drone.goTo(this);
    }
  }

  run() {
    if (retreatFromKeeperSite(this.pos, this.drones, this.colony.name)) return;
    this.drones.forEach((drone) => this.handleDrone(drone));
    if (this.room && Game.time % BUILD_OUTPUT_FREQUENCY == 2) {
      this.buildOutputIfNeeded();
    }
  }
}
