import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Redis from "ioredis";
import { createClient } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAiPolicy, definePolicy, type Allowed, type BudgetStore, type Prepared } from "../../src/index.js";
import { openaiCompatible } from "../../src/openai-compatible.js";
import { redisStore } from "../../src/stores/redis.js";
import { upstashStore } from "../../src/stores/upstash.js";
import { freePort } from "./upstream.js";

// A real Redis server, from the `redis-server` command (brew install redis). Set REDIS_SERVER_BIN if it is not on PATH.
// The tests skip without it.
const bin = process.env.REDIS_SERVER_BIN ?? "redis-server";
const available = spawnSync(bin, ["--version"], { encoding: "utf8" }).status === 0;

let server: { stop: () => void } | undefined;
let io: Redis;
let node: ReturnType<typeof createClient>;
let rest: Server;
let restUrl: string;
let clock = 1_800_000_000_000;

beforeAll(async () => {
  if (!available) return;
  const port = await freePort();
  // Redis does not answer HTTP, so it is polled with PING instead of startProcess().
  server = await startRedis(port);
  io = new Redis({ port, host: "127.0.0.1", lazyConnect: false });
  node = createClient({ socket: { port, host: "127.0.0.1" } });
  await node.connect();
  // A small Upstash-style REST endpoint in front of the same Redis: it takes a JSON array command and answers { result }.
  rest = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      if (req.headers.authorization !== "Bearer upstash-token") return void res.writeHead(401).end(JSON.stringify({ error: "Unauthorized" }));
      const [command, ...args] = JSON.parse(raw) as string[];
      try {
        const result = await io.call(command!, ...args);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: (error as Error).message }));
      }
    });
  });
  await new Promise<void>((r) => rest.listen(0, "127.0.0.1", r));
  restUrl = `http://127.0.0.1:${(rest.address() as AddressInfo).port}`;
}, 60_000);

async function startRedis(port: number) {
  const { spawn } = await import("node:child_process");
  const child = spawn(bin, ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  const probe = new Redis({ port, host: "127.0.0.1", lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on("error", () => {});
  for (let i = 0; i < 100; i++) {
    try {
      await probe.connect();
      await probe.ping();
      probe.disconnect();
      return { child, output: () => "", stop: () => void child.kill("SIGTERM") };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  child.kill("SIGTERM");
  throw new Error("redis-server did not start");
}

afterAll(async () => {
  if (!available) return;
  io?.disconnect();
  await node?.quit();
  await new Promise<void>((r) => rest.close(() => r()));
  server?.stop();
});

beforeEach(async () => {
  if (available) await io.flushall();
});

const now = () => clock;
const stores = (): Array<[string, BudgetStore]> => [
  ["ioredis", redisStore({ client: io, now })],
  ["node-redis", redisStore({ client: node, now })],
  ["upstash REST", upstashStore({ url: restUrl, token: "upstash-token", now })],
];

describe.skipIf(!available)("Redis budget stores against a real Redis", () => {
  it.each([0, 1, 2])("store %s reserves all keys or none, settles, releases and expires holds", async (i) => {
    const [, store] = stores()[i]!;
    const end = clock + 86_400_000;
    expect(await store.reserve("a", [{ key: "x", amount: 6, limit: 10, expiresAt: end }], 1000)).toEqual({ ok: true });
    expect(
      await store.reserve("b", [
        { key: "y", amount: 1, limit: 10, expiresAt: end },
        { key: "x", amount: 5, limit: 10, expiresAt: end },
      ], 1000),
    ).toEqual({ ok: false, key: "x", available: 4 });
    expect(await store.usage(["x", "y"])).toEqual({ x: { used: 0, reserved: 6 }, y: { used: 0, reserved: 0 } });

    await store.settle("a", { x: 2 });
    await store.settle("a", { x: 2 });
    expect(await store.usage(["x"])).toEqual({ x: { used: 2, reserved: 0 } });

    await store.reserve("c", [{ key: "x", amount: 3, limit: 10, expiresAt: end }], 1000);
    await store.release("c");
    expect(await store.usage(["x"])).toEqual({ x: { used: 2, reserved: 0 } });

    await store.reserve("d", [{ key: "x", amount: 8, limit: 10, expiresAt: end }], 1000);
    expect((await store.reserve("e", [{ key: "x", amount: 1, limit: 10, expiresAt: end }], 1000)).ok).toBe(false);
    clock += 1001;
    expect((await store.reserve("e", [{ key: "x", amount: 1, limit: 10, expiresAt: end }], 1000)).ok).toBe(true);
    // A reservation that already expired charges nothing when settled late.
    await store.settle("d", { x: 8 });
    expect(await store.usage(["x"])).toEqual({ x: { used: 2, reserved: 1 } });
  });

  it("refuses a reservation ID that is already held", async () => {
    const store = redisStore({ client: io, now });
    await store.reserve("same", [{ key: "x", amount: 1, limit: 10, expiresAt: clock + 1000 }], 1000);
    await expect(store.reserve("same", [{ key: "x", amount: 1, limit: 10, expiresAt: clock + 1000 }], 1000)).rejects.toThrow(/already exists/);
  });

  it("never lets 200 parallel reservations from three separate clients past one limit", async () => {
    const all = stores().map(([, s]) => s);
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => all[i % 3]!.reserve(`r${i}`, [{ key: "org", amount: 7, limit: 1000, expiresAt: clock + 86_400_000 }], 60_000)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(Math.floor(1000 / 7));
    expect((await all[0]!.usage(["org"])).org).toEqual({ used: 0, reserved: 142 * 7 });
  });

  it("keeps amounts above 2^31 exact, as USD budgets in millionths of a dollar need", async () => {
    const store = redisStore({ client: io, now });
    const big = 9_000_000_000_000;
    await store.reserve("big", [{ key: "usd", amount: big - 1, limit: big, expiresAt: clock + 1000 }], 1000);
    await store.settle("big", { usd: big - 1 });
    expect((await store.usage(["usd"])).usd).toEqual({ used: big - 1, reserved: 0 });
  });

  it("sets an expiry on every key, so finished periods clean themselves up", async () => {
    const store = redisStore({ client: io, now: Date.now });
    await store.reserve("t", [{ key: "org:month", amount: 1, limit: 5, expiresAt: Date.now() + 60_000 }], 1000);
    const keys = await io.keys("*");
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(await io.pttl(key)).toBeGreaterThan(0);
  });

  it("loads the script again after Redis forgets it", async () => {
    const store = redisStore({ client: io, now });
    await store.usage(["x"]);
    await io.script("FLUSH");
    expect(await store.usage(["x"])).toEqual({ x: { used: 0, reserved: 0 } });
  });

  it("keeps budgets shared between two engines, as two servers would", async () => {
    const policy = definePolicy({ plan: { fallback: "p" }, plans: { p: { models: ["m"], maxOutputTokens: 100, budgets: [{ scope: "org", tokens: 1000, period: "day" }] } } });
    const a = createAiPolicy({ policy, store: redisStore({ client: io }) });
    const b = createAiPolicy({ policy, store: redisStore({ client: node }) });
    const claims = { sub: "kp_a", org_code: "org_a" };
    const adapter = openaiCompatible();
    const da = (await a.decide({ claims })) as Allowed;
    const db = (await b.decide({ claims })) as Allowed;
    const calls = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).prepare(i % 2 ? da : db, { messages: [{ role: "user", content: "hi" }] }, adapter)));
    const ok = calls.filter((c): c is Prepared => c.allowed);
    expect(ok).toHaveLength(9);
    await Promise.all(ok.map((c) => c.settle({ usage: { prompt_tokens: 50, completion_tokens: 60 } })));
    expect(await b.decide({ claims })).toMatchObject({ allowed: true, budgets: [{ remaining: 10 }] });
  });
});
