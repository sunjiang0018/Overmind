import type { Colony } from "../Colony";
import { CombatSetups, Setups } from "../creepSetups/setups";
import { Cartographer, ROOMTYPE_ALLEY, ROOMTYPE_CROSSROAD } from "../utilities/Cartographer";

export const powerMineRCL = 7;

export function canSendPowerCrew(colony: Colony): boolean {
  const { state, level, spawns, hatchery, storage, terminal } = colony;
  return (
    level >= powerMineRCL &&
    !!hatchery &&
    spawns.length > 0 &&
    !!(storage || terminal) &&
    !colony.defcon &&
    !state.bootstrapping &&
    !state.isRebuilding &&
    !state.isEvacuating &&
    !state.isIncubating &&
    !state.isBeingNuked
  );
}

/** An unboosted drill and two healers must sustain the bank's reflected damage. */
export function powerMineDamage(colony: Colony): number {
  const damage = CombatSetups.drill.default.getBodyPotential(ATTACK, colony) * ATTACK_POWER;
  const healing = 2 * CombatSetups.coolant.small.getBodyPotential(HEAL, colony) * HEAL_POWER;
  return healing >= damage * POWER_BANK_HIT_BACK ? damage : 0;
}

export function powerHaulerCapacity(colony: Colony): number {
  return Setups.transporters.default.getBodyPotential(CARRY, colony) * CARRY_CAPACITY;
}

export function powerSpawnTime(parts: number, count: number, spawns: number): number {
  return CREEP_SPAWN_TIME * parts * Math.ceil(count / Math.max(1, spawns));
}

export function isPowerHighway(name: string): boolean {
  const type = Cartographer.roomType(name);
  return type === ROOMTYPE_ALLEY || type === ROOMTYPE_CROSSROAD;
}

const highways = new Map<string, string[]>();

/** Use the configured route limit as an upper bound on the observer's search radius. */
export function nextPowerObservation(home: string, maxRange: number): string | undefined {
  const range = Math.min(OBSERVER_RANGE, Math.floor(maxRange));
  if (!(range > 0)) return;
  const rooms = highways.getOrInsertComputed(home + ":" + range, () => {
    const targets: string[] = [];
    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        if (!dx && !dy) continue;
        const room = Cartographer.findRelativeRoomName(home, dx, dy);
        if (isPowerHighway(room)) targets.push(room);
      }
    }
    return targets;
  });
  if (rooms.length) return rooms[Game.time % rooms.length];
}
