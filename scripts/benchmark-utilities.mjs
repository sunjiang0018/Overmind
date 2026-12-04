import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { compact, flatten, sum, sumBy, uniq } from "es-toolkit";
import { defaultsDeep, sortBy } from "es-toolkit/compat";

const revision = process.argv[2] ?? "fb8d66aa43b349e6393ab29ad7fe114ad8dc86d8";
const baselineSource = execFileSync("git", ["show", `${revision}:src/utilities/native.ts`], {
  encoding: "utf8",
});
const { outputText } = ts.transpileModule(baselineSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 },
});
const before = await import(
  `data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`
);

const scenarios = Array.from({ length: 32 }, (_, shift) => {
  const creeps = Array.from({ length: 64 }, (_, i) => ({
    name: `creep${i}`,
    role: ["miner", "worker", "transporter", "scout"][i % 4],
    fatigue: (i * 17 + shift * 13) % 51,
  }));
  return {
    creeps,
    store: {
      energy: 235000 - shift * 500,
      H: 880,
      O: 510,
      U: 1000,
      X: 500,
      G: 700,
      power: 2900,
      ops: 4100,
    },
    coordinates: Array.from({ length: 75 }, (_, i) => (i * 37 + shift * 3) % 49),
    structuresByRoom: [
      Array.from({ length: 120 }, (_, i) => i + shift),
      Array.from({ length: 45 }, (_, i) => i + shift + 120),
      [],
    ],
  };
});

const getRole = (creep) => creep.role;
const getFatigue = (creep) => creep.fatigue;
const getWorker = (creep) => (creep.role === "worker" ? creep : undefined);
const memoryDefaults = {
  defcon: { level: 0, tick: -Infinity },
  expansionData: { possibleExpansions: {}, expiration: 0 },
  maxLevel: 0,
  outposts: {},
};
const restoreMemory = (defaults, { store }) =>
  defaults({ defcon: { level: 1 }, assets: store }, memoryDefaults);

const cases = [
  [
    "Sum creep fatigue",
    ({ creeps }) => before.sum(creeps, getFatigue),
    ({ creeps }) => sumBy(creeps, getFatigue),
  ],
  [
    "Sum a resource store",
    ({ store }) => before.sum(store),
    ({ store }) => sum(Object.values(store)),
  ],
  [
    "Sort creeps by fatigue",
    ({ creeps }) => before.sortBy(creeps, getFatigue),
    ({ creeps }) => sortBy(creeps, getFatigue),
  ],
  [
    "Group creeps by role",
    ({ creeps }) => before.groupBy(creeps, getRole),
    ({ creeps }) => Object.groupBy(creeps, getRole),
  ],
  [
    "Collect mapped creep references",
    ({ creeps }) => before.compactMap(creeps, getWorker),
    ({ creeps }) => compact(creeps.map(getWorker)),
  ],
  [
    "Deduplicate coordinates",
    ({ coordinates }) => before.unique(coordinates),
    ({ coordinates }) => uniq(coordinates),
  ],
  [
    "Flatten structures by room",
    ({ structuresByRoom }) => before.flatten(structuresByRoom),
    ({ structuresByRoom }) => flatten(structuresByRoom),
  ],
  [
    "Fill legacy colony memory",
    (input) => restoreMemory(before.defaultsDeep, input),
    (input) => restoreMemory(defaultsDeep, input),
  ],
];

const iterations = 20_000;
const rounds = 9;
let output;
function measure(run, count) {
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    output = run(scenarios[i % scenarios.length]);
  }
  return ((performance.now() - start) * 1000) / count;
}

function median(samples) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

console.log(`Node ${process.version} ${process.platform}/${process.arch} | baseline ${revision}`);
console.log(`Median µs/op across ${rounds} rounds of ${iterations.toLocaleString()} iterations`);
const results = [];
for (const [scenario, oldRun, newRun] of cases) {
  for (const input of scenarios) {
    assert.deepEqual(newRun(input), oldRun(input), scenario);
  }
  measure(oldRun, iterations);
  measure(newRun, iterations);
  const beforeSamples = [];
  const afterSamples = [];
  for (let round = 0; round < rounds; round++) {
    if (round % 2 === 0) {
      beforeSamples.push(measure(oldRun, iterations));
      afterSamples.push(measure(newRun, iterations));
    } else {
      afterSamples.push(measure(newRun, iterations));
      beforeSamples.push(measure(oldRun, iterations));
    }
  }
  const oldTime = median(beforeSamples);
  const newTime = median(afterSamples);
  results.push({
    scenario,
    before: oldTime.toFixed(3),
    after: newTime.toFixed(3),
    change: `${((newTime / oldTime - 1) * 100).toFixed(1)}%`,
  });
}
console.table(results);
assert.notEqual(output, undefined);
