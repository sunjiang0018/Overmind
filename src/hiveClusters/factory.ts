import type { Colony } from "../Colony";
import { log } from "../console/log";
import { getTargetedBy } from "../game/RoomObject";
import { getStoreContents } from "../game/Structures";
import { profile } from "../profiler/decorator";
import { transferTaskName } from "../tasks/instances/transfer";
import { HiveCluster } from "./_HiveCluster";

const mineralPairs: [MineralConstant, CommodityConstant][] = [
  [RESOURCE_HYDROGEN, RESOURCE_REDUCTANT],
  [RESOURCE_OXYGEN, RESOURCE_OXIDANT],
  [RESOURCE_UTRIUM, RESOURCE_UTRIUM_BAR],
  [RESOURCE_LEMERGIUM, RESOURCE_LEMERGIUM_BAR],
  [RESOURCE_KEANIUM, RESOURCE_KEANIUM_BAR],
  [RESOURCE_ZYNTHIUM, RESOURCE_ZYNTHIUM_BAR],
  [RESOURCE_CATALYST, RESOURCE_PURIFIER],
];

const managedResources = new Set<ResourceConstant>([
  RESOURCE_ENERGY,
  RESOURCE_BATTERY,
  ...mineralPairs.flat(),
]);

interface FactoryPlan {
  product: CommoditiesTypes;
  cycles: number;
}

/** Basic recipes use no operator. Only count material that local transporters can actually reach. */
@profile
export class FactoryProduction extends HiveCluster {
  static settings = {
    energy: { compressAbove: 500000, unpackBelow: 100000 },
    mineral: { compressAbove: 20000, unpackBelow: 7000 },
    bufferCycles: 4,
  };

  private product?: CommoditiesTypes;

  constructor(colony: Colony, factory: StructureFactory) {
    super(colony, factory, "factoryProduction");
  }

  refresh() {
    this.room = this.colony.room;
    this.product = undefined;
  }

  spawnMoarOverlords() {} // Serviced by the colony's mobile transporters.

  /** Count cargo already bound for a buffer against deficits, never as available ingredients. */
  private inbound(resource: ResourceConstant): number {
    let amount = 0;
    for (const buffer of this.colony.logisticsNetwork.buffers) {
      for (const name of getTargetedBy(buffer)) {
        const creep = Game.creeps[name];
        const task = creep?.memory.task;
        if (
          task?.name === transferTaskName &&
          task._target.ref === buffer.id &&
          task.data.resourceType === resource
        ) {
          amount += Math.min(creep.store[resource] || 0, task.data.amount ?? Infinity);
        }
      }
    }
    return amount;
  }

  private plan(factory: StructureFactory): FactoryPlan | undefined {
    const { storage, terminal } = this.colony;
    const stock = (resource: ResourceConstant) =>
      (storage?.store[resource] || 0) +
      (terminal?.store[resource] || 0) +
      (factory.store[resource] || 0);
    // Expanding a load needs a destination even if the factory itself still has room.
    const space =
      (storage?.store.getFreeCapacity() ?? 0) + (terminal?.store.getFreeCapacity() ?? 0);
    const unpackLimit = (resource: MineralConstant | RESOURCE_ENERGY, deficit: number) => {
      const needed = deficit - this.inbound(resource);
      const capacity = space - (factory.store[resource] || 0);
      const output = COMMODITIES[resource].amount;
      return Math.min(Math.ceil(needed / output), Math.floor(capacity / output));
    };
    const { energy, mineral, bufferCycles } = FactoryProduction.settings;
    const available = stock(RESOURCE_ENERGY);
    if (available < energy.unpackBelow) {
      const recipe = COMMODITIES[RESOURCE_ENERGY];
      const batteries = stock(RESOURCE_BATTERY);
      if (batteries < recipe.components.battery) return;
      const cycles = Math.min(
        bufferCycles,
        Math.floor(batteries / recipe.components.battery),
        unpackLimit(RESOURCE_ENERGY, energy.unpackBelow - available),
      );
      if (cycles > 0) return { product: RESOURCE_ENERGY, cycles };
      return;
    }

    // Both directions of a mineral recipe cost energy. Restore lab stock before compressing surplus.
    const spareEnergy = available - energy.unpackBelow;
    for (const [raw, packed] of mineralPairs) {
      const deficit = mineral.unpackBelow - stock(raw);
      if (deficit <= 0 || !stock(packed)) continue;
      const recipe = COMMODITIES[raw];
      const cycles = Math.min(
        bufferCycles,
        unpackLimit(raw, deficit),
        Math.floor(stock(packed) / recipe.components[packed]),
        Math.floor(spareEnergy / recipe.components.energy),
      );
      if (cycles > 0) return { product: raw, cycles };
    }
    for (const [raw, packed] of mineralPairs) {
      const surplus = stock(raw) - mineral.compressAbove;
      if (surplus <= 0) continue;
      const recipe = COMMODITIES[packed];
      const cycles = Math.min(
        bufferCycles,
        Math.floor(surplus / recipe.components[raw]),
        Math.floor(spareEnergy / recipe.components.energy),
      );
      if (cycles > 0) return { product: packed, cycles };
    }
    const cycles = Math.min(
      bufferCycles,
      Math.floor(
        (available - energy.compressAbove) / COMMODITIES[RESOURCE_BATTERY].components.energy,
      ),
    );
    if (cycles > 0) return { product: RESOURCE_BATTERY, cycles };
  }

  private registerRequests(factory: StructureFactory, plan?: FactoryPlan) {
    // The target cache includes the second leg of a withdraw/transfer chain. Re-plan after it lands.
    if (getTargetedBy(factory).length) return;
    const { storage, terminal, logisticsNetwork } = this.colony;
    const recipe = plan && COMMODITIES[plan.product];
    const components: ResourceAmounts = recipe?.components ?? {};
    const free = factory.store.getFreeCapacity();
    const space = Math.max(
      storage?.store.getFreeCapacity() ?? 0,
      terminal?.store.getFreeCapacity() ?? 0,
    );
    const multiplier = plan?.product === RESOURCE_ENERGY ? 1 : 0.5;
    for (const [resourceType, stored] of getStoreContents(factory.store)) {
      if (!stored || !space) continue;
      // Leave unrelated cargo alone unless it blocks this recipe.
      if (!managedResources.has(resourceType) && (!recipe || free >= recipe.amount)) continue;
      // Keep staged ingredients and consolidate small outputs until the batch ends or space runs low.
      const keep = (components[resourceType] ?? 0) * (plan?.cycles ?? 0);
      if (stored <= keep) continue;
      if (
        resourceType === plan?.product &&
        recipe &&
        stored < recipe.amount * FactoryProduction.settings.bufferCycles &&
        free >= recipe.amount
      )
        continue;
      const amount = Math.min(stored - keep, space);
      logisticsNetwork.requestOutput(factory, { resourceType, amount, multiplier });
      return;
    }
    if (!plan || !free) return;
    for (const [resourceType, perCycle] of getStoreContents(components)) {
      const stored = factory.store[resourceType] || 0;
      if (stored >= perCycle) continue;
      const amount = Math.min(perCycle * plan.cycles - stored, free);
      logisticsNetwork.requestInput(factory, { resourceType, amount, multiplier });
      return;
    }
  }

  init() {
    this.product = undefined;
    const { factory, storage, terminal, level, state } = this.colony;
    if (
      level < 7 ||
      !factory?.my ||
      !factory.isActive() ||
      (!storage && !terminal) ||
      state.bootstrapping ||
      state.isEvacuating ||
      state.isRebuilding
    )
      return;

    const plan = this.plan(factory);
    this.registerRequests(factory, plan);
    this.product = plan?.product;
  }

  run() {
    const factory = this.colony.factory;
    if (!factory || !this.product || factory.cooldown) return;
    const recipe = COMMODITIES[this.product];
    let space = factory.store.getFreeCapacity();
    for (const [resource, amount] of getStoreContents(recipe.components)) {
      if ((factory.store[resource] || 0) < amount) return;
      space += amount;
    }
    if (space < recipe.amount) return;
    const result = factory.produce(this.product);
    if (result !== OK && Game.time % 20 === 0) {
      log.warning(`${this.print} could not produce ${this.product} (${result})`);
    }
  }
}
