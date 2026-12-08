import type { FastifyBaseLogger, FastifyInstance, RawServerDefault } from "fastify";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Deps } from "../builder/checks.js";
import type { AppPolicy } from "../builder/udt-transfer.js";
import type { PaymasterPool } from "../paymaster/pool.js";
import type { TransactionService } from "../service/transactions.js";

export interface Logger {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface AppContext extends Deps {
  service: TransactionService;
  pool?: PaymasterPool;
  log?: Logger;
}

export type GatewayApp = AppPolicy & { name: string };

export type Api = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, TypeBoxTypeProvider>;

declare module "fastify" {
  interface FastifyRequest {
    gatewayApp?: GatewayApp;
  }
}

/** Most recent failure per upstream, for /status (best effort, in-memory). */
export const lastUpstreamErrors = new Map<string, { message: string; at: string }>();
