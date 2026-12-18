// Each room has one audited exit per direction. Never let pathfinding shortcut through
// the unrelated tower rooms E37N45 or E36N43, or depend on a mining patrol being alive.
const outbound: Record<string, [number, number]> = {
  E38N46: [0, 34],
  E37N46: [0, 37],
  E36N46: [22, 49],
  E36N45: [0, 20],
  E35N45: [8, 49],
  E35N44: [21, 49],
};
const inbound: Record<string, [number, number]> = {
  E35N43: [21, 0],
  E35N44: [8, 0],
  E35N45: [49, 20],
  E36N45: [22, 0],
  E36N46: [49, 37],
};

export function walk(c: Creep, end: RoomPosition, range: number) {
  if (c.fatigue) return;
  const last = c.memory.raidStep;
  const stuck = last === c.pos.x * 50 + c.pos.y;
  c.memory.raidStep = c.pos.x * 50 + c.pos.y;
  c.moveTo(end, {
    maxRooms: 1,
    maxOps: 4000,
    range,
    reusePath: stuck ? 0 : 60,
    ignoreCreeps: !stuck,
    costCallback: (name, matrix) => {
      if (name !== c.room.name) return;
      const room = c.room;
      const lairs = room
        .find(FIND_STRUCTURES)
        .filter((s) => s.structureType === STRUCTURE_KEEPER_LAIR);
      if (lairs.length) {
        // Leave five tiles at the mines and four around the spawn points.
        for (const obj of [...lairs, ...room.find(FIND_SOURCES), ...room.find(FIND_MINERALS)]) {
          const { pos } = obj;
          const radius = "structureType" in obj ? 4 : 5;
          for (let x = Math.max(0, pos.x - radius); x <= Math.min(49, pos.x + radius); x++)
            for (let y = Math.max(0, pos.y - radius); y <= Math.min(49, pos.y + radius); y++)
              matrix.set(x, y, 255);
        }
      }
      // Prevent accidental border transitions, including while fighting or collecting.
      for (let i = 0; i < 50; i++) {
        matrix.set(i, 0, 255);
        matrix.set(i, 49, 255);
        matrix.set(0, i, 255);
        matrix.set(49, i, 255);
      }
      if (!range) matrix.set(end.x, end.y, 2);
    },
  });
}

export function travel(c: Creep, returning = false) {
  const exit = (returning ? inbound : outbound)[c.room.name];
  if (!exit) return;
  const dest = new RoomPosition(exit[0], exit[1], c.room.name);
  // A reversal immediately after entering a room has to leave the border first.
  if (c.pos.isEqualTo(dest)) c.move(c.pos.getDirectionTo(25, 25));
  else walk(c, dest, 0);
}
