import { createTickCache } from "./cache";
import { isPositionVisible } from "./RoomPosition";

export function groupDrops(drops: Resource[]): Record<string, Resource[]> {
  const groups: Record<string, Resource[]> = Object.create(null);
  for (const drop of drops) (groups[drop.resourceType] ??= []).push(drop);
  return groups;
}

// A directive can keep its position across ticks, even when a drop disappears.
export const getPositionDrops = createTickCache((pos: RoomPosition) =>
  isPositionVisible(pos) ? groupDrops(pos.lookFor(LOOK_RESOURCES) ?? []) : {},
);

export function storeWithDrops(
  drops: Record<string, Resource[]>,
  stored?: ResourceAmounts,
): ResourceAmounts {
  const amounts: ResourceAmounts = stored ? { ...stored } : { energy: 0 };
  for (const type in drops) {
    for (const drop of drops[type]) {
      amounts[drop.resourceType] = (amounts[drop.resourceType] ?? 0) + drop.amount;
    }
  }
  return amounts;
}
