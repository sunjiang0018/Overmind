import { defineConfig } from "vite-plus";

const entry = "src/main.ts";
const target = "es2026";
const output = {
  entryFileNames: "main.js",
  codeSplitting: false,
  topLevelVar: false,
  // The console, profiler and VM fixtures use the original top-level bindings.
  minify: { mangle: { toplevel: false } },
};

export default defineConfig(({ command }) => ({
  publicDir: false,
  resolve: { tsconfigPaths: true },
  // Skip the separate TS transform so Rolldown can inline const enums before Oxc minifies.
  oxc: command === "build" ? false : undefined,
  build: {
    target,
    // Screeps loads a single CommonJS module.
    lib: { entry, formats: ["cjs"] },
    minify: "oxc",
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
    target,
    format: "cjs",
    deps: { alwaysBundle: [/.*/] },
    outputOptions: output,
  },
}));
