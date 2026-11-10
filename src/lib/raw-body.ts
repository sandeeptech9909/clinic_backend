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
    // Many clients and cron services send this content type with no body, for example a bare
    // POST /auth/logout or /cron/reminders. Routes that need a body still fail their schema.
    if ((body as Buffer).length === 0) {
      done(null, undefined);
      return;
    }
    parseJson(request, body.toString("utf8"), done);
  });
}
