import { safeEqual } from "../../lib/crypto.ts";
import { AppError } from "../../lib/errors.ts";
import type { createCronService } from "../../services/cron/cron.service.ts";

type CronService = ReturnType<typeof createCronService>;

export function createCronController(cron: CronService, cronSecret: string) {
  return {
    reminders: async (header: string | undefined) => {
      if (!header || !safeEqual(header, `Bearer ${cronSecret}`)) throw new AppError(401, "Unauthorized");
      return cron.run();
    },
  };
}
