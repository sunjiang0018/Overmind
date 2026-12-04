import { getTargetedBy } from "../../game/RoomObject";
import {
  getStoredEnergy,
  isControllerSignedByMe,
  isControllerSignedByScreeps,
} from "../../game/Structures";
import { Roles, Setups } from "../../creepSetups/setups";
import { UpgradeSite } from "../../hiveClusters/upgradeSite";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { Tasks } from "../../tasks/Tasks";
import { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

/**
 * Spawns an upgrader to upgrade the room controller
 */
@profile
export class UpgradingOverlord extends Overlord {
  upgradersNeeded: number;
  upgraders: Zerg[];
  upgradeSite: UpgradeSite;
  settings: { [property: string]: number };
  room: Room; //  Operates in owned room

  constructor(upgradeSite: UpgradeSite, priority = OverlordPriority.upgrading.upgrade) {
    super(upgradeSite, "upgrade", priority);
    this.upgradeSite = upgradeSite;
    // If new colony or boosts overflowing to storage
    this.upgraders = this.zerg(Roles.upgrader);
  }

  init() {
    if (this.colony.level < 3) {
      // can't spawn upgraders at early levels
      return;
    }
    const canSpawn = this.colony.prioritizesController
      ? this.upgradeSite.surplusEnergy >= this.room.energyCapacityAvailable
      : this.colony.assets.energy > UpgradeSite.settings.energyBuffer;
    if (canSpawn || this.upgradeSite.controller.ticksToDowngrade < 500) {
      let setup = Setups.upgraders.default;
      if (this.colony.level == 8) {
        setup = Setups.upgraders.rcl8;
        if (
          this.colony.labs.length == 10 &&
          this.colony.assets[RESOURCE_CATALYZED_GHODIUM_ACID] >= 4 * LAB_BOOST_MINERAL
        ) {
          setup = Setups.upgraders.rcl8_boosted;
        }
      }

      if (this.colony.level == 8) {
        this.wishlist(1, setup);
      } else {
        const upgradePowerEach = setup.getBodyPotential(WORK, this.colony);
        if (!upgradePowerEach) return;
        const upgradersNeeded = Math.ceil(this.upgradeSite.upgradePowerNeeded / upgradePowerEach);
        this.wishlist(upgradersNeeded, setup);
      }
    }
  }

  private handleUpgrader(upgrader: Zerg): void {
    if (upgrader.store.energy > 0) {
      // Repair link
      if (this.upgradeSite.link && this.upgradeSite.link.hits < this.upgradeSite.link.hitsMax) {
        upgrader.task = Tasks.repair(this.upgradeSite.link);
        return;
      }
      // Repair container
      if (
        this.upgradeSite.battery &&
        this.upgradeSite.battery.hits < this.upgradeSite.battery.hitsMax
      ) {
        upgrader.task = Tasks.repair(this.upgradeSite.battery);
        return;
      }
      // Build construction site
      const inputSite = this.upgradeSite.findInputConstructionSite();
      if (inputSite) {
        upgrader.task = Tasks.build(inputSite);
        return;
      }
      // Sign controller if needed
      if (
        !isControllerSignedByMe(this.upgradeSite.controller) &&
        !isControllerSignedByScreeps(this.upgradeSite.controller)
      ) {
        upgrader.task = Tasks.signController(this.upgradeSite.controller);
        return;
      }
      upgrader.task = Tasks.upgrade(this.upgradeSite.controller);
    } else {
      // Recharge from link or battery
      if (this.upgradeSite.link && getStoredEnergy(this.upgradeSite.link) > 0) {
        upgrader.task = Tasks.withdraw(this.upgradeSite.link);
      } else if (this.upgradeSite.battery && getStoredEnergy(this.upgradeSite.battery) > 0) {
        upgrader.task = Tasks.withdraw(this.upgradeSite.battery);
      }
      // Find somewhere else to recharge from
      else {
        // TODO: BUG HERE IF NO UPGRADE CONTAINER
        if (this.colony.prioritizesController && this.colony.storage) {
          if (!this.upgradeSite.battery && !this.upgradeSite.link) {
            const amount = Math.min(
              upgrader.store.getFreeCapacity(),
              this.upgradeSite.surplusEnergy,
            );
            if (amount > 0)
              upgrader.task = Tasks.withdraw(this.colony.storage, RESOURCE_ENERGY, amount);
          }
        } else if (
          this.upgradeSite.battery &&
          getTargetedBy(this.upgradeSite.battery).length == 0
        ) {
          upgrader.task = Tasks.recharge();
        }
      }
    }
  }

  run() {
    this.autoRun(this.upgraders, (upgrader) => this.handleUpgrader(upgrader));
  }
}
