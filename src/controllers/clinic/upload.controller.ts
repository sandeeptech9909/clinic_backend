import type { StaffRecord } from "../../domain.ts";
import type { createUploadService } from "../../services/clinic/upload.service.ts";
import type { UploadTarget } from "../../services/storage/r2-storage.service.ts";

type UploadService = ReturnType<typeof createUploadService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createUploadController(uploads: UploadService, actor: ActorFn) {
  return {
    uploadClinicLogo: async (header: string | undefined, body: { data: string; mimeType?: string }) =>
      uploads.clinicLogo(await actor(header), body.data),
    uploadClinicBanner: async (header: string | undefined, body: { data: string; mimeType?: string }) =>
      uploads.clinicBanner(await actor(header), body.data),
    uploadDoctorPhoto: async (header: string | undefined, doctorId: string, body: { data: string; mimeType?: string }) =>
      uploads.doctorPhoto(await actor(header), doctorId, body.data),
    uploadStaffPhoto: async (header: string | undefined, staffId: string, body: { data: string; mimeType?: string }) =>
      uploads.staffPhoto(await actor(header), staffId, body.data),
    presign: async (header: string | undefined, body: { target: UploadTarget; doctorId?: string; extension?: string }) =>
      uploads.presign(await actor(header), body),
  };
}
