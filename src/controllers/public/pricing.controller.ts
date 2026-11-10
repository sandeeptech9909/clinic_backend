import type { createPricingService } from "../../services/pricing/pricing.service.ts";

type PricingService = ReturnType<typeof createPricingService>;

export function createPublicPricingController(pricing: PricingService) {
  return {
    current: () => pricing.publicPricing(),
  };
}
