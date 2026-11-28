import { z } from "zod/v4";
import type { AppInstance } from "../types.ts";
import type { createUploadController } from "../../controllers/clinic/upload.controller.ts";

/** Base64 inflates a 5MB image to about 6.7MB of JSON. Fastify defaults to 1MB. */
const UPLOAD_BODY_LIMIT = 8 * 1024 * 1024;

type UploadController = ReturnType<typeof createUploadController>;

export function registerUploadRoutes(app: AppInstance, controller: UploadController) {
  // Upload Clinic Logo
  app.post(
    "/upload/logo",
    {
      bodyLimit: UPLOAD_BODY_LIMIT,
      schema: {
        body: z.object({
          data: z.string().min(10).max(8_000_000),
          mimeType: z.string().max(100).optional(),
        }),
        response: {
          200: z.object({
            url: z.string(),
            key: z.string(),
            ok: z.literal(true),
          }),
        },
      },
    },
    async (request) => controller.uploadClinicLogo(request.headers.authorization, request.body),
  );

  // Upload Clinic Reception / Hero Banner
  app.post(
    "/upload/banner",
    {
      bodyLimit: UPLOAD_BODY_LIMIT,
      schema: {
        body: z.object({
          data: z.string().min(10).max(8_000_000),
          mimeType: z.string().max(100).optional(),
        }),
        response: {
          200: z.object({
            url: z.string(),
            key: z.string(),
            ok: z.literal(true),
          }),
        },
      },
    },
    async (request) => controller.uploadClinicBanner(request.headers.authorization, request.body),
  );

  // Upload Doctor Photo
  app.post(
    "/doctors/:doctorId/photo",
    {
      bodyLimit: UPLOAD_BODY_LIMIT,
      schema: {
        params: z.object({ doctorId: z.string().max(64) }),
        body: z.object({
          data: z.string().min(10).max(8_000_000),
          mimeType: z.string().max(100).optional(),
        }),
        response: {
          200: z.object({
            url: z.string(),
            key: z.string(),
            ok: z.literal(true),
          }),
        },
      },
    },
    async (request) =>
      controller.uploadDoctorPhoto(request.headers.authorization, request.params.doctorId, request.body),
  );

  // A reception login's photo (owner only).
  app.post(
    "/staff/:staffId/photo",
    {
      bodyLimit: UPLOAD_BODY_LIMIT,
      schema: {
        params: z.object({ staffId: z.string().max(64) }),
        body: z.object({ data: z.string().min(10).max(8_000_000), mimeType: z.string().max(100).optional() }),
        response: { 200: z.object({ url: z.string(), key: z.string(), ok: z.literal(true) }) },
      },
    },
    async (request) => controller.uploadStaffPhoto(request.headers.authorization, request.params.staffId, request.body),
  );

  // Get Presigned Direct Upload URL (Direct from browser to Cloudflare R2)
  app.post(
    "/upload/presign",
    {
      schema: {
        body: z.object({
          target: z.enum(["clinic_logo", "clinic_banner", "doctor_photo"]),
          doctorId: z.string().max(64).optional(),
          extension: z.enum(["jpg", "jpeg", "png", "webp", "gif"]).optional(),
        }),
        response: {
          200: z.object({
            uploadUrl: z.string(),
            publicUrl: z.string(),
            key: z.string(),
          }),
        },
      },
    },
    async (request) => controller.presign(request.headers.authorization, request.body),
  );
}
