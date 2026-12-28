import type { Colony } from "../Colony";
import { CombatSetups, Setups } from "../creepSetups/setups";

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
