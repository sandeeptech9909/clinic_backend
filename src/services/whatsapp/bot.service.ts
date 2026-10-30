import { CONSENT_TEXT, PLAN_LIMITS } from "../../domain.ts";
import { AppError } from "../../lib/errors.ts";
import { addDays, formatClinicDate, getClinicToday, isValidIsoDate, kolkataToday } from "../../lib/dates.ts";
import { toE164FromWhatsApp } from "../../lib/phone.ts";
import { activeAppointmentsForPhone, findAppointment } from "../../repositories/appointment.repository.ts";
import {
  findClinicById,
  findClinicByPhone,
  findClinicBySlug,
  findClinicByWhatsappPhoneNumberId,
  type ClinicRecord,
} from "../../repositories/clinic.repository.ts";
import { findConversation, findConversationByPhone, saveConversation } from "../../repositories/conversation.repository.ts";
import { listDoctors } from "../../repositories/doctor.repository.ts";
import { claimInbound, releaseInbound } from "../../repositories/message.repository.ts";
import type { createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "./notification.service.ts";

type BookingService = ReturnType<typeof createBookingService>;
type Context = Record<string, string>;

export function createBotService(booking: BookingService, notifications: NotificationService) {
  return {
    async handle(
      phoneInput: string,
      text: string,
      waMessageId: string,
      metadata?: { phoneNumberId?: string; displayPhoneNumber?: string },
    ) {
      let phone: string;
      try {
        phone = toE164FromWhatsApp(phoneInput);
      } catch {
        // A sender we cannot normalise cannot be answered. Acknowledge so Meta does not retry.
        return "";
      }
      const clinic = await resolveClinic(phone, text, metadata);
      if (!clinic) {
        return "Send BOOK and the clinic code. Example: BOOK city-clinic";
      }
      if (!(await claimInbound({ clinicId: clinic.id, waMessageId }))) {
        return "";
      }
      try {
        const reply = await replyFor(booking, clinic, phone, text.trim().slice(0, 500));
        if (reply) {
          await notifications.queueText({ clinicId: clinic.id, to: phone, text: reply });
          await notifications.deliverQueued(clinic.id);
        }
        return reply;
      } catch (error) {
        // Release the claim so Meta's retry of this same message is handled instead of dropped.
        await releaseInbound(waMessageId);
        throw error;
      }
    },
  };
}

async function resolveClinic(
  phone: string,
  text: string,
  metadata?: { phoneNumberId?: string; displayPhoneNumber?: string },
): Promise<ClinicRecord | undefined> {
  if (metadata?.phoneNumberId) {
    const byId = await findClinicByWhatsappPhoneNumberId(metadata.phoneNumberId);
    if (byId) return byId;
  }
  if (metadata?.displayPhoneNumber) {
    const byDisplay = await findClinicByPhone(metadata.displayPhoneNumber);
    if (byDisplay) return byDisplay;
  }
  const match = text.match(/^BOOK\s+([a-z0-9-]+)/i);
  if (match?.[1]) return findClinicBySlug(match[1].toLowerCase());

  const existing = await findConversationByPhone(phone);
  // Mid-booking replies (day/doctor/name) must stick to the open conversation.
  // Idle START chats fall through so a single open visit can route correctly across clinics.
  if (existing && existing.state !== "START") {
    return findClinicById(existing.clinicId);
  }

  const active = await activeAppointmentsForPhone(phone);
  const clinicIds = [...new Set(active.map((row) => row.clinicId))];
  if (clinicIds.length === 1) return findClinicById(clinicIds[0]);
  if (existing) return findClinicById(existing.clinicId);
  return undefined;
}

async function replyFor(booking: BookingService, clinic: ClinicRecord, phone: string, text: string) {
  if (clinic.status && clinic.status !== "active") {
    const statusMsg = clinic.status === "suspended" ? "temporarily suspended" : "currently inactive";
    const reason = clinic.statusReason ? `\nReason: ${clinic.statusReason}` : "";
    return `*${clinic.name}*\n\nNotice: This clinic is ${statusMsg}.${reason}\n\nPlease reach out directly to clinic reception.`;
  }
  const keyword = text.toLowerCase();
  if (keyword === "menu" || keyword.startsWith("book ")) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return startMenu(clinic, phone, booking);
  }
  if (keyword === "status") return statusReply(clinic, phone);
  if (keyword === "cancel") return cancelReply(booking, clinic, phone);
  if (keyword === "change") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "CHANGE_DAY", context: {} });
    return "Reply with the new date as YYYY-MM-DD.";
  }
  if (keyword === "rejoin") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return startMenu(clinic, phone, booking);
  }

  const conversation = await freshConversation(clinic.id, phone);
  const state = conversation?.state ?? "START";
  const context = conversation?.context ?? {};

  // The FAQ and rating shortcuts only apply outside a booking conversation. Inside one, replies such
  // as "1", "4", or a patient name that contains a keyword belong to the current question.
  if (state === "START") {
    const faqReply = await faqFor(clinic, text);
    if (faqReply) return faqReply;
  }

  if (state === "CHANGE_DAY") {
    const active = await activeForClinic(clinic.id, phone);
    const appointment = active[0];
    if (!appointment) return "You have no active visit to change.";
    if (!isValidIsoDate(text)) return "Reply with the new date as YYYY-MM-DD.";
    try {
      await booking.reschedule(clinic.id, appointment.id, text);
      await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
      return `Your visit is moved to ${text}. A new token confirmation is on the way.`;
    } catch (error) {
      return error instanceof AppError ? error.message : "That day is not available.";
    }
  }

  if (state === "START") return startMenu(clinic, phone, booking);
  if (state === "CHOOSE_DOCTOR") return chooseDoctor(booking, clinic, phone, text, context);
  if (state === "CHOOSE_DAY") return chooseDay(booking, clinic, phone, text, context);
  if (state === "ASK_NAME") return askName(clinic, phone, text, context);
  if (state === "ASK_GENDER") return askGender(clinic, phone, text, context);
  if (state === "ASK_AGE") return askAge(clinic, phone, text, context);
  if (state === "ASK_GUARDIAN") return askGuardian(clinic, phone, text, context);
  if (state === "CONSENT") return confirmConsent(booking, clinic, phone, text, context);
  return startMenu(clinic, phone, booking);
}

async function faqFor(clinic: ClinicRecord, text: string): Promise<string | undefined> {
  if (/\b(location|address|kahan|where|map|maps|direction|directions|pincode|landmark)\b/i.test(text)) {
    return addressReply(clinic);
  }
  if (/\b(timing|timings|hours|time|schedule|open|close|khula|band|kab|sunday)\b/i.test(text)) {
    return timingReply(clinic);
  }
  if (/\b(fee|fees|charge|charges|cost|price|kitna|paisa|rate)\b/i.test(text)) {
    return feesReply(clinic);
  }
  if (/\b(doctor|doctors|specialist|specialty|specialties|qualification)\b/i.test(text)) {
    return doctorsListReply(clinic);
  }
  if (/\b(review|rating|feedback|google|rate)\b/i.test(text)) {
    return reviewReply(clinic);
  }
  if (/\b(facility|facilities|parking|wheelchair|pharmacy|lab)\b/i.test(text)) {
    return facilitiesReply(clinic);
  }

  // 5-Star Reputation Engine: Smart Rating Filter
  const trimmed = text.trim();
  if (/^(5|4|\*{4,5}|⭐{4,5}|5\s*stars?|4\s*stars?)$/i.test(trimmed)) {
    const reviewUrl =
      PLAN_LIMITS[clinic.plan || "starter"].allowGoogleReview ? clinic.googleReviewUrl : null;
    if (reviewUrl) {
      return `🌟 *Thank you so much for your 5-Star Rating!*\n\nOur doctors and medical team are delighted to hear about your experience. Could you please take 15 seconds to share your kind review on our official Google Maps listing? It means the world to our clinic:\n\n👉 ${reviewUrl}\n\n_Thank you for trusting ${clinic.name}!_`;
    }
    return `🌟 *Thank you so much for your 5-Star Rating!*\n\nWe truly appreciate your trust and support. Wish you and your family good health!`;
  }
  if (/^(1|2|3|\*{1,3}|⭐{1,3}|1\s*stars?|2\s*stars?|3\s*stars?)$/i.test(trimmed)) {
    return `🙏 *Thank you for sharing your feedback with us.*\n\nWe sincerely apologize that your visit did not meet the standard of excellence we strive for. Your remarks have been forwarded directly to our Clinic Management & Patient Relations desk.\n\nA senior manager from ${clinic.name} will reach out to understand your concern and make things right. You can also reach our desk directly at ${clinic.phone || "the front counter"}.`;
  }

  return undefined;
}

async function startMenu(clinic: ClinicRecord, phone: string, booking: BookingService) {
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  if (doctors.length === 1) {
    const doctor = doctors[0];
    if (!doctor) return "No doctor is available.";
    await saveConversation({
      clinicId: clinic.id,
      phoneE164: phone,
      state: "CHOOSE_DAY",
      context: { doctorId: doctor.id },
    });
    return await dayPrompt(booking, clinic.id, doctor.id, doctor.name);
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "CHOOSE_DOCTOR", context: {} });
  const lines = doctors.map((doctor, index) => `${index + 1} ${doctor.name}`);
  return `Choose a doctor:\n${lines.join("\n")}`;
}

async function chooseDoctor(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context) {
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  const index = Number(text) - 1;
  const doctor = doctors[index];
  if (!doctor) return `Reply with a number from 1 to ${doctors.length}.`;
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CHOOSE_DAY",
    context: { ...context, doctorId: doctor.id },
  });
  return await dayPrompt(booking, clinic.id, doctor.id, doctor.name);
}

async function chooseDay(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context) {
  const doctorId = context.doctorId;
  if (!doctorId) return startMenu(clinic, phone, booking);
  const days = await booking.getAvailableDays(clinic.id, doctorId);
  const normalized = text.toLowerCase();
  const today = getClinicToday(clinic.timezone);
  const selected = normalized === "today" ? today : normalized === "tomorrow" ? addDays(today, 1) : text;
  if (!days.some((day) => day.date === selected)) {
    return `${await dayPrompt(booking, clinic.id, doctorId, "the doctor")}\nThat day is not open.`;
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_NAME",
    context: { ...context, visitDate: selected },
  });
  return "What is the patient's name?";
}

async function askName(clinic: ClinicRecord, phone: string, text: string, context: Context) {
  if (text.trim().length < 2) return "Please send the patient's name.";
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_GENDER",
    context: { ...context, name: text.trim().slice(0, 120) },
  });
  return "What is the patient's gender?\nReply:\n1 for Male\n2 for Female\n3 for Other";
}

async function askGender(clinic: ClinicRecord, phone: string, text: string, context: Context) {
  const clean = text.trim().toLowerCase();
  let gender: "male" | "female" | "other" = "other";
  if (clean === "1" || clean.startsWith("m")) gender = "male";
  else if (clean === "2" || clean.startsWith("f")) gender = "female";
  else if (clean === "3" || clean.startsWith("o")) gender = "other";
  else return "Please reply with:\n1 for Male\n2 for Female\n3 for Other";

  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_AGE",
    context: { ...context, gender },
  });
  return "What is the patient's age?";
}

async function askAge(clinic: ClinicRecord, phone: string, text: string, context: Context) {
  const age = Number(text);
  if (!Number.isInteger(age) || age < 0 || age > 120) return "Reply with an age from 0 to 120.";
  if (age < 18) {
    await saveConversation({
      clinicId: clinic.id,
      phoneE164: phone,
      state: "ASK_GUARDIAN",
      context: { ...context, age: String(age) },
    });
    return "A parent or guardian must book for a patient under 18. What is their name?";
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: { ...context, age: String(age) },
  });
  return CONSENT_TEXT;
}

async function askGuardian(clinic: ClinicRecord, phone: string, text: string, context: Context) {
  if (text.trim().length < 2) return "Please send the guardian's name.";
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: { ...context, guardianName: text.trim() },
  });
  return CONSENT_TEXT;
}

async function confirmConsent(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context) {
  if (text.toLowerCase() !== "yes") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return "No problem. Nothing was saved. Reply menu when you want to start again.";
  }
  const doctorId = context.doctorId;
  const visitDate = context.visitDate;
  const name = context.name;
  const gender = (context.gender as "male" | "female" | "other") || null;
  const age = Number(context.age);
  if (!doctorId || !visitDate || !name || Number.isNaN(age)) return startMenu(clinic, phone, booking);
  try {
    await booking.book({
      clinicId: clinic.id,
      doctorId,
      visitDate,
      name,
      gender,
      phone,
      age,
      guardianName: context.guardianName ?? null,
      source: "whatsapp",
      consent: true,
    });
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return "Confirmed. Your token message is on the way.";
  } catch (error) {
    return error instanceof AppError ? error.message : "The booking could not be saved.";
  }
}

async function statusReply(clinic: ClinicRecord, phone: string) {
  const active = await activeForClinic(clinic.id, phone);
  const appointment = active[0];
  if (!appointment) return "You have no active visit.";
  const formattedDate = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
  return `${appointment.doctorName} on ${formattedDate}. Token ${appointment.tokenNo}. Status: ${appointment.status}.`;
}

async function cancelReply(booking: BookingService, clinic: ClinicRecord, phone: string) {
  const active = await activeForClinic(clinic.id, phone);
  const appointment = active[0];
  if (!appointment) return "You have no active visit to cancel.";
  try {
    await booking.cancel(clinic.id, appointment.id);
  } catch (error) {
    return error instanceof AppError ? error.message : "The visit could not be cancelled.";
  }
  return `Token ${appointment.tokenNo} is cancelled.`;
}

async function dayPrompt(booking: BookingService, clinicId: string, doctorId: string, doctorName: string) {
  const clinic = await findClinicById(clinicId);
  const days = (await booking.getAvailableDays(clinicId, doctorId)).slice(0, 5);
  const list = days.map((day) => day.date).join(", ");
  const fallbackToday = clinic ? getClinicToday(clinic.timezone) : kolkataToday();
  return `${doctorName} is open on: ${list || "no upcoming day"}. Reply today, tomorrow, or a date like ${days[0]?.date ?? fallbackToday}.`;
}

async function activeForClinic(clinicId: string, phone: string) {
  return (await activeAppointmentsForPhone(phone)).filter((appointment) => appointment.clinicId === clinicId);
}

async function freshConversation(clinicId: string, phone: string) {
  const conversation = await findConversation(clinicId, phone);
  if (!conversation) return undefined;
  const ageMs = Date.now() - new Date(conversation.updatedAt).getTime();
  if (ageMs > 30 * 60 * 1000) return undefined;
  return conversation;
}

export function loadBookedAppointment(clinicId: string, appointmentId: string) {
  return findAppointment(clinicId, appointmentId);
}

async function addressReply(clinic: ClinicRecord) {
  const parts: string[] = [`📍 *${clinic.name} Location & Directions:*`];
  if (clinic.address) {
    parts.push(`\n🏢 *Address:*\n${clinic.address}`);
  }
  if (clinic.googleMapsUrl) {
    parts.push(`\n🗺️ *Google Maps Navigation Link:*\n${clinic.googleMapsUrl}`);
  }
  if (clinic.emergencyPhone) {
    parts.push(`\n📞 *Reception / Emergency:*\n${clinic.emergencyPhone}`);
  }
  parts.push("\nReply *MENU* to book a token or check appointment status.");
  return parts.join("\n");
}

async function timingReply(clinic: ClinicRecord) {
  const parts: string[] = [`🕒 *${clinic.name} Operating Timings:*`];
  if (clinic.operatingHours) {
    parts.push(`\n${clinic.operatingHours}`);
  } else {
    parts.push("\nMonday - Saturday: 09:00 AM - 01:00 PM & 05:00 PM - 09:00 PM\nSunday: Open for emergency / prior bookings");
  }
  parts.push("\nReply *MENU* to book an appointment token.");
  return parts.join("\n");
}

async function feesReply(clinic: ClinicRecord) {
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = clinic.currencySymbol || (clinic.currency === "USD" ? "$" : "₹");
  const parts: string[] = [`💳 *${clinic.name} Consultation & Fee Structure:*`];
  if (doctors.length === 0) {
    parts.push("\nPlease contact clinic reception for fee details.");
  } else {
    doctors.forEach((doc) => {
      let feeLine = `\n👨‍⚕️ *${doc.name}* (${doc.specialty || "General"})`;
      if (doc.qualification) feeLine += `\n   🎓 Qualification: ${doc.qualification}`;
      if (doc.consultationFee !== undefined && doc.consultationFee !== null) {
        feeLine += `\n   💵 Consultation: ${sym}${doc.consultationFee}`;
      }
      if (doc.followUpFee !== undefined && doc.followUpFee !== null) {
        feeLine += `\n   🔄 Follow-up Fee: ${sym}${doc.followUpFee}`;
      }
      parts.push(feeLine);
    });
  }
  if (clinic.country === "US") {
    parts.push("\n💡 We accept Cash, Credit/Debit Card, and Apple Pay/Zelle at desk.\nReply *MENU* to book your slot.");
  } else {
    parts.push("\n💡 We accept Cash, UPI (GPay/PhonePe), and QR payment at desk.\nReply *MENU* to book your slot.");
  }
  return parts.join("\n");
}

async function doctorsListReply(clinic: ClinicRecord) {
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = clinic.currencySymbol || (clinic.currency === "USD" ? "$" : "₹");
  const roomLabel = clinic.country === "US" ? "Exam Room" : "OPD Room";
  const parts: string[] = [`🩺 *Doctors Available at ${clinic.name}:*`];
  if (doctors.length === 0) {
    parts.push("\nNo active doctors currently listed.");
  } else {
    doctors.forEach((doc) => {
      let docInfo = `\n• *${doc.name}* - ${doc.specialty || "Specialist"}`;
      if (doc.qualification) docInfo += `\n   Degrees: ${doc.qualification}`;
      if (doc.experienceYears) docInfo += ` | ${doc.experienceYears}+ years exp`;
      if (doc.roomNumber) docInfo += `\n   ${roomLabel}: ${doc.roomNumber}`;
      if (doc.consultationFee) docInfo += ` | Fee: ${sym}${doc.consultationFee}`;
      parts.push(docInfo);
    });
  }
  parts.push("\nReply *MENU* to book an appointment with any doctor.");
  return parts.join("\n");
}

async function reviewReply(clinic: ClinicRecord) {
  const allowReview = PLAN_LIMITS[clinic.plan || "starter"].allowGoogleReview;
  const parts: string[] = [`⭐ *Rate & Review ${clinic.name}:*`];
  parts.push("\nHow was your recent consultation? Reply *5* for Excellent or *1 to 3* for Private Feedback.");
  if (allowReview && clinic.googleReviewUrl) {
    parts.push(`\n👉 *Or tap here to leave a 5-Star Google Review directly:*\n${clinic.googleReviewUrl}`);
  } else {
    parts.push("\nPlease share your feedback with our reception desk. Thank you!");
  }
  return parts.join("\n");
}

async function facilitiesReply(clinic: ClinicRecord) {
  const parts: string[] = [`🏥 *${clinic.name} Facilities & Amenities:*`];
  const list = clinic.facilities ? clinic.facilities.split(",").map((f) => f.trim()).filter(Boolean) : [];
  if (list.length > 0) {
    list.forEach((fac) => {
      parts.push(`  ✅ ${fac}`);
    });
  } else {
    parts.push("  ✅ Air-Conditioned Waiting Lounge\n  ✅ Real-time Smart TV Queue Display\n  ✅ Clean Drinking Water\n  ✅ In-house Pharmacy & Lab Sample Collection\n  ✅ Wheelchair Accessible");
  }
  if (clinic.emergencyPhone) {
    parts.push(`\n📞 Emergency / Reception: ${clinic.emergencyPhone}`);
  }
  parts.push("\nReply *MENU* to book your token.");
  return parts.join("\n");
}
