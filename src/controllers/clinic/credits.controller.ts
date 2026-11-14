import type { CreditPackId, StaffRecord } from "../../domain.ts";
import type { createCreditService } from "../../services/clinic/credit.service.ts";

type CreditService = ReturnType<typeof createCreditService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createCreditsController(credits: CreditService, actor: ActorFn) {
  return {
    summary: async (header: string | undefined) => credits.forClinic(await actor(header)),
    buy: async (header: string | undefined, body: { packId?: CreditPackId; credits?: number }) =>
      credits.buy(await actor(header), body),
  };
}
