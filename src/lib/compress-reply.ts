import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
/** Below this, compressing costs more than it saves. */
const MIN_BYTES = 1024;

/**
 * Brotli (or gzip) for JSON and text replies the client accepts. Streams (PDFs, files), small
 * replies and anything already encoded are left alone.
 */
export async function compressReply(request: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
  if (reply.hasHeader("Content-Encoding") || request.method === "HEAD") return payload;
  const type = String(reply.getHeader("Content-Type") ?? "");
  if (!/json|text|javascript|xml|csv/.test(type)) return payload;
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  if (body.byteLength < MIN_BYTES) return payload;
  const accept = String(request.headers["accept-encoding"] ?? "");
  reply.header("Vary", "Accept-Encoding");
  if (/\bbr\b/.test(accept)) {
    reply.header("Content-Encoding", "br");
    reply.removeHeader("Content-Length");
    // Quality 4: most of the size win at a fraction of the CPU of the default 11.
    return brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength } });
  }
  if (/\bgzip\b/.test(accept)) {
    reply.header("Content-Encoding", "gzip");
    reply.removeHeader("Content-Length");
    return gzipAsync(body, { level: 6 });
  }
  return payload;
}
