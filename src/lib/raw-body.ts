import type { FastifyInstance } from "fastify";

/**
 * Keep the exact bytes of every JSON body on `request.rawBody`, then parse as usual.
 * The WhatsApp webhook signature is computed over those bytes, so re-serialising the parsed
 * body would not match.
 */
export function registerRawJsonBody(app: FastifyInstance) {
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    request.rawBody = body as Buffer;
    parseJson(request, body.toString("utf8"), done);
  });
}
