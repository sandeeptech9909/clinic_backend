import { z } from "zod/v4";

export const scheduleSchema = z.object({
  id: z.string(),
  doctorId: z.string(),
  weekday: z.number(),
  startTime: z.string(),
  endTime: z.string(),
  maxTokens: z.number(),
});

export const leaveSchema = z.object({
  id: z.string(),
  doctorId: z.string(),
  leaveDate: z.string(),
  reason: z.string().nullable(),
});

export const doctorSchema = z.object({
  id: z.string(),
  name: z.string(),
  specialty: z.string().nullable(),
  avgConsultMinutes: z.number(),
  isActive: z.boolean(),
  onDuty: z.boolean().default(true),
  staffId: z.string().nullable(),
  whatsappPhone: z.string().nullable().optional(),
  qualification: z.string().nullable().optional(),
  experienceYears: z.number().nullable().optional(),
  registrationNumber: z.string().nullable().optional(),
  consultationFee: z.number().nullable().optional(),
  followUpFee: z.number().nullable().optional(),
  payoutSharePercent: z.number().nullable().optional().catch(null),
  labCounter: z.enum(["visit", "home"]).nullable().optional().catch(null),
  roomNumber: z.string().nullable().optional(),
  bio: z.string().nullable().optional(),
  photoUrl: z.string().nullable().optional(),
  schedules: z.array(scheduleSchema),
  leaves: z.array(leaveSchema),
});

export const doctorsResponseSchema = z.array(doctorSchema);
