import type { StaffRecord } from "../../domain.ts";
import type { createStaffService } from "../../services/clinic/staff.service.ts";

type StaffService = ReturnType<typeof createStaffService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createStaffController(staff: StaffService, actor: ActorFn) {
  return {
    listReceptionists: async (header: string | undefined) => ({
      staff: await staff.list(await actor(header)),
    }),
    createReceptionist: async (
      header: string | undefined,
      body: { name: string; email: string; password: string; role?: "receptionist" | "collector" },
    ) => staff.createReceptionist(await actor(header), body),
    resetLogin: async (header: string | undefined, staffId: string) => staff.resetLogin(await actor(header), staffId),
  };
}
