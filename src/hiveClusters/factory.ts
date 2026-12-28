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

const depositProducts = [
  [RESOURCE_SILICON, RESOURCE_WIRE],
  [RESOURCE_BIOMASS, RESOURCE_CELL],
  [RESOURCE_METAL, RESOURCE_ALLOY],
  [RESOURCE_MIST, RESOURCE_CONDENSATE],
] as const;

const managedResources = new Set<ResourceConstant>([
  RESOURCE_ENERGY,
  RESOURCE_BATTERY,
  ...mineralPairs.flat(),
]);

interface FactoryPlan {
  product: CommoditiesTypes;
  cycles: number;
}

// Stop at raw resources. Following their unpacking recipes would create cycles.
const rawMaterials = new Set<string>([
  RESOURCE_ENERGY,
  RESOURCE_GHODIUM,
  ...mineralPairs.map(([raw]) => raw),
]);

function isCommodity(resource: string): resource is CommodityConstant {
  return Object.hasOwn(COMMODITIES, resource) && !rawMaterials.has(resource);
}

function isOperated(factory: StructureFactory, level: number): boolean {
  return (
    factory.level === level &&
    !!factory.effects?.some(
      (effect) =>
        effect.effect === PWR_OPERATE_FACTORY &&
        effect.level === level &&
        effect.ticksRemaining > 0,
    )
  );
}

/** Only count material that local transporters can actually reach. */
@profile
export class FactoryProduction extends HiveCluster {
  static settings = {
    energy: { compressAbove: 500000, unpackBelow: 100000 },
    mineral: { compressAbove: 20000, unpackBelow: 7000 },
    bufferCycles: 4,
  };

  private product?: CommoditiesTypes;
  private operator?: string;

  constructor(colony: Colony, factory: StructureFactory) {
    super(colony, factory, "factoryProduction");
  }

  refresh() {
    this.room = this.colony.room;
    this.product = undefined;
    this.operator = undefined;
  }

  spawnMoarOverlords() {} // Serviced by the colony's mobile transporters.

  /** Directives offer eligible operators before the colony plans this tick's production. */
  offerOperator(name: string, level: number) {
    const { factory, memory } = this.colony;
    if (factory && level === (factory.level || memory.factory?.assignLevel)) {
      this.operator ??= name;
    }
  }

  operationTarget(name: string): StructureFactory | undefined {
    const { factory } = this.colony;
    if (this.operator !== name || !factory || !this.product || factory.cooldown) return;
    const recipe = COMMODITIES[this.product];
    if (recipe.level && !isOperated(factory, recipe.level) && this.ready(factory, recipe)) {
      return factory;
    }
  }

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

  /** Work backwards one batch at a time. Other factory levels must supply their own products. */
  private commodityPlan(
    factory: StructureFactory,
    stock: (resource: ResourceConstant) => number,
    product: CommodityConstant,
    target: number,
  ): FactoryPlan | undefined {
    const recipe = COMMODITIES[product];
    const missing = target - stock(product) - this.inbound(product);
    if (missing <= 0) return;
    if (recipe.level && !isOperated(factory, recipe.level)) {
      const level = factory.level || this.colony.memory.factory?.assignLevel;
      if (recipe.level !== level || !this.operator) return;
    }

    const { bufferCycles, energy, mineral } = FactoryProduction.settings;
    let cycles = Math.min(bufferCycles, Math.ceil(missing / recipe.amount));
    let prerequisite: FactoryPlan | undefined;
    for (const [resource, amount] of getStoreContents(recipe.components)) {
      const reserve =
        resource === RESOURCE_ENERGY
          ? energy.unpackBelow
          : rawMaterials.has(resource)
            ? mineral.unpackBelow
            : 0;
      const available = stock(resource) - reserve;
      if (available < amount) {
        if (!isCommodity(resource)) return;
        const next = this.commodityPlan(factory, stock, resource, amount);
        if (!next) return;
        prerequisite ??= next;
      }
      cycles = Math.min(cycles, Math.floor(available / amount));
    }
    return prerequisite ?? { product, cycles };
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
    const targets = this.colony.memory.factory?.targets;
    if (targets) {
      for (const [product, target] of Object.entries(targets)) {
        if (!isCommodity(product) || !Number.isSafeInteger(target) || target <= 0) continue;
        const order = this.commodityPlan(factory, stock, product, target);
        if (order) return order;
      }
    }
    // Process delivered loads in whole batches. Explicit targets also cap automatic production.
    const deposits = this.colony.memory.factoryDeposits;
    if (deposits) {
      for (const [raw, product] of depositProducts) {
        if (!deposits[raw] || targets?.[product] !== undefined) continue;
        const recipe = COMMODITIES[product];
        const batches = Math.floor(deposits[raw] / recipe.components[raw]);
        if (!batches) continue;
        const order = this.commodityPlan(
          factory,
          stock,
          product,
          stock(product) + batches * recipe.amount,
        );
        if (order) return order;
      }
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

  /** Track additional cargo until it leaves, including after a reset or a cancelled order. */
  private rememberCargo(resource: ResourceConstant) {
    if (managedResources.has(resource)) return;
    const cargo = (this.colony.memory.factoryCargo ??= []);
    if (!cargo.includes(resource)) cargo.push(resource);
  }

  private registerRequests(factory: StructureFactory, plan?: FactoryPlan) {
    // The target cache includes the second leg of a withdraw/transfer chain. Re-plan after it lands.
    if (getTargetedBy(factory).length) return;
    const { storage, terminal, logisticsNetwork, memory } = this.colony;
    if (memory.factoryCargo) {
      memory.factoryCargo = memory.factoryCargo.filter((resource) => factory.store[resource]);
      if (!memory.factoryCargo.length) delete memory.factoryCargo;
    }
    const recipe = plan && COMMODITIES[plan.product];
    const components: ResourceAmounts = recipe?.components ?? {};
    const inputs = getStoreContents(components);
    const free = factory.store.getFreeCapacity();
    let missing = 0;
    let consumed = 0;
    for (const [resource, amount] of inputs) {
      const stored = factory.store[resource] || 0;
      if (stored) this.rememberCargo(resource);
      missing += Math.max(0, amount - stored);
      consumed += amount;
    }
    const blocked = !!recipe && (free < missing || free - missing + consumed < recipe.amount);
    const space = Math.max(
      storage?.store.getFreeCapacity() ?? 0,
      terminal?.store.getFreeCapacity() ?? 0,
    );
    const multiplier = plan?.product === RESOURCE_ENERGY ? 1 : 0.5;
    for (const [resourceType, stored] of getStoreContents(factory.store)) {
      if (!stored || !space) continue;
      // Leave unrelated cargo alone unless it blocks this recipe.
      if (
        !managedResources.has(resourceType) &&
        !memory.factoryCargo?.includes(resourceType) &&
        !blocked
      )
        continue;
      // Keep staged ingredients and consolidate small outputs until the batch ends or space runs low.
      const keep = (components[resourceType] ?? 0) * (blocked ? 1 : (plan?.cycles ?? 0));
      if (stored <= keep) continue;
      if (
        resourceType === plan?.product &&
        recipe &&
        stored < recipe.amount * FactoryProduction.settings.bufferCycles &&
        !blocked
      )
        continue;
      const amount = Math.min(stored - keep, space);
      logisticsNetwork.requestOutput(factory, { resourceType, amount, multiplier });
      return;
    }
    if (!plan || !free) return;
    for (const [resourceType, perCycle] of inputs) {
      const stored = factory.store[resourceType] || 0;
      if (stored >= perCycle) continue;
      // Reserve space for the rest of the first recipe before staging extra cycles.
      const amount = Math.min(perCycle * plan.cycles - stored, free - missing + perCycle - stored);
      if (amount <= 0) return;
      this.rememberCargo(resourceType);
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

  private ready(factory: StructureFactory, recipe: CommodityEntry): boolean {
    let space = factory.store.getFreeCapacity();
    for (const [resource, amount] of getStoreContents(recipe.components)) {
      if ((factory.store[resource] || 0) < amount) return false;
      space += amount;
    }
    return space >= recipe.amount;
  }

  run() {
    const factory = this.colony.factory;
    if (!factory || !this.product || factory.cooldown) return;
    const recipe = COMMODITIES[this.product];
    // A successful usePower intent only becomes visible on the following tick.
    if (recipe.level && !isOperated(factory, recipe.level)) return;
    if (!this.ready(factory, recipe)) return;
    const result = factory.produce(this.product);
    if (result === OK) {
      this.rememberCargo(this.product);
      // An explicit order can use a delivered load too. Do not schedule those inputs twice.
      const pending = this.colony.memory.factoryDeposits;
      if (pending) {
        for (const [raw, product] of depositProducts) {
          if (this.product !== product || !pending[raw]) continue;
          const remaining = pending[raw] - recipe.components[raw];
          if (remaining > 0) pending[raw] = remaining;
          else delete pending[raw];
          if (!Object.keys(pending).length) delete this.colony.memory.factoryDeposits;
          break;
        }
      }
    } else if (Game.time % 20 === 0) {
      log.warning(`${this.print} could not produce ${this.product} (${result})`);
    }
  }
}
