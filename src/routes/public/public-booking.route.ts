import { z } from "zod/v4";
import { clientIp } from "../../lib/client-ip.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { readDeskToken, readRebookToken } from "../../lib/rebook-link.ts";
import type { createPublicBookingService } from "../../services/public/public-booking.service.ts";
import type { createVisitChangeService } from "../../services/public/visit-change.service.ts";
import type { createBookingOtpService } from "../../services/public/booking-otp.service.ts";
import type { AppInstance } from "../types.ts";

type PublicBookingService = ReturnType<typeof createPublicBookingService>;
type VisitChangeService = ReturnType<typeof createVisitChangeService>;

const slugParams = z.object({ clinicSlug: z.string().min(1).max(60) });
const contactBody = z.object({
  phone: z.string().trim().max(20).nullable().optional(),
  email: z.string().trim().max(120).nullable().optional(),
});

const bookBody = z.object({
  doctorId: z.string().min(1).max(64),
  visitDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day"),
  firstName: z.string().trim().min(2, "Enter the patient's first name").max(60),
  lastName: z.string().trim().max(60).nullable().optional(),
  phone: z.string().trim().min(8, "Enter a WhatsApp number").max(20).nullable().optional(),
  age: z.coerce.number().int().min(0, "Enter a valid age").max(120, "Enter a valid age"),
  gender: z.enum(["male", "female", "other"]).nullable().optional(),
  guardianName: z.string().trim().max(120).nullable().optional(),
  timeSlot: z.string().trim().max(40).nullable().optional(),
  tests: z.array(z.string().max(64)).max(30).nullable().optional(),
  collection: z.enum(["lab", "home"]).nullable().optional(),
  address: z
    .object({
      line: z.string().trim().max(200),
      pincode: z.string().trim().max(10),
      landmark: z.string().trim().max(80).nullable().optional(),
      // The pin from Google or the patient's phone, inside India, for the collector's directions.
      location: z.object({ lat: z.number().min(6).max(38), lng: z.number().min(68).max(98) }).nullable().optional(),
    })
    .nullable()
    .optional(),
  referredBy: z.string().trim().max(80).nullable().optional(),
  rebookToken: z.string().max(600).nullable().optional(),
  email: z.string().trim().max(120).nullable().optional(),
  emailProof: z.string().max(600).nullable().optional(),
  phoneProof: z.string().max(600).nullable().optional(),
  deskToken: z.string().max(600).nullable().optional(),
  patientId: z.string().max(64).nullable().optional(),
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
    // Reception books many patients from one connection, and one family number many times.
    const desk = readDeskToken(request.body.deskToken);
    if (desk) {
      await assertRateLimit(`desk-book:${desk.staffId}`, 200, 60 * 60_000);
      return service.book(request.params.clinicSlug, request.body);
    }
    // A phone at the clinic's front desk books for a family; a script booking strangers' numbers does not.
    await assertRateLimit(`public-book:${clientIp(request)}`, 12, 60 * 60_000);
    const phone = (request.body.rebookToken ? (readRebookToken(request.body.rebookToken)?.phone ?? "") : (request.body.phone ?? "")).replace(/\D/g, "").slice(-10);
    if (phone) await assertRateLimit(`public-book-phone:${phone}`, 4, 24 * 60 * 60_000);
    return service.book(request.params.clinicSlug, request.body);
  });

  // The family on the WhatsApp number a "book your new day" link was sent to.
  app.get(
    "/public/book/:clinicSlug/me",
    { schema: { params: slugParams, querystring: z.object({ r: z.string().min(10).max(600) }) } },
    async (request, reply) => {
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      reply.header("Cache-Control", "private, no-store");
      return service.knownPatients(request.params.clinicSlug, request.query.r);
    },
  );
}

/** The booking page's code (WhatsApp once approved, email until then). Tight limits stop it being used for spam. */
export function registerBookingOtpRoutes(app: AppInstance, service: ReturnType<typeof createBookingOtpService>) {
  app.post(
    "/public/book/:clinicSlug/otp",
    { schema: { params: slugParams, body: contactBody } },
    async (request) => {
      await assertRateLimit(`otp-ip:${clientIp(request)}`, 10, 60 * 60_000);
      const phone = (request.body.phone ?? "").replace(/\D/g, "").slice(-10);
      if (phone) await assertRateLimit(`otp-phone:${phone}`, 5, 60 * 60_000);
      if (request.body.email) await assertRateLimit(`otp-email:${request.body.email.toLowerCase()}`, 5, 60 * 60_000);
      return service.send(request.params.clinicSlug, request.body);
    },
  );
  app.post(
    "/public/book/:clinicSlug/otp/verify",
    {
      schema: {
        params: slugParams,
        body: contactBody.extend({ by: z.enum(["whatsapp", "email"]), code: z.string().trim().min(4).max(10) }),
      },
    },
    async (request) => {
      await assertRateLimit(`otp-verify:${clientIp(request)}`, 30, 60 * 60_000);
      return service.verify(request.params.clinicSlug, request.body);
    },
  );
}

/** "Change date or time" from WhatsApp: the signed link is the key, there is no login. */
export function registerVisitChangeRoutes(app: AppInstance, service: VisitChangeService) {
  const token = z.string().min(10).max(600);
  app.get("/public/visit-change", { schema: { querystring: z.object({ t: token }) } }, async (request, reply) => {
    await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
    reply.header("Cache-Control", "private, no-store");
    return service.info(request.query.t);
  });
  app.get(
    "/public/visit-change/slots",
    { schema: { querystring: z.object({ t: token, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }) } },
    async (request, reply) => {
      await assertRateLimit(`public:${clientIp(request)}`, 240, 60_000);
      reply.header("Cache-Control", "private, no-store");
      return service.slots(request.query.t, request.query.date);
    },
  );
  app.post(
    "/public/visit-change",
    { schema: { body: z.object({ t: token, visitDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day"), timeSlot: z.string().trim().max(40).nullable() }) } },
    async (request) => {
      await assertRateLimit(`visit-change:${clientIp(request)}`, 20, 60 * 60_000);
      return service.change(request.body.t, { visitDate: request.body.visitDate, timeSlot: request.body.timeSlot });
    },
  );
}
