import {
  getRoomCreeps,
  getRoomDangerousHostiles,
  getRoomHostiles,
  getRoomPrint,
  isRoomMine,
} from "../game/Room";
import { createTickCache } from "../game/cache";
import { getRoomTowers } from "../game/RoomStructures";
import { getStoredEnergy } from "../game/Structures";
import {
  getRoomPositionNeighbors,
  getRoomPositionPrint,
  getRoomPositionRangeToEdge,
  getRoomPositionRoom,
  roomPositionGetPositionsInRange,
  roomPositionLookForStructure,
} from "../game/RoomPosition";
// Combat Intel - provides information related to making combat-related decisions

import { Colony } from "../Colony";
import { log } from "../console/log";
import { isCreep, isOwnedStructure, isStandardZerg, isStructure } from "../declarations/typeGuards";
import { Directive } from "../directives/Directive";
import { Mem } from "../memory/Memory";
import { Pathing } from "../movement/Pathing";
import { profile } from "../profiler/decorator";
import { Cartographer } from "../utilities/Cartographer";
import { getCreepBoosts } from "../game/Creep";
import { toCreep, Zerg } from "../zerg/Zerg";
import { RoomIntel } from "./RoomIntel";
import { flatten, sumBy, uniq } from "es-toolkit";
import { sortBy } from "es-toolkit/compat";

// Index each effect once. WORK boosts for other actions contribute zero to the requested action.
function boostMultipliers(type: BodyPartConstant, effect: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const [compound, effects] of Object.entries(BOOSTS[type])) {
    const multiplier = (effects as Record<string, number>)[effect];
    if (multiplier !== undefined) result.set(compound, multiplier);
  }
  return result;
}

const combatEstimates = createTickCache<Creep, Record<string, number>>(() => ({}));
const healBoosts = boostMultipliers(HEAL, "heal");
const attackBoosts = boostMultipliers(ATTACK, "attack");
const rangedBoosts = boostMultipliers(RANGED_ATTACK, "rangedAttack");
const dismantleBoosts = boostMultipliers(WORK, "dismantle");
const repairBoosts = boostMultipliers(WORK, "repair");
const carryBoosts = boostMultipliers(CARRY, "capacity");
const toughBoosts = boostMultipliers(TOUGH, "damage");

function partPotential(
  creep: Creep,
  type: BodyPartConstant,
  boosts: Map<string, number>,
  countIntendedBoosts: boolean,
): number {
  const intended =
    countIntendedBoosts && creep.my
      ? creep.memory.needBoosts?.find((resource) => boosts.has(resource))
      : undefined;
  let total = 0;
  for (const part of creep.body) {
    if (part.type !== type || part.hits === 0) continue;
    const boost = part.boost || intended;
    total += boost ? (boosts.get(boost as ResourceConstant) ?? 0) : 1;
  }
  return total;
}

interface CombatIntelMemory {
  cache: {
    tick: number;
  };
}

const getDefaultCombatIntelMemory: () => CombatIntelMemory = () => ({
  cache: {
    tick: Game.time,
  },
});

export interface CombatPotentials {
  attack: number;
  ranged: number;
  heal: number;
  dismantle?: number;
}

@profile
export class CombatIntel {
  directive: Directive;

  constructor(directive: Directive) {
    this.directive = directive;
  }

  get memory(): CombatIntelMemory {
    return Mem.wrap(this.directive.memory, "combatIntel", getDefaultCombatIntelMemory);
  }

  get room(): Room | undefined {
    return this.directive.room;
  }

  get colony(): Colony {
    return this.directive.colony;
  }

  // Tower damage ====================================================================================================

  /**
   * Get the tower damage at a given range
   */
  static singleTowerDamage(range: number): number {
    if (range <= TOWER_OPTIMAL_RANGE) {
      return TOWER_POWER_ATTACK;
    }
    range = Math.min(range, TOWER_FALLOFF_RANGE);
    const falloff = (range - TOWER_OPTIMAL_RANGE) / (TOWER_FALLOFF_RANGE - TOWER_OPTIMAL_RANGE);
    return TOWER_POWER_ATTACK * (1 - TOWER_FALLOFF * falloff);
  }

  /**
   * Total tower damage from all towers in room at a given position
   * TODO needs to address stronghold
   */
  static towerDamageAtPos(pos: RoomPosition, ignoreEnergy = false): number {
    const room = getRoomPositionRoom(pos);
    if (room) {
      let expectedDamage = 0;
      for (const tower of getRoomTowers(room)) {
        if (getStoredEnergy(tower) > 0 || ignoreEnergy) {
          expectedDamage += this.singleTowerDamage(pos.getRangeTo(tower));
        }
      }
      return expectedDamage;
    } else {
      log.warning(`CombatIntel.towerDamageAtPos: room visibility at ${getRoomPositionPrint(pos)}!`);
      return 0;
    }
  }

  /**
   * Calculates the total potential damage per tile in a region
   */
  static computeCreepDamagePotentialMatrix(
    room: Room,
    creeps: Creep[],
    startingMatrix?: CostMatrix,
  ): CostMatrix | undefined {
    if (room) {
      const cpuUsed = Game.cpu.getUsed();
      const matrix = startingMatrix || new PathFinder.CostMatrix();

      // const otherMatrix = new Array(50);
      // otherMatrix.forEach((loc, index) => otherMatrix[index] = new Array(50));

      creeps.forEach((creep) => {
        const meleeAttack = CombatIntel.getAttackPotential(creep);
        const rangedAttack = CombatIntel.getRangedAttackPotential(creep);
        // const heal = CombatIntel.getHealPotential(creep);
        if (meleeAttack > 0) {
          getRoomPositionNeighbors(creep.pos).forEach((pos) =>
            matrix.set(pos.x, pos.y, matrix.get(pos.x, pos.y) + (meleeAttack * ATTACK_POWER) / 100),
          );
        }
        if (rangedAttack > 0) {
          roomPositionGetPositionsInRange(creep.pos, 3).forEach((pos) =>
            matrix.set(
              pos.x,
              pos.y,
              matrix.get(pos.x, pos.y) + (rangedAttack * RANGED_ATTACK_POWER) / 100,
            ),
          );
        }
      });
      console.log(
        `Cost matrix cpu used in ${getRoomPrint(room)} = ${Game.cpu.getUsed() - cpuUsed}`,
      );
      return matrix;
    }
  }

  /**
   * Calculates potential damage and heal per location in a region
   */
  static computeTotalCreepPotentialMatrix(
    room: Room,
    creeps: Creep[],
    startingMatrix?: CostMatrix,
  ): CostMatrix | undefined {
    if (room) {
      const cpuUsed = Game.cpu.getUsed();
      const matrix = startingMatrix || new PathFinder.CostMatrix();

      // const otherMatrix = new Array(50);
      // otherMatrix.forEach((loc, index) => otherMatrix[index] = new Array(50));

      creeps.forEach((creep) => {
        const meleeAttack = CombatIntel.getAttackPotential(creep);
        const rangedAttack = CombatIntel.getRangedAttackPotential(creep);
        // const heal = CombatIntel.getHealPotential(creep);
        if (meleeAttack > 0) {
          getRoomPositionNeighbors(creep.pos).forEach((pos) =>
            matrix.set(pos.x, pos.y, matrix.get(pos.x, pos.y) + (meleeAttack * ATTACK_POWER) / 100),
          );
        }
        if (rangedAttack > 0) {
          roomPositionGetPositionsInRange(creep.pos, 3).forEach((pos) =>
            matrix.set(
              pos.x,
              pos.y,
              matrix.get(pos.x, pos.y) + (rangedAttack * RANGED_ATTACK_POWER) / 100,
            ),
          );
        }
      });
      console.log(
        `Cost matrix cpu used in ${getRoomPrint(room)} = ${Game.cpu.getUsed() - cpuUsed}`,
      );
      return matrix;
    }
  }

  // static findBestSiegeExit(roomName: string, matrix?: CostMatrix): RoomPosition | undefined  {
  // 	let edgeCoords: [number, number][] = [];
  // 	for (let x = 0; x < 50; x += 49) {
  // 		for (let y = 0; y < 50; y++) {
  // 			edgeCoords.push([x,y])
  // 		}
  // 	}
  // 	for (let x = 0; x < 50; x++) {
  // 		for (let y = 0; y < 50; y += 49) {
  // 			edgeCoords.push([x,y])
  // 		}
  // 	}
  //
  // 	const room = Game.rooms[roomName];
  // 	let siegeTarget = CombatTargeting.findBestStructureTarget()
  // }

  /**
   * Simple routine to find an assembly point outside of the target room
   */
  findSimpleSiegeFallback(): RoomPosition {
    const ret = Pathing.findPath(this.colony.pos, this.directive.pos, { range: 23 });
    if (ret.incomplete) {
      log.warning(
        `Incomplete path while finding fallback! Destination: ${getRoomPositionPrint(this.directive.pos)}`,
      );
    }
    const firstPosInRoom = ret.path.find((pos) => pos.roomName == this.directive.pos.roomName);
    if (firstPosInRoom) {
      return CombatIntel.getFallbackFrom(firstPosInRoom);
    } else {
      return CombatIntel.getFallbackFrom(this.directive.pos);
    }
  }

  /**
   * Finds a location for a swarm to assemble outside of the target room
   */
  findSwarmAssemblyPoint(
    clearance: { width: number; height: number },
    swarmIndex = 0,
  ): RoomPosition {
    const simpleFallback = this.findSimpleSiegeFallback();
    const startPos = Pathing.findPathablePosition(simpleFallback.roomName, clearance);
    let ret = Pathing.findSwarmPath(
      startPos,
      this.directive.pos,
      clearance.width,
      clearance.height,
    );
    if (ret.incomplete) {
      log.debug(`Incomplete swarm path to find assembly point. Retrying with startpos = fallback.`);
      ret = Pathing.findSwarmPath(
        simpleFallback,
        this.directive.pos,
        clearance.width,
        clearance.height,
      );
      if (ret.incomplete) {
        log.warning(`No pathable assembly point!`);
      }
    }
    const path = ret.path.reverse();
    const acceptablePositions = path.filter(
      (pos) => pos.roomName == simpleFallback.roomName && getRoomPositionRangeToEdge(pos) > 1,
    );
    const swarmSize = Math.max(clearance.width, clearance.height);
    const posIndex = (swarmSize + 1) * swarmIndex;
    return acceptablePositions[posIndex] || acceptablePositions[0] || simpleFallback;
  }

  /**
   * Finds a location for a swarm to assemble within an owned room
   */
  findSwarmAssemblyPointInColony(
    clearance: { width: number; height: number },
    swarmIndex = 0,
  ): RoomPosition {
    // let ret = Pathing.findSwarmPath(this.colony.pos, this.directive.pos, clearance.width, clearance.height,
    // 								{ignoreCreeps: true});
    const ret = Pathing.findPath(this.colony.pos, this.directive.pos);
    const path = ret.path.reverse();
    const acceptablePositions = path.filter(
      (pos) => pos.roomName == this.colony.name && getRoomPositionRangeToEdge(pos) > 1,
    );
    const swarmSize = Math.max(clearance.width, clearance.height);
    const posIndex = (swarmSize + 1) * swarmIndex;
    return acceptablePositions[posIndex] || acceptablePositions[0];
  }

  /**
   * Fallback is a location on the other side of the nearest exit the directive is placed at
   */
  static getFallbackFrom(pos: RoomPosition, fallbackDistance = 2): RoomPosition {
    let { x, y, roomName } = pos;
    const rangesToExit = [
      [x, "left"],
      [49 - x, "right"],
      [y, "top"],
      [49 - y, "bottom"],
    ];
    const [_range, direction] = sortBy(rangesToExit, (pair) => pair[0])[0];
    switch (direction) {
      case "left":
        x = 49 - fallbackDistance;
        roomName = Cartographer.findRelativeRoomName(roomName, -1, 0);
        break;
      case "right":
        x = fallbackDistance;
        roomName = Cartographer.findRelativeRoomName(roomName, 1, 0);
        break;
      case "top":
        y = 49 - fallbackDistance;
        roomName = Cartographer.findRelativeRoomName(roomName, 0, -1);
        break;
      case "bottom":
        y = fallbackDistance;
        roomName = Cartographer.findRelativeRoomName(roomName, 0, 1);
        break;
      default:
        log.error("Error getting fallback position!");
        break;
    }
    return new RoomPosition(x, y, roomName);
  }

  // Creep potentials ================================================================================================

  /**
   * Cache the result of a computation for a tick
   */
  static cache(creep: Creep, key: string, callback: () => number): number {
    const estimates = combatEstimates(creep);
    return (estimates[key] ??= callback());
  }

  static uniqueBoosts(creep: Creep): ResourceConstant[] {
    return getCreepBoosts(creep).slice();
  }

  /**
   * Heal potential of a single creep in units of effective number of parts
   */
  static getHealPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "healPotential", () =>
      partPotential(creep, HEAL, healBoosts, countIntendedBoosts),
    );
  }

  static getHealAmount(creep: Creep | Zerg): number {
    return HEAL_POWER * this.getHealPotential(toCreep(creep));
  }

  static getRangedHealAmount(creep: Creep | Zerg): number {
    return RANGED_HEAL_POWER * this.getHealPotential(toCreep(creep));
  }

  /**
   * If a creep appears to primarily be a healer
   */
  static isHealer(zerg: Creep | Zerg): boolean {
    let balance = 0;
    for (const part of zerg.body) {
      if (part.type === HEAL) balance++;
      else if (part.type === ATTACK || part.type === RANGED_ATTACK) balance--;
    }
    return balance > 0;
  }

  /**
   * Attack potential of a single creep in units of effective number of parts
   */
  static getAttackPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "attackPotential", () =>
      partPotential(creep, ATTACK, attackBoosts, countIntendedBoosts),
    );
  }

  static getAttackDamage(creep: Creep | Zerg): number {
    return ATTACK_POWER * this.getAttackPotential(toCreep(creep));
  }

  /**
   * Ranged attack potential of a single creep in units of effective number of parts
   */
  static getRangedAttackPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "rangedAttackPotential", () =>
      partPotential(creep, RANGED_ATTACK, rangedBoosts, countIntendedBoosts),
    );
  }

  static getRangedAttackDamage(creep: Creep | Zerg): number {
    return RANGED_ATTACK_POWER * this.getRangedAttackPotential(toCreep(creep));
  }

  /**
   * Attack potential of a single creep in units of effective number of parts
   */
  static getDismantlePotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "dismantlePotential", () =>
      partPotential(creep, WORK, dismantleBoosts, countIntendedBoosts),
    );
  }

  static getDismantleDamage(creep: Creep | Zerg): number {
    return DISMANTLE_POWER * this.getDismantlePotential(toCreep(creep));
  }

  static getRepairPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "repairPotential", () =>
      partPotential(creep, WORK, repairBoosts, countIntendedBoosts),
    );
  }

  static getRepairPower(creep: Creep | Zerg): number {
    return REPAIR_POWER * this.getRepairPotential(toCreep(creep));
  }

  /**
   * Attack potential of a single creep in units of effective number of parts
   */
  static getCarryPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "carryPotential", () =>
      partPotential(creep, CARRY, carryBoosts, countIntendedBoosts),
    );
  }

  /**
   * Minimum damage multiplier a creep has
   */
  static minimumDamageTakenMultiplier(creep: Creep): number {
    return this.cache(creep, "minDamageMultiplier", () => {
      let multiplier = creep.body.length ? 1 : Infinity;
      for (const part of creep.body) {
        if (part.type === TOUGH && part.hits > 0 && part.boost) {
          multiplier = Math.min(multiplier, toughBoosts.get(part.boost) ?? 1);
        }
      }
      return multiplier;
    });
  }

  static minimumDamageMultiplierForGroup(creeps: Creep[]): number {
    let minimum = Infinity;
    for (const creep of creeps)
      minimum = Math.min(minimum, this.minimumDamageTakenMultiplier(creep));
    return minimum;
  }

  static getMassAttackDamageTo(attacker: Creep | Zerg, target: AnyCreep | Structure): number {
    if (isStructure(target) && (!isOwnedStructure(target) || target.my)) {
      return 0;
    }
    const range = attacker.pos.getRangeTo(target.pos);
    let rangedMassAttackPower = 0;
    if (range <= 1) {
      rangedMassAttackPower = 10;
    } else if (range == 2) {
      rangedMassAttackPower = 4;
    } else if (range == 3) {
      rangedMassAttackPower = 1;
    }
    return (
      rangedMassAttackPower *
      this.getRangedAttackPotential(isStandardZerg(attacker) ? attacker.creep : attacker)
    );
  }

  /**
   * Total damage to enemy creeps done by attacker.rangedMassAttack()
   */
  static getMassAttackDamage(
    attacker: Creep | Zerg,
    targets = getRoomHostiles(attacker.room),
    checkRampart = true,
  ): number {
    const hostiles = attacker.pos.findInRange(targets, 3);
    return sumBy(hostiles, function (hostile) {
      if (checkRampart && roomPositionLookForStructure(hostile.pos, STRUCTURE_RAMPART)) {
        return 0; // Creep inside rampart
      } else {
        return CombatIntel.getMassAttackDamageTo(attacker, hostile);
      }
    });
  }

  /**
   * A heuristic for scoring the effectiveness of creeps
   */
  static rating(creep: Creep | Zerg): number {
    const c = toCreep(creep);
    return this.cache(c, "rating", () => {
      let rating = this.getRangedAttackPotential(c) + this.getAttackPotential(c) / 2;
      const healMultiplier = 1 / this.minimumDamageTakenMultiplier(c);
      rating += healMultiplier * this.getHealPotential(c);
      return rating;
    });
  }

  // Group creep calculations ========================================================================================

  /**
   * Maximum damage that a group of creeps can dish out (doesn't count for simultaneity restrictions)
   */
  static maxDamageByCreeps(creeps: Creep[]): number {
    return sumBy(
      creeps,
      (creep) =>
        ATTACK_POWER * this.getAttackPotential(creep) +
        RANGED_ATTACK_POWER * this.getRangedAttackPotential(creep),
    );
  }

  /**
   * Maximum healing that a group of creeps can provide (doesn't count for simultaneity restrictions)
   */
  static maxHealingByCreeps(creeps: Creep[]): number {
    return sumBy(creeps, (creep) => this.getHealAmount(creep));
  }

  /**
   * Total attack/rangedAttack/heal potentials for a group of creeps
   */
  static getCombatPotentials(creeps: Creep[]): CombatPotentials {
    const totals = { attack: 0, ranged: 0, heal: 0, dismantle: 0 };
    for (const creep of creeps) this.addPotentials(totals, creep, false);
    return totals;
  }

  static getMyCombatPotentials(zergs: Zerg[], countIntendedBoosts = true): CombatPotentials {
    const totals = { attack: 0, ranged: 0, heal: 0, dismantle: 0 };
    for (const zerg of zergs) this.addPotentials(totals, zerg.creep, countIntendedBoosts);
    return totals;
  }

  private static addPotentials(
    totals: Required<CombatPotentials>,
    creep: Creep,
    intended: boolean,
  ) {
    totals.attack += this.getAttackPotential(creep, intended);
    totals.ranged += this.getRangedAttackPotential(creep, intended);
    totals.heal += this.getHealPotential(creep, intended);
    totals.dismantle += this.getDismantlePotential(creep, intended);
  }

  /**
   * Maximum damage that is dealable at a given position by enemy forces
   */
  static maxDamageAtPos(pos: RoomPosition): number {
    const room = getRoomPositionRoom(pos);
    if (!room) {
      return 0;
    }
    let meleeDamage = 0;
    let rangedDamage = 0;
    for (const hostile of getRoomDangerousHostiles(room)) {
      const range = pos.getRangeTo(hostile);
      if (range <= 1) meleeDamage += this.getAttackDamage(hostile);
      if (range <= 3) rangedDamage += this.getRangedAttackDamage(hostile);
    }
    let totalDamage = meleeDamage + rangedDamage;
    if (!isRoomMine(room)) {
      totalDamage += this.towerDamageAtPos(pos) || 0;
    }
    return totalDamage;
  }

  /**
   * Heal potential of self and possible healer neighbors
   */
  static maxHostileHealingTo(creep: Creep): number {
    return this.cache(creep, "maxHostileHealing", () =>
      this.healingAt(creep, getRoomHostiles(creep.room), true),
    );
  }

  static avgHostileHealingTo(creeps: Creep[]): number {
    let highest = -Infinity;
    for (const creep of creeps) highest = Math.max(highest, this.maxHostileHealingTo(creep));
    return highest / creeps.length;
  }

  static maxFriendlyHealingTo(friendly: Creep | Zerg): number {
    const creep = toCreep(friendly);
    return this.cache(creep, "maxFriendlyHealing", () =>
      this.healingAt(creep, getRoomCreeps(creep.room), false),
    );
  }

  private static healingAt(creep: Creep, healers: Creep[], hostile: boolean): number {
    // Preserve self healing and the existing full-strength estimate for friendly ranged healers.
    let amount = this.getHealAmount(creep);
    for (const healer of healers) {
      const range = healer.pos.getRangeTo(creep);
      if (range <= 1) amount += this.getHealAmount(healer);
      else if (range <= 3) {
        amount += hostile ? this.getRangedHealAmount(healer) : this.getHealAmount(healer);
      }
    }
    return amount;
  }

  /**
   * Determine the predicted damage amount of a certain type of attack. Can specify if you should use predicted or
   * current hits amount and whether to include predicted healing. Does not update predicted hits.
   */
  static predictedDamageAmount(
    attacker: Creep | Zerg,
    target: AnyCreep,
    attackType: "attack" | "rangedAttack",
    useHitsPredicted = true,
  ): number {
    // Compute initial (gross) damage amount
    let grossDamage: number;
    if (attackType == "attack") {
      grossDamage = this.getAttackDamage(attacker);
    } else if (attackType == "rangedAttack") {
      grossDamage = this.getRangedAttackDamage(attacker);
    } else {
      // rangedMassAttack; not currently used
      grossDamage = this.getMassAttackDamageTo(attacker, target);
    }
    // Adjust for remaining tough parts
    let toughHits: number;
    let damageMultiplier: number;
    if (isCreep(target)) {
      if (useHitsPredicted) {
        if (target.hitsPredicted == undefined) target.hitsPredicted = target.hits;
        const nonToughHits = sumBy(target.body, (part) => (part.type == TOUGH ? 0 : part.hits));
        toughHits = Math.min(target.hitsPredicted - nonToughHits, 0); // predicted amount of TOUGH
      } else {
        toughHits = 100 * target.getActiveBodyparts(TOUGH);
      }
      damageMultiplier = this.minimumDamageTakenMultiplier(target); // assumes only 1 tier of boosts
    } else {
      toughHits = 0;
      damageMultiplier = 1;
    }
    if (grossDamage * damageMultiplier < toughHits) {
      // if you can't eat through armor
      return grossDamage * damageMultiplier;
    } else {
      // if you break tough shield
      grossDamage -= toughHits / damageMultiplier;
      return toughHits + grossDamage;
    }
  }

  // Creep position calculations =====================================================================================

  // // Distance from a given creep to the nearest rampart or wall; Infinity if no barriers in room
  // static distanceToBarrier(creep: Creep): number {
  //
  // }

  static isApproaching(approacher: Creep, toPos: RoomPosition): boolean {
    const previousPos = RoomIntel.getPreviousPos(approacher);
    const previousRange = toPos.getRangeTo(previousPos);
    const currentRange = toPos.getRangeTo(approacher.pos);
    return currentRange < previousRange;
  }

  static isRetreating(retreater: Creep, fromPos: RoomPosition): boolean {
    const previousPos = RoomIntel.getPreviousPos(retreater);
    const previousRange = fromPos.getRangeTo(previousPos);
    const currentRange = fromPos.getRangeTo(retreater.pos);
    return currentRange > previousRange;
  }

  /**
   * This method is probably expensive; use sparingly
   */
  static isEdgeDancing(_creep: Creep, _reentryThreshold = 3): boolean {
    return false;
    // TODO: rewrite this

    // if (!creep.room.my) {
    // 	log.warning(`isEdgeDancing should only be called in owned rooms!`);
    // }
    // const creepOccupancies = creep.room.memory[RMEM.CREEPS_IN_ROOM];
    // if (creepOccupancies) {
    // 	// Look to see if the creep has exited and re-entered the room a given number of times
    // 	const creepInRoomTicks = [];
    // 	for (const tick in creepOccupancies) {
    // 		if (creepOccupancies[tick].includes(creep.name)) {
    // 			creepInRoomTicks.push(parseInt(tick, 10));
    // 		}
    // 	}
    // 	let reentries = 1;
    // 	if (creepInRoomTicks.length > 0) {
    // 		for (const i of _.range(creepInRoomTicks.length - 1)) {
    // 			if (creepInRoomTicks[i + 1] != creepInRoomTicks[i] + 1) {
    // 				// There was a gap between the creep's presence in the room so it must have reentered
    // 				reentries++;
    // 			}
    // 		}
    // 	}
    // 	return reentries >= reentryThreshold;
    // } else {
    // 	return false;
    // }
  }

  static getPositionsNearEnemies(hostiles: Creep[], range = 0): RoomPosition[] {
    return uniq(
      flatten(
        hostiles.map((hostile) => roomPositionGetPositionsInRange(hostile.pos, range, false, true)),
      ),
    );
  }
}

// For debugging
global.CombatIntel = CombatIntel;
