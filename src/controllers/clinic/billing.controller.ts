import type { ClinicPlan, StaffRecord } from "../../domain.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";
import type { createBillingService } from "../../services/clinic/billing.service.ts";

type BillingService = ReturnType<typeof createBillingService>;
type AuthService = ReturnType<typeof createAuthService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createBillingController(billing: BillingService, auth: AuthService, actor: ActorFn) {
  return {
    subscribe: async (header: string | undefined, plan: ClinicPlan) => {
      const staff = await actor(header);
      await billing.subscribe(staff, plan);
      return auth.settings(staff);
    },
  };
}
