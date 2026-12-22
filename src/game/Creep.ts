import { roomPositionLookForStructure } from "./RoomPosition";
import { createTickCache } from "./cache";
import { calculateBodyPotential, getBodyBoosts } from "../utilities/creepUtils";

class CreepCache {
  boosts: ResourceConstant[] | undefined = undefined;
  hasBoosts?: boolean;
  boostCounts: { [boostType: string]: number } | undefined = undefined;
  moveSpeed: number | undefined = undefined;
}

const getCreepCache = createTickCache<Creep, CreepCache>(() => new CreepCache());

// Creep properties ====================================================================================================

// Boosting logic ------------------------------------------------------------------------------------------------------

export function hasCreepBoosts(creep: Creep): boolean {
  const cache = getCreepCache(creep);
  return (cache.hasBoosts ??= cache.boosts
    ? cache.boosts.length > 0
    : creep.body.some((part) => !!part.boost));
}

export function getCreepBoosts(creep: Creep): ResourceConstant[] {
  const cache = getCreepCache(creep);
  if (!cache.boosts) {
    cache.boosts = getBodyBoosts(creep.body);
  }
  return cache.boosts;
}

export function getCreepBoostCounts(creep: Creep): { [boostType: string]: number } {
  const cache = getCreepCache(creep);
  if (!cache.boostCounts) {
    const counts: Record<string, number> = {};
    for (const part of creep.body) {
      const boost = part.boost ?? "undefined";
      counts[boost] = (counts[boost] ?? 0) + 1;
    }
    cache.boostCounts = counts;
  }
  return cache.boostCounts;
}

export function getCreepApproxMoveSpeed(creep: Creep): number {
  const cache = getCreepCache(creep);
  if (cache.moveSpeed == undefined) {
    let movePower = 0;
    let nonMoveParts = 0;
    // Keep Lodash 3's reverse summation order while combining the two body scans.
    for (let i = creep.body.length - 1; i >= 0; i--) {
      const part: BodyPartDefinition = creep.body[i];
      if (part.type == MOVE) {
        if (part.boost) {
          movePower += +BOOSTS.move[<"ZO" | "ZHO2" | "XZHO2">part.boost].fatigue || 0;
        }
      } else {
        nonMoveParts++;
      }
    }
    cache.moveSpeed = Math.max(movePower / nonMoveParts, 1); // if nonMoveParts == 0, this will be Infinity -> 1
  }
  return cache.moveSpeed;
}

export function isCreepInRampart(creep: Creep | PowerCreep): boolean {
  return !!roomPositionLookForStructure(creep.pos, STRUCTURE_RAMPART); // this assumes hostile creeps can't stand in my ramparts
}

// The engine can replace the body array every tick. Its layout is fixed for the creep ID.
const bodypartCounts: Map<
  Id<Creep>,
  Record<BodyPartConstant, number>
> = (PERMACACHE.bodypartCounts ??= new Map());

export function getCreepBodypartCounts(creep: Creep): Record<BodyPartConstant, number> {
  return bodypartCounts.getOrInsertComputed(creep.id, () => calculateBodyPotential(creep.body));
}

export function isPlayerCreep(creep: Creep): boolean {
  const username = creep.owner.username;
  return username != "Invader" && username != "Source Keeper" && username != "Screeps";
}
