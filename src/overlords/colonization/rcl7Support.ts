import type { Colony } from "../../Colony";
import { Roles, Setups } from "../../creepSetups/setups";
import { getRoomConstructionSites, getRoomFleeDefaults } from "../../game/Room";
import { roomPositionLookForStructure } from "../../game/RoomPosition";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canProvideColonySupport } from "../../strategy/colonyDefense";
import { upgradeTaskName } from "../../tasks/instances/upgrade";
import { Tasks } from "../../tasks/Tasks";
import type { Zerg } from "../../zerg/Zerg";
import { RCL7_SUPPORT } from "../../~settings";
import { Overlord, type OverlordMemory } from "../Overlord";

const rcl7Priorities = [
  STRUCTURE_SPAWN,
  STRUCTURE_TOWER,
  STRUCTURE_EXTENSION,
  STRUCTURE_LINK,
  STRUCTURE_CONTAINER,
  STRUCTURE_LAB,
  STRUCTURE_FACTORY,
];

/** Workers belong to the recipient from birth. Only their spawn time and body cost are donated. */
@profile
export class Rcl7SupportOverlord extends Overlord {
  memory: OverlordMemory & { phase?: "upgrade" | "build" | "complete" };
  private workers: Zerg[];
  private site?: ConstructionSite;

  constructor(colony: Colony) {
    super(colony, "rcl7Support", OverlordPriority.upgrading.upgrade - 1);
    this.workers = this.zerg(Roles.worker);
  }

  get building(): boolean {
    return this.memory.phase === "build";
  }

  get needsSites(): boolean {
    return this.building && !this.site;
  }

  private facilitiesComplete(): boolean {
    const c = this.colony;
    if (
      !c.factory ||
      c.spawns.length < CONTROLLER_STRUCTURES.spawn[7] ||
      c.towers.length < CONTROLLER_STRUCTURES.tower[7] ||
      c.extensions.length < CONTROLLER_STRUCTURES.extension[7] ||
      c.links.length < CONTROLLER_STRUCTURES.link[7] ||
      c.labs.length < CONTROLLER_STRUCTURES.lab[7]
    )
      return false;
    // The mine container can retire when its link comes online. Check the bunker buffers directly.
    const anchor = c.roomPlanner.memory.bunkerData?.anchor;
    return (
      !anchor ||
      c.roomPlanner
        .getBunkerStructurePlacement(STRUCTURE_CONTAINER, anchor, 7)
        .every((pos) => roomPositionLookForStructure(pos, STRUCTURE_CONTAINER))
    );
  }

  init(): void {
    const c = this.colony;
    this.site = undefined;
    if (this.memory.phase === "complete" || !c.controller.my || c.level < 6) return;
    if (c.level > 7 || (c.level === 7 && this.facilitiesComplete())) {
      this.memory.phase = "complete";
      return;
    }
    if (c.level === 7) {
      if (!this.building) c.roomPlanner.requestRecheck(0);
      this.memory.phase = "build";
      const sites = getRoomConstructionSites(c.room);
      for (const type of rcl7Priorities) {
        this.site = sites.find((site) => site.structureType === type);
        if (this.site) break;
      }
      // Run before the native upgrader wishlist. Keep downgrade recovery available.
      if (c.controller.ticksToDowngrade > 10000) c.upgradeSite.upgradePowerNeeded = 0;
      if (!this.site) return;
    } else {
      this.memory.phase = "upgrade";
    }

    const donor = Overmind.colonies[RCL7_SUPPORT.donor];
    if (
      this.workers.length >= RCL7_SUPPORT.workers ||
      !donor?.controller.my ||
      donor.level < 7 ||
      !donor.hatchery ||
      c.upgradeSite.surplusEnergy < c.room.energyCapacityAvailable ||
      !canProvideColonySupport(donor, RCL7_SUPPORT.reserve)
    )
      return;
    donor.hatchery.enqueue({
      setup: Setups.workers.default,
      overlord: this,
      priority: this.priority,
    });
  }

  run(): void {
    const c = this.colony;
    // Reassignment immediately removes workers from the overlord's live list.
    for (const worker of this.workers.slice()) {
      if (worker.spawning) continue;
      if (this.memory.phase === "complete" || c.level < 6 || !c.controller.my) {
        const home = Overmind.colonies[worker.room.name] ?? c;
        worker.reassign(home.overlords.work);
        continue;
      }
      if (worker.flee(getRoomFleeDefaults(worker.room), { invalidateTask: true })) continue;
      if (!worker.safelyInRoom(c.name)) {
        worker.goToRoom(c.name, { pathOpts: { avoidSK: true } });
        continue;
      }
      if (this.building && worker.task?.name === upgradeTaskName) worker.task = null;
      if (worker.isIdle) {
        if (this.building && !this.site) continue;
        if (!worker.store.energy) {
          const battery = c.upgradeSite.battery;
          if (c.upgradeSite.surplusEnergy < worker.store.getCapacity()) continue;
          const source = !this.building && battery?.store.energy ? battery : c.storage;
          if (source) worker.task = Tasks.withdraw(source);
        } else if (this.site) {
          worker.task = Tasks.build(this.site);
        } else if (!c.controller.upgradeBlocked) {
          worker.task = Tasks.upgrade(c.controller);
        }
      }
      worker.run();
    }
  }
}
