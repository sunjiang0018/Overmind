export const developmentPositionKey = (p: ProtoPos): string => `${p.roomName}:${p.x}:${p.y}`;

export function orderOutposts(rooms: string[], order?: string[]): string[] {
  if (!order?.length) return rooms;
  const ranks = new Map<string, number>();
  for (let i = 0; i < order.length; i++) ranks.getOrInsert(order[i], i);
  return rooms.toSorted((a, b) => (ranks.get(a) ?? order.length) - (ranks.get(b) ?? order.length));
}

export function orderDevelopmentRoads<T extends ProtoPos>(
  positions: T[],
  priorities?: ProtoPos[],
): T[] {
  if (!priorities?.length) return positions;
  const ranks = new Map<string, number>();
  for (let i = 0; i < priorities.length; i++) ranks.set(developmentPositionKey(priorities[i]), i);
  // Keep equal ranks in input order, with ordinary roads following all priority groups.
  const groups: T[][] = [];
  for (const position of positions) {
    const rank = ranks.get(developmentPositionKey(position)) ?? priorities.length;
    (groups[rank] ??= []).push(position);
  }
  return groups.flat();
}
