import type { StaffRecord } from "../../domain.ts";
import type { createQueueService } from "../../services/clinic/queue.service.ts";
import type { createPatientPrivacyService } from "../../services/clinic/patient-privacy.service.ts";
import type { createPatientHistoryService } from "../../services/clinic/patient-history.service.ts";

type QueueService = ReturnType<typeof createQueueService>;
type PrivacyService = ReturnType<typeof createPatientPrivacyService>;
type HistoryService = ReturnType<typeof createPatientHistoryService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createPatientController(queue: QueueService, actor: ActorFn, privacy: PrivacyService, history: HistoryService) {
  return {
    history: async (header: string | undefined, patientId: string) => history.history(await actor(header), patientId),
    setMedical: async (header: string | undefined, patientId: string, input: Parameters<HistoryService["setMedical"]>[2]) =>
      history.setMedical(await actor(header), patientId, input),
    setVisitNotes: async (header: string | undefined, appointmentId: string, notes: string) =>
      history.setVisitNotes(await actor(header), appointmentId, notes),
    exportPatient: async (header: string | undefined, patientId: string) =>
      privacy.exportPatient(await actor(header), patientId),
    accessLog: async (header: string | undefined, patientId: string) =>
      privacy.accessLog(await actor(header), patientId),
    patients: async (header: string | undefined, query: string) => queue.patients(await actor(header), query),
    patientsPage: async (header: string | undefined, input: Parameters<typeof queue.patientsPage>[1]) =>
      queue.patientsPage(await actor(header), input),
    patientsByPhone: async (header: string | undefined, phone: string) =>
      queue.patientsByPhone(await actor(header), phone),
    patientDetail: async (header: string | undefined, patientId: string) =>
      queue.patientDetail(await actor(header), patientId),
    setRecall: async (header: string | undefined, patientId: string, everyMonths: number | null) =>
      queue.setRecall(await actor(header), patientId, everyMonths),
    revealPhone: async (header: string | undefined, patientId: string) =>
      queue.revealPhone(await actor(header), patientId),
    updateAddress: async (header: string | undefined, patientId: string, address: string | null) =>
      queue.updateAddress(await actor(header), patientId, address),
    createPatient: async (
      header: string | undefined,
      body: {
        firstName?: string;
        lastName?: string;
        name?: string;
        gender?: "male" | "female" | "other" | null;
        phone: string;
        patientId?: string | null;
        forceNewPatient?: boolean;
        age?: number | null;
        address?: string | null;
        guardianName?: string | null;
        birthDate?: string | null;
      },
    ) => queue.createPatient(await actor(header), body),
    removePatient: async (header: string | undefined, patientId: string) =>
      queue.removePatient(await actor(header), patientId),
  };
}
