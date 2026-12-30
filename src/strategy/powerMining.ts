import type { Colony } from "../Colony";
import { CombatSetups, Setups } from "../creepSetups/setups";

const attacks = ["UH", "UH2O", "XUH2O"] as const;
const heals = ["LO", "LHO2", "XLHO2"] as const;
export interface PowerMineBoosts {
  attack: (typeof attacks)[number];
  heal: (typeof heals)[number];
}

export interface PowerMinePlan {
  tier: number;
  boosts?: PowerMineBoosts;
}

export const powerBoostWait = 100;
const assemblyMargin = 75;

export function powerMineDamage(colony: Colony, boosts?: PowerMineBoosts): number {
  const damage = CombatSetups.drill.default.getBodyPotential(ATTACK, colony) * ATTACK_POWER;
  const healing = 2 * CombatSetups.coolant.small.getBodyPotential(HEAL, colony) * HEAL_POWER;
  const attack = boosts ? damage * BOOSTS.attack[boosts.attack].attack : damage;
  const heal = boosts ? healing * BOOSTS.heal[boosts.heal].heal : healing;
  return heal >= attack * POWER_BANK_HIT_BACK ? attack : 0;
}

export function powerHaulerCapacity(colony: Colony): number {
  return Setups.transporters.default.getBodyPotential(CARRY, colony) * CARRY_CAPACITY;
}

export function powerSpawnTime(parts: number, count: number, spawns: number): number {
  return CREEP_SPAWN_TIME * parts * Math.ceil(count / Math.max(1, spawns));
}

/** Replacement crews spawn while the previous drill is working. Budget minerals for every wave. */
export function planPowerMine(
  colony: Colony,
  hits: number,
  remaining: number,
  travel: number,
): PowerMinePlan | undefined {
  const { spawns, storage, terminal, evolutionChamber } = colony;
  const drill = CombatSetups.drill.default;
  const healer = CombatSetups.coolant.small;
  const spawn =
    powerSpawnTime(drill.create(colony, true).body.length, 1, 1) +
    powerSpawnTime(healer.create(colony, true).body.length, 2, spawns.length);
  // A loaded truck takes twice as long to return. Combat boosts cannot fix that limit.
  if (!spawns.length || 3 * travel + spawn >= CREEP_LIFE_TIME) return;
  const freeIn = Math.min(...spawns.map((s) => s.spawning?.remainingTime ?? 0));
  const available = remaining - freeIn - spawn - travel - assemblyMargin;
  const damage = powerMineDamage(colony);
  if (damage && Math.ceil(hits / damage) < available) return { tier: 0 };

  if (available <= powerBoostWait || !evolutionChamber) return;
  const labs = evolutionChamber.boostingLabs.filter((lab) => lab.my && lab.isActive());
  if (labs.length < 2) return;
  const stock = (resource: ResourceConstant) => {
    let amount = (storage?.store[resource] ?? 0) + (terminal?.store[resource] ?? 0);
    for (const lab of labs) amount += lab.store[resource] ?? 0;
    return amount;
  };
  const attackParts = drill.getBodyPotential(ATTACK, colony);
  const healParts = 2 * healer.getBodyPotential(HEAL, colony);
  const workingLife = CREEP_LIFE_TIME - travel - powerBoostWait - assemblyMargin;
  for (const attack of attacks) {
    const dps = attackParts * ATTACK_POWER * BOOSTS.attack[attack].attack;
    const duration = Math.ceil(hits / dps);
    if (duration + powerBoostWait >= available) continue;
    const waves = Math.ceil(duration / workingLife);
    if (
      stock(attack) < waves * attackParts * LAB_BOOST_MINERAL ||
      stock(RESOURCE_ENERGY) < waves * (attackParts + healParts) * LAB_BOOST_ENERGY
    )
      continue;
    for (const heal of heals) {
      if (healParts * HEAL_POWER * BOOSTS.heal[heal].heal < dps * POWER_BANK_HIT_BACK) continue;
      if (stock(heal) < waves * healParts * LAB_BOOST_MINERAL) continue;
      return { tier: BOOSTS.attack[attack].attack - 1, boosts: { attack, heal } };
    }
  }
}
