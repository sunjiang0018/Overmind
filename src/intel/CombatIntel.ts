import {
  getRoomCreeps,
  getRoomDangerousHostiles,
  getRoomHostiles,
  getRoomPrint,
  isRoomMine,
} from "../game/Room";
import { getRoomBarriers, getRoomSpawns, getRoomTowers } from "../game/RoomStructures";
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
import { BOOST_TIERS } from "../resources/map_resources";
import { Cartographer } from "../utilities/Cartographer";
import { getBodyBoosts } from "../utilities/creepUtils";
import { toCreep, Zerg } from "../zerg/Zerg";
import { RoomIntel } from "./RoomIntel";
import { flatten, last, sumBy, uniq } from "es-toolkit";
import { max, min, sortBy } from "es-toolkit/compat";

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

  // Cost matrix calculations

  private computeCostMatrix(): CostMatrix | undefined {
    if (this.room) {
      const matrix = new PathFinder.CostMatrix();
      const barriers = getRoomBarriers(this.room);
      if (barriers.length > 0) {
        const highestHits = last(sortBy(barriers, (barrier) => barrier.hits))!.hits;
        for (const barrier of barriers) {
          matrix.set(
            barrier.pos.x,
            barrier.pos.y,
            Math.ceil((barrier.hits * 10) / highestHits) * 10,
          );
        }
      }
      return matrix;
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

  // Fallback and exit calculations ==================================================================================

  private findBestExit(
    matrix: CostMatrix,
    towers: StructureTower[],
    _spawns: StructureSpawn[],
  ): RoomPosition | undefined {
    if (!this.room) {
      return;
    }
    let bestExit: RoomPosition | undefined;
    const destination = getRoomSpawns(this.room)[0] || this.room.storage; // enemy structure you are trying to get to
    if (!destination) {
      return;
    }
    const ret = Pathing.findPath(this.colony.pos, destination.pos, { range: 1 });
    if (!ret.incomplete) {
      bestExit = ret.path.find((p) => p.roomName == this.room!.name);
    }

    // Figure out possible exits to go from enemy room back to colony in a reasonable amount of time
    const maxRoomDistance = 8;
    const allowedExits: { [direction: string]: boolean } = {};
    if (!bestExit) {
      const exitData = Game.map.describeExits(this.room.name);
      for (const direction in exitData) {
        const roomName = exitData[<"1" | "3" | "5" | "7">direction] as string;
        const allowedRooms = Pathing.findRoute(this.colony.name, roomName);
        if (allowedRooms && Object.keys(allowedRooms).length <= maxRoomDistance) {
          allowedExits[direction] = true;
        }
      }
      if (Object.keys(allowedExits ?? {}).length == 0) {
        return;
      }
    }

    const exitPositions: RoomPosition[] = [];
    const terrain = Game.map.getRoomTerrain(this.room.name);

    for (let x = 0; x < 50; x += 49) {
      for (let y = 0; y < 50; y++) {
        if (x !== 0 && y !== 0 && x !== 49 && y !== 49) {
          continue;
        }
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) {
          continue;
        }
        matrix.set(x, y, 0xff);
        if (bestExit) {
          continue;
        }
        if (allowedExits["1"] && y === 0) {
          exitPositions.push(new RoomPosition(x, y, this.room.name));
        } else if (allowedExits["3"] && x === 49) {
          exitPositions.push(new RoomPosition(x, y, this.room.name));
        } else if (allowedExits["5"] && y === 49) {
          exitPositions.push(new RoomPosition(x, y, this.room.name));
        } else if (allowedExits["7"] && x === 0) {
          exitPositions.push(new RoomPosition(x, y, this.room.name));
        }
      }
    }

    if (!bestExit) {
      bestExit = sortBy(
        exitPositions,
        (p: RoomPosition) => -sumBy(towers, (t: Structure) => p.getRangeTo(t)),
      )[0];
    }
    matrix.set(bestExit.x, bestExit.y, 1);

    return bestExit;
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
    if (!creep.intel) creep.intel = {};
    if (creep.intel[key] == undefined) {
      creep.intel[key] = callback();
    }
    return creep.intel[key];
  }

  static uniqueBoosts(creep: Creep): ResourceConstant[] {
    return getBodyBoosts(creep.body);
  }

  /**
   * Heal potential of a single creep in units of effective number of parts
   */
  static getHealPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "healPotential", () =>
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == HEAL) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.heal.T1 ||
                  boost == BOOST_TIERS.heal.T2 ||
                  boost == BOOST_TIERS.heal.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.heal.T1) {
            return BOOSTS.heal.LO.heal;
          } else if (boost == BOOST_TIERS.heal.T2) {
            return BOOSTS.heal.LHO2.heal;
          } else if (boost == BOOST_TIERS.heal.T3) {
            return BOOSTS.heal.XLHO2.heal;
          }
        }
        return 0;
      }),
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
    toCreep(zerg);
    const healParts = zerg.body.filter((part) => part.type == HEAL).length;
    const attackParts = zerg.body.filter((part) => part.type == ATTACK).length;
    const rangedAttackParts = zerg.body.filter((part) => part.type == RANGED_ATTACK).length;
    return healParts > attackParts + rangedAttackParts;
  }

  /**
   * Attack potential of a single creep in units of effective number of parts
   */
  static getAttackPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "attackPotential", () =>
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == ATTACK) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.attack.T1 ||
                  boost == BOOST_TIERS.attack.T2 ||
                  boost == BOOST_TIERS.attack.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.attack.T1) {
            return BOOSTS.attack.UH.attack;
          } else if (boost == BOOST_TIERS.attack.T2) {
            return BOOSTS.attack.UH2O.attack;
          } else if (boost == BOOST_TIERS.attack.T3) {
            return BOOSTS.attack.XUH2O.attack;
          }
        }
        return 0;
      }),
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
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == RANGED_ATTACK) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.ranged.T1 ||
                  boost == BOOST_TIERS.ranged.T2 ||
                  boost == BOOST_TIERS.ranged.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.ranged.T1) {
            return BOOSTS.ranged_attack.KO.rangedAttack;
          } else if (boost == BOOST_TIERS.ranged.T2) {
            return BOOSTS.ranged_attack.KHO2.rangedAttack;
          } else if (boost == BOOST_TIERS.ranged.T3) {
            return BOOSTS.ranged_attack.XKHO2.rangedAttack;
          }
        }
        return 0;
      }),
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
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == WORK) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.dismantle.T1 ||
                  boost == BOOST_TIERS.dismantle.T2 ||
                  boost == BOOST_TIERS.dismantle.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.dismantle.T1) {
            return BOOSTS.work.ZH.dismantle;
          } else if (boost == BOOST_TIERS.dismantle.T2) {
            return BOOSTS.work.ZH2O.dismantle;
          } else if (boost == BOOST_TIERS.dismantle.T3) {
            return BOOSTS.work.XZH2O.dismantle;
          }
        }
        return 0;
      }),
    );
  }

  static getDismantleDamage(creep: Creep | Zerg): number {
    return DISMANTLE_POWER * this.getDismantlePotential(toCreep(creep));
  }

  static getRepairPotential(creep: Creep, countIntendedBoosts = false): number {
    return this.cache(creep, "repairPotential", () =>
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == WORK) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.construct.T1 ||
                  boost == BOOST_TIERS.construct.T2 ||
                  boost == BOOST_TIERS.construct.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.construct.T1) {
            return BOOSTS.work.LH.repair;
          } else if (boost == BOOST_TIERS.construct.T2) {
            return BOOSTS.work.LH2O.repair;
          } else if (boost == BOOST_TIERS.construct.T3) {
            return BOOSTS.work.XLH2O.repair;
          }
        }
        return 0;
      }),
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
      sumBy(creep.body, function (part) {
        if (part.hits == 0) {
          return 0;
        }
        if (part.type == CARRY) {
          let boost = part.boost as ResourceConstant | undefined;
          if (!boost && countIntendedBoosts && creep.my) {
            if (creep.memory.needBoosts) {
              boost = (creep.memory.needBoosts || []).find(
                (boost) =>
                  boost == BOOST_TIERS.carry.T1 ||
                  boost == BOOST_TIERS.carry.T2 ||
                  boost == BOOST_TIERS.carry.T3,
              );
            }
          }
          if (!boost) {
            return 1;
          } else if (boost == BOOST_TIERS.carry.T1) {
            return BOOSTS.carry.KH.capacity;
          } else if (boost == BOOST_TIERS.carry.T2) {
            return BOOSTS.carry.KH2O.capacity;
          } else if (boost == BOOST_TIERS.carry.T3) {
            return BOOSTS.carry.XKH2O.capacity;
          }
        }
        return 0;
      }),
    );
  }

  /**
   * Minimum damage multiplier a creep has
   */
  static minimumDamageTakenMultiplier(creep: Creep): number {
    return this.cache(
      creep,
      "minDamageMultiplier",
      () =>
        min(
          creep.body.map(function (part) {
            if (part.type == TOUGH && part.hits > 0) {
              if (part.boost == BOOST_TIERS.tough.T1) {
                return BOOSTS.tough.GO.damage;
              } else if (part.boost == BOOST_TIERS.tough.T2) {
                return BOOSTS.tough.GHO2.damage;
              } else if (part.boost == BOOST_TIERS.tough.T3) {
                return BOOSTS.tough.XGHO2.damage;
              }
            }
            return 1;
          }),
        ) ?? Infinity,
    );
  }

  static minimumDamageMultiplierForGroup(creeps: Creep[]): number {
    return min(creeps.map((creep) => this.minimumDamageTakenMultiplier(creep))) ?? Infinity;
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
    const attack = sumBy(creeps, (creep) => this.getAttackPotential(creep));
    const rangedAttack = sumBy(creeps, (creep) => this.getRangedAttackPotential(creep));
    const heal = sumBy(creeps, (creep) => this.getHealPotential(creep));
    const dismantle = sumBy(creeps, (creep) => this.getDismantlePotential(creep));
    return { attack, ranged: rangedAttack, heal, dismantle };
  }

  /**
   * Total attack/rangedAttack/heal potentials for a group of creeps
   */
  static getMyCombatPotentials(zergs: Zerg[], countIntendedBoosts = true): CombatPotentials {
    const attack = sumBy(zergs, (zerg) => this.getAttackPotential(zerg.creep, countIntendedBoosts));
    const rangedAttack = sumBy(zergs, (zerg) =>
      this.getRangedAttackPotential(zerg.creep, countIntendedBoosts),
    );
    const heal = sumBy(zergs, (zerg) => this.getHealPotential(zerg.creep, countIntendedBoosts));
    const dismantle = sumBy(zergs, (zerg) =>
      this.getDismantlePotential(zerg.creep, countIntendedBoosts),
    );
    return { attack, ranged: rangedAttack, heal, dismantle };
  }

  /**
   * Maximum damage that is dealable at a given position by enemy forces
   */
  static maxDamageAtPos(pos: RoomPosition): number {
    const room = getRoomPositionRoom(pos);
    if (!room) {
      return 0;
    }
    const hostilesInMeleeRange = getRoomDangerousHostiles(room).filter(
      (creep) => pos.getRangeTo(creep) <= 1,
    );
    const meleeDamage = sumBy(hostilesInMeleeRange, (hostile) => this.getAttackDamage(hostile));
    const hostilesInRange = getRoomDangerousHostiles(room).filter(
      (creep) => pos.getRangeTo(creep) <= 3,
    );
    const rangedDamage = sumBy(hostilesInRange, (hostile) => this.getRangedAttackDamage(hostile));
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
    return this.cache(creep, "maxHostileHealing", () => {
      const selfHealing = this.getHealAmount(creep);
      const neighbors = getRoomHostiles(creep.room).filter((hostile) =>
        hostile.pos.isNearTo(creep),
      );
      const neighborHealing = sumBy(neighbors, (neighbor) => this.getHealAmount(neighbor));
      const rangedHealers = getRoomHostiles(creep.room).filter(
        (hostile) => hostile.pos.getRangeTo(creep) <= 3 && !neighbors.includes(hostile),
      );
      const rangedHealing = sumBy(rangedHealers, (healer) => this.getRangedHealAmount(healer));
      return selfHealing + neighborHealing + rangedHealing;
    });
  }

  /**
   * Heal potential of self and possible healer neighbors
   */
  static avgHostileHealingTo(creeps: Creep[]): number {
    return (
      (max(creeps.map((creep) => CombatIntel.maxHostileHealingTo(creep))) ?? -Infinity) /
      creeps.length
    );
  }

  /**
   * Heal potential of self and possible healer neighbors
   */
  static maxFriendlyHealingTo(friendly: Creep | Zerg): number {
    const creep = toCreep(friendly);
    return this.cache(creep, "maxFriendlyHealing", () => {
      const selfHealing = this.getHealAmount(creep);
      const neighbors = getRoomCreeps(creep.room).filter((hostile) => hostile.pos.isNearTo(creep));
      const neighborHealing = sumBy(neighbors, (neighbor) => this.getHealAmount(neighbor));
      const rangedHealers = getRoomCreeps(creep.room).filter(
        (hostile) => hostile.pos.getRangeTo(creep) <= 3 && !neighbors.includes(hostile),
      );
      const rangedHealing = sumBy(rangedHealers, (healer) => this.getHealAmount(healer));
      return selfHealing + neighborHealing + rangedHealing;
    });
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
