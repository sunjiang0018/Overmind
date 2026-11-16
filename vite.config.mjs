import { defineConfig } from "vite-plus";

export default defineConfig({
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
    entry: "src/main.ts",
    format: "cjs",
    deps: { alwaysBundle: [/.*/] },
    outputOptions: {
      entryFileNames: "main.js",
      codeSplitting: false,
    },
  },
});
