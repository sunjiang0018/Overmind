import { hasTerminalConnection } from "../game/terminalState";
import { Colony, getAllColonies } from "../Colony";
import { profile } from "../profiler/decorator";
import { mergeSum } from "../utilities/utils";
import {
  _baseResourcesLookup,
  _boostTierLookupAllTypes,
  _boostTypesTierLookup,
  _commoditiesLookup,
  _mineralCompoundsAllLookup,
  BASE_RESOURCES,
  BOOST_PARTS,
  BOOST_TIERS,
  BoostTier,
  DEPOSITS_ALL,
  INTERMEDIATE_REACTANTS,
  REAGENTS,
} from "./map_resources";
import { range } from "es-toolkit/compat";

export const REACTION_PRIORITIES = [
  // T1 Boosts
  BOOST_TIERS.attack.T1,
  BOOST_TIERS.heal.T1,
  BOOST_TIERS.ranged.T1,
  BOOST_TIERS.move.T1,
  BOOST_TIERS.construct.T1,
  BOOST_TIERS.dismantle.T1,
  // BOOST_TIERS.carry.T1,
  // BOOST_TIERS.harvest.T1, // not used yet
  BOOST_TIERS.tough.T1,
  // BOOST_TIERS.upgrade.T1,

  // Reaction intermediates + ghodium
  RESOURCE_GHODIUM,
  RESOURCE_ZYNTHIUM_KEANITE,
  RESOURCE_UTRIUM_LEMERGITE,
  RESOURCE_HYDROXIDE,

  // T2 Boosts
  BOOST_TIERS.attack.T2,
  BOOST_TIERS.heal.T2,
  BOOST_TIERS.ranged.T2,
  BOOST_TIERS.move.T2,
  // BOOST_TIERS.construct.T2,
  BOOST_TIERS.dismantle.T2,
  // BOOST_TIERS.carry.T2,
  // BOOST_TIERS.harvest.T2, // not used yet
  BOOST_TIERS.tough.T2,
  // BOOST_TIERS.upgrade.T2,

  // T3 Boosts
  BOOST_TIERS.attack.T3,
  BOOST_TIERS.heal.T3,
  BOOST_TIERS.ranged.T3,
  BOOST_TIERS.move.T3,
  // BOOST_TIERS.construct.T3,
  BOOST_TIERS.dismantle.T3,
  // BOOST_TIERS.carry.T3,
  // BOOST_TIERS.harvest.T3, // not used yet
  BOOST_TIERS.tough.T3,
  // BOOST_TIERS.upgrade.T3,

  // Other boosts I don't use as much
  BOOST_TIERS.construct.T2,
  BOOST_TIERS.construct.T3,
  BOOST_TIERS.carry.T1,
  BOOST_TIERS.carry.T2,
  BOOST_TIERS.carry.T3,
  BOOST_TIERS.upgrade.T1,
  BOOST_TIERS.upgrade.T2,
  BOOST_TIERS.upgrade.T3,
];

export const priorityStockAmounts: { [key: string]: number } = {
  XGHO2: 1000, // (-70 % dmg taken)
  XLHO2: 1000, // (+300 % heal)
  XZHO2: 1000, // (+300 % fat decr - speed)
  XZH2O: 1000, // (+300 % dismantle)
  XKHO2: 1000, // (+300 % ranged attack)
  XUH2O: 1000, // (+300 % attack)
  GHO2: 8000, // (-50 % dmg taken)
  LHO2: 8000, // (+200 % heal)
  ZHO2: 8000, // (+200 % fat decr - speed)
  ZH2O: 8000, // (+200 % dismantle)
  UH2O: 8000, // (+200 % attack)
  KHO2: 8000, // (+200 % ranged attack)
  GO: 1000, // (-30 % dmg taken)
  LO: 1000, // (+100 % heal)
  ZO: 1000, // (+100 % fat decr - speed)
  ZH: 1000, // (+100 % dismantle)
  UH: 1000, // (+100 % attack)
  KO: 1000, // (+100 % ranged attack)
  G: 2000, // For nukes and common compounds
};

export const wantedStockAmounts: { [key: string]: number } = {
  UH: 3000, // (+100 % attack)
  KO: 3000, // (+100 % ranged attack)
  XGHO2: 10000, // (-70 % dmg taken)
  XLHO2: 20000, // (+300 % heal)
  XZHO2: 6000, // (+300 % fat decr - speed)
  XZH2O: 6000, // (+300 % dismantle)
  XKHO2: 20000, // (+300 % ranged attack)
  XUH2O: 20000, // (+300 % attack)
  G: 5000, // For nukes
  XLH2O: 8000, // (+100 % build and repair)
  LH: 3000, // (+50 % build and repair)
  XUHO2: 3000, // (+600 % harvest)
  XKH2O: 3000, // (+300 % carry)
  ZK: 800, // intermediate
  UL: 800, // intermediate
  GH: 800, // (+50 % upgrade)
  KH: 800, // (+100 % carry)
  OH: 800, // intermediate
  GH2O: 800, // (+80 % upgrade)
  LH2O: 800, // (+80 % build and repair)
  KH2O: 800, // (+200 % carry)
  XGH2O: 12000, // (+100 % upgrade)
};

export const baseStockAmounts: { [key: string]: number } = {
  [RESOURCE_CATALYST]: 5000,
  [RESOURCE_ZYNTHIUM]: 5000,
  [RESOURCE_LEMERGIUM]: 5000,
  [RESOURCE_KEANIUM]: 5000,
  [RESOURCE_UTRIUM]: 5000,
  [RESOURCE_OXYGEN]: 5000,
  [RESOURCE_HYDROGEN]: 5000,
};

export interface Reaction {
  mineralType: ResourceConstant;
  amount: number;
}

/**
 * Abathur is responsible for the evolution of the swarm and directs global production of minerals. Abathur likes
 * efficiency, XGHO2, and high lab uptime, and dislikes pronouns.
 */
@profile
export class Abathur {
  static settings = {
    batchSize: 1600,
  };

  // Helper methods for identifying different types of resources

  static isMineralOrCompound(resource: ResourceConstant): boolean {
    return !!_mineralCompoundsAllLookup[resource];
  }

  static isBaseMineral(resource: ResourceConstant): boolean {
    return !!_baseResourcesLookup[resource];
  }

  static isIntermediateReactant(resource: ResourceConstant): boolean {
    return INTERMEDIATE_REACTANTS.includes(resource);
  }

  static isBoost(resource: ResourceConstant): boolean {
    return !!BOOST_PARTS[resource];
  }

  static isAttackBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.attack[resource];
  }

  static isRangedBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.ranged[resource];
  }

  static isHealBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.heal[resource];
  }

  static isToughBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.tough[resource];
  }

  static isMoveBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.move[resource];
  }

  static isDismantleBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.dismantle[resource];
  }

  static isConstructBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.construct[resource];
  }

  static isUpgradeBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.upgrade[resource];
  }

  static isHarvestBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.harvest[resource];
  }

  static isCarryBoost(resource: ResourceConstant): boolean {
    return !!_boostTypesTierLookup.carry[resource];
  }

  static isDepositResource(resource: ResourceConstant): boolean {
    return DEPOSITS_ALL.includes(resource);
  }

  static isCommodity(resource: ResourceConstant): boolean {
    return !!_commoditiesLookup[resource];
  }

  static getBoostTier(boost: ResourceConstant): BoostTier | "notaboost" {
    return _boostTierLookupAllTypes[boost] || "notaboost";
  }

  /**
   * Recursively enumerate the base ingredients required to synthesize a unit of the specified compound,
   * e.g. Abathur.enumerateReactionBaseIngredients("XGH2O") = Z,K,U,L,H,O,H,X
   */
  static enumerateReactionBaseIngredients(mineral: ResourceConstant): ResourceConstant[] {
    if ((<ResourceConstant[]>BASE_RESOURCES).includes(mineral)) {
      return [mineral];
    } else if (REAGENTS[mineral]) {
      return Abathur.enumerateReactionBaseIngredients(REAGENTS[mineral][0]).concat(
        Abathur.enumerateReactionBaseIngredients(REAGENTS[mineral][1]),
      );
    } else {
      return [];
    }
  }

  // Reaction scheduling =============================================================================================

  /**
   * Compute the next reaction that a colony should undertake based on local and reachable stockpiles of all target
   * compounds.
   */
  static getNextReaction(colony: Colony): Reaction | undefined {
    const BATCH_SIZE = Abathur.settings.batchSize;
    const terminals = getAllColonies().filter((peer) => !!peer.terminal);
    const reachable = terminals.filter((peer) => hasTerminalConnection(colony.name, peer.name));
    const networkAssets =
      reachable.length === terminals.length
        ? Overmind.terminalNetwork.getAssets()
        : mergeSum(reachable.map((peer) => peer.assets));

    let possibleReactions = REACTION_PRIORITIES;
    if (colony.labs.length < 10) {
      // don't make the really long cooldown stuff if you don't have all labs
      possibleReactions = possibleReactions.filter(
        (resource) => ((<any>REACTION_TIME)[resource] || Infinity) <= 30,
      );
    }

    // Want to build up a stockpile of high tier boosts, but also to maintain and utilize a stockpile of the
    // cheaper stuff before we start building up higher tier boosts, which have declining returns
    let nextTargetResource: ResourceConstant | undefined;
    const ingredientsUnavailable: { [resource: string]: boolean } = {}; // track what we can't make to save CPU
    const maxAmountOfEachBoostPerColony = 50000;
    const maxBatches = Math.ceil(maxAmountOfEachBoostPerColony / BATCH_SIZE);
    for (const batchNum of range(1, maxBatches)) {
      nextTargetResource = possibleReactions.find((resource) => {
        // If we've already figured out we can't make this in a previous pass then skip it
        if (ingredientsUnavailable[resource]) return false;

        const tier = Abathur.getBoostTier(resource);
        // Get 2 labs' worth of a stockpile before you start making T2 boosts
        if (tier == "T2" && batchNum * BATCH_SIZE < 2 * LAB_MINERAL_CAPACITY) return false;
        // Get 3 labs' worth of a stockpile before you start making T3 boosts
        if (tier == "T3" && batchNum * BATCH_SIZE < 3 * LAB_MINERAL_CAPACITY) return false;

        // Don't need to stockpile a ton of reaction intermediates or ghodium
        if (resource == RESOURCE_GHODIUM || Abathur.isIntermediateReactant(resource)) {
          // If the colony already has more of this this intermediate than it wants, skip it
          if (
            colony.assets[resource] > Overmind.terminalNetwork.thresholds(colony, resource).target
          ) {
            return false;
          }
        }

        // Otherwise, we're allowed to make more of this, so figure out what we should and can make
        const networkShortage =
          networkAssets[resource] < (batchNum - 3) * BATCH_SIZE * reachable.length;
        const localShortage = colony.assets[resource] < batchNum * BATCH_SIZE;
        if (networkShortage || localShortage) {
          // Do we have enough ingredients (or can we obtain enough) to make this step of the reaction?
          const [reagent1, reagent2] = REAGENTS[resource];
          const reagent1Available =
            colony.assets[reagent1] >= BATCH_SIZE ||
            Overmind.terminalNetwork.canObtainResource(colony, reagent1, BATCH_SIZE);
          const reagent2Available =
            colony.assets[reagent2] >= BATCH_SIZE ||
            Overmind.terminalNetwork.canObtainResource(colony, reagent2, BATCH_SIZE);
          if (reagent1Available && reagent2Available) {
            return true;
          } else {
            ingredientsUnavailable[resource] = true; // canObtainResource() is expensive; cache it
          }
        }

        // We can't make this thing :(
        return false;
      });

      if (nextTargetResource) break;
    }

    if (nextTargetResource) {
      return { mineralType: nextTargetResource, amount: BATCH_SIZE };
    }
  }
}

global.Abathur = Abathur;
