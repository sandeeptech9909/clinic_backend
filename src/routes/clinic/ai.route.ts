import { z } from "zod/v4";
import type { StaffRecord } from "../../domain.ts";
import { createAiAddonService } from "../../services/clinic/ai-addon.service.ts";
import { createRegisterImportService } from "../../services/clinic/register-import.service.ts";
import { MAX_DICTATION_CHARS, createRxDraftService } from "../../services/clinic/rx-draft.service.ts";
import { assertRateLimit } from "../../lib/rate-limit.ts";
import type { AppInstance } from "../types.ts";

type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

/** The AI add-on: the owner's view and switch, and the admin's subscription and credits. */
export function registerAiRoutes(app: AppInstance, actor: ActorFn) {
  const ai = createAiAddonService();
  const who = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);
  app.get("/settings/ai", async (request) => ai.get(await who(request)));
  app.put("/settings/ai", { schema: { body: z.object({ enabled: z.boolean() }) } }, async (request) => ai.setEnabled(await who(request), request.body.enabled));
  app.post("/settings/ai/payment-link", { schema: { body: z.object({ packId: z.string().max(20) }) } }, async (request) => {
    const staff = await who(request);
    await assertRateLimit(`ai-buy:${staff.clinicId}`, 12, 10 * 60_000);
    return ai.buyPack(staff, request.body.packId);
  });
  // Voice prescription: the dictated words into a draft the doctor checks. Nothing is saved here.
  const rxDraft = createRxDraftService();
  app.post(
    "/appointments/:appointmentId/rx-draft",
    {
      schema: {
        params: z.object({ appointmentId: z.string().max(64) }),
        body: z.object({ text: z.string().min(1).max(MAX_DICTATION_CHARS * 2) }),
      },
    },
    async (request) => {
      const staff = await who(request);
      await assertRateLimit(`rx-draft:${staff.id}`, 60, 60 * 60_000);
      return rxDraft.draft(staff, request.params.appointmentId, request.body);
    },
  );
  app.get("/admin/ai", async (request) => ai.serverStatus(await who(request)));
  app.get("/admin/clinics/:clinicId/ai", { schema: { params: z.object({ clinicId: z.string().max(64) }) } }, async (request) =>
    ai.adminView(await who(request), request.params.clinicId),
  );
  app.post(
    "/admin/clinics/:clinicId/ai",
    {
      schema: {
        params: z.object({ clinicId: z.string().max(64) }),
        body: z.object({
          activeUntil: z.iso.datetime().nullable().optional(),
          addCredits: z.number().int().min(-1_000_000).max(1_000_000).optional(),
          note: z.string().max(200).nullable().optional(),
        }),
      },
    },
    async (request) => ai.grant(await who(request), request.params.clinicId, request.body),
  );
}

type CreatePatientFn = Parameters<typeof createRegisterImportService>[0];

/** Paper register pages into the patient list (beta, AI add-on). */
export function registerImportRoutes(app: AppInstance, actor: ActorFn, createPatient: CreatePatientFn) {
  const imports = createRegisterImportService(createPatient);
  const who = (request: { headers: { authorization?: string } }) => actor(request.headers.authorization);
  app.post(
    "/patients/import/read",
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: { body: z.object({ mimeType: z.string().max(40), dataBase64: z.string().max(7_500_000) }) },
    },
    async (request) => {
      const staff = await who(request);
      await assertRateLimit(`register-read:${staff.clinicId}`, 20, 60 * 60_000);
      return imports.read(staff, request.body);
    },
  );
  app.post(
    "/patients/import",
    {
      schema: {
        body: z.object({
          rows: z
            .array(
              z.object({
                name: z.string().min(2).max(120),
                phone: z.string().min(10).max(32),
                age: z.number().int().min(0).max(130).nullable().optional(),
                gender: z.enum(["male", "female", "other"]).nullable().optional(),
                guardianName: z.string().max(120).nullable().optional(),
              }),
            )
            .min(1)
            .max(100),
        }),
      },
    },
    async (request) => {
      const staff = await who(request);
      await assertRateLimit(`register-save:${staff.clinicId}`, 40, 60 * 60_000);
      return imports.save(staff, request.body.rows);
    },
  );
}
