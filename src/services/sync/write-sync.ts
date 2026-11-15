import type { FastifyInstance } from "fastify";
import type { StaffRecord } from "../../domain.ts";
import { PLATFORM_SCOPE, SYNC_TOPICS, bumpClinic } from "../../lib/sync-cache.ts";

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NOT_DATA = ["/client-errors", "/auth/login", "/auth/logout", "/auth/password", "/settings/whatsapp/check"];
const ADMIN_CLINIC = /^\/admin\/clinics\/([0-9a-f-]{36})(?:\/|$)/;

/**
 * A successful write from the desk or the admin console marks its clinic changed before the
 * response leaves, so the screen that just saved refetches fresh data, not a cached copy. The
 * change feed catches every other writer (the WhatsApp bot, the booking page, the scheduler).
 */
export function registerWriteSync(app: FastifyInstance, actor: (header: string | undefined) => Promise<StaffRecord>) {
  app.addHook("onSend", async (request, reply, payload) => {
    if (!WRITES.has(request.method) || reply.statusCode >= 400) return payload;
    const path = request.url.split("?")[0] ?? request.url;
    // Writes that change nothing the desk lists.
    if (NOT_DATA.some((prefix) => path.startsWith(prefix))) return payload;
    if (path.startsWith("/admin/support") || path.startsWith("/admin/inbox")) {
      await bumpClinic(PLATFORM_SCOPE, ["support", "inbox"]);
      return payload;
    }
    const adminClinic = ADMIN_CLINIC.exec(path)?.[1];
    if (adminClinic) {
      await bumpClinic(adminClinic, SYNC_TOPICS);
      return payload;
    }
    const header = request.headers.authorization;
    if (!header) return payload;
    try {
      const staff = await actor(header);
      if (staff.clinicId) await bumpClinic(staff.clinicId, SYNC_TOPICS);
    } catch {
      // A sign-out or password change ends the session: there is no list to refresh.
    }
    return payload;
  });
}
