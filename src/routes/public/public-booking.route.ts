import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { createPublicBookingService } from "../../services/public/public-booking.service.ts";
import type { AppInstance } from "../types.ts";

type PublicBookingService = ReturnType<typeof createPublicBookingService>;

const slugParams = z.object({ clinicSlug: z.string().min(1).max(60) });

const bookBody = z.object({
  doctorId: z.string().min(1).max(64),
  visitDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day"),
  firstName: z.string().trim().min(2, "Enter the patient's first name").max(60),
  lastName: z.string().trim().max(60).nullable().optional(),
  phone: z.string().trim().min(8, "Enter a WhatsApp number").max(20),
  age: z.coerce.number().int().min(0, "Enter a valid age").max(120, "Enter a valid age"),
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  guardianName: z.string().trim().max(120).nullable().optional(),
  timeSlot: z.string().trim().max(40).nullable().optional(),
  tests: z.array(z.string().max(64)).max(30).nullable().optional(),
  collection: z.enum(["lab", "home"]).nullable().optional(),
  address: z
    .object({ line: z.string().trim().max(200), pincode: z.string().trim().max(10), landmark: z.string().trim().max(80).nullable().optional() })
    .nullable()
    .optional(),
  consent: z.literal(true, { error: "Please agree to the clinic storing your details" }),
});

/** The public booking page behind the clinic's QR stand. No login; limits stop it being used to spam numbers. */
export function registerPublicBookingRoutes(app: AppInstance, service: PublicBookingService) {
  app.get("/public/book/:clinicSlug", { schema: { params: slugParams } }, async (request) => {
    await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
    return service.info(request.params.clinicSlug);
  });

  app.get(
    "/public/book/:clinicSlug/slots",
    {
      schema: {
        params: slugParams,
        querystring: z.object({ doctorId: z.string().min(1).max(64), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
      },
    },
    async (request) => {
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      return service.slots(request.params.clinicSlug, request.query.doctorId, request.query.date);
    },
  );

  app.post("/public/book/:clinicSlug", { schema: { params: slugParams, body: bookBody } }, async (request) => {
    // A phone at the clinic's front desk books for a family; a script booking strangers' numbers does not.
    await assertRateLimit(`public-book:${clientIp(request)}`, 12, 60 * 60_000);
    await assertRateLimit(`public-book-phone:${request.body.phone.replace(/\D/g, "").slice(-10)}`, 4, 24 * 60 * 60_000);
    return service.book(request.params.clinicSlug, request.body);
  });
}
