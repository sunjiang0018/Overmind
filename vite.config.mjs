import { defineConfig } from "vite-plus";

const entry = "src/main.ts";
const output = { entryFileNames: "main.js", codeSplitting: false, topLevelVar: false };

export default defineConfig(({ command }) => ({
  publicDir: false,
  resolve: { tsconfigPaths: true },
  // Let Rolldown inline const enums across modules in the production bundle.
  oxc: command === "build" ? false : undefined,
  build: {
    target: "node26",
    // Screeps loads a single CommonJS module. VM tests also use the original class names.
    lib: { entry, formats: ["cjs"] },
    minify: false,
    rolldownOptions: { output },
  },
  fmt: {
    ignorePatterns: [
      "src/deprecated/**",
      "src/profiler/screeps-profiler.js",
      "assets/**",
      "exports/**",
      "pnpm-lock.yaml",
      ".learnings/**",
    ],
  },
  lint: {
    ignorePatterns: ["**/*.d.ts", "src/deprecated/**", "src/profiler/screeps-profiler.js"],
  },
  test: {
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/*.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "bundle",
          include: ["tests/build/*.test.ts"],
          globalSetup: ["./tests/global-setup.ts"],
          testTimeout: 30000,
        },
      },
    ],
  },
  pack: {
    entry,
    format: "cjs",
    deps: { alwaysBundle: [/.*/] },
    outputOptions: output,
  },
}));
