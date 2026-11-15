import { z } from "zod/v4";

/** A clinic's weekly hours, as the owner (or ClinicTurn support) saves them. */
export const clinicWeeklyHoursSchema = z
  .array(
    z.object({
      weekday: z.number().int().min(0).max(6),
      closed: z.boolean(),
      open24Hours: z.boolean().optional().default(false),
      openTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      closeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      shifts: z
        .array(
          z.object({
            openTime: z.string().regex(/^\d{2}:\d{2}$/),
            closeTime: z.string().regex(/^\d{2}:\d{2}$/),
          }),
        )
        .optional()
        .default([]),
    }),
  );

/** Closed days and special hours on given dates. */
export const clinicHolidaysSchema = z
  .array(
    z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      closed: z.boolean(),
      open24Hours: z.boolean().optional().default(false),
      openTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      closeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      label: z.string().max(80).optional(),
      shifts: z
        .array(
          z.object({
            openTime: z.string().regex(/^\d{2}:\d{2}$/),
            closeTime: z.string().regex(/^\d{2}:\d{2}$/),
          }),
        )
        .optional()
        .default([]),
    }),
  );
