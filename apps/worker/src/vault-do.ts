// The per-vault Durable Object (commit log, checkpoints, WebSocket fan-out).
// A stub until VaultDO is implemented; it is declared now so the wrangler
// migration creates both SQLite-backed classes together.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

export class VaultDO extends DurableObject<Env> {}
