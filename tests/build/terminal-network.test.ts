import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";

const home = "W1N1",
  isolated = "W2N2",
  remote = "W4N2";

function scenario() {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { Game, Overmind, TerminalNetwork: network, TradeNetwork: trader } = context;
  const sends: unknown[][] = [];
  const deals: unknown[][] = [];
  const quotes: string[] = [];
  let restored = false;
  Game.map.hasTerminalConnection = function (a: string, b: string) {
    assert.equal(this, Game.map);
    // The diagonal is cut off from home even though both can reach the third room.
    return restored || ![a, b].includes(isolated) || ![a, b].includes(home);
  };
  Game.market.calcTransactionCost = (amount: number, a: string, b: string) => {
    assert.ok(Game.map.hasTerminalConnection(a, b), "disconnected route priced");
    return Math.ceil(amount * (1 - Math.exp(-3 / 30)));
  };
  Game.market.deal = (...args: unknown[]) => {
    deals.push(args);
    return context.OK;
  };
  function colony(name: string, H: number, energy = 20000) {
    const room = { name, controller: { my: true }, find: () => [] };
    const terminal = {
      room,
      my: true,
      cooldown: 0,
      store: createStore({ H, energy }, 300000),
      send(...args: unknown[]) {
        sends.push([name, ...args]);
        return context.OK;
      },
    };
    Game.rooms[name] = Object.assign(room, { terminal });
    const assets = Object.fromEntries((context.RESOURCES_ALL as string[]).map((key) => [key, 0]));
    const peer = {
      name,
      room,
      terminal,
      level: 8,
      storage: { store: {} },
      state: {},
      extractors: [],
      assets: Object.assign(assets, { H, energy }),
    };
    Overmind.colonies[name] = peer;
    network.addColony(peer);
    return peer;
  }
  function orders(
    ...book: { id: string; type: string; roomName?: string; price: number; amount?: number }[]
  ) {
    Game.market.credits = 2e6;
    trader.memory.cache.history = { H: { avg14: 1 }, energy: { avg14: 0.5 } };
    Game.market.getAllOrders = (filter: OrderFilter, room: string) => {
      quotes.push(room);
      // Simulate a server returning an unfiltered book despite the new room argument.
      return book
        .filter((o) => !filter.type || o.type === filter.type)
        .map((o) => ({ resourceType: filter.resourceType, amount: 10000, ...o }));
    };
  }
  return {
    context,
    network,
    trader,
    colony,
    sends,
    deals,
    orders,
    quotes,
    restore() {
      restored = true;
      Game.time++;
      network.refresh();
    },
  };
}

test("blockades affect resource dry runs and energy targets per room, and expire next tick", () => {
  const { context, colony, network, sends, restore } = scenario();
  const a = colony(home, 0);
  const b = colony(isolated, 20000, 80000);
  const c = colony(remote, 0, 50000);
  context.PHASE = "run";
  network.init();
  assert.equal(network.thresholds(a, "energy").target, 35000);
  assert.equal(network.thresholds(b, "energy").target, 65000);
  assert.equal(network.thresholds(c, "energy").target, 50000);
  assert.equal(network.canObtainResource(a, "H", 1000), false);
  assert.equal(network.canObtainResource(c, "H", 1000), true);
  restore();
  network.init();
  assert.equal(network.thresholds(a, "energy").target, 50000);
  assert.equal(network.canObtainResource(a, "H", 1000), true);
  assert.deepEqual(sends, []);
});

test("both requests and pushes skip a disconnected first choice before ranking", () => {
  const { colony, network, sends } = scenario();
  const a = colony(home, 0),
    b = colony(isolated, 20000),
    c = colony(remote, 20000);
  assert.ok(network.handleRequestInstance(a, "H", 1000, [[b], [c]], {}));
  a.terminal.store.H = a.assets.H = 20000;
  b.assets.H = c.assets.H = 0;
  assert.ok(
    network.handleProvideInstance(a, "H", 1000, [[b], [c]], { allowPushToOtherRooms: true }),
  );
  assert.deepEqual(sends, [
    [remote, "H", 1000, home, "request"],
    [home, "H", 1000, remote, "provide"],
  ]);
});

test("a supplier that cannot pay the fee or is cooling down does not hide a ready peer", () => {
  const { context, colony, network, sends } = scenario();
  const receiver = colony(home, 0);
  const empty = colony("W1N2", 10000, 0);
  const busy = colony("W2N1", 10000);
  const ready = colony(remote, 10000);
  busy.terminal.cooldown = 2;
  context.Game.market.calcTransactionCost = (_amount: number, from: string) =>
    from === remote ? 96 : 33;
  assert.equal(
    network.handleRequestInstance(receiver, "H", 1000, [[empty]], { dryRun: true }),
    false,
  );
  assert.ok(network.handleRequestInstance(receiver, "H", 1000, [[empty, busy, ready]], {}));
  assert.deepEqual(sends, [[remote, "H", 1000, home, "request"]]);
});

test("split requests skip blocked terminals and energy cargo reserves its own transfer cost", () => {
  const { colony, network, sends } = scenario();
  const a = colony(home, 0),
    b = colony(isolated, 7100),
    c = colony(remote, 7200),
    d = colony("W3N1", 7400);
  assert.ok(network.handleRequestInstance(a, "H", 2000, [[b, c, d]], { allowDivvying: true }));
  assert.deepEqual(sends, [
    [remote, "H", 200, home, "request"],
    ["W3N1", "H", 400, home, "request"],
  ]);
  b.assets.energy = 100000;
  b.terminal.store.energy = 1000;
  assert.ok(
    network.handleRequestInstance(c, "energy", 1000, [[b]], { takeFromColoniesBelowTarget: true }),
  );
  assert.deepEqual(sends[2], [isolated, "energy", 912, remote, "request"]);
});

test("room orders exclude unreachable, own and account-bound listings in both trade directions", () => {
  const { context, colony, trader, orders, quotes, deals } = scenario();
  const { terminal } = colony(home, 5000);
  orders(
    { id: "cut-sale", type: "sell", roomName: isolated, price: 0.01 },
    { id: "cut-bid", type: "buy", roomName: isolated, price: 90 },
    { id: "mine", type: "sell", roomName: home, price: 0.01 },
    { id: "account", type: "buy", price: 100 },
    { id: "sale", type: "sell", roomName: remote, price: 1 },
    { id: "bid", type: "buy", roomName: "W0N0", price: 0.8 },
  );
  assert.equal(trader.computeCompetitivePrice("sell", "H", home), 0.9);
  assert.equal(trader.buy(terminal, "H", 1000, { preferDirect: true, dryRun: true }), context.OK);
  assert.deepEqual(deals, []);
  assert.equal(trader.buy(terminal, "H", 1000, { preferDirect: true }), context.OK);
  trader.sell(terminal, "H", 1000, { preferDirect: true });
  assert.equal(deals.length, 1);
  context.Game.time++;
  assert.equal(trader.sell(terminal, "H", 1000, { preferDirect: true }), context.OK);
  assert.deepEqual(deals, [
    ["sale", 1000, home],
    ["bid", 1000, home],
  ]);
  assert.deepEqual(quotes, [home, home, home, home]);
});

test("an isolated terminal cannot use a blocked order even in a dry run", () => {
  const { context, colony, trader, orders, deals, restore } = scenario();
  const { terminal } = colony(home, 0);
  orders({ id: "cut", type: "sell", roomName: isolated, price: 1 });
  assert.ok(trader.buy(terminal, "H", 1000, { preferDirect: true, dryRun: true }) < 0);
  assert.equal(trader.computeCompetitivePrice("buy", "H", home), Infinity);
  assert.deepEqual(deals, []);
  restore();
  assert.equal(trader.buy(terminal, "H", 1000, { preferDirect: true }), context.OK);
  assert.deepEqual(deals, [["cut", 1000, home]]);
});

test("energy deals compare net units and reserve the transfer fee on sales", () => {
  const { context, colony, trader, orders, deals } = scenario();
  const { terminal } = colony(home, 0, 1000);
  orders(
    { id: "distant", type: "sell", roomName: "E49S49", price: 0.2 },
    { id: "near", type: "sell", roomName: remote, price: 0.5 },
    { id: "buyer", type: "buy", roomName: remote, price: 0.4 },
  );
  context.Game.market.calcTransactionCost = (amount: number, _from: string, to: string) =>
    Math.ceil(amount * (to === remote ? 0.1 : 0.9));
  assert.equal(trader.buy(terminal, "energy", 1000, { preferDirect: true }), context.OK);
  context.Game.time++;
  assert.equal(trader.sell(terminal, "energy", 1000, { preferDirect: true }), context.OK);
  assert.deepEqual(deals, [
    ["near", 1000, home],
    ["buyer", 909, home],
  ]);
});

test("the dealer must prepay energy, including when buying energy, and have the credits", () => {
  const { context, colony, trader, orders, deals } = scenario();
  const { terminal } = colony(home, 0, 380);
  orders({ id: "energy", type: "sell", roomName: remote, price: 0.5 });
  const buy = () => trader.buy(terminal, "energy", 4000, { preferDirect: true });
  assert.ok(buy() < 0);
  assert.deepEqual(deals, []);
  terminal.store.energy = 381;
  assert.equal(buy(), context.OK);
  assert.deepEqual(deals, [["energy", 4000, home]]);
  context.Game.time++;
  orders({ id: "mineral", type: "sell", roomName: remote, price: 20 });
  context.Game.market.credits = 10001;
  assert.equal(
    trader.buy(terminal, "H", 1000, { preferDirect: true, ignorePriceChecksForDirect: true }),
    context.ERR_NOT_ENOUGH_RESOURCES,
  );
  assert.equal(deals.length, 1);
});

test("market listings and extensions pay only the 5% fee in whole resource units", () => {
  const { context, colony, trader } = scenario();
  const { terminal } = colony(home, 0);
  const { market } = context.Game;
  context.Game.time = 1005;
  market.credits = 500.25;
  trader.computeCompetitivePrice = () => 10;
  const calls: unknown[] = [];
  market.createOrder = (params: CreateOrderParam) => {
    calls.push(params.totalAmount);
    return 0;
  };
  market.extendOrder = (_id: string, amount: number) => {
    calls.push(amount);
    return 0;
  };
  const maintain = () => trader.maintainOrder(terminal, "buy", "H", 3000, {});
  assert.equal(maintain(), 0);
  market.orders = {
    mine: {
      id: "mine",
      type: "buy",
      roomName: home,
      resourceType: "H",
      remainingAmount: 200,
      price: 10,
    },
  };
  assert.equal(maintain(), 0);
  assert.deepEqual(calls, [1000, 1000]);
});

test("market cache retains price extrema per side and resource and excludes small or own active orders", () => {
  const { context, trader } = scenario();
  const { market } = context.Game;
  market.orders = { own: { id: "own", active: true }, inactive: { id: "inactive", active: false } };
  const book = [
    { id: "own", type: "buy", resourceType: "H", amount: 10000, price: 100 },
    { id: "small", type: "sell", resourceType: "H", amount: 999, price: 1 },
    { id: "a", type: "buy", resourceType: "H", amount: 1000, price: 4 },
    { id: "b", type: "sell", resourceType: "H", amount: 1000, price: 10 },
    { id: "c", type: "buy", resourceType: "H", amount: 2000, price: 3 },
    { id: "d", type: "buy", resourceType: "H", amount: 2000, price: 5 },
    { id: "e", type: "sell", resourceType: "O", amount: 2000, price: 7 },
    { id: "inactive", type: "sell", resourceType: "H", amount: 1000, price: 8 },
  ];
  market.getAllOrders = (filter?: (order: (typeof book)[number]) => boolean) =>
    filter ? book.filter(filter) : book;
  trader.buildMarketCache();
  const cache = trader.memory.cache;
  assert.deepEqual({ ...cache.buy.H }, { high: 5, low: 3 });
  assert.deepEqual({ ...cache.sell.H }, { high: 10, low: 8 });
  assert.deepEqual({ ...cache.sell.O }, { high: 7, low: 7 });
  assert.equal(cache.buy.O, undefined);
  assert.equal(cache.tick, context.Game.time);
  book.length = 0;
  trader.buildMarketCache();
  assert.deepEqual(Object.keys(trader.memory.cache.buy), []);
  assert.deepEqual(Object.keys(trader.memory.cache.sell), []);
});

test("market history uses the newest quote and volume-weighted prices within each resource", () => {
  const { context, trader } = scenario();
  context.Game.market.getHistory = () => [
    { resourceType: "H", date: "2026-12-02", volume: 3, avgPrice: 6, stddevPrice: 2 },
    { resourceType: "O", date: "2026-12-01", volume: 1, avgPrice: 10, stddevPrice: 1 },
    { resourceType: "H", date: "2026-12-01", volume: 1, avgPrice: 2, stddevPrice: 0 },
  ];
  trader.buildMarketHistoryCache();
  const { H, O } = trader.memory.cache.history;
  assert.deepEqual({ ...H }, { avg: 6, std: 2, avg14: 5, std14: 2 });
  assert.equal(O.avg14, 10);
});

test("market snapshots refresh together after 250 ticks and leave the order book intact", () => {
  const { context, trader } = scenario();
  const { Game } = context;
  const order = Object.freeze({
    id: "mine",
    type: "buy",
    amount: 1000,
    price: 8,
    resourceType: "O",
  });
  const history = Object.freeze([
    { resourceType: "O", date: "2026-12-04", volume: 1, avgPrice: 10, stddevPrice: 0 },
    { resourceType: "O", date: "2026-12-03", volume: 2, avgPrice: 4, stddevPrice: 0 },
    { resourceType: "O", date: "2026-12-04", volume: 1, avgPrice: 6, stddevPrice: 1 },
  ]);
  const calls: string[] = [];
  Game.market.getAllOrders = () => {
    calls.push("orders");
    return Object.freeze([order]);
  };
  Game.market.getHistory = () => {
    calls.push("history");
    return history;
  };
  trader.memory.cache.tick = Game.time - 250;
  trader.init();
  assert.equal(calls.length, 0);
  Game.time++;
  trader.init();
  assert.deepEqual(calls, ["orders", "history"]);
  assert.equal(trader.memory.cache.tick, Game.time);
  assert.equal(trader.memory.cache.buy.O.low, 8);
  assert.equal(trader.memory.cache.history.O.avg, 6);
  assert.equal(trader.memory.cache.history.O.avg14, 6);
  assert.equal(trader.memory.cache.history.O.std14, 2.5);
  trader.init();
  assert.equal(calls.length, 2);
});

test("terminal space is shared within a tick and recomputed on refresh, including storage overflow", () => {
  const { network, colony, context } = scenario();
  const c = colony(home, 100, 20000);
  let reads = 0;
  Object.defineProperty(c.assets, "H", {
    enumerable: true,
    get() {
      reads++;
      return 100;
    },
  });
  Object.assign(c, { storage: { store: { energy: context.STORAGE_CAPACITY + 300 } }, factory: {} });
  const space = context.TERMINAL_CAPACITY + context.STORAGE_CAPACITY - 20100 + 300;
  assert.equal(network.getRemainingSpace(c), space);
  assert.equal(network.getRemainingSpace(c, true), space + context.FACTORY_CAPACITY);
  assert.equal(reads, 1);
  context.Game.time++;
  c.assets.energy += 100;
  network.refresh();
  assert.equal(network.getRemainingSpace(c), space - 100);
  assert.equal(reads, 2);
});
