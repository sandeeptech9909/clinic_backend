import type { FastifyBaseLogger, FastifyInstance, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";

export type AppInstance = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression<RawServerDefault>,
  RawReplyDefaultExpression<RawServerDefault>,
  FastifyBaseLogger,
  ZodTypeProvider
>;

export const dateFieldPattern = /^\d{4}-\d{2}-\d{2}$/;

declare module "fastify" {
  interface FastifyRequest {
    /** Unparsed JSON body, kept so webhook signatures can be verified. */
    rawBody?: Buffer;
  }
}
