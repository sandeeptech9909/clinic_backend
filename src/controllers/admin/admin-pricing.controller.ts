import type { StaffRecord } from "../../domain.ts";
import type { PricingRecord } from "../../repositories/pricing.repository.ts";
import type { createPricingService } from "../../services/pricing/pricing.service.ts";

type PricingService = ReturnType<typeof createPricingService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminPricingController(pricing: PricingService, actor: ActorFn) {
  return {
    get: async (header: string | undefined) => pricing.forAdmin(await actor(header)),
    update: async (
      header: string | undefined,
      body: {
        plans: PricingRecord["plans"];
        labPlans?: PricingRecord["plans"];
        packs: PricingRecord["packs"];
        marketingCredits: number;
        extraSeats?: PricingRecord["extraSeats"];
        metaAlerts?: PricingRecord["metaAlerts"];
      },
    ) => pricing.update(await actor(header), body),
    reset: async (header: string | undefined) => pricing.resetToDefaults(await actor(header)),
  };
}
