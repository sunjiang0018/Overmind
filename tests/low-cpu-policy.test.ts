import { classMembers, transpile } from "./helpers/source";
import type { TestScope } from "./helpers/types";
import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { installToolkit } from "./helpers/toolkit-runtime";

function evaluate(source: string, context: TestScope) {
  installToolkit(context);
  vm.runInNewContext(transpile(source), context);
}
function loadClass(file: string, className: string, members: string[], context: TestScope) {
  evaluate(
    `class Subject {${classMembers(file, className, members)}}; exports.Subject = Subject;`,
    context,
  );
  return context.exports.Subject;
}
function scheduleContext() {
  const context: TestScope = { exports: {}, Game: { time: 0 } };
  evaluate(fs.readFileSync("src/utilities/scheduler.ts", "utf8"), context);
  context.isRoomTick = context.exports.isRoomTick;
  return context;
}

test("each room runs once per interval, with stable room and task offsets", () => {
  const context: TestScope = scheduleContext();
  const slots = [];
  for (const room of ["E58S42", "E59S42", "E58S43"]) {
    const ticks = [];
    for (let tick = 0; tick < 50; tick++) {
      context.Game.time = tick;
      if (context.isRoomTick(room, 25)) ticks.push(tick);
    }
    assert.equal(ticks.length, 2);
    assert.equal(ticks[1] - ticks[0], 25);
    context.Game.time = (ticks[0] + 1) % 25;
    assert.equal(context.isRoomTick(room, 25, 1), true);
    slots.push(ticks[0]);
  }
  assert.equal(new Set(slots).size, 3);
});

test("disabled random scouts never request replacements and abandon old roaming tasks", () => {
  const context: TestScope = { exports: {}, RANDOM_SCOUT_COUNT: 0, Setups: { scout: {} } };
  const Scout = loadClass(
    "src/overlords/scouting/randomWalker.ts",
    "RandomWalkerScoutOverlord",
    ["init", "run"],
    context,
  );
  const recycled: TestScope[] = [],
    moving: TestScope[] = [];
  const spawn = { recycleCreep: (creep: TestScope) => recycled.push(creep) };
  const scout = (near: boolean) => ({
    task: { name: "goToRoom" },
    creep: {},
    pos: { findClosestByMultiRoomRange: () => spawn, isNearTo: () => near },
    goTo: (target: TestScope) => moving.push(target),
  });
  const home = scout(true),
    away = scout(false),
    spawning: TestScope = { spawning: true };
  const subject = new Scout();
  let requested;
  Object.assign(subject, {
    colony: { spawns: [spawn] },
    scouts: [spawning, away, home],
    wishlist: (n: number) => (requested = n),
  });
  subject.init();
  subject.run();
  assert.equal(requested, 0);
  assert.equal(away.task, null);
  assert.equal(home.task, null);
  assert.deepEqual(recycled, [home.creep]);
  assert.deepEqual(moving, [spawn]);
  // A spawning scout must not prevent the other scouts from retiring.
  assert.equal(spawning.task, undefined);
});

test("retired scouts without a home spawn are removed instead of becoming permanent idlers", () => {
  const context: TestScope = { exports: {}, RANDOM_SCOUT_COUNT: 0 };
  const Scout = loadClass(
    "src/overlords/scouting/randomWalker.ts",
    "RandomWalkerScoutOverlord",
    ["run"],
    context,
  );
  let retired = 0;
  const subject = new Scout();
  Object.assign(subject, {
    colony: { spawns: [] },
    scouts: [{ pos: { findClosestByMultiRoomRange: () => undefined }, suicide: () => retired++ }],
  });
  subject.run();
  assert.equal(retired, 1);
});

test("outpost patrols are staggered; an observed threat is handled on that room scheduled tick", () => {
  const context: TestScope = scheduleContext();
  const defended: [number, string][] = [];
  Object.assign(context, {
    Overseer: { settings: { outpostDefenseFrequency: 5 } },
    DirectiveOutpostDefense: {
      createIfNotPresent: (pos: { roomName: string }) =>
        defended.push([context.Game.time, pos.roomName]),
    },
    Pathing: { findPathablePosition: (roomName: string) => ({ roomName }) },
  });
  const Subject = loadClass("src/Overseer.ts", "Overseer", ["handleOutpostDefense"], context);
  const subject = new Subject();
  const colony = {
    isRoomActive: () => true,
    outposts: ["E58S42", "E58S43"].map((name) => ({ name, dangerousPlayerHostiles: [{}] })),
  };
  for (let tick = 0; tick < 10; tick++) {
    context.Game.time = tick;
    subject.handleOutpostDefense(colony);
  }
  assert.equal(defended.length, 4);
  assert.notEqual(defended[0][0], defended[1][0]);
  for (const room of colony.outposts) {
    const ticks = defended.filter(([, name]) => name === room.name).map(([tick]) => tick);
    assert.equal(ticks[1] - ticks[0], 5);
  }
});

test("routine directive checks are spaced out while home defense and bootstrapping run every tick", () => {
  const context: TestScope = scheduleContext();
  const colony = { name: "E58S42" };
  let highwayScans = 0;
  evaluate(fs.readFileSync("src/strategy/highwayMining.ts", "utf8"), context);
  Object.assign(context, {
    LATEST_BUILD_TICK: -1,
    getAllColonies: () => [colony],
    _: { forEach: <T>(items: T[], fn: (item: T) => void) => items.forEach(fn) },
    getAllRooms: () => {
      highwayScans++;
      return [];
    },
    Memory: { settings: { powerCollection: {}, depositCollection: {}, autoPoison: {} } },
    getAutonomyLevel: () => 0,
    Autonomy: { Manual: 0 },
    onPublicServer: () => true,
  });
  const Subject = loadClass(
    "src/Overseer.ts",
    "Overseer",
    ["settings", "placeDirectives", "handleHighwayMining"],
    context,
  );
  context.Overseer = Subject;
  const subject = new Subject(),
    counts: Record<string, number> = {};
  for (const method of [
    "handleBootstrapping",
    "handleOutpostDefense",
    "handleColonyInvasions",
    "handleNukeResponse",
    "handleUnkillableStrongholds",
  ]) {
    counts[method] = 0;
    subject[method] = () => counts[method]++;
  }
  for (let tick = 0; tick < 100; tick++) {
    context.Game.time = tick;
    context.Game.cpu = { bucket: tick < 75 ? 9000 : 4000 };
    context.Memory.settings.depositCollection.enabled = tick >= 25;
    context.Memory.settings.powerCollection.enabled = tick >= 50;
    subject.placeDirectives();
  }
  assert.equal(highwayScans, 50);
  assert.equal(counts.handleBootstrapping, 100);
  assert.equal(counts.handleColonyInvasions, 100);
  assert.equal(counts.handleNukeResponse, 4);
  assert.equal(counts.handleUnkillableStrongholds, 1);
});
