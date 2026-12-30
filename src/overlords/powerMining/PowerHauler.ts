import { Roles, Setups } from "../../creepSetups/setups";
import type { DirectivePowerMine } from "../../directives/resource/powerMine";
import { roomPositionInRangeToPos } from "../../game/RoomPosition";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canSendHighwayCrew } from "../../strategy/highwayMining";
import {
  powerBoostWait,
  powerHaulerCapacity,
  type PowerMoveBoost,
} from "../../strategy/powerMining";
import type { Zerg } from "../../zerg/Zerg";
import type { OverlordMemory } from "../Overlord";
import { PowerMiningOverlord } from "./PowerMiningOverlord";

interface PowerHaulMemory extends OverlordMemory {
  deliveries?: Record<string, { before: number; amount: number }>;
}

@profile
export class PowerHaulingOverlord extends PowerMiningOverlord {
  memory: PowerHaulMemory;
  haulers: Zerg[];

  constructor(
    readonly directive: DirectivePowerMine,
    priority = OverlordPriority.collectionUrgent.haul,
  ) {
    super(directive, "powerHaul", priority);
    this.haulers = this.zerg(Roles.transport);
  }

  prepareBoosts(move: PowerMoveBoost): boolean {
    return this.prepareCrewBoost(this.haulers, move);
  }

  private returnTime(truck: Zerg): number {
    const { travel, memory } = this.directive;
    const boost = memory.moveBoost;
    if (boost) {
      const parts = truck.bodypartCounts[MOVE];
      if (parts && truck.boostCounts[boost] === parts && truck.getActiveBodyparts(MOVE) === parts)
        return travel;
    }
    return 2 * travel;
  }

  get stagedCapacity(): number {
    let capacity = 0;
    for (const truck of this.haulers) {
      if (
        !truck.spawning &&
        !truck.store.power &&
        roomPositionInRangeToPos(truck.pos, this.pos, 3) &&
        (truck.ticksToLive ?? 0) > this.returnTime(truck)
      )
        capacity += truck.store.getFreeCapacity();
    }
    return capacity;
  }

  init() {
    // Transfers can fail at resolution even after OK. Confirm only cargo that actually left a live truck.
    if (this.memory.deliveries) {
      for (const [name, { before, amount }] of Object.entries(this.memory.deliveries)) {
        const creep = Game.creeps[name];
        if (creep)
          this.directive.memory.totalCollected += Math.max(
            0,
            Math.min(amount, before - (creep.store.power || 0)),
          );
      }
      delete this.memory.deliveries;
    }
    if (!this.directive.hauling || !canSendHighwayCrew(this.colony)) return;
    const { travel, remainingPower, mining, breakIn } = this.directive;
    const capacity = powerHaulerCapacity(this.colony);
    if (!capacity || !remainingPower) return;
    const arrival =
      Setups.transporters.default.create(this.colony, true).body.length * CREEP_SPAWN_TIME +
      travel +
      (this.directive.memory.moveBoost ? powerBoostWait : 0);
    if (!mining && remainingPower <= arrival) return;

    let missing = remainingPower;
    for (const truck of this.haulers) {
      if (truck.store.power) continue;
      if (truck.spawning || truck.memory.needBoosts?.length) {
        missing -= capacity;
        continue;
      }
      // Do not charge the full outbound trip again to a truck already en route.
      const outbound = truck.room.name === this.colony.name ? travel : 0;
      const lifeNeeded = Math.max(outbound, mining ? breakIn : 0) + this.returnTime(truck);
      if ((truck.ticksToLive ?? 0) > lifeNeeded) missing -= truck.store.getFreeCapacity();
    }
    if (missing > 0) {
      this.wishlist(
        this.haulers.length + Math.ceil(missing / capacity),
        Setups.transporters.default,
        { noLifetimeFilter: true },
      );
    }
  }

  run() {
    if (!this.haulers.length) return;
    const { ruin, drop, mining, hauling } = this.directive;
    let stored = ruin?.store.power || 0;
    let loose = drop?.amount || 0;
    const destinations = [this.colony.terminal, this.colony.storage].flatMap((buffer) =>
      buffer ? [{ buffer, space: buffer.store.getFreeCapacity() }] : [],
    );
    // Reassigning a truck changes this.haulers immediately.
    for (const truck of this.haulers.slice()) {
      if (!hauling) this.cancelBoost(truck);
      if (truck.spawning) continue;
      const carried = truck.store.power || 0;
      if (carried > 0) {
        const destination = destinations.find((entry) => entry.space > 0);
        if (!destination) {
          if (truck.room.name !== this.colony.name) truck.goTo(this.colony.pos, { range: 3 });
          continue;
        }
        const { buffer, space } = destination;
        if (!truck.pos.isNearTo(buffer)) {
          truck.goTo(buffer, { range: 1 });
          continue;
        }
        const amount = Math.min(carried, space);
        if (truck.transfer(buffer, RESOURCE_POWER, amount) === OK) {
          destination.space -= amount;
          const deliveries = (this.memory.deliveries ??= {});
          deliveries[truck.name] = { before: carried, amount };
        }
        continue;
      }

      if (hauling && this.waitingForBoost(truck)) continue;
      if (!hauling || (truck.ticksToLive ?? 0) <= this.returnTime(truck)) {
        if (truck.room.name === this.colony.name) truck.reassign(this.colony.overlords.logistics);
        else truck.goTo(this.colony.pos, { range: 3 });
        continue;
      }
      if (mining) {
        truck.goTo(this.pos, { range: 3, noPush: true });
      } else if (!truck.pos.isNearTo(this.pos)) {
        truck.goTo(this.pos, { range: 1, noPush: true });
      } else if (ruin && stored > 0) {
        const take = Math.min(stored, truck.store.getFreeCapacity());
        if (take && truck.withdraw(ruin, RESOURCE_POWER, take) === OK) stored -= take;
      } else if (drop && loose > 0 && truck.pickup(drop) === OK) {
        loose -= truck.store.getFreeCapacity();
      }
    }
  }
}
