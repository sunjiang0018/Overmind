import { transpile } from "./helpers/source";
import type { TestScope } from "./helpers/types";
import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs";
function requested(owner: string | undefined, remaining: number) {
  const code = transpile(fs.readFileSync("src/overlords/colonization/reserver.ts", "utf8"));
  const deps: TestScope = {
    "../Overlord": { Overlord: class {} },
    "../../profiler/decorator": { profile: <T>(x: T) => x },
    "../../intel/RoomIntel": {
      RoomIntel: { roomReservedBy: () => owner, roomReservationRemaining: () => remaining },
    },
    "../../~settings": { MY_USERNAME: "me" },
    "../../creepSetups/setups": { Setups: { infestors: { reserve: {} } } },
  };
  const out: TestScope = {};
  new Function("exports", "require", code)(out, (n: string) => deps[n] || {});
  const o = Object.create(out.ReservingOverlord.prototype);
  o.pos = { roomName: "remote" };
  let n;
  o.wishlist = (amount: number) => (n = amount);
  o.init();
  return n;
}
test("unseen unreserved outpost gets its first reserver to restore vision", () =>
  assert.equal(requested(undefined, 0), 1));
test("unseen healthy own reservation does not trigger unnecessary replacement", () =>
  assert.equal(requested("me", 4000), 0));
test("expiring own and foreign reservations can be visited", () => {
  assert.equal(requested("me", 999), 1);
  assert.equal(requested("other", 4000), 1);
});
