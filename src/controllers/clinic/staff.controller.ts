import type { StaffRecord } from "../../domain.ts";
import type { createStaffService } from "../../services/clinic/staff.service.ts";
import type { StaffProfileInput } from "../../lib/staff-profile.ts";

type StaffService = ReturnType<typeof createStaffService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createStaffController(staff: StaffService, actor: ActorFn) {
  return {
    listReceptionists: async (header: string | undefined) => ({
      staff: await staff.list(await actor(header)),
    }),
    createReceptionist: async (
      header: string | undefined,
      body: { name: string; email: string; password: string; role?: "receptionist" | "collector"; profile?: StaffProfileInput | null },
    ) => staff.createReceptionist(await actor(header), body),
    resetLogin: async (header: string | undefined, staffId: string) => staff.resetLogin(await actor(header), staffId),
    update: async (header: string | undefined, staffId: string, body: { name: string; email: string; profile: StaffProfileInput }) =>
      staff.updateReceptionist(await actor(header), staffId, body),
    remove: async (header: string | undefined, staffId: string) => staff.removeReceptionist(await actor(header), staffId),
    access: async (header: string | undefined) => staff.access(await actor(header)),
    setRoleAccess: async (header: string | undefined, role: "receptionist" | "doctor", permissions: string[] | null) =>
      staff.setRoleAccess(await actor(header), role, permissions),
    setPermissions: async (header: string | undefined, staffId: string, permissions: string[] | null) =>
      staff.setPermissions(await actor(header), staffId, permissions),
  };
}
