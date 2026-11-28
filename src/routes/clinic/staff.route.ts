import { z } from "zod/v4";
import { emailField } from "../../lib/validation.ts";
import type { AppInstance } from "../types.ts";
import type { createStaffController } from "../../controllers/clinic/staff.controller.ts";

type StaffController = ReturnType<typeof createStaffController>;

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** What the owner types about a reception login; the service checks and tidies it. */
const profileBody = z.object({
  mobile: z.string().max(20),
  altContactName: z.string().max(80).nullable().optional(),
  altContactPhone: z.string().max(20).nullable().optional(),
  dob: ymd.nullable().optional(),
  gender: z.enum(["female", "male", "other"]).nullable().optional(),
  location: z.object({ addressLine: z.string().max(200), city: z.string().max(80), state: z.string().max(60), pincode: z.string().max(10) }).nullable().optional(),
  joinedOn: ymd,
  idProofType: z.enum(["aadhaar", "pan", "voter", "driving"]).nullable().optional(),
  idProofNumber: z.string().max(40).nullable().optional(),
  shift: z.string().max(120).nullable().optional(),
  shiftStart: z.string().max(5).nullable().optional(),
  shiftEnd: z.string().max(5).nullable().optional(),
  workDays: z.array(z.number().int().min(0).max(6)).max(7).nullable().optional(),
  salary: z.number().min(0).max(10_000_000).nullable().optional(),
});

const profileSchema = z
  .object({
    mobile: z.string(),
    altContactName: z.string().nullable(),
    altContactPhone: z.string().nullable(),
    dob: z.string().nullable(),
    gender: z.enum(["female", "male", "other"]).nullable(),
    location: z.object({ addressLine: z.string(), city: z.string(), state: z.string(), pincode: z.string(), address: z.string() }).nullable(),
    joinedOn: z.string(),
    idProofType: z.enum(["aadhaar", "pan", "voter", "driving"]).nullable(),
    idProofNumber: z.string().nullable(),
    shift: z.string().nullable(),
    shiftStart: z.string().nullable().optional(),
    shiftEnd: z.string().nullable().optional(),
    workDays: z.array(z.number()).nullable().optional(),
    salary: z.number().nullable(),
    photoUrl: z.string().nullable(),
  })
  .nullable();

const receptionistSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["receptionist", "collector"]),
  profile: profileSchema.optional(),
  createdAt: z.string().nullable().optional(),
});

export function registerStaffRoutes(app: AppInstance, controller: StaffController) {
  app.get(
    "/staff",
    { schema: { response: { 200: z.object({ staff: z.array(receptionistSchema) }) } } },
    async (request) => controller.listReceptionists(request.headers.authorization),
  );

  app.post(
    "/staff",
    {
      schema: {
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: emailField,
          password: z.string().min(8).max(128),
          role: z.enum(["receptionist", "collector"]).optional(),
          profile: profileBody.nullable().optional(),
        }),
        response: { 200: receptionistSchema },
      },
    },
    async (request) => controller.createReceptionist(request.headers.authorization, request.body),
  );

  // The owner edits or removes a reception (or collector) login.
  app.put(
    "/staff/:staffId",
    {
      schema: {
        params: z.object({ staffId: z.string().max(64) }),
        body: z.object({ name: z.string().trim().min(2).max(120), email: emailField, profile: profileBody }),
        response: { 200: receptionistSchema.extend({ emailChanged: z.boolean() }) },
      },
    },
    async (request) => controller.update(request.headers.authorization, request.params.staffId, request.body),
  );
  app.delete("/staff/:staffId", { schema: { params: z.object({ staffId: z.string().max(64) }) } }, async (request) =>
    controller.remove(request.headers.authorization, request.params.staffId),
  );

  // Who may open which pages: the owner's Access switches for reception and doctor logins.
  app.get("/staff/access", async (request) => controller.access(request.headers.authorization));
  // The clinic's default pages for every reception or every doctor login (Settings → Roles & access).
  app.put(
    "/staff/role-access/:role",
    {
      schema: {
        params: z.object({ role: z.enum(["receptionist", "doctor"]) }),
        body: z.object({ permissions: z.array(z.string().max(40)).max(40).nullable() }),
      },
    },
    async (request) => controller.setRoleAccess(request.headers.authorization, request.params.role, request.body.permissions),
  );
  app.put(
    "/staff/:staffId/permissions",
    {
      schema: {
        params: z.object({ staffId: z.string().max(64) }),
        body: z.object({ permissions: z.array(z.string().max(40)).max(40).nullable() }),
      },
    },
    async (request) => controller.setPermissions(request.headers.authorization, request.params.staffId, request.body.permissions),
  );

  app.post(
    "/staff/:staffId/reset-login",
    {
      schema: {
        params: z.object({ staffId: z.string().max(64) }),
        response: { 200: z.object({ ok: z.literal(true), email: z.string(), temporaryPassword: z.string(), emailed: z.boolean() }) },
      },
    },
    async (request) => controller.resetLogin(request.headers.authorization, request.params.staffId),
  );
}
