import type { ClinicPlan, StaffRecord } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";

export function createBillingService() {
  return {
    async subscribe(_staff: StaffRecord, _plan: ClinicPlan) {
      throw new AppError(403, "Plan changes are approved by ClinicTurn. Ask from Settings.");
    },
  };
}
