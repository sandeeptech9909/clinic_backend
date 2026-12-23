import type { StaffRecord } from "../../domain.ts";
import { requireSuperadmin, type createAdminClinicService } from "../../services/admin/admin-clinic.service.ts";
import { checkWhatsAppNumber } from "../../services/clinic/whatsapp-connection.service.ts";

type AdminClinicService = ReturnType<typeof createAdminClinicService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminClinicController(adminClinic: AdminClinicService, actor: ActorFn) {
  return {
    adminClinics: async (header: string | undefined) => adminClinic.clinics(await actor(header)),
    adminDoctors: async (header: string | undefined) => adminClinic.doctors(await actor(header)),
    adminStaff: async (header: string | undefined) => adminClinic.staffDirectory(await actor(header)),
    adminClinic: async (header: string | undefined, clinicId: string) => adminClinic.clinic(await actor(header), clinicId),
    resendOwnerInvite: async (header: string | undefined, clinicId: string) =>
      adminClinic.resendOwnerInvite(await actor(header), clinicId),
    createClinic: async (
      header: string | undefined,
      body: {
        clinicName: string;
        slug: string;
        address: string | null;
        location?: { addressLine: string; city: string; state: string; pincode: string };
        phone: string | null;
        plan?: "solo" | "starter" | "pro" | "enterprise";
        billingMonths?: 1 | 12;
        startProTrial?: boolean;
        kind?: "clinic" | "lab" | "dental_lab";
        labAccess?: "trial" | "free" | "paid";
        freeMonths?: number;
        gstin?: string | null;
        upiId?: string | null;
        status?: "active" | "inactive" | "suspended";
        statusReason?: string | null;
        ownerName: string;
        ownerEmail: string;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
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
        location?: { addressLine: string; city: string; state: string; pincode: string };
        phone: string | null;
        turnAlertAhead: number;
        plan?: "solo" | "starter" | "pro" | "enterprise";
        status?: "active" | "inactive" | "suspended";
        statusReason?: string | null;
        billingMonths?: 1 | 12;
        googleMapsUrl?: string | null;
        googleReviewUrl?: string | null;
        operatingHours?: string | null;
        facilities?: string | null;
        emergencyPhone?: string | null;
        whatsappChannelType?: "shared" | "dedicated";
        whatsappPhoneNumberId?: string | null;
        whatsappBusinessAccountId?: string | null;
        whatsappDisplayPhone?: string | null;
        country?: "IN";
        currency?: "INR";
        currencySymbol?: string;
        dateFormat?: "DD/MM/YYYY";
        timezone?: string;
        phoneCountryCode?: string;
      },
    ) => adminClinic.updateClinic(await actor(header), clinicId, body),
    acceptPlanRequest: async (header: string | undefined, clinicId: string, billingMonths: 1 | 12) =>
      adminClinic.acceptPlanRequest(await actor(header), clinicId, billingMonths),
    approvePlan: async (
      header: string | undefined,
      clinicId: string,
      body: { plan: "solo" | "starter" | "pro" | "enterprise"; billingMonths: 1 | 12 },
    ) => adminClinic.approvePlan(await actor(header), clinicId, body),
    approveAccess: async (header: string | undefined, clinicId: string) =>
      adminClinic.approveAccess(await actor(header), clinicId),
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
        email?: string | null;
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
    archiveClinic: async (header: string | undefined, clinicId: string, reason: string) =>
      adminClinic.archiveClinic(await actor(header), clinicId, reason),
    restoreClinic: async (header: string | undefined, clinicId: string) =>
      adminClinic.restoreArchivedClinic(await actor(header), clinicId),
    destroyClinic: async (header: string | undefined, clinicId: string, confirmName: string) =>
      adminClinic.destroyClinic(await actor(header), clinicId, confirmName),
    archiveDoctor: async (header: string | undefined, clinicId: string, doctorId: string) =>
      adminClinic.archiveDoctor(await actor(header), clinicId, doctorId),
    restoreDoctor: async (header: string | undefined, clinicId: string, doctorId: string) =>
      adminClinic.restoreArchivedDoctor(await actor(header), clinicId, doctorId),
    destroyDoctor: async (header: string | undefined, clinicId: string, doctorId: string) =>
      adminClinic.destroyDoctor(await actor(header), clinicId, doctorId),
    archiveStaff: async (header: string | undefined, clinicId: string, staffId: string) =>
      adminClinic.archiveStaff(await actor(header), clinicId, staffId),
    destroyStaff: async (header: string | undefined, clinicId: string, staffId: string) =>
      adminClinic.destroyStaff(await actor(header), clinicId, staffId),
    restoreStaff: async (header: string | undefined, clinicId: string, staffId: string) =>
      adminClinic.restoreArchivedStaff(await actor(header), clinicId, staffId),
    resetStaffPassword: async (header: string | undefined, clinicId: string, staffId: string) =>
      adminClinic.resetStaffPassword(await actor(header), clinicId, staffId),
    /** Support sets up a clinic's own number: the same Meta check the owner's wizard runs. */
    checkWhatsApp: async (header: string | undefined, body: { phoneNumberId: string; businessAccountId?: string }) => {
      requireSuperadmin(await actor(header));
      return checkWhatsAppNumber(body.phoneNumberId, body.businessAccountId);
    },
  };
}
