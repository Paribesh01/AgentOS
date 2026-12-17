import { afterAll, beforeAll, expect, it } from "vitest";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { BullDoorbell, listenDoorbell, redisConnection } from "../src/index.js";
import { waitFor } from "./helpers.js";

let redis: StartedRedisContainer;
beforeAll(async () => {
  redis = await new RedisContainer("redis:7-alpine").start();
});
afterAll(async () => {
  await redis?.stop();
});

it("rings immediately and after a delay", async () => {
  const conn = redisConnection(redis.getConnectionUrl());
  const rung: { id: string; at: number }[] = [];
  const listener = listenDoorbell((id) => rung.push({ id, at: Date.now() }), conn);
  const bell = new BullDoorbell(conn);
  const t0 = Date.now();
  await bell.ring("now");
  await bell.ring("later", 500);
  await waitFor(async () => rung.length === 2, 10_000);
  expect(rung[0]!.id).toBe("now");
  expect(rung[1]!.id).toBe("later");
  expect(rung[1]!.at - t0).toBeGreaterThanOrEqual(450);
  await bell.close();
  await listener.close();
});

it("rings only the listeners of the run's queue", async () => {
  const conn = redisConnection(redis.getConnectionUrl());
  const support: string[] = [];
  const other: string[] = [];
  const a = listenDoorbell((id) => support.push(id), conn, undefined, ["support"]);
  const b = listenDoorbell((id) => other.push(id), conn, undefined, ["default", "billing"]);
  const bell = new BullDoorbell(conn);
  await bell.ring("s1", 0, "support");
  await bell.ring("d1", 0);
  await bell.ring("b1", 0, "billing");
  await waitFor(async () => support.length === 1 && other.length === 2, 10_000);
  await new Promise((r) => setTimeout(r, 200));
  expect(support).toEqual(["s1"]);
  expect(other.sort()).toEqual(["b1", "d1"]);
  await bell.close();
  await a.close();
  await b.close();
});
