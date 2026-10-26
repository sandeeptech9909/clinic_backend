import type { StaffRecord } from "../../domain.ts";
import type { createAdminClinicService } from "../../services/admin/admin-clinic.service.ts";

type AdminClinicService = ReturnType<typeof createAdminClinicService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminClinicController(adminClinic: AdminClinicService, actor: ActorFn) {
  return {
    adminClinics: async (header: string | undefined) => adminClinic.clinics(await actor(header)),
    adminDoctors: async (header: string | undefined) => adminClinic.doctors(await actor(header)),
    adminClinic: async (header: string | undefined, clinicId: string) => adminClinic.clinic(await actor(header), clinicId),
    createClinic: async (
      header: string | undefined,
      body: {
        clinicName: string;
        slug: string;
        address: string | null;
        phone: string | null;
        plan?: "starter" | "pro" | "enterprise";
        status?: "active" | "inactive" | "suspended";
        statusReason?: string | null;
        ownerName: string;
        ownerEmail: string;
        ownerPassword: string;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        country?: "IN" | "US";
        currency?: "INR" | "USD";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY" | "MM/DD/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
      },
    ) => adminClinic.createClinic(await actor(header), body),
    adminUpdateClinic: async (
      header: string | undefined,
      clinicId: string,
      body: {
        name: string;
        address: string | null;
        phone: string | null;
        turnAlertAhead: number;
        plan?: "starter" | "pro" | "enterprise";
        status?: "active" | "inactive" | "suspended";
        statusReason?: string | null;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        country?: "IN" | "US";
        currency?: "INR" | "USD";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY" | "MM/DD/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
      },
    ) => adminClinic.updateClinic(await actor(header), clinicId, body),
    acceptPlanRequest: async (header: string | undefined, clinicId: string) =>
      adminClinic.acceptPlanRequest(await actor(header), clinicId),
    declinePlanRequest: async (header: string | undefined, clinicId: string) =>
      adminClinic.declinePlanRequest(await actor(header), clinicId),
    adminCreateStaff: async (
      header: string | undefined,
      clinicId: string,
      body: {
        name: string;
        email: string;
        password: string;
        role: "owner" | "receptionist" | "doctor";
        specialty: string | null;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
      },
    ) => adminClinic.createStaff(await actor(header), clinicId, body),
    adminUpdateDoctor: async (
      header: string | undefined,
      clinicId: string,
      doctorId: string,
      body: {
        name: string;
        specialty: string | null;
        avgConsultMinutes: number;
        isActive: boolean;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
      },
    ) => adminClinic.updateDoctor(await actor(header), clinicId, doctorId, body),
    adminCreateDoctor: async (
      header: string | undefined,
      clinicId: string,
      body: {
        name: string;
        specialty: string | null;
        avgConsultMinutes: number;
        whatsappPhone?: string | null;
        qualification?: string | null;
        experienceYears?: number | null;
        registrationNumber?: string | null;
        consultationFee?: number | null;
        followUpFee?: number | null;
        roomNumber?: string | null;
        bio?: string | null;
      },
    ) => adminClinic.createDoctor(await actor(header), clinicId, body),
    adminSaveDoctorSchedule: async (
      header: string | undefined,
      clinicId: string,
      doctorId: string,
      rows: Array<{ weekday: number; startTime: string; endTime: string; maxTokens: number }>,
    ) => adminClinic.saveDoctorSchedule(await actor(header), clinicId, doctorId, rows),
    adminAddDoctorLeave: async (
      header: string | undefined,
      clinicId: string,
      doctorId: string,
      body: { leaveDate: string; reason: string | null },
    ) => adminClinic.addDoctorLeave(await actor(header), clinicId, doctorId, body.leaveDate, body.reason),
    adminDeleteDoctorLeave: async (
      header: string | undefined,
      clinicId: string,
      doctorId: string,
      leaveDate: string,
    ) => adminClinic.deleteDoctorLeave(await actor(header), clinicId, doctorId, leaveDate),
  };
}
