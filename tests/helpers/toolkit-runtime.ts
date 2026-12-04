import { installGameFixtures } from "./game-fixtures";
import * as toolkit from "es-toolkit";
import * as compat from "es-toolkit/compat";
import type { TestScope } from "./types";

/**
 * Exposes the utility library functions to a VM-based test scope.
 * The extracted-method tests call helpers as globals; whole-file tests import them through
 * `require('es-toolkit')`, so both access paths are wired up here.
 */
function installToolkit(context: TestScope) {
  Object.assign(context, toolkit, { max: compat.max, min: compat.min, sortBy: compat.sortBy });
  const originalRequire = context.require;
  context.require = function (name: string, ...args: any[]) {
    if (name === "es-toolkit") return toolkit;
    if (name === "es-toolkit/compat") return compat;
    return originalRequire ? originalRequire(name, ...args) : {};
  };
  return installGameFixtures(context);
}

export { installToolkit };
