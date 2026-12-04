import { sortBy } from "es-toolkit/compat";

export const developmentPositionKey = (p: ProtoPos): string => `${p.roomName}:${p.x}:${p.y}`;

export function orderOutposts(rooms: string[], order?: string[]): string[] {
  if (!order?.length) return rooms;
  return sortBy(rooms, (room) => {
    const rank = order.indexOf(room);
    return rank >= 0 ? rank : order.length;
  });
}

export function orderDevelopmentRoads<T extends ProtoPos>(
  positions: T[],
  priorities?: ProtoPos[],
): T[] {
  if (!priorities?.length) return positions;
  const ranks = new Map(priorities.map((p, i) => [developmentPositionKey(p), i]));
  return sortBy(
    positions,
    (position) => ranks.get(developmentPositionKey(position)) ?? priorities.length,
  );
}
