type StoreTarget =
  | StructureStorage
  | StructureTerminal
  | StructureContainer
  | StructureExtension
  | StructureLink
  | StructureLab
  | StructureFactory
  | StructurePowerSpawn;
export type Loot = Resource | Tombstone | Ruin | StoreTarget;

export function energyAt(item: Loot) {
  return "amount" in item ? item.amount : item.store.energy;
}

function priority(item: Loot) {
  if ("ticksToDecay" in item) return item.ticksToDecay;
  if ("amount" in item) return 500;
  return item.structureType === STRUCTURE_STORAGE ? Infinity : 10000;
}

export function closestPickup(pos: RoomPosition, items: Loot[]): number {
  let closest = 0;
  const first = priority(items[0]);
  for (let i = 1; i < items.length && priority(items[i]) === first; i++) {
    if (pos.getRangeTo(items[i]) < pos.getRangeTo(items[closest])) closest = i;
  }
  return closest;
}

/** Preserve the warehouse. Drain the small stores first so the last trip can top up there. */
export function energySources(room: Room, owner: string): Loot[] {
  const stores = room.find(FIND_STRUCTURES).filter((s): s is StoreTarget => {
    switch (s.structureType) {
      case STRUCTURE_CONTAINER:
        return true;
      case STRUCTURE_STORAGE:
      case STRUCTURE_EXTENSION:
      case STRUCTURE_LAB:
      case STRUCTURE_LINK:
      case STRUCTURE_TERMINAL:
      case STRUCTURE_FACTORY:
      case STRUCTURE_POWER_SPAWN:
        return s.owner?.username === owner;
      default:
        return false;
    }
  });
  return [
    ...room.find(FIND_DROPPED_RESOURCES).filter((d) => d.resourceType === RESOURCE_ENERGY),
    ...room.find(FIND_TOMBSTONES),
    ...room.find(FIND_RUINS),
    ...stores,
  ]
    .filter((item) => energyAt(item) > 0)
    .sort((a, b) => priority(a) - priority(b));
}
