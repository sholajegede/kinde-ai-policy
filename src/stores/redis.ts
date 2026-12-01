import type { BudgetStore } from "../store.js";
import { scriptedStore, type RedisSend, type RedisStoreOptions } from "./redis-script.js";

export type { RedisSend, RedisStoreOptions } from "./redis-script.js";

/** An ioredis client, which runs raw commands with `call()`. */
interface IoredisLike {
  call(command: string, ...args: string[]): Promise<unknown>;
}

/** A node-redis (`redis` package) client, which runs raw commands with `sendCommand()`. */
interface NodeRedisLike {
  sendCommand(args: string[]): Promise<unknown>;
}

export type RedisClientLike = IoredisLike | NodeRedisLike;

function sender(client: RedisClientLike): RedisSend {
  // ioredis also has a sendCommand(), with a different signature, so call() is checked first.
  if (typeof (client as IoredisLike).call === "function") return ([command, ...args]) => (client as IoredisLike).call(command!, ...args);
  if (typeof (client as NodeRedisLike).sendCommand === "function") return (command) => (client as NodeRedisLike).sendCommand(command);
  throw new TypeError("redisStore() needs an ioredis or node-redis client, or a send function.");
}

/**
 * Keeps budgets in Redis, so every instance of your app counts against the same limits.
 * Pass an ioredis or node-redis client, or `send` for any other client. Every reserve, settle, release
 * and usage read is one atomic Lua script, so parallel calls from any number of servers never spend past a limit.
 */
export function redisStore(options: ({ client: RedisClientLike } | { send: RedisSend }) & RedisStoreOptions): BudgetStore {
  const send = "send" in options ? options.send : sender(options.client);
  return scriptedStore(send, options);
}
