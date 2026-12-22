import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import * as out from "../src/utilities/outpostDevelopment";

test("configured expansion order preserves existing income before new double mines and cleanup remote", () => {
  const input = ["E58S43", "E58S44", "E59S43"];
  assert.deepEqual(out.orderOutposts(input, ["E58S43", "E59S43", "E58S44"]), [
    "E58S43",
    "E59S43",
    "E58S44",
  ]);
  assert.deepEqual(input, ["E58S43", "E58S44", "E59S43"]);
  assert.equal(out.orderOutposts(input), input);
});
test("selected swamp and shared roads precede ordinary roads without changing ordinary ordering", () => {
  const p = (roomName: string, x: number) => ({ roomName, x, y: 1 }),
    a = p("home", 1),
    b = p("remote", 1),
    swamp = p("remote", 2),
    shared = p("home", 2);
  assert.deepEqual(out.orderDevelopmentRoads([a, shared, b, swamp], [swamp, shared]), [
    swamp,
    shared,
    a,
    b,
  ]);
  assert.notEqual(out.developmentPositionKey(a), out.developmentPositionKey(b));
});

test("repeated priorities preserve the first outpost rank and last road rank", () => {
  const rooms = ["other", "second", "first", "later"];
  assert.deepEqual(out.orderOutposts(rooms, ["first", "second", "first"]), [
    "first",
    "second",
    "other",
    "later",
  ]);
  const a = { roomName: "home", x: 1, y: 2 };
  const b = { roomName: "home", x: 2, y: 3 };
  const anotherA = { ...a };
  const road = { roomName: "remote", x: 3, y: 1 };
  const positions = [a, road, b, anotherA];
  const ordered = out.orderDevelopmentRoads(positions, [a, b, a]);
  assert.deepEqual(ordered, [b, a, anotherA, road]);
  assert.equal(ordered[1], a);
  assert.equal(ordered[2], anotherA);
  assert.deepEqual(positions, [a, road, b, anotherA]);
});
