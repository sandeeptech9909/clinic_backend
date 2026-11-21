import type { BillingPeriodMonths, ClinicPlan, SeatCounts, StaffRecord } from "../../domain.ts";
import type { createAuthService } from "../../services/clinic/auth.service.ts";
import type { createBillingService } from "../../services/clinic/billing.service.ts";
import type { createPaymentService } from "../../services/clinic/payment.service.ts";

type BillingService = ReturnType<typeof createBillingService>;
type PaymentService = ReturnType<typeof createPaymentService>;
type AuthService = ReturnType<typeof createAuthService>;
type ActorFn = (header: string | undefined) => Promise<StaffRecord>;

export function createBillingController(billing: BillingService, payments: PaymentService, auth: AuthService, actor: ActorFn) {
  return {
    subscribe: async (header: string | undefined, plan: ClinicPlan) => {
      const staff = await actor(header);
      await billing.subscribe(staff, plan);
      return auth.settings(staff);
    },
    paymentLink: async (header: string | undefined, plan: ClinicPlan, months: BillingPeriodMonths, returnTo?: "onboarding" | "login") =>
      payments.paymentLink(await actor(header), plan, months, returnTo),
    razorpayWebhook: (event: unknown) => payments.handleWebhook(event),
    seats: async (header: string | undefined) => payments.seatSummary(await actor(header)),
    changeSeats: async (header: string | undefined, wanted: Partial<SeatCounts>) => payments.changeSeats(await actor(header), wanted),
  };
}
