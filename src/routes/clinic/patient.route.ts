import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import {
  createPatientBodySchema,
  createPatientResponseSchema,
  patientDetailResponseSchema,
  patientsByPhoneResponseSchema,
  patientsResponseSchema,
  revealResponseSchema,
} from "../../schemas/clinic/patient.schema.ts";
import { okResponseSchema } from "../../schemas/common.schema.ts";
import type { createPatientController } from "../../controllers/clinic/patient.controller.ts";

type PatientController = ReturnType<typeof createPatientController>;

export function registerPatientRoutes(app: AppInstance, controller: PatientController) {
  app.get(
    "/patients",
    { schema: { querystring: z.object({ q: z.string().max(100).optional() }), response: { 200: patientsResponseSchema } } },
    async (request) => controller.patients(request.headers.authorization, request.query.q ?? ""),
  );

  // Must be registered before /patients/:patientId so "by-phone" is not treated as an id.
  app.get(
    "/patients/by-phone",
    {
      schema: {
        querystring: z.object({ phone: z.string().min(8).max(32) }),
        response: { 200: patientsByPhoneResponseSchema },
      },
    },
    async (request) => controller.patientsByPhone(request.headers.authorization, request.query.phone),
  );

  app.post(
    "/patients",
    { schema: { body: createPatientBodySchema, response: { 200: createPatientResponseSchema } } },
    async (request) => controller.createPatient(request.headers.authorization, request.body),
  );

  app.get(
    "/patients/:patientId",
    { schema: { params: z.object({ patientId: z.string().max(64) }), response: { 200: patientDetailResponseSchema } } },
    async (request) => controller.patientDetail(request.headers.authorization, request.params.patientId),
  );

  app.patch(
    "/patients/:patientId/recall",
    {
      schema: {
        params: z.object({ patientId: z.string().max(64) }),
        body: z.object({ everyMonths: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.null()]) }),
        response: {
          200: z.object({
            ok: z.literal(true),
            recallEveryMonths: z.number().nullable(),
            nextRecallDate: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => controller.setRecall(request.headers.authorization, request.params.patientId, request.body.everyMonths),
  );

  app.post(
    "/patients/:patientId/reveal",
    { schema: { params: z.object({ patientId: z.string().max(64) }), response: { 200: revealResponseSchema } } },
    async (request) => controller.revealPhone(request.headers.authorization, request.params.patientId),
  );

  app.delete(
    "/patients/:patientId",
    { schema: { params: z.object({ patientId: z.string().max(64) }), response: { 200: okResponseSchema } } },
    async (request) => controller.removePatient(request.headers.authorization, request.params.patientId),
  );
}
