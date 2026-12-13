import type { StaffRecord } from "../../domain.ts";
import type { createDoctorService } from "../../services/clinic/doctor.service.ts";

type DoctorService = ReturnType<typeof createDoctorService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createDoctorController(doctors: DoctorService, actor: ActorFn) {
  return {
    listDoctors: async (header: string | undefined) => doctors.list(await actor(header)),
    enforcePlanSeats: async (header: string | undefined, body: { keepActiveIds: string[] }) =>
      doctors.enforcePlanSeats(await actor(header), body.keepActiveIds),
    createDoctor: async (
      header: string | undefined,
      body: {
        name: string;
        email?: string | null;
        self?: boolean;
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
        photoUrl?: string | null;
      },
    ) => doctors.create(await actor(header), body),
    updateDoctor: async (
      header: string | undefined,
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
        photoUrl?: string | null;
      },
    ) => doctors.update(await actor(header), doctorId, body),
    saveSchedule: async (
      header: string | undefined,
      doctorId: string,
      rows: Array<{ weekday: number; startTime: string; endTime: string; maxTokens: number }>,
    ) => doctors.saveSchedule(await actor(header), doctorId, rows),
    setDuty: async (header: string | undefined, doctorId: string, onDuty: boolean) =>
      doctors.setDuty(await actor(header), doctorId, onDuty),
    addLeave: async (header: string | undefined, doctorId: string, leaveDate: string, reason: string | null) =>
      doctors.addLeave(await actor(header), doctorId, leaveDate, reason),
    leaveImpact: async (header: string | undefined, doctorId: string, leaveDates: string[]) =>
      doctors.leaveImpact(await actor(header), doctorId, leaveDates),
    addLeaves: async (header: string | undefined, doctorId: string, leaveDates: string[], reason: string | null) =>
      doctors.addLeaves(await actor(header), doctorId, leaveDates, reason),
    deleteLeave: async (header: string | undefined, doctorId: string, leaveDate: string) =>
      doctors.deleteLeave(await actor(header), doctorId, leaveDate),
    deleteDoctor: async (header: string | undefined, doctorId: string) =>
      doctors.remove(await actor(header), doctorId),
  };
}
