import type { StaffRecord } from "../../domain.ts";
import { clinicOf } from "../../lib/access.ts";
import { AppError } from "../../lib/errors.ts";
import { contentTypeForExtension, decodeImageUpload } from "../../lib/image.ts";
import { updateClinic } from "../../repositories/clinic.repository.ts";
import { findDoctor, updateDoctor } from "../../repositories/doctor.repository.ts";
import { findStaffById, setStaffPhoto } from "../../repositories/staff.repository.ts";
import type { StorageService, UploadTarget } from "../storage/r2-storage.service.ts";

function assertBrandingAccess(staff: StaffRecord) {
  if (staff.role !== "owner" && staff.role !== "superadmin") {
    throw new AppError(403, "Only the clinic owner can update branding");
  }
}

export function createUploadService(storage: StorageService) {
  return {
    async clinicLogo(staff: StaffRecord, data: string) {
      assertBrandingAccess(staff);
      const clinicId = clinicOf(staff);
      const { buffer, type: mimeType } = decodeImageUpload(data);

      const { url, key } = await storage.uploadClinicImage(clinicId, "logo", buffer, mimeType);
      await updateClinic(clinicId, { logoUrl: url });

      return { url, key, ok: true as const };
    },

    async clinicBanner(staff: StaffRecord, data: string) {
      assertBrandingAccess(staff);
      const clinicId = clinicOf(staff);
      const { buffer, type: mimeType } = decodeImageUpload(data);

      const { url, key } = await storage.uploadClinicImage(clinicId, "banner", buffer, mimeType);
      await updateClinic(clinicId, { bannerUrl: url });

      return { url, key, ok: true as const };
    },

    async doctorPhoto(staff: StaffRecord, doctorId: string, data: string) {
      const clinicId = clinicOf(staff);
      if (staff.role === "doctor" && staff.doctorId !== doctorId) {
        throw new AppError(403, "You can only update your own photo");
      }
      if (staff.role !== "owner" && staff.role !== "doctor" && staff.role !== "superadmin") {
        throw new AppError(403, "Ask the clinic owner to update doctor photos");
      }
      const doc = await findDoctor(clinicId, doctorId);
      if (!doc) throw new AppError(404, "Doctor not found in your clinic");

      const { buffer, type: mimeType } = decodeImageUpload(data);
      const { url, key } = await storage.uploadDoctorPhoto(clinicId, doctorId, buffer, mimeType);

      await updateDoctor({
        clinicId,
        doctorId,
        name: doc.name,
        specialty: doc.specialty,
        avgConsultMinutes: doc.avgConsultMinutes,
        isActive: doc.isActive,
        photoUrl: url,
      });

      return { url, key, ok: true as const };
    },

    /** The owner's photo of a reception login, kept with their details. */
    async staffPhoto(staff: StaffRecord, staffId: string, data: string) {
      if (staff.role !== "owner") throw new AppError(403, "Only the clinic owner can update staff photos");
      const clinicId = clinicOf(staff);
      const person = await findStaffById(staffId);
      if (!person || person.clinicId !== clinicId || person.deletedAt || (person.role !== "receptionist" && person.role !== "collector")) {
        throw new AppError(404, "Login not found");
      }
      const { buffer, type: mimeType } = decodeImageUpload(data);
      // Stored beside doctor photos, under a "staff-" folder of the clinic.
      const { url, key } = await storage.uploadDoctorPhoto(clinicId, `staff-${staffId}`, buffer, mimeType);
      if (!(await setStaffPhoto(staffId, url))) throw new AppError(400, "Save their details first, then add a photo.");
      return { url, key, ok: true as const };
    },

    async presign(staff: StaffRecord, body: { target: UploadTarget; doctorId?: string; extension?: string }) {
      const clinicId = clinicOf(staff);
      // A doctor photo always belongs to one doctor; a doctor login can only mean their own.
      const doctorId = body.target === "doctor_photo" ? (body.doctorId ?? (staff.role === "doctor" ? staff.doctorId ?? undefined : undefined)) : body.doctorId;
      if (body.target === "doctor_photo") {
        if (!doctorId) throw new AppError(400, "Choose the doctor this photo is for");
        if (staff.role === "doctor" && staff.doctorId !== doctorId) {
          throw new AppError(403, "You can only update your own photo");
        }
        if (staff.role !== "owner" && staff.role !== "doctor" && staff.role !== "superadmin") {
          throw new AppError(403, "Ask the clinic owner to update images");
        }
      } else if (staff.role === "doctor") {
        throw new AppError(403, "Ask the front desk to update images");
      }
      if (!contentTypeForExtension(body.extension ?? "jpg")) {
        throw new AppError(400, "Upload a JPEG, PNG, WebP, or GIF image");
      }

      if (body.target === "doctor_photo" && doctorId) {
        const doc = await findDoctor(clinicId, doctorId);
        if (!doc) throw new AppError(404, "Doctor not found in your clinic");
      }

      return storage.getPresignedUploadUrl(clinicId, body.target, doctorId, body.extension || "jpg");
    },
  };
}
