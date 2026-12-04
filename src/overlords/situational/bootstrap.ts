import { roomPositionAvailableNeighbors } from "../../game/RoomPosition";
import { getEnergyCapacity, getStoredEnergy } from "../../game/Structures";
import {
  getRoomContainers,
  getRoomLabs,
  getRoomLinks,
  getRoomTowers,
} from "../../game/RoomStructures";
import { bodyCost, CreepSetup, patternCost } from "../../creepSetups/CreepSetup";
import { Roles, Setups } from "../../creepSetups/setups";
import { DirectiveHarvest } from "../../directives/resource/harvest";
import { DirectiveBootstrap } from "../../directives/situational/bootstrap";
import { SpawnRequest } from "../../hiveClusters/hatchery";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { Tasks } from "../../tasks/Tasks";
import { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";
import { compact, flatten, sumBy } from "es-toolkit";
import { sortBy } from "es-toolkit/compat";

/**
 * Bootstrapping overlord: spawns small miners and suppliers to recover from a catastrohpic colony crash
 */
@profile
export class BootstrappingOverlord extends Overlord {
  room: Room; // Definitely has vision
  fillers: Zerg[];
  withdrawStructures: (
    | StructureStorage
    | StructureTerminal
    | StructureContainer
    | StructureLink
    | StructureTower
    | StructureLab
    | StructurePowerSpawn
    | StructureNuker
  )[];
  supplyStructures: (StructureSpawn | StructureExtension)[];

  static settings = {
    spawnBootstrapMinerThreshold: 3000,
  };

  constructor(directive: DirectiveBootstrap, priority = OverlordPriority.emergency.bootstrap) {
    super(directive, "bootstrap", priority);
    this.fillers = this.zerg(Roles.filler);
    // Calculate structures fillers can supply / withdraw from
    this.supplyStructures = [...this.colony.spawns, ...this.colony.extensions].filter(
      (structure) => getStoredEnergy(structure) < getEnergyCapacity(structure),
    );
    this.withdrawStructures = compact([
      this.colony.storage!,
      this.colony.terminal!,
      this.colony.powerSpawn!,
      ...getRoomContainers(this.room),
      ...getRoomLinks(this.room),
      ...getRoomTowers(this.room),
      ...getRoomLabs(this.room),
    ]).filter((structure) => getStoredEnergy(structure) > 0);
  }

  private spawnBootstrapMiners() {
    // Isolate mining site overlords in the room
    let miningSitesInRoom = Object.values<DirectiveHarvest>(this.colony.miningSites ?? {}).filter(
      (site) => site.room == this.colony.room,
    );
    if (this.colony.spawns[0]) {
      miningSitesInRoom = sortBy(miningSitesInRoom, (site) =>
        site.pos.getRangeTo(this.colony.spawns[0]),
      );
    }

    // If you have no miners then create whatever is the biggest miner you can make
    const pattern = [WORK, WORK, CARRY, MOVE];
    const miningOverlordsInRoom = miningSitesInRoom.map((site) => site.overlords.mine);
    const allMiners = flatten(
      miningOverlordsInRoom.map((overlord) => overlord.lifetimeFilter(overlord.miners)),
    );
    const allMiningPower = sumBy(allMiners, (creep) => creep.getActiveBodyparts(WORK));
    let sizeLimit: number;
    if (allMiningPower == 0) {
      sizeLimit = Math.min(Math.floor(this.colony.room.energyAvailable / bodyCost(pattern)), 3);
    } else {
      // Otherwise if you have miners then you can afford to make normal ones
      sizeLimit = 3;
    }
    const setup = new CreepSetup(Roles.drone, {
      pattern: pattern,
      sizeLimit: sizeLimit,
    });

    // Create a bootstrapMiners and donate them to the miningSite overlords as needed
    for (const overlord of miningOverlordsInRoom) {
      const filteredMiners = this.lifetimeFilter(overlord.miners);
      const miningPowerAssigned = sumBy(this.lifetimeFilter(overlord.miners), (creep) =>
        creep.getActiveBodyparts(WORK),
      );
      if (
        miningPowerAssigned < overlord.miningPowerNeeded &&
        filteredMiners.length < roomPositionAvailableNeighbors(overlord.pos).length
      ) {
        if (this.colony.hatchery) {
          const request: SpawnRequest = {
            setup: setup,
            overlord: overlord,
            priority: this.priority + 1,
          };
          this.colony.hatchery.enqueue(request);
          this.debug(`Enqueueing bootstrap miner with size ${sizeLimit}`);
        }
      }
    }
  }

  init() {
    // If you are super low on energy, spawn one miner, then a filler, then rest of the miners
    const totalEnergyInRoom = sumBy(this.withdrawStructures, (structure) => structure.store.energy);
    const costToMakeNormalMinerAndFiller =
      patternCost(Setups.drones.miners.emergency) * 3 + patternCost(Setups.filler); // costs 1000
    if (totalEnergyInRoom < costToMakeNormalMinerAndFiller) {
      if (this.colony.getCreepsByRole(Roles.drone).length == 0) {
        this.spawnBootstrapMiners();
        return;
      }
    }
    // Spawn fillers
    if (this.colony.getCreepsByRole(Roles.queen).length == 0 && this.colony.hatchery) {
      // no queen
      const transporter = this.colony.getZergByRole(Roles.transport)[0];
      if (transporter) {
        // reassign transporter to be queen
        transporter.reassign(this.colony.hatchery.overlord, Roles.queen);
      } else {
        // wish for a filler
        this.wishlist(1, Setups.filler);
      }
    }
    // Then spawn the rest of the needed miners
    this.spawnBootstrapMiners();
    // const energyInStructures = _.sum(_.map(this.withdrawStructures, structure => structure.energy));
    // const droppedEnergy = _.sum(this.room.droppedEnergy, drop => drop.amount);
    // if (energyInStructures + droppedEnergy < BootstrappingOverlord.settings.spawnBootstrapMinerThreshold) {
    // 	this.spawnBootstrapMiners();
    // }
  }

  private supplyActions(filler: Zerg) {
    const target = filler.pos.findClosestByRange(this.supplyStructures);
    if (target) {
      filler.task = Tasks.transfer(target);
    } else {
      this.rechargeActions(filler);
    }
  }

  private rechargeActions(filler: Zerg) {
    const target = filler.pos.findClosestByRange(this.withdrawStructures);
    if (target) {
      filler.task = Tasks.withdraw(target);
    } else {
      filler.task = Tasks.recharge();
    }
  }

  private handleFiller(filler: Zerg) {
    if (filler.store.energy > 0) {
      this.supplyActions(filler);
    } else {
      this.rechargeActions(filler);
    }
  }

  run() {
    for (const filler of this.fillers) {
      if (filler.isIdle) {
        this.handleFiller(filler);
      }
      filler.run();
    }
  }
}
