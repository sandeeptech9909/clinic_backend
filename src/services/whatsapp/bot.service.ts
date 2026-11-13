import { PLAN_LIMITS } from "../../domain.ts";
import { recordConsent } from "../clinic/patient-privacy.service.ts";
import {
  botKeyword,
  botText,
  dayLabel,
  isBotLanguage,
  isConsent,
  isToday,
  isTomorrow,
  languageRequest,
  parseChoice,
  scriptLanguage,
  type BotLanguage,
} from "../../lib/bot-i18n.ts";
import { AppError } from "../../lib/errors.ts";
import { addDays, formatClinicDate, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { maskPhone, toE164FromWhatsApp } from "../../lib/phone.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import { activeAppointmentsForPhone, findAppointment, latestNoShowForPhone } from "../../repositories/appointment.repository.ts";
import {
  findClinicById,
  findClinicByPhone,
  findClinicBySlug,
  findClinicByWhatsappPhoneNumberId,
  type ClinicRecord,
} from "../../repositories/clinic.repository.ts";
import { findConversation, findConversationByPhone, saveConversation, saveConversationLanguage } from "../../repositories/conversation.repository.ts";
import { findDoctor, findLeave, listDoctors } from "../../repositories/doctor.repository.ts";
import { findPatientsByPhone, hasMessagingOptOut, setMessagingOptOut } from "../../repositories/patient.repository.ts";
import { claimInbound, latestSenderClinic, releaseInbound } from "../../repositories/message.repository.ts";
import type { createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "./notification.service.ts";

type BookingService = ReturnType<typeof createBookingService>;
type Context = Record<string, string>;
/** Plain text, or text with choices the patient can tap. */
type BotReply = string | { prompt: string; options: string[] };

function replyText(reply: BotReply) {
  return typeof reply === "string" ? reply : `${reply.prompt}\n${reply.options.join("\n")}`;
}

function numbered(labels: string[]) {
  return labels.map((label, index) => `${index + 1}. ${label}`);
}

export function createBotService(booking: BookingService, notifications: NotificationService) {
  return {
    async handle(
      phoneInput: string,
      text: string,
      waMessageId: string,
      metadata?: { phoneNumberId?: string; displayPhoneNumber?: string },
      kind: string = "text",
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
        // Nothing reads the webhook response, so this has to be sent for the patient to see it.
        const reply = "Send BOOK and the clinic code to start. Example: BOOK your-clinic-code";
        await notifications.replyUnrouted(phone, reply);
        return reply;
      }
      if (!(await claimInbound({ clinicId: clinic.id, waMessageId, from: phone, body: text.trim() }))) {
        return "";
      }
      try {
        // A voice note, photo, or location cannot answer a booking question. It is logged for the
        // desk and answered, and the conversation state is left as it was.
        let reply: BotReply;
        if (kind === "text") {
          reply = await replyFor(booking, clinic, phone, text.trim().slice(0, 500));
        } else {
          reply = botText(await conversationLanguage(clinic.id, phone)).textOnly;
          await forwardMedia(clinic, phone, kind);
        }
        const full = replyText(reply);
        if (full) {
          await notifications.queueText({
            clinicId: clinic.id,
            to: phone,
            text: full,
            interactive: typeof reply === "string" ? null : reply,
          });
          await notifications.deliverQueued(clinic.id);
        }
        return full;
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

  // These answer a message we sent, and the patient may have no open visit anywhere by now.
  const keyword = botKeyword(text);
  if (keyword === "stop" || keyword === "start" || keyword === "rebook") {
    const senderId = await latestSenderClinic(phone);
    if (senderId) return findClinicById(senderId);
  }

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

async function conversationLanguage(clinicId: string, phone: string): Promise<BotLanguage> {
  const stored = await findConversation(clinicId, phone);
  return isBotLanguage(stored?.language) ? stored.language : "en";
}

function contactSuffix(clinic: ClinicRecord) {
  return clinic.phone ? ` (${clinic.phone})` : "";
}

async function replyFor(booking: BookingService, clinic: ClinicRecord, phone: string, text: string): Promise<BotReply> {
  const stored = await findConversation(clinic.id, phone);
  const keyword = botKeyword(text);
  const asked = languageRequest(text);
  let lang: BotLanguage = isBotLanguage(stored?.language) ? stored.language : "en";
  if (asked) {
    lang = asked;
    await saveConversationLanguage(clinic.id, phone, lang);
  } else if (!stored?.language && (!stored || stored.state === "START")) {
    // Only an idle chat: a Hindi name in the middle of an English booking is just a name.
    const detected = scriptLanguage(text);
    if (detected) {
      lang = detected;
      await saveConversationLanguage(clinic.id, phone, lang);
    }
  }
  const t = botText(lang);

  // An opt-out must work whatever state the clinic is in.
  if (keyword === "stop") {
    await setMessagingOptOut(clinic.id, phone, true);
    await recordConsent({ clinicId: clinic.id, patientId: null, phone, event: "messages_withdrawn", channel: "whatsapp", actor: "patient" });
    return t.stopped;
  }
  if (keyword === "start" && (await hasMessagingOptOut(clinic.id, phone))) {
    await setMessagingOptOut(clinic.id, phone, false);
    await recordConsent({ clinicId: clinic.id, patientId: null, phone, event: "messages_restored", channel: "whatsapp", actor: "patient" });
    return t.resumed;
  }

  // The suspension reason is written for the clinic (often billing), so patients only get the next
  // step, in their language, the same as for an expired plan.
  if ((clinic.status && clinic.status !== "active") || isTrialExpired(clinic)) {
    // The plan details are between the clinic and ClinicTurn. Patients only need the next step.
    return t.paused(clinic.name, contactSuffix(clinic));
  }
  if (asked || keyword === "menu" || keyword === "start" || text.toLowerCase().startsWith("book ")) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return startMenu(clinic, phone, booking, lang);
  }
  if (keyword === "status") return statusReply(clinic, phone, lang);
  if (keyword === "cancel") return cancelReply(clinic, phone, lang);
  if (keyword === "change") return changeReply(booking, clinic, phone, lang);
  if (keyword === "rebook") return rebookReply(booking, clinic, phone, lang);

  const conversation = await freshConversation(clinic.id, phone);
  const state = conversation?.state ?? "START";
  const context = conversation?.context ?? {};

  // The FAQ and rating shortcuts only apply outside a booking conversation. Inside one, replies such
  // as "1", "4", or a patient name that contains a keyword belong to the current question.
  if (state === "START") {
    const faqReply = await faqFor(clinic, phone, text);
    if (faqReply) return faqReply;
  }

  // Conversations saved before day choices were numbered.
  if (state === "CHANGE_DAY") return changeReply(booking, clinic, phone, lang);
  if (state === "CANCEL_PICK") return cancelPick(booking, clinic, phone, text, context, lang);
  if (state === "CHANGE_PICK") return changePick(booking, clinic, phone, text, context, lang);
  if (state === "START") return startMenu(clinic, phone, booking, lang);
  if (state === "CHOOSE_DOCTOR") return chooseDoctor(booking, clinic, phone, text, context, lang);
  if (state === "CHOOSE_DAY") return chooseDay(booking, clinic, phone, text, context, lang);
  if (state === "ASK_NAME") return askName(clinic, phone, text, context, lang);
  if (state === "ASK_GENDER") return askGender(clinic, phone, text, context, lang);
  if (state === "ASK_AGE") return askAge(clinic, phone, text, context, lang);
  if (state === "ASK_GUARDIAN") return askGuardian(clinic, phone, text, context, lang);
  if (state === "CONSENT") return confirmConsent(booking, clinic, phone, text, context, lang);
  return startMenu(clinic, phone, booking, lang);
}

async function faqFor(clinic: ClinicRecord, phone: string, text: string): Promise<string | undefined> {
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
  // Someone who was never a patient here is not rating a visit, whatever digit they sent.
  if (/^[1-5*⭐]/.test(trimmed) && (await findPatientsByPhone(clinic.id, phone)).length === 0) return undefined;
  if (/^(5|4|\*{4,5}|⭐{4,5}|5\s*stars?|4\s*stars?)$/i.test(trimmed)) {
    const reviewUrl =
      PLAN_LIMITS[clinic.plan || "starter"].allowGoogleReview ? clinic.googleReviewUrl : null;
    if (reviewUrl) {
      return `🌟 *Thank you so much for your 5-Star Rating!*\n\nOur doctors and medical team are delighted to hear about your experience. Could you please take 15 seconds to share your kind review on our official Google Maps listing? It means the world to our clinic:\n\n👉 ${reviewUrl}\n\n_Thank you for trusting ${clinic.name}!_`;
    }
    return `🌟 *Thank you so much for your 5-Star Rating!*\n\nWe truly appreciate your trust and support. Wish you and your family good health!`;
  }
  if (/^(1|2|3|\*{1,3}|⭐{1,3}|1\s*stars?|2\s*stars?|3\s*stars?)$/i.test(trimmed)) {
    const canForward = PLAN_LIMITS[clinic.plan || "starter"].allowStaffInbox;
    if (canForward) await forwardLowRating(clinic, phone, trimmed);
    const followUp = canForward
      ? `Your feedback has been shared with the ${clinic.name} team, and they may reach out to understand what went wrong.`
      : `Please share what went wrong with the ${clinic.name} team.`;
    return `🙏 *Thank you for your feedback.*\n\nWe are sorry your visit did not meet your expectations. ${followUp} You can also reach the desk at ${clinic.phone || "the front counter"}.`;
  }

  return undefined;
}

/** Tells the desk about an unhappy patient, so the promise in the reply is kept. */
async function forwardLowRating(clinic: ClinicRecord, phone: string, rating: string) {
  const patients = await findPatientsByPhone(clinic.id, phone);
  const who = patients.map((patient) => patient.name).join(", ") || "A patient";
  const { pushClinicInbox } = await import("../inbox.notify.ts");
  await pushClinicInbox({
    clinicId: clinic.id,
    type: "support",
    title: "Low patient rating",
    body: `${who} (${maskPhone(phone, clinic.country)}) rated their visit: ${rating}. Please follow up.`,
    href: "/app/patients",
  });
}

/** The bot cannot read a voice note or photo, so a person at the desk has to. */
async function forwardMedia(clinic: ClinicRecord, phone: string, kind: string) {
  const patients = await findPatientsByPhone(clinic.id, phone);
  const who = patients.map((patient) => patient.name).join(", ") || "A patient";
  const what = kind === "audio" ? "a voice note" : kind === "image" ? "a photo" : kind === "location" ? "a location" : `a ${kind}`;
  const { pushClinicInbox } = await import("../inbox.notify.ts");
  await pushClinicInbox({
    clinicId: clinic.id,
    type: "support",
    title: "Patient sent media on WhatsApp",
    body: `${who} (${maskPhone(phone, clinic.country)}) sent ${what}, which the booking bot cannot read. Please call them back.`,
    href: "/app/messages",
  });
}

async function startMenu(clinic: ClinicRecord, phone: string, booking: BookingService, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  if (doctors.length === 0) return t.noDoctors(contactSuffix(clinic));
  const doctor = doctors[0];
  if (doctors.length === 1 && doctor) {
    return askForDay(booking, clinic, phone, { doctorId: doctor.id }, doctor.name, lang, `${t.dayPrompt(doctor.name)}\n\n${t.languageHint}`);
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "CHOOSE_DOCTOR", context: {} });
  return {
    prompt: `${t.chooseDoctor}\n\n${t.languageHint}`,
    options: numbered(doctors.map((row) => row.name)).slice(0, 10),
  };
}

/** Saves the offered days with the conversation, so "2" still means the same day when it arrives. */
async function askForDay(
  booking: BookingService,
  clinic: ClinicRecord,
  phone: string,
  context: Context,
  doctorName: string,
  lang: BotLanguage,
  prompt: string,
): Promise<BotReply> {
  const days = (await booking.getAvailableDays(clinic.id, context.doctorId ?? "")).slice(0, 5);
  if (days.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return botText(lang).noDays(doctorName);
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CHOOSE_DAY",
    context: { ...context, dayOptions: days.map((day) => day.date).join(",") },
  });
  return { prompt, options: numbered(days.map((day) => dayLabel(day.date, lang))) };
}

async function chooseDoctor(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage) {
  const doctors = (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive);
  const doctor = doctors[(parseChoice(text) ?? 0) - 1];
  if (!doctor) return botText(lang).replyNumber(doctors.length);
  return askForDay(booking, clinic, phone, { ...context, doctorId: doctor.id }, doctor.name, lang, botText(lang).dayPrompt(doctor.name));
}

async function chooseDay(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const doctorId = context.doctorId;
  if (!doctorId) return startMenu(clinic, phone, booking, lang);
  const today = getClinicToday(clinic.timezone);
  const offered = (context.dayOptions ?? "").split(",").filter(Boolean);
  const picked = offered[(parseChoice(text) ?? 0) - 1];
  const selected = isToday(text) ? today : isTomorrow(text) ? addDays(today, 1) : (picked ?? text.trim());

  // Moving an existing visit: the patient's details are already on file.
  if (context.rescheduleId) {
    if (!isValidIsoDate(selected)) return t.changePrompt;
    try {
      await booking.reschedule(clinic.id, context.rescheduleId, selected);
      await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
      return t.moved(dayLabel(selected, lang));
    } catch (error) {
      return error instanceof AppError ? error.message : t.dayNotOpen;
    }
  }

  const days = await booking.getAvailableDays(clinic.id, doctorId);
  if (!days.some((day) => day.date === selected)) {
    const doctor = await findDoctor(clinic.id, doctorId);
    return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, `${t.dayNotOpen}\n${t.dayPrompt(doctor?.name ?? "")}`);
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_NAME",
    context: { ...context, visitDate: selected },
  });
  return t.askName;
}

async function askName(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (text.trim().length < 2) return t.nameAgain;
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_GENDER",
    context: { ...context, name: text.trim().slice(0, 120) },
  });
  return { prompt: t.askGender, options: numbered(t.genders) };
}

async function askGender(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const clean = text.trim().toLowerCase();
  const choice = parseChoice(clean);
  let gender: "male" | "female" | "other";
  if (choice === 1 || clean.startsWith("m") || clean === t.genders[0]) gender = "male";
  else if (choice === 2 || clean.startsWith("f") || clean === t.genders[1]) gender = "female";
  else if (choice === 3 || clean.startsWith("o") || clean === t.genders[2]) gender = "other";
  else return { prompt: t.askGender, options: numbered(t.genders) };

  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_AGE",
    context: { ...context, gender },
  });
  return t.askAge;
}

function consentPrompt(clinic: ClinicRecord, lang: BotLanguage): BotReply {
  const t = botText(lang);
  return { prompt: t.consent(clinic.name), options: numbered(t.consentOptions) };
}

async function askAge(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const age = Number(text);
  if (!Number.isInteger(age) || age < 0 || age > 120) return t.ageAgain;
  if (age < 18) {
    await saveConversation({
      clinicId: clinic.id,
      phoneE164: phone,
      state: "ASK_GUARDIAN",
      context: { ...context, age: String(age) },
    });
    return t.askGuardian;
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: { ...context, age: String(age) },
  });
  return consentPrompt(clinic, lang);
}

async function askGuardian(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  if (text.trim().length < 2) return botText(lang).guardianAgain;
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: { ...context, guardianName: text.trim() },
  });
  return consentPrompt(clinic, lang);
}

async function confirmConsent(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (!isConsent(text)) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return t.consentDeclined;
  }
  const doctorId = context.doctorId;
  const visitDate = context.visitDate;
  const name = context.name;
  const gender = (context.gender as "male" | "female" | "other") || null;
  const age = Number(context.age);
  if (!doctorId || !visitDate || !name || Number.isNaN(age)) return startMenu(clinic, phone, booking, lang);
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
    return t.confirmed;
  } catch (error) {
    // Asking for consent again cannot help. The day may be full, so let them choose again.
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    if (!(error instanceof AppError)) {
      // An unexpected failure must reach the logs; the patient only sees a short line.
      console.error(`whatsapp booking failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    return t.tryAgain(error instanceof AppError ? error.message : "The booking could not be saved.");
  }
}

async function statusReply(clinic: ClinicRecord, phone: string, lang: BotLanguage) {
  const t = botText(lang);
  const active = await activeForClinic(clinic.id, phone);
  if (active.length === 0) return t.noActive;
  // A family phone can hold several visits; show each one with the patient's name.
  if (active.length > 1) return active.map((visit) => `${visitLine(clinic, visit)} · ${visit.status}`).join("\n");
  const appointment = active[0];
  const formattedDate = formatClinicDate(appointment.visitDate, clinic.dateFormat, { monthStyle: "short" });
  return t.status(appointment.doctorName, formattedDate, appointment.tokenNo, appointment.status);
}

/** Most visits one cancel question can list: WhatsApp shows ten choices, and one is "keep". */
const MAX_CANCEL_CHOICES = 9;

function visitLine(clinic: ClinicRecord, visit: { tokenNo: number; patientName: string; doctorName: string; visitDate: string }) {
  const date = formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" });
  return `Token ${visit.tokenNo} · ${visit.patientName} · ${visit.doctorName} · ${date}`;
}

/**
 * Asks before cancelling, because one family phone often holds several visits and a cancelled
 * token cannot come back. The patient picks the visit by number; the last choice keeps everything.
 */
async function cancelReply(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const active = (await activeForClinic(clinic.id, phone)).slice(0, MAX_CANCEL_CHOICES);
  if (active.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return t.noActiveCancel;
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CANCEL_PICK",
    context: { cancelIds: active.map((visit) => visit.id).join(",") },
  });
  const lines = numbered(active.map((visit) => visitLine(clinic, visit))).join("\n");
  return {
    prompt: t.cancelPick(lines),
    options: numbered([...active.map((visit) => t.cancelOption(visit.tokenNo)), t.cancelKeep]),
  };
}

async function cancelPick(
  booking: BookingService,
  clinic: ClinicRecord,
  phone: string,
  text: string,
  context: Context,
  lang: BotLanguage,
): Promise<BotReply> {
  const t = botText(lang);
  const ids = (context.cancelIds ?? "").split(",").filter(Boolean);
  const choice = parseChoice(text);
  if (choice === null || choice < 1 || choice > ids.length + 1) {
    return t.replyNumber(ids.length + 1);
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  if (choice === ids.length + 1) return t.cancelKept;
  // Re-read the visit: it must still belong to this clinic and this phone, and still be open.
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === ids[choice - 1]);
  if (!visit) return t.noActiveCancel;
  try {
    await booking.cancel(clinic.id, visit.id);
  } catch (error) {
    return error instanceof AppError ? error.message : "The visit could not be cancelled.";
  }
  return t.cancelled(visit.tokenNo);
}

/** Offers the next open days. A visit on the doctor's leave day is the one to move first. */
async function changeReply(booking: BookingService, clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const active = await activeForClinic(clinic.id, phone);
  if (active.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return t.noActiveChange;
  }
  // A family phone can hold several visits: ask which one to move instead of guessing.
  // Visits on a doctor's leave day must move, so they come first.
  if (active.length > 1) {
    const onLeave = new Set<string>();
    for (const row of active) if (await findLeave(row.doctorId, row.visitDate)) onLeave.add(row.id);
    const ordered = [...active.filter((row) => onLeave.has(row.id)), ...active.filter((row) => !onLeave.has(row.id))];
    const shown = ordered.slice(0, MAX_CANCEL_CHOICES + 1);
    await saveConversation({
      clinicId: clinic.id,
      phoneE164: phone,
      state: "CHANGE_PICK",
      context: { changeIds: shown.map((row) => row.id).join(",") },
    });
    return {
      prompt: t.changePick(numbered(shown.map((row) => visitLine(clinic, row))).join("\n")),
      options: numbered(shown.map((row) => `Token ${row.tokenNo} ${row.patientName.split(" ")[0] ?? ""}`.trim())),
    };
  }
  return askToMove(booking, clinic, phone, active[0], lang);
}

async function changePick(
  booking: BookingService,
  clinic: ClinicRecord,
  phone: string,
  text: string,
  context: Context,
  lang: BotLanguage,
): Promise<BotReply> {
  const t = botText(lang);
  const ids = (context.changeIds ?? "").split(",").filter(Boolean);
  const choice = parseChoice(text);
  if (choice === null || choice < 1 || choice > ids.length) return t.replyNumber(ids.length);
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === ids[choice - 1]);
  if (!visit) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return t.noActiveChange;
  }
  return askToMove(booking, clinic, phone, visit, lang);
}

async function askToMove(
  booking: BookingService,
  clinic: ClinicRecord,
  phone: string,
  visit: { id: string; doctorId: string; doctorName: string },
  lang: BotLanguage,
): Promise<BotReply> {
  const t = botText(lang);
  return askForDay(
    booking,
    clinic,
    phone,
    { doctorId: visit.doctorId, rescheduleId: visit.id },
    visit.doctorName,
    lang,
    t.changePrompt,
  );
}

async function rebookReply(booking: BookingService, clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const since = addDays(getClinicToday(clinic.timezone), -14);
  const missed = await latestNoShowForPhone(clinic.id, phone, since);
  if (!missed) {
    // After a booking_cancelled message: a fresh booking with the same doctor, since a cancelled row cannot move.
    const cancelled = await latestNoShowForPhone(clinic.id, phone, since, "cancelled");
    if (!cancelled) return t.rebookNone;
    return askForDay(booking, clinic, phone, { doctorId: cancelled.doctorId }, cancelled.doctorName, lang, t.dayPrompt(cancelled.doctorName));
  }
  return askForDay(
    booking,
    clinic,
    phone,
    { doctorId: missed.doctorId, rescheduleId: missed.id },
    missed.doctorName,
    lang,
    t.changePrompt,
  );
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
    // Patients plan a trip around this, so never guess hours the clinic did not give.
    parts.push(`\nPlease check with the clinic reception${clinic.phone ? ` at ${clinic.phone}` : ""}.`);
  }
  parts.push("\nReply *MENU* to book an appointment token.");
  return parts.join("\n");
}

async function feesReply(clinic: ClinicRecord) {
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = "₹";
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
  parts.push("\n💡 We accept Cash, UPI (GPay/PhonePe), and QR payment at desk.\nReply *MENU* to book your slot.");
  return parts.join("\n");
}

async function doctorsListReply(clinic: ClinicRecord) {
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = "₹";
  const roomLabel = "OPD Room";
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
    // A patient may rely on this (wheelchair access, for example), so never list what was not entered.
    parts.push(`Please check with the clinic reception${clinic.phone ? ` at ${clinic.phone}` : ""}.`);
  }
  if (clinic.emergencyPhone) {
    parts.push(`\n📞 Emergency / Reception: ${clinic.emergencyPhone}`);
  }
  parts.push("\nReply *MENU* to book your token.");
  return parts.join("\n");
}
