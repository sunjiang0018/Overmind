import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { test } from "vite-plus/test";
import { constants } from "./helpers/constants";
import { classMembers, transpile } from "./helpers/source";
import { createStore } from "./helpers/store";
import { createGameRuntime } from "./helpers/game-runtime";
import type { TestScope } from "./helpers/types";

function evaluate(source: string, scope: TestScope) {
  const code = transpile(source);
  return new Function("scope", `with (scope) { ${code} }`)(scope);
}

function creep(store: ReturnType<typeof createStore>, power = false): TestScope {
  const object: TestScope = {
    id: "creep-id",
    name: "worker",
    store,
    memory: {},
    body: [],
    room: { name: "W1N1" },
    pos: {},
    ticksToLive: 100,
    shard: "shard3",
    ...(power ? { powers: {} } : {}),
  };
  for (const key of ["carry", "carryCapacity"]) {
    Object.defineProperty(object, key, {
      get() {
        throw new Error(`Deprecated ${key} accessed`);
      },
    });
  }
  return object;
}

test("creep wrappers construct and refresh using only the live Store API", () => {
  for (const power of [false, true]) {
    const initial = creep(createStore({ energy: 10 }, 50), power);
    const next = creep(createStore({ energy: 20 }, 100), power);
    const scope: TestScope = {
      ...constants,
      global: {},
      initial,
      Game: { creeps: { worker: next }, powerCreeps: { worker: next } },
      getRoomObjectRef: (object: TestScope) => object.id,
      isPowerCreep: (object: TestScope) => !!object.powers,
    };
    const base = classMembers(
      "src/zerg/AnyZerg.ts",
      "AnyZerg",
      (member) => ts.isConstructorDeclaration(member) || member.name?.getText() === "refresh",
    );
    const refresh = classMembers("src/zerg/PowerZerg.ts", "PowerZerg", ["refresh"]);
    const wrapper = evaluate(
      `class Base { ${base} } class Power extends Base { ${refresh} } return new ${power ? "Power" : "Base"}(initial);`,
      scope,
    );
    assert.equal(wrapper.store, initial.store);
    assert.equal(wrapper.store.getCapacity(), 50);
    wrapper.refresh();
    assert.equal(wrapper.store, next.store);
    assert.equal(wrapper.store.getCapacity(), 100);
    assert.equal(Object.hasOwn(wrapper, "carry"), false);
    assert.equal(Object.hasOwn(wrapper, "carryCapacity"), false);
  }
});

test("structure helpers distinguish shared cargo capacity from resource-specific capacity", () => {
  const api = createGameRuntime().load("Structures");
  const container = { structureType: "container", store: createStore({ energy: 7, H: 3 }, 10) };
  assert.equal(api.isStructureFull(container), true);
  assert.equal(api.isStructureEmpty(container), false);
  const spawn = { structureType: "spawn", store: createStore({ energy: 0 }, { energy: 300 }) };
  assert.equal(api.isStructureFull(spawn), false);
  assert.equal(api.isStructureEmpty(spawn), true);
  spawn.store.energy = 300;
  assert.equal(api.isStructureFull(spawn), true);
  assert.equal(api.getEnergyCapacity(spawn), 300);
  const nuker = {
    store: createStore(
      { energy: 100, G: 20, power: 50, ops: 5 },
      { energy: 300, G: 100, power: 200, ops: 100 },
    ),
  };
  assert.equal(api.getStoredGhodium(nuker), 20);
  assert.equal(api.getGhodiumCapacity(nuker), 100);
  assert.equal(api.getStoredPower(nuker), 50);
  assert.equal(api.getPowerCapacity(nuker), 200);
  assert.equal(api.getStoredOps(nuker), 5);
  assert.equal(api.getOpsCapacity(nuker), 100);
  assert.equal(
    api.getStructureLinkStoreCapacity({ store: createStore({ energy: 200 }, { energy: 800 }) }),
    800,
  );
});

test("product labs unload full or incorrect minerals while empty labs keep loading", () => {
  const requests: TestScope[] = [];
  const probe = evaluate(
    `class Probe { ${classMembers("src/hiveClusters/evolutionChamber.ts", "EvolutionChamber", ["registerProductLabRequests"])} } return new Probe();`,
    {
      Priority: { NormalLow: 1 },
      LabStatus: { UnloadingLabs: 4 },
      getLabReactionAmount: createGameRuntime().load("Structures").getLabReactionAmount,
    },
  );
  probe.memory = { activeReaction: { mineralType: "OH" }, status: 3 };
  probe.transportRequests = { requestOutput: (lab: TestScope) => requests.push(lab) };
  const lab = (mineralType: string | undefined, amount: number) => ({
    mineralType,
    store: createStore(mineralType ? { [mineralType]: amount, energy: 2000 } : { energy: 2000 }, {
      energy: 2000,
      OH: 3000,
      ZK: 3000,
    }),
  });
  const full = lab("OH", 3000),
    wrong = lab("ZK", 10),
    partial = lab("OH", 100),
    empty = lab(undefined, 0);
  const operated = {
    ...lab("OH", 2995),
    effects: [{ effect: constants.PWR_OPERATE_LAB, level: 1, ticksRemaining: 15 }],
  };
  probe.registerProductLabRequests([empty, partial, full, wrong, operated, lab("OH", 2995)]);
  assert.deepEqual(requests, [full, wrong, operated]);
  requests.length = 0;
  probe.memory.status = 4;
  probe.registerProductLabRequests([empty, partial]);
  assert.deepEqual(requests, [partial]);
});

test("packed IDs and position lists preserve persisted encodings across global resets", () => {
  class Position {
    constructor(
      public x: number,
      public y: number,
      public roomName: string,
    ) {}
  }
  const code = transpile(fs.readFileSync("src/utilities/packrat.ts", "utf8"));
  function freshCodec(): TestScope {
    const exports: TestScope = {};
    new Function("exports", "RoomPosition", "PERMACACHE", "global", code)(
      exports,
      Position,
      {},
      {},
    );
    return exports;
  }
  const exports = freshCodec();
  const { packId, unpackId, packIdList, unpackIdList } = exports;
  const ids = [
    "000000000000000000000000",
    "0123456789abcdef01234567",
    "ffffffffffffffffffffffff",
    "d800dc000000dfff0102d800",
    "000000ffffff0000000000aa",
  ];
  assert.deepEqual(
    Array.from(packId(ids[1]) as string, (char) => char.charCodeAt(0)),
    [0x0123, 0x4567, 0x89ab, 0xcdef, 0x0123, 0x4567],
  );
  for (const id of ids) assert.equal(unpackId(packId(id)), id);
  assert.deepEqual(unpackIdList(packIdList(ids)), ids);
  assert.deepEqual(unpackIdList(""), []);
  assert.equal(unpackId(packId(ids[1].toUpperCase())), ids[1]);
  assert.equal(unpackIdList("\u0123")[0], "012300000000000000000000");
  // Legacy short or non-hex IDs retain parseInt's per-word behavior and zero padding.
  assert.equal(packId("1fXX000A"), String.fromCharCode(31, 10, 0, 0, 0, 0));
  assert.equal(packId("z".repeat(24)), "\0".repeat(6));
  assert.equal(unpackId(packId(ids[2])), ids[2]);
  const positions = ["W0N0", "W1S2", "E3N4", "E63S63"].map(
    (room, i) => new Position(i, 49 - i, room),
  );
  const packed = exports.packPosList(positions);
  assert.deepEqual(
    [1, 3, 5, 7].map((i) => packed.charCodeAt(i)),
    [65, 65 + 4096 + 66, 65 + 8192 + 196, 65 + 16383],
  );
  const fresh = freshCodec();
  assert.deepEqual(fresh.unpackPosList(packed), positions);
  assert.equal(fresh.packPosList(positions), packed);
  assert.deepEqual(fresh.unpackIdList(JSON.parse(JSON.stringify(packIdList(ids)))), ids);
  assert.deepEqual(exports.unpackPosList(""), []);
});
