import type { StaffRecord } from "../../domain.ts";
import type { createAdminAccountService } from "../../services/admin/admin-account.service.ts";

type AdminAccountService = ReturnType<typeof createAdminAccountService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminAccountController(adminAccount: AdminAccountService, actor: ActorFn) {
  return {
    adminAccounts: async (header: string | undefined) => adminAccount.accounts(await actor(header)),
    createSuperadmin: async (header: string | undefined, body: { name: string; email: string; password: string }) =>
      adminAccount.createSuperadmin(await actor(header), body),
  };
}
