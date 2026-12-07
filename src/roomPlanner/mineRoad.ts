import { isConstructionSiteWalkable } from "../game/Miscellaneous";
import { isStructureWalkable } from "../game/Structures";
import { unpackCoord } from "../utilities/packrat";

const WIDTH = 50;
const AREA = WIDTH * WIDTH;
const index = (p: Coord) => p.y * WIDTH + p.x;
const adjacent = [-WIDTH - 1, -WIDTH, -WIDTH + 1, -1, 1, WIDTH - 1, WIDTH, WIDTH + 1];

/** Search each eight-direction movement distance in order. Among equal-length paths prefer
 * finished roads, then road sites, then the previously planned route. */
export function shortestMineRoad(
  room: Room,
  origin: RoomPosition,
  pickup: RoomPosition,
  obstacles: RoomPosition[],
  previousRoads: string,
): RoomPosition[] | undefined {
  const blocked = new Uint8Array(AREA);
  const paved = new Uint8Array(AREA);
  const reuse = new Float64Array(AREA);
  const terrain = room.getTerrain();
  for (let i = 0; i < AREA; i++) {
    blocked[i] = terrain.get(i % WIDTH, Math.floor(i / WIDTH)) & TERRAIN_MASK_WALL;
  }
  // One finished road outweighs all site and previous-route ties in a simple room path.
  const unit = AREA + 1;
  for (const coord of new Set(previousRoads)) reuse[index(unpackCoord(coord))] = 1;
  const structures = room.find(FIND_STRUCTURES);
  for (const structure of structures) {
    if (structure.structureType === STRUCTURE_ROAD) {
      const i = index(structure.pos);
      blocked[i] = 0; // A completed tunnel is walkable.
      paved[i] = 1;
      reuse[i] += unit * unit;
    }
  }
  for (const structure of structures) {
    if (!isStructureWalkable(structure) || structure.structureType === STRUCTURE_PORTAL) {
      blocked[index(structure.pos)] = 1;
    }
  }
  for (const site of room.find(FIND_MY_CONSTRUCTION_SITES)) {
    if (site.structureType === STRUCTURE_ROAD) reuse[index(site.pos)] += unit;
    if (!isConstructionSiteWalkable(site)) blocked[index(site.pos)] = 1;
  }
  for (const mineral of room.find(FIND_MINERALS)) blocked[index(mineral.pos)] = 1;
  for (const pos of obstacles) {
    if (pos.roomName === room.name) blocked[index(pos)] = 1;
  }
  for (let i = 0; i < AREA; i++) {
    if (blocked[i]) paved[i] = 0;
  }

  const start = index(origin);
  const distance = new Int16Array(AREA).fill(-1);
  const score = new Float64Array(AREA);
  const parent = new Int16Array(AREA);
  distance[start] = 0;
  let frontier = [start];
  while (frontier.length) {
    let best = -1;
    for (const i of frontier) {
      const inRange =
        Math.max(Math.abs((i % WIDTH) - pickup.x), Math.abs(Math.floor(i / WIDTH) - pickup.y)) <= 1;
      if (inRange && (best < 0 || score[i] > score[best])) best = i;
    }
    if (best >= 0) {
      const path: RoomPosition[] = [];
      for (let i = best; i !== start; i = parent[i]) {
        path.push(new RoomPosition(i % WIDTH, Math.floor(i / WIDTH), room.name));
      }
      return path.reverse();
    }

    const next: number[] = [];
    for (const i of frontier) {
      const x = i % WIDTH;
      const y = Math.floor(i / WIDTH);
      for (let ny = Math.max(1, y - 1); ny <= Math.min(48, y + 1); ny++) {
        for (let nx = Math.max(1, x - 1); nx <= Math.min(48, x + 1); nx++) {
          const j = ny * WIDTH + nx;
          if (blocked[j] || (distance[j] >= 0 && distance[j] <= distance[i])) continue;
          // Join or leave an existing lane at either end. Don't pave a parallel edge beside it.
          if (
            i !== start &&
            !paved[i] &&
            !paved[j] &&
            adjacent.some((offset) => paved[i + offset] && paved[j + offset])
          )
            continue;
          const candidate = score[i] + reuse[j];
          if (distance[j] === -1) {
            distance[j] = distance[i] + 1;
            next.push(j);
          } else if (candidate <= score[j]) continue;
          score[j] = candidate;
          parent[j] = i;
        }
      }
    }
    frontier = next;
  }
}
