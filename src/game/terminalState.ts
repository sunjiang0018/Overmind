import { createTickCache } from "./cache";

export const getTerminalState = createTickCache((_terminal: StructureTerminal) => ({
  notReady: false,
  hasReceived: undefined as boolean | undefined,
}));

const connections = createTickCache((_map: GameMap) => new Map<string, boolean>());

/** Connectivity is symmetric and fixed for a tick. A terminal cannot bridge two node chains. */
export function hasTerminalConnection(from: string, to: string): boolean {
  const map = Game.map;
  if (!map?.hasTerminalConnection) return true; // Older private servers allow all routes.
  const cache = connections(map);
  const key = from < to ? from + ":" + to : to + ":" + from;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const connected = map.hasTerminalConnection(from, to);
  cache.set(key, connected);
  return connected;
}
