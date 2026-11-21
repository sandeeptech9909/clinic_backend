import type { StaffRecord } from "../../domain.ts";
import type { createCreditService } from "../../services/clinic/credit.service.ts";
import { createAdminSeatsService } from "../../services/admin/admin-seats.service.ts";

const seats = createAdminSeatsService();
type SeatInput = Parameters<typeof seats.set>[2];

type CreditService = ReturnType<typeof createCreditService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createAdminCreditsController(credits: CreditService, actor: ActorFn) {
  return {
    summary: async (header: string | undefined, clinicId: string) => credits.forAdmin(await actor(header), clinicId),
    grant: async (header: string | undefined, clinicId: string, body: { credits: number; note?: string | null }) =>
      credits.grant(await actor(header), clinicId, body),
    seats: async (header: string | undefined, clinicId: string) => seats.get(await actor(header), clinicId),
    setSeats: async (header: string | undefined, clinicId: string, body: SeatInput) => seats.set(await actor(header), clinicId, body),
  };
}
