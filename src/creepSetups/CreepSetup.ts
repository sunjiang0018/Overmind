import { Colony } from "../Colony";
import { profile } from "../profiler/decorator";
import { BoostType, BoostTypeBodyparts } from "../resources/map_resources";
import { BodyGeneratorReturn } from "./CombatCreepSetup";
import { defaults } from "es-toolkit/compat";
import { countBy, identity } from "es-toolkit";

export interface BodySetup {
  pattern: BodyPartConstant[]; // body pattern to be repeated
  sizeLimit: number; // maximum number of unit repetitions to make body
  prefix: BodyPartConstant[]; // stuff at beginning of body
  suffix: BodyPartConstant[]; // stuff at end of body
  proportionalPrefixSuffix: boolean; // (?) prefix/suffix scale with body size
  ordered: boolean; // (?) assemble as WORK WORK MOVE MOVE instead of WORK MOVE WORK MOVE
}

/* Return the cost of an entire array of body parts */
export function bodyCost(bodyparts: BodyPartConstant[]): number {
  let cost = 0;
  // Lodash 3 sums a single-argument iteratee from the end of the array.
  for (let i = (bodyparts || []).length - 1; i >= 0; i--) {
    cost += +BODYPART_COST[bodyparts[i]] || 0;
  }
  return cost;
}

export function patternCost(setup: CreepSetup): number {
  return bodyCost(setup.bodySetup.pattern);
}

/**
 * The CreepSetup class contains methods for flexibly generating creep body arrays when needed for spawning
 */
@profile
export class CreepSetup {
  role: string;
  bodySetup: BodySetup;
  private boosts: BoostType[];
  private cache: { [colonyName: string]: { result: BodyGeneratorReturn; expiration: number } };

  constructor(roleName: string, bodySetup = {}, boosts?: BoostType[]) {
    this.role = roleName;
    // Defaults for a creep setup
    defaults(bodySetup, {
      pattern: [],
      sizeLimit: Infinity,
      prefix: [],
      suffix: [],
      proportionalPrefixSuffix: false,
      ordered: true,
    });
    this.bodySetup = bodySetup as BodySetup;
    this.boosts = boosts || [];
    this.cache = {};
  }

  /**
   * Returns a new CreepSetup instance which is a copy of the existing setup but with boosts applied. This allows
   * you to easily make boosted versions of the default setups in setups.ts without modifying the original objects.
   */
  static boosted(setup: CreepSetup, boosts: BoostType[]) {
    return new CreepSetup(setup.role, setup.bodySetup, boosts);
  }

  /**
   * Generate the body and best boosts for a requested creep
   */
  create(colony: Colony, useCache = false): BodyGeneratorReturn {
    // If you're allowed to use a cached result (e.g. for estimating wait times), return that
    if (useCache && this.cache[colony.name] && Game.time < this.cache[colony.name].expiration) {
      return this.cache[colony.name].result;
    }

    // Otherwise recompute
    const body = this.generateBody(colony.room.energyCapacityAvailable);

    const boosts: ResourceConstant[] = [];

    if (this.boosts.length > 0 && colony.evolutionChamber) {
      const bodyCounts = countBy(body, identity);
      for (const boostType of this.boosts) {
        const numParts = bodyCounts[BoostTypeBodyparts[boostType]];
        const bestBoost = colony.evolutionChamber.bestBoostAvailable(
          boostType,
          numParts * LAB_BOOST_MINERAL,
        );
        if (bestBoost) {
          boosts.push(bestBoost);
        }
      }
    }

    const result = {
      body: body,
      boosts: boosts,
    };
    this.cache[colony.name] = {
      result: result,
      expiration: Game.time + 20,
    };

    return result;
  }

  private repetitions(availableEnergy: number): number {
    const { pattern, prefix, suffix, proportionalPrefixSuffix, sizeLimit } = this.bodySetup;
    const extraCost = bodyCost(prefix) + bodyCost(suffix);
    const extraLength = prefix.length + suffix.length;
    let cost = bodyCost(pattern);
    let length = pattern.length;
    let slots = MAX_CREEP_SIZE;
    if (proportionalPrefixSuffix) {
      cost += extraCost;
      length += extraLength;
    } else {
      availableEnergy -= extraCost;
      slots -= extraLength;
    }
    if (!length || availableEnergy < cost) return 0;
    const limit = Math.min(
      Math.floor(availableEnergy / cost),
      Math.floor(slots / length),
      sizeLimit,
    );
    return Math.max(0, Math.ceil(limit));
  }

  generateBody(availableEnergy: number): BodyPartConstant[] {
    const { pattern, prefix, suffix, proportionalPrefixSuffix, ordered } = this.bodySetup;
    const repeats = this.repetitions(availableEnergy);
    const extras = proportionalPrefixSuffix ? repeats : 1;
    const body: BodyPartConstant[] = [];
    for (let i = 0; i < extras; i++) body.push(...prefix);
    if (ordered) {
      for (const part of pattern) {
        for (let i = 0; i < repeats; i++) body.push(part);
      }
    } else {
      for (let i = 0; i < repeats; i++) body.push(...pattern);
    }
    for (let i = 0; i < extras; i++) body.push(...suffix);
    return body;
  }

  generateMaxedBody() {
    // TODO hardcoded for our current cap with extensions missing
    return this.generateBody(11100);
  }

  /**
   * Returns the number of parts that a body will have if made from a given colony
   */
  getBodyPotential(partType: BodyPartConstant, colony: Colony): number {
    let energy = colony.room.energyCapacityAvailable;
    if (colony.spawnGroup) {
      energy = -Infinity;
      for (const name of colony.spawnGroup.memory.colonies ?? []) {
        const peer = Overmind.colonies[name];
        if (peer && peer.room.energyCapacityAvailable > energy)
          energy = peer.room.energyCapacityAvailable;
      }
    }
    // Spawn planning only needs a count. Do not materialize the full body for every mining site.
    const { pattern, prefix, suffix, proportionalPrefixSuffix } = this.bodySetup;
    const repeats = this.repetitions(energy);
    const extras = proportionalPrefixSuffix ? repeats : 1;
    let count = 0;
    for (const part of pattern) if (part === partType) count += repeats;
    for (const part of prefix) if (part === partType) count += extras;
    for (const part of suffix) if (part === partType) count += extras;
    return count;
  }
}
