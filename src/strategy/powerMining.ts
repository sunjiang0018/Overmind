import type { Colony } from "../Colony";
import { CombatSetups, Setups } from "../creepSetups/setups";

const attacks = ["UH", "UH2O", "XUH2O"] as const;
const heals = ["LO", "LHO2", "XLHO2"] as const;
const moves = ["ZO", "ZHO2", "XZHO2"] as const;
export type PowerMoveBoost = (typeof moves)[number];

export interface PowerMineBoosts {
  attack: (typeof attacks)[number];
  heal: (typeof heals)[number];
}

export interface PowerMinePlan {
  tier: number;
  boosts?: PowerMineBoosts;
  moveBoost?: PowerMoveBoost;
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

function boostStock(colony: Colony, resource: ResourceConstant): number {
  let amount = (colony.storage?.store[resource] ?? 0) + (colony.terminal?.store[resource] ?? 0);
  for (const lab of colony.evolutionChamber?.boostingLabs ?? []) {
    if (lab.my && lab.isActive()) amount += lab.store[resource] ?? 0;
  }
  return amount;
}

function crewSpawnTime(colony: Colony): number {
  return (
    powerSpawnTime(CombatSetups.drill.default.create(colony, true).body.length, 1, 1) +
    powerSpawnTime(
      CombatSetups.coolant.small.create(colony, true).body.length,
      2,
      colony.spawns.length,
    )
  );
}

/** Empty trucks already move at full speed. ZO lets two loaded CARRY parts per MOVE keep up on plains. */
export function planPowerHaul(
  colony: Colony,
  power: number,
  travel: number,
  spawn = crewSpawnTime(colony),
) {
  if (3 * travel + spawn < CREEP_LIFE_TIME) return { tier: 0, moveBoost: undefined, energy: 0 };
  if (2 * travel + spawn + powerBoostWait >= CREEP_LIFE_TIME) return;
  if (!colony.evolutionChamber?.boostingLabs.some((lab) => lab.my && lab.isActive())) return;
  const capacity = powerHaulerCapacity(colony);
  if (!capacity || !power) return;
  const parts =
    Math.ceil(power / capacity) * Setups.transporters.default.getBodyPotential(MOVE, colony);
  const energy = parts * LAB_BOOST_ENERGY;
  if (!parts || boostStock(colony, RESOURCE_ENERGY) < energy) return;
  const moveBoost = moves.find((move) => boostStock(colony, move) >= parts * LAB_BOOST_MINERAL);
  if (moveBoost) return { tier: moves.indexOf(moveBoost) + 1, moveBoost, energy };
}

/** Replacement crews spawn while the previous drill is working. Budget minerals for every wave. */
export function planPowerMine(
  colony: Colony,
  hits: number,
  remaining: number,
  travel: number,
  power: number,
): PowerMinePlan | undefined {
  const { spawns, evolutionChamber } = colony;
  if (!spawns.length) return;
  const spawn = crewSpawnTime(colony);
  const haul = planPowerHaul(colony, power, travel, spawn);
  if (!haul) return;
  const { moveBoost } = haul;
  const freeIn = Math.min(...spawns.map((s) => s.spawning?.remainingTime ?? 0));
  const available = remaining - freeIn - spawn - travel - assemblyMargin;
  const damage = powerMineDamage(colony);
  if (damage && Math.ceil(hits / damage) < available) return { tier: haul.tier, moveBoost };

  if (available <= powerBoostWait || !evolutionChamber) return;
  const labs = evolutionChamber.boostingLabs.filter((lab) => lab.my && lab.isActive());
  if (labs.length < (moveBoost ? 3 : 2)) return;
  const drill = CombatSetups.drill.default;
  const healer = CombatSetups.coolant.small;
  const energy = boostStock(colony, RESOURCE_ENERGY) - haul.energy;
  const attackParts = drill.getBodyPotential(ATTACK, colony);
  const healParts = 2 * healer.getBodyPotential(HEAL, colony);
  const workingLife = CREEP_LIFE_TIME - travel - powerBoostWait - assemblyMargin;
  for (const attack of attacks) {
    const dps = attackParts * ATTACK_POWER * BOOSTS.attack[attack].attack;
    const duration = Math.ceil(hits / dps);
    if (duration + powerBoostWait >= available) continue;
    const waves = Math.ceil(duration / workingLife);
    if (
      boostStock(colony, attack) < waves * attackParts * LAB_BOOST_MINERAL ||
      energy < waves * (attackParts + healParts) * LAB_BOOST_ENERGY
    )
      continue;
    for (const heal of heals) {
      if (healParts * HEAL_POWER * BOOSTS.heal[heal].heal < dps * POWER_BANK_HIT_BACK) continue;
      if (boostStock(colony, heal) < waves * healParts * LAB_BOOST_MINERAL) continue;
      return {
        tier: Math.max(haul.tier, BOOSTS.attack[attack].attack - 1),
        moveBoost,
        boosts: { attack, heal },
      };
    }
  }
}
