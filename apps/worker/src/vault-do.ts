// A vault's Durable Object (one per vault): an RPC shell around
// `VaultService`, plus the vault's WebSockets. They use the hibernation API,
// so open sockets cost nothing while the vault is idle, and each accepted
// commit sends every socket the new `{head}`.

import type {
  CheckpointInfo,
  CleanupStatusResponse,
  HeadMessage,
  ListCommitsQuery,
  ListCommitsResponse,
  PushCommitRequest,
} from "@privatesync/protocol";
import { WS_PING, WS_PONG, WS_PROTOCOL } from "@privatesync/protocol";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { errorResponse } from "./http.ts";
import { isWebSocketUpgrade, webSocketProtocols } from "./router.ts";
import { durableObjectSql, systemClock } from "./sql.ts";
import {
  VaultService,
  type ChunkClasses,
  type ChunkDeletePlan,
  type ChunkUse,
  type PruneResult,
  type RecordChunkResult,
  type PushCommitResult,
  type RecordCheckpointResult,
  type VaultApi,
  type VaultState,
} from "./vault.ts";

export class VaultDO extends DurableObject<Env> implements VaultApi {
  readonly #vault: VaultService;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#vault = new VaultService(
      durableObjectSql(ctx.storage),
      systemClock,
      (head) => this.#broadcast({ head }),
    );
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(WS_PING, WS_PONG),
    );
  }

  /**
   * Takes a WebSocket upgrade. The Worker has checked the device token and
   * the vault. The socket gets the current `{head}` at once.
   */
  override async fetch(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) {
      return errorResponse(426, "upgrade_required", "expected a WebSocket", {
        Upgrade: "websocket",
      });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const { head } = await this.#vault.state();
    server.send(JSON.stringify({ head } satisfies HeadMessage));
    const headers = new Headers();
    if (webSocketProtocols(request).includes(WS_PROTOCOL)) {
      headers.set("Sec-WebSocket-Protocol", WS_PROTOCOL);
    }
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  /** Clients have nothing to say beyond pings, which never reach here. */
  override webSocketMessage(): void {}

  /**
   * Nothing to clean up. The runtime answers the close frame itself (the
   * compatibility date is after `web_socket_auto_reply_to_close` became the
   * default).
   */
  override webSocketClose(): void {}

  #broadcast(message: HeadMessage) {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // The socket is closing; its client will reconnect and get the head.
      }
    }
  }

  state(): Promise<VaultState> {
    return this.#vault.state();
  }
  pushCommit(
    deviceId: string,
    request: PushCommitRequest,
  ): Promise<PushCommitResult> {
    return this.#vault.pushCommit(deviceId, request);
  }
  listCommits(query: ListCommitsQuery): Promise<ListCommitsResponse | null> {
    return this.#vault.listCommits(query);
  }
  recordCheckpoint(seq: number, size: number): Promise<RecordCheckpointResult> {
    return this.#vault.recordCheckpoint(seq, size);
  }
  getCheckpoint(seq: number): Promise<CheckpointInfo | null> {
    return this.#vault.getCheckpoint(seq);
  }
  listCheckpoints(): Promise<CheckpointInfo[]> {
    return this.#vault.listCheckpoints();
  }
  latestCheckpoint(): Promise<CheckpointInfo | null> {
    return this.#vault.latestCheckpoint();
  }
  prune(before: number, limit: number): Promise<PruneResult | null> {
    return this.#vault.prune(before, limit);
  }
  cleanupStatus(): Promise<CleanupStatusResponse> {
    return this.#vault.cleanupStatus();
  }
  finishCleanup(seq: number, left: boolean): Promise<boolean> {
    return this.#vault.finishCleanup(seq, left);
  }
  classifyChunks(ids: string[]): Promise<ChunkClasses> {
    return this.#vault.classifyChunks(ids);
  }
  adoptChunks(ids: string[]): Promise<string[]> {
    return this.#vault.adoptChunks(ids);
  }
  recordChunk(id: string, generation?: number): Promise<RecordChunkResult> {
    return this.#vault.recordChunk(id, generation);
  }
  chunkUses(ids: string[]): Promise<ChunkUse[]> {
    return this.#vault.chunkUses(ids);
  }
  beginChunkDelete(ids: string[], seq: number): Promise<ChunkDeletePlan> {
    return this.#vault.beginChunkDelete(ids, seq);
  }
  finishChunkDelete(ids: string[], generation: number): Promise<void> {
    return this.#vault.finishChunkDelete(ids, generation);
  }
}
