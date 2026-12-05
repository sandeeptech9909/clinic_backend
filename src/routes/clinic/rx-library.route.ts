import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { StaffRecord } from "../../domain.ts";
import type { createRxLibraryService, RxDiagnosisInput, RxMedicineInput } from "../../services/clinic/rx-library.service.ts";

type RxLibraryService = ReturnType<typeof createRxLibraryService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

const item = z.object({
  medicineName: z.string().max(200),
  dosage: z.string().max(100),
  duration: z.string().max(100),
  instruction: z.string().max(300),
  pattern: z.string().max(20).nullable().optional(),
  timing: z.enum(["after_food", "before_food", "empty_stomach", "bedtime", "with_food"]).nullable().optional(),
  days: z.number().int().min(1).max(365).nullable().optional(),
});

const entry = z.object({
  id: z.string(),
  doctorId: z.string().nullable(),
  kind: z.enum(["medicine", "diagnosis"]),
  name: z.string(),
  item: item.nullable(),
  updatedAt: z.string(),
});

const owner = { shared: z.boolean().optional(), doctorId: z.string().nullable().optional() };
const medicineBody = item.extend(owner);
const diagnosisBody = z.object({ name: z.string().max(400), ...owner });
const idParams = z.object({ id: z.string() });

/** The doctor's saved medicines and diagnoses, searched while writing a prescription. */
export function registerRxLibraryRoutes(app: AppInstance, service: RxLibraryService, actor: ActorFn) {
  app.get(
    "/rx-library",
    {
      schema: {
        querystring: z.object({ doctorId: z.string().optional() }),
        response: { 200: z.object({ medicines: z.array(entry), diagnoses: z.array(entry) }) },
      },
    },
    async (request) => service.list(await actor(request.headers.authorization), request.query.doctorId),
  );

  app.post("/rx-library/medicines", { schema: { body: medicineBody, response: { 200: entry } } }, async (request) =>
    service.saveMedicine(await actor(request.headers.authorization), null, request.body as RxMedicineInput),
  );
  app.put("/rx-library/medicines/:id", { schema: { params: idParams, body: medicineBody, response: { 200: entry } } }, async (request) =>
    service.saveMedicine(await actor(request.headers.authorization), request.params.id, request.body as RxMedicineInput),
  );
  app.post("/rx-library/diagnoses", { schema: { body: diagnosisBody, response: { 200: entry } } }, async (request) =>
    service.saveDiagnosis(await actor(request.headers.authorization), null, request.body as RxDiagnosisInput),
  );
  app.put("/rx-library/diagnoses/:id", { schema: { params: idParams, body: diagnosisBody, response: { 200: entry } } }, async (request) =>
    service.saveDiagnosis(await actor(request.headers.authorization), request.params.id, request.body as RxDiagnosisInput),
  );
  app.delete(
    "/rx-library/:id",
    { schema: { params: idParams, response: { 200: z.object({ ok: z.literal(true) }) } } },
    async (request) => service.remove(await actor(request.headers.authorization), request.params.id),
  );
}
