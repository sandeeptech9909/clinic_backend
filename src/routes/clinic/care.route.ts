import { z } from "zod/v4";
import { CARE_TOOLS } from "../../lib/care-tools.ts";
import { lookupPincode } from "../../lib/pincode.ts";
import type { StaffRecord } from "../../domain.ts";
import type { createCareService } from "../../services/clinic/care.service.ts";
import type { createClinicOpsService } from "../../services/clinic/clinic-ops.service.ts";
import { createBillingReportService } from "../../services/clinic/billing-report.service.ts";
import type { AppInstance } from "../types.ts";
import type { createSignupPhoneService } from "../../services/clinic/signup-phone.service.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import { LOST_KINDS, createLostRevenueService } from "../../services/clinic/lost-revenue.service.ts";
import { createPatientBriefService } from "../../services/clinic/patient-brief.service.ts";
import { createRecallService } from "../../services/clinic/recall.service.ts";
import { createLabReportService } from "../../services/clinic/lab-report.service.ts";
import { createActivityService } from "../../services/clinic/activity.service.ts";
import { ACTIVITY_GROUPS } from "../../lib/activity.ts";
import type { NotificationService } from "../../services/whatsapp/notification.service.ts";
import { clientIp } from "../../lib/client-ip.ts";

type ActorFn = (header: string | undefined) => Promise<StaffRecord>;
type CareService = ReturnType<typeof createCareService>;
type OpsService = ReturnType<typeof createClinicOpsService>;

const id = z.string().min(1).max(64);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const patientParams = z.object({ patientId: id });
const payMode = z.enum(["cash", "upi", "card", "other"]);

/** Specialty care on a patient's file and treatment plans paid over sittings. */
export function registerCareRoutes(app: AppInstance, care: CareService, actor: ActorFn) {
  const who = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);

  app.get("/patients/:patientId/care", { schema: { params: patientParams } }, async (request) => care.care(await who(request), request.params.patientId));

  app.put("/patients/:patientId/care/child", { schema: { params: patientParams, body: z.object({ dob: date.nullable() }) } }, async (request) =>
    care.setChild(await who(request), request.params.patientId, request.body.dob),
  );

  app.put(
    "/patients/:patientId/care/vaccines/:code",
    { schema: { params: patientParams.extend({ code: z.string().max(20) }), body: z.object({ givenOn: date.nullable(), note: z.string().max(200).nullable().optional() }) } },
    async (request) => care.setVaccine(await who(request), request.params.patientId, request.params.code, request.body),
  );

  app.post(
    "/patients/:patientId/care/growth",
    {
      schema: {
        params: patientParams,
        body: z.object({ date, weightKg: z.number().nullable(), heightCm: z.number().nullable(), headCm: z.number().nullable() }),
      },
    },
    async (request) => care.addGrowth(await who(request), request.params.patientId, request.body),
  );

  app.delete("/patients/:patientId/care/growth/:date", { schema: { params: patientParams.extend({ date }) } }, async (request) =>
    care.removeGrowth(await who(request), request.params.patientId, request.params.date),
  );

  app.put(
    "/patients/:patientId/care/pregnancy",
    { schema: { params: patientParams, body: z.object({ lmp: date.nullable(), note: z.string().max(400).nullable().optional(), closed: z.boolean().optional() }) } },
    async (request) => care.setPregnancy(await who(request), request.params.patientId, request.body),
  );

  app.put(
    "/patients/:patientId/care/scans/:code",
    { schema: { params: patientParams.extend({ code: z.string().max(20) }), body: z.object({ doneOn: date.nullable() }) } },
    async (request) => care.setScan(await who(request), request.params.patientId, request.params.code, request.body.doneOn),
  );

  app.put("/patients/:patientId/care/reminders", { schema: { params: patientParams, body: z.object({ on: z.boolean() }) } }, async (request) =>
    care.setReminders(await who(request), request.params.patientId, request.body.on),
  );

  app.post(
    "/patients/:patientId/care/readings",
    {
      schema: {
        params: patientParams,
        body: z.object({
          kind: z.enum(["bp", "sugar", "weight", "spo2", "temp"]),
          value: z.number(),
          value2: z.number().nullable().optional(),
          label: z.enum(["fasting", "after food", "random"]).nullable().optional(),
          at: z.string().max(40).nullable().optional(),
        }),
      },
    },
    async (request) => care.addReading(await who(request), request.params.patientId, request.body),
  );

  app.delete("/patients/:patientId/care/readings/:readingId", { schema: { params: patientParams.extend({ readingId: id }) } }, async (request) =>
    care.removeReading(await who(request), request.params.patientId, request.params.readingId),
  );

  app.put(
    "/patients/:patientId/care/abha",
    { schema: { params: patientParams, body: z.object({ number: z.string().max(20).nullable(), address: z.string().max(60).nullable() }) } },
    async (request) => care.setAbha(await who(request), request.params.patientId, request.body),
  );

  app.put(
    "/patients/:patientId/care/insurance",
    {
      schema: {
        params: patientParams,
        body: z
          .object({
            insurer: z.string().max(120),
            policyNo: z.string().max(60),
            tpa: z.string().max(120).nullable().optional(),
            validTill: date.nullable().optional(),
            sumInsured: z.number().min(0).max(100_000_000).nullable().optional(),
            cashless: z.boolean().optional(),
            note: z.string().max(400).nullable().optional(),
          })
          .nullable(),
      },
    },
    async (request) => care.setInsurance(await who(request), request.params.patientId, request.body),
  );

  app.post(
    "/patients/:patientId/care/claims",
    {
      schema: {
        params: patientParams,
        body: z.object({ date, amount: z.number().min(0).max(100_000_000), claimNo: z.string().max(60).nullable().optional(), note: z.string().max(400).nullable().optional() }),
      },
    },
    async (request) => care.addClaim(await who(request), request.params.patientId, request.body),
  );

  app.patch(
    "/patients/:patientId/care/claims/:claimId",
    {
      schema: {
        params: patientParams.extend({ claimId: id }),
        body: z.object({
          status: z.enum(["draft", "submitted", "query", "approved", "rejected", "paid"]),
          approved: z.number().min(0).max(100_000_000).nullable().optional(),
          claimNo: z.string().max(60).nullable().optional(),
          note: z.string().max(400).nullable().optional(),
        }),
      },
    },
    async (request) => care.updateClaim(await who(request), request.params.patientId, request.params.claimId, request.body),
  );

  app.post("/appointments/:appointmentId/video", { schema: { params: z.object({ appointmentId: id }) } }, async (request) =>
    care.videoLink(await who(request), request.params.appointmentId),
  );

  // The prescription PDF for the desk and the doctor: print it or hand it over.
  app.get("/appointments/:appointmentId/prescription.pdf", { schema: { params: z.object({ appointmentId: id }) } }, async (request, reply) => {
    const pdf = await care.prescriptionPdf(await who(request), request.params.appointmentId);
    return reply.type("application/pdf").header("Content-Disposition", `inline; filename="prescription-${pdf.token}.pdf"`).send(pdf.bytes);
  });

  app.get("/care/alerts", async (request) => care.alerts(await who(request)));

  app.get("/treatment-plans", async (request) => care.activePlans(await who(request)));

  app.post(
    "/patients/:patientId/treatment-plans",
    {
      schema: {
        params: patientParams,
        body: z.object({
          title: z.string().max(120),
          totalSittings: z.number().int().min(1).max(100),
          fee: z.number().min(0).max(10_000_000),
          advance: z.number().min(0).max(10_000_000).optional(),
          nextDate: date.nullable().optional(),
          note: z.string().max(400).nullable().optional(),
        }),
      },
    },
    async (request) => care.createPlan(await who(request), request.params.patientId, request.body),
  );

  app.post(
    "/treatment-plans/:planId/sittings",
    {
      schema: {
        params: z.object({ planId: id }),
        body: z.object({ date, paid: z.number().min(0).max(10_000_000), note: z.string().max(300).nullable().optional(), nextDate: date.nullable().optional() }),
      },
    },
    async (request) => care.addSitting(await who(request), request.params.planId, request.body),
  );

  app.patch(
    "/treatment-plans/:planId",
    {
      schema: {
        params: z.object({ planId: id }),
        body: z.object({ nextDate: date.nullable().optional(), status: z.enum(["active", "done", "stopped"]).optional(), payment: z.number().min(0).max(10_000_000).optional() }),
      },
    },
    async (request) => care.updatePlan(await who(request), request.params.planId, request.body),
  );
}

/** Packages and memberships, pharmacy stock, and staff attendance. */
export function registerClinicOpsRoutes(app: AppInstance, ops: OpsService, actor: ActorFn) {
  const billing = createBillingReportService();
  const who = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);
  const packageBody = z.object({
    name: z.string().max(80),
    price: z.number().min(0).max(10_000_000),
    visits: z.number().int().min(1).max(500).nullable(),
    validityDays: z.number().int().min(1).max(1830),
    members: z.number().int().min(1).max(10),
    discountPercent: z.number().min(0).max(100),
    description: z.string().max(400).nullable().optional(),
    active: z.boolean(),
  });

  app.put(
    "/settings/care-tools",
    { schema: { body: z.object({ careTools: z.array(z.enum(CARE_TOOLS)).max(10).nullable() }) } },
    async (request) => ops.setCareTools(await who(request), request.body.careTools),
  );

  // City and state for a PIN, for the clinic profile and setup wizard (signed-in staff only).
  app.get("/pincode/:pin", { schema: { params: z.object({ pin: z.string().regex(/^[1-9]\d{5}$/) }) } }, async (request) => {
    await who(request);
    return lookupPincode(request.params.pin);
  });

  app.get(
    "/billing",
    {
      schema: {
        querystring: z.object({
          from: date,
          to: date,
          doctorId: id.optional(),
          status: z.enum(["paid", "pending", "free"]).optional(),
          mode: z.enum(["cash", "upi", "card", "other", "online"]).optional(),
          source: z.enum(["whatsapp", "walkin", "web"]).optional(),
          visit: z.enum(["done", "no_show", "cancelled", "open"]).optional(),
        }),
      },
    },
    async (request) => billing.report(await who(request), request.query),
  );

  app.get("/packages", async (request) => ops.packages(await who(request)));
  app.post("/packages", { schema: { body: packageBody } }, async (request) => ops.savePackage(await who(request), null, request.body));
  app.put("/packages/:id", { schema: { params: z.object({ id }), body: packageBody } }, async (request) => ops.savePackage(await who(request), request.params.id, request.body));

  app.post(
    "/memberships",
    {
      schema: {
        body: z.object({ packageId: id, patientId: id, memberNames: z.array(z.string().max(80)).max(10), startsOn: date.nullable().optional(), paidMode: payMode }),
      },
    },
    async (request) => ops.sellMembership(await who(request), request.body),
  );
  app.post(
    "/memberships/:id/use",
    { schema: { params: z.object({ id }), body: z.object({ memberName: z.string().max(80), note: z.string().max(200).nullable().optional() }) } },
    async (request) => ops.useVisit(await who(request), request.params.id, request.body),
  );
  app.post("/memberships/:id/cancel", { schema: { params: z.object({ id }) } }, async (request) => ops.cancelMembership(await who(request), request.params.id));
  app.get("/patients/:patientId/memberships", { schema: { params: patientParams } }, async (request) =>
    ops.patientMemberships(await who(request), request.params.patientId),
  );

  const itemBody = z.object({
    name: z.string().max(100),
    unit: z.string().max(30),
    reorderAt: z.number().min(0).max(100_000),
    price: z.number().min(0).max(1_000_000),
    batch: z.string().max(60).nullable().optional(),
    expiry: date.nullable().optional(),
    openingStock: z.number().int().min(0).max(100_000).optional(),
  });
  app.get("/pharmacy", async (request) => ops.stock(await who(request)));
  app.post("/pharmacy/items", { schema: { body: itemBody } }, async (request) => ops.saveStockItem(await who(request), null, request.body));
  app.put("/pharmacy/items/:id", { schema: { params: z.object({ id }), body: itemBody } }, async (request) =>
    ops.saveStockItem(await who(request), request.params.id, request.body),
  );
  app.delete("/pharmacy/items/:id", { schema: { params: z.object({ id }) } }, async (request) => ops.removeStockItem(await who(request), request.params.id));
  app.post(
    "/pharmacy/items/:id/moves",
    {
      schema: {
        params: z.object({ id }),
        body: z.object({
          qty: z.number().int(),
          reason: z.enum(["purchase", "sale", "adjust", "expired"]),
          note: z.string().max(200).nullable().optional(),
          patientName: z.string().max(80).nullable().optional(),
          batch: z.string().max(60).nullable().optional(),
          expiry: date.nullable().optional(),
        }),
      },
    },
    async (request) => ops.moveStock(await who(request), request.params.id, request.body),
  );

  app.get("/attendance", { schema: { querystring: z.object({ month: z.string().max(7).optional() }) } }, async (request) =>
    ops.attendance(await who(request), request.query.month),
  );
  app.get(
    "/attendance/salary-slip.pdf",
    { schema: { querystring: z.object({ staffId: id, month: z.string().regex(/^\d{4}-\d{2}$/) }) } },
    async (request, reply) => {
      const slip = await ops.salarySlip(await who(request), request.query.staffId, request.query.month);
      return reply.type("application/pdf").header("Content-Disposition", `inline; filename="${slip.fileName}"`).send(slip.bytes);
    },
  );
  app.post("/attendance/punch", { schema: { body: z.object({ action: z.enum(["in", "out"]) }) } }, async (request) =>
    ops.punch(await who(request), request.body.action),
  );
  app.put(
    "/attendance/mark",
    { schema: { body: z.object({ staffId: id, date, mark: z.enum(["present", "leave", "absent", "half"]), note: z.string().max(200).nullable().optional() }) } },
    async (request) => ops.markDay(await who(request), request.body),
  );
}

/** The clinic mobile's WhatsApp code at signup. Off until Meta approves booking_otp. */
export function registerSignupPhoneRoutes(app: AppInstance, service: ReturnType<typeof createSignupPhoneService>) {
  const setup = z.object({ setupToken: z.string().min(10).max(2000) });
  app.post("/auth/register/phone/status", { schema: { body: setup } }, async (request) => service.status(request.body.setupToken));
  app.post("/auth/register/phone/send", { schema: { body: setup } }, async (request) => {
    await assertRateLimit(`signup-phone:ip:${clientIp(request)}`, 10, 60 * 60_000);
    return service.send(request.body.setupToken);
  });
  app.post("/auth/register/phone/verify", { schema: { body: setup.extend({ code: z.string().max(10) }) } }, async (request) => {
    await assertRateLimit(`signup-phone-verify:ip:${clientIp(request)}`, 30, 60 * 60_000);
    return service.verify(request.body.setupToken, request.body.code);
  });
}

/** The owner's lost-money report (with asking patients back) and the doctor's 30-second patient brief. */
export function registerInsightRoutes(app: AppInstance, notifications: NotificationService, actor: ActorFn) {
  const who = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);
  const lost = createLostRevenueService(notifications);
  const brief = createPatientBriefService();
  const days = z.coerce.number().int();

  const recall = createRecallService();
  app.get("/recall", { schema: { querystring: z.object({ days: z.coerce.number().int() }) } }, async (request) => recall.report(await who(request), request.query.days));
  app.get("/lost-revenue", { schema: { querystring: z.object({ days }) } }, async (request) => lost.report(await who(request), request.query.days));
  app.post(
    "/lost-revenue/recall",
    {
      schema: {
        body: z.object({ days, items: z.array(z.object({ kind: z.enum(LOST_KINDS), id })).min(1).max(100) }),
      },
    },
    async (request) => {
      const staff = await who(request);
      // Each send costs message credits: a few taps a minute is plenty.
      await assertRateLimit(`lost-recall:${staff.clinicId}`, 10, 60_000);
      return lost.recall(staff, request.body.items, request.body.days);
    },
  );

  // The owner's activity log.
  const activity = createActivityService();
  app.get(
    "/activity",
    {
      schema: {
        querystring: z.object({
          from: date,
          to: date,
          staffId: id.optional(),
          group: z.enum(ACTIVITY_GROUPS).optional(),
          patientId: id.optional(),
          page: z.coerce.number().int().min(0).max(200).optional(),
        }),
      },
    },
    async (request) => activity.list(await who(request), request.query),
  );

  const labReports = createLabReportService();
  const reportParams = patientParams.extend({ reportId: id });
  app.get("/patients/:patientId/lab-reports", { schema: { params: patientParams } }, async (request) => labReports.list(await who(request), request.params.patientId));
  app.post(
    "/patients/:patientId/lab-reports",
    {
      // A 5 MB file as base64 is about 6.7 MB.
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        params: patientParams,
        body: z.object({ fileName: z.string().max(120), mimeType: z.string().max(40), dataBase64: z.string().max(7_500_000) }),
      },
    },
    async (request) => {
      const staff = await who(request);
      await assertRateLimit(`lab-upload:${staff.clinicId}`, 30, 60_000);
      return labReports.upload(staff, request.params.patientId, request.body);
    },
  );
  app.post("/patients/:patientId/lab-reports/:reportId/read", { schema: { params: reportParams } }, async (request) => {
    const staff = await who(request);
    await assertRateLimit(`lab-read:${staff.clinicId}`, 60, 60 * 60_000);
    return labReports.readAgain(staff, request.params.patientId, request.params.reportId);
  });
  app.get("/patients/:patientId/lab-reports/:reportId/file", { schema: { params: reportParams } }, async (request, reply) => {
    const file = await labReports.file(await who(request), request.params.patientId, request.params.reportId);
    reply.header("Content-Type", file.mimeType);
    reply.header("Content-Disposition", `inline; filename="${file.fileName}"`);
    reply.header("Cache-Control", "private, no-store");
    return reply.send(file.data);
  });
  app.delete("/patients/:patientId/lab-reports/:reportId", { schema: { params: reportParams } }, async (request) =>
    labReports.remove(await who(request), request.params.patientId, request.params.reportId),
  );

  app.get(
    "/patients/:patientId/brief",
    { schema: { params: patientParams, querystring: z.object({ visitId: id.optional() }) } },
    async (request) => brief.brief(await who(request), request.params.patientId, request.query.visitId ?? null),
  );
}
