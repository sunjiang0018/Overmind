/**
 * Returns destination.pos if destination has a position, or destination if destination is a RoomPosition
 */
export function normalizePos(destination: HasPos | RoomPosition): RoomPosition {
  return (<any>destination).pos || destination;
}

/**
 * Returns if the coordinate is at the edge of a room. Does not explicitly check if the position is an exit tile.
 */
export function isExit(pos: Coord): boolean {
  return pos.x == 0 || pos.y == 0 || pos.x == 49 || pos.y == 49;
}

/**
 * Checks if the coordinates of two room positions are the same
 */
export function sameCoord(pos1: Coord, pos2: Coord): boolean {
  return pos1.x == pos2.x && pos1.y == pos2.y;
}

/**
 * Returns the number of move parts and number of weight-generating parts in a creep
 */
export function getCreepWeightInfo(
  creep: Creep,
  analyzeCarry = true,
): { move: number; weighted: number; carry?: number } {
  const moveType = MOVE;
  const carryType = CARRY;
  let move = 0;
  let carry = 0;
  let weighted = 0;
  for (const part of creep.body) {
    if (part.type === moveType) {
      move += part.boost ? BOOSTS.move[part.boost as "ZO" | "ZHO2" | "XZHO2"].fatigue : 1;
    } else if (analyzeCarry && part.type === carryType) {
      carry++;
    } else {
      weighted++;
    }
  }
  if (carry) {
    weighted += Math.ceil((carry * creep.store.getUsedCapacity()) / creep.store.getCapacity());
    return { move, weighted, carry };
  }
  return { move, weighted };
}

/**
 * Get terrain costs which take into account a creep's individual fatigue stats
 */
export function getTerrainCosts(creep: Creep): { plainCost: number; swampCost: number } {
  const data = getCreepWeightInfo(creep);
  const fatigueRatio = data.weighted / data.move;
  return {
    plainCost: Math.max(Math.ceil(fatigueRatio), 1),
    swampCost: Math.max(Math.ceil(5 * fatigueRatio), 1),
  };
}
