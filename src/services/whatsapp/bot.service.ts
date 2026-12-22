import { planLimitsFor } from "../../domain.ts";
import { recordFeedback, setFeedbackComment } from "../../repositories/feedback.repository.ts";
type Messages = ReturnType<typeof botText>;
import { recordConsent } from "../clinic/patient-privacy.service.ts";
import {
  botKeyword,
  botText,
  dayLabel,
  isBotLanguage,
  isConsent,
  isBack,
  isDayAfterTomorrow,
  isGreeting,
  isQuestion,
  isToday,
  isTomorrow,
  languageRequest,
  parseAge,
  parseChoice,
  parseGender,
  saysRunningLate,
  scriptLanguage,
  shortDay,
  typedDay,
  typedIntent,
  isAcknowledgement,
  asksWhenToCome,
  wantsPerson,
  type BotLanguage,
} from "../../lib/bot-i18n.ts";
import { isSharedWhatsAppDisplay } from "../../lib/booking-link.ts";
import { AppError } from "../../lib/errors.ts";
import { clinicBookingPageUrl, queuePageUrl } from "../../lib/booking-link.ts";
import { signRebookToken } from "../../lib/rebook-link.ts";
import { visitChangeUrl } from "../public/visit-change.service.ts";
import { optionTitle, type InteractiveReply } from "../../whatsapp/provider.ts";
import { addDays, formatClinicDate, getClinicToday, isValidIsoDate } from "../../lib/dates.ts";
import { maskPhone, toE164FromWhatsApp } from "../../lib/phone.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import {
  activeAppointmentsForPhone,
  findAppointment,
  findAppointmentById,
  latestNoShowForPhone,
  setPatientReply,
  findLatestDoseVisit,
  updateStatus,
} from "../../repositories/appointment.repository.ts";
import { bumpClinic } from "../../lib/sync-cache.ts";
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
import { appointmentForSentMessage, claimInbound, latestSenderClinic, releaseInbound } from "../../repositories/message.repository.ts";
import { keepTimeIfDoctorBehind, slotStartMinutes, type createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "./notification.service.ts";
import { recordWhatsAppReading } from "../clinic/care.service.ts";
import { classifyPatientMessage, firstTimeToday, frontDeskText } from "./ai-front-desk.ts";
import { labelLatestInbound, triageLatestInbound } from "./inbox-triage.ts";
import { dentalLabWhatsAppReply } from "../dental-lab/dental-lab-bot.ts";
import { listDoseAnswers, recordDoseAnswer } from "../../repositories/recall.repository.ts";

type BookingService = ReturnType<typeof createBookingService>;
type Context = Record<string, string>;
/** Plain text, or text with choices the patient can tap. */
type BotReply = string | InteractiveReply;
type ActionKey = keyof Messages["actions"];

/** The same reply as plain text, for phones or errors that cannot show buttons. */
function replyText(reply: BotReply) {
  if (typeof reply === "string") return reply;
  const lines = reply.options.map((option) => (typeof option === "string" ? option : `• ${optionTitle(option)}`));
  return `${reply.prompt}\n\n${lines.join("\n")}`;
}

/** A reply with action buttons. The id carries the action, so a tap works in any language. */
function withActions(lang: BotLanguage, prompt: string, keys: ActionKey[]): InteractiveReply {
  const t = botText(lang);
  return {
    prompt,
    options: keys.slice(0, 3).map((key) => ({ id: `kw:${key}`, title: t.actions[key] })),
    footer: t.footer,
  };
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
      metadata?: { phoneNumberId?: string; displayPhoneNumber?: string; label?: string; replyTo?: string },
      kind: string = "text",
    ) {
      let phone: string;
      try {
        phone = toE164FromWhatsApp(phoneInput);
      } catch {
        // A sender we cannot normalise cannot be answered. Acknowledge so Meta does not retry.
        return "";
      }
      const resolved = await resolveClinic(phone, text, metadata);
      if (resolved && "unknownCode" in resolved) {
        const reply = `We could not find a clinic with the code *${resolved.unknownCode}*.\n\nPlease check the code on the clinic's QR poster, or scan the QR again.`;
        await notifications.replyUnrouted(phone, reply);
        return reply;
      }
      const clinic = resolved;
      if (!clinic) {
        // Nothing reads the webhook response, so this has to be sent for the patient to see it.
        const reply = "Send BOOK and the clinic code to start. Example: BOOK your-clinic-code";
        await notifications.replyUnrouted(phone, reply);
        return reply;
      }
      if (!(await claimInbound({ clinicId: clinic.id, waMessageId, from: phone, body: (metadata?.label ?? text).trim() }))) {
        return "";
      }
      try {
        // A voice note, photo, or location cannot answer a booking question. It is logged for the
        // desk and answered, and the conversation state is left as it was.
        let reply: BotReply;
        if (clinic.kind === "dental_lab") {
          // A dental lab's number talks to clinics, not patients, and only once its own WhatsApp is live.
          const labReply = await dentalLabWhatsAppReply(clinic, phone, text.trim().slice(0, 500), kind);
          if (!labReply) return "";
          reply = labReply;
        } else if (kind === "text") {
          reply = await replyFor(booking, clinic, phone, await buttonForVisit(clinic.id, phone, text.trim().slice(0, 500), metadata?.replyTo));
        } else {
          const lang = await conversationLanguage(clinic.id, phone);
          reply = withActions(lang, botText(lang).textOnly, ["book", "status", "help"]);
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

/**
 * "Change date or time" tapped on one visit's message means that visit. Without this, a family phone
 * with several visits got a list of all of them, though the patient had already picked one.
 */
async function buttonForVisit(clinicId: string, phone: string, text: string, replyTo: string | undefined): Promise<string> {
  const keyword = botKeyword(text);
  if (!replyTo || (keyword !== "change" && keyword !== "cancel")) return text;
  const appointmentId = await appointmentForSentMessage(clinicId, replyTo);
  if (!appointmentId) return text;
  const visit = (await activeForClinic(clinicId, phone)).find((row) => row.id === appointmentId);
  return visit ? `do:${keyword}:${visit.id}` : text;
}

/** A "BOOK code" for a clinic that does not exist: answer that, never route to some other clinic. */
type UnknownCode = { unknownCode: string };

async function resolveClinic(
  phone: string,
  text: string,
  metadata?: { phoneNumberId?: string; displayPhoneNumber?: string },
): Promise<ClinicRecord | UnknownCode | undefined> {
  // A clinic's own number. The platform's shared line belongs to no one clinic, even if one was saved with its id.
  const sharedId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (metadata?.phoneNumberId && metadata.phoneNumberId !== sharedId) {
    const byId = await findClinicByWhatsappPhoneNumberId(metadata.phoneNumberId);
    if (byId) return byId;
  }
  // Shared platform line display must not bind every inbound to one clinic — BOOK slug routes instead.
  if (metadata?.displayPhoneNumber && !isSharedWhatsAppDisplay(metadata.displayPhoneNumber)) {
    const byDisplay = await findClinicByPhone(metadata.displayPhoneNumber);
    if (byDisplay) return byDisplay;
  }
  // "Book again" and "Book a visit" are button labels, not "BOOK clinic-code".
  // "HERE clinic-code" is the waiting-room QR: the patient checks in at that clinic.
  const match = botKeyword(text) ? null : text.match(/^(?:BOOK|HERE)\s+([a-z0-9-]+)/i);
  if (match?.[1]) {
    const bySlug = await findClinicBySlug(match[1].toLowerCase());
    return bySlug ?? { unknownCode: match[1] };
  }

  // A tapped row that names its visit belongs to that visit's clinic, whichever clinic wrote last.
  const action = /^do:(?:cancel|change|changego|sametime|otherday|settime|movetime|movequeue):([A-Za-z0-9-]{1,64})(?::[0-9-]{1,10}){0,2}$/.exec(text);
  if (action?.[1]) {
    const visit = await findAppointmentById(action[1]);
    if (visit && visit.patientPhone === phone) {
      const owner = await findClinicById(visit.clinicId);
      if (owner) return owner;
    }
  }

  // Mid-booking replies (day/doctor/name) stick to the open conversation, while it is fresh.
  // A chat left half-way days ago must not pull the patient back to that clinic.
  const existing = await findConversationByPhone(phone);
  if (existing && existing.state !== "START" && Date.now() - new Date(existing.updatedAt).getTime() < 30 * 60 * 1000) {
    return findClinicById(existing.clinicId);
  }

  // The patient is answering the clinic that wrote to them last: after a visit at a new clinic,
  // that is the new one, even if an older chat or visit is with another clinic.
  const senderId = await latestSenderClinic(phone);
  if (senderId) {
    const sender = await findClinicById(senderId);
    if (sender) return sender;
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
  let t = botText(lang);

  // An opt-out must work whatever state the clinic is in.
  if (keyword === "stop") {
    await setMessagingOptOut(clinic.id, phone, true);
    await recordConsent({ clinicId: clinic.id, patientId: null, phone, event: "messages_withdrawn", channel: "whatsapp", actor: "patient" });
    return withActions(lang, t.stopped, ["start"]);
  }
  if (keyword === "start" && (await hasMessagingOptOut(clinic.id, phone))) {
    await setMessagingOptOut(clinic.id, phone, false);
    await recordConsent({ clinicId: clinic.id, patientId: null, phone, event: "messages_restored", channel: "whatsapp", actor: "patient" });
    return t.resumed;
  }

  // "Taken" / "Missed dose" on a medicine reminder: noted on the patient's record, nothing sent back.
  if (keyword === "dose_taken" || keyword === "dose_missed") {
    await doseAnswer(clinic, phone, keyword === "dose_taken");
    return "";
  }

  // The suspension reason is written for the clinic (often billing), so patients only get the next
  // step, in their language, the same as for an expired plan.
  if ((clinic.status && clinic.status !== "active") || isTrialExpired(clinic)) {
    // The plan details are between the clinic and ClinicTurn. Patients only need the next step.
    return t.paused(clinic.name, contactSuffix(clinic));
  }
  // A tap on a list row that names its visit works whenever it arrives, even from an old message.
  if (text.startsWith("do:")) return doAction(booking, clinic, phone, text, lang);
  // The waiting-room QR ("HERE clinic-code"): today's visit is marked arrived; someone with no
  // visit today books one, and that visit counts as arrived, because they are already here.
  if (isDoorCheckIn(text)) return atClinicReply(clinic, phone, lang, { atDoor: true, booking });
  // "BP 130/85", "sugar 140": a home reading joins the patient's chart (diabetes and BP care).
  const reading = await recordWhatsAppReading(clinic.id, phone, text);
  if (reading) {
    return reading.high
      ? `Saved ${reading.text} for ${reading.patientName}. This reading is outside the usual range, so the clinic has been told. If you feel unwell, call the clinic or go to the nearest emergency.`
      : `Saved ${reading.text} for ${reading.patientName}. Your doctor will see it on your chart. Send your next reading the same way.`;
  }
  if (keyword === "language") return languageChoice(lang);
  // First message to this clinic: ask the language once, as two buttons, instead of a line of
  // instructions on every menu. A language chosen with another clinic, or a message written in
  // Hindi script, is used without asking.
  // A tapped reminder button ("Cancel visit") is answered at once, never with a question first.
  if (!stored && !asked && (!keyword || keyword === "menu" || keyword === "book")) {
    const known = (await findConversationByPhone(phone))?.language;
    if (isBotLanguage(known)) {
      lang = known;
      t = botText(lang);
      await saveConversationLanguage(clinic.id, phone, lang);
    } else if (!scriptLanguage(text) && (await findPatientsByPhone(clinic.id, phone)).length === 0) {
      // Only someone new: a patient the desk already knows gets their answer straight away.
      // What they first wrote is kept, and answered once the language is chosen.
      await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: { first: text } });
      return languageChoice(lang);
    }
  }
  if (asked) {
    const waiting = await freshConversation(clinic.id, phone);
    const first = waiting?.state === "START" ? waiting.context?.first : undefined;
    if (first) {
      await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
      return replyFor(booking, clinic, phone, first);
    }
    // Changed in the middle of a booking: the same question again, in the new language.
    if (waiting && BOOKING_STATES.has(waiting.state) && !waiting.context?.rescheduleId) {
      const context = waiting.context ?? {};
      if (DETAIL_STATES.has(waiting.state)) return detailQuestion(clinic, waiting.state, context, lang);
      if (waiting.state === "CHOOSE_DOCTOR") return bookingStart(clinic, phone, booking, lang, context);
      const doctor = await findDoctor(clinic.id, context.doctorId ?? "");
      return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, t.dayPrompt(doctor?.name ?? ""));
    }
  }
  // The clinic's QR and links send "BOOK clinic-code": they are here to book, so that opens at once.
  // Someone with a visit booked sees the menu, since they may want that visit instead.
  if (!asked && !keyword && text.toLowerCase().startsWith("book ") && (await activeForClinic(clinic.id, phone)).length === 0) {
    return bookingStart(clinic, phone, booking, lang);
  }
  // "Hello" right after "Talk to the clinic" is for the person at the desk, not for the bot.
  const greetsDesk = keyword === "menu" && isGreeting(text) && (await freshConversation(clinic.id, phone))?.state === "DESK_CHAT";
  if (asked || (keyword === "menu" && !greetsDesk) || keyword === "start" || (!keyword && text.toLowerCase().startsWith("book "))) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return startMenu(clinic, phone, lang);
  }
  if (keyword === "book") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return bookingStart(clinic, phone, booking, lang);
  }
  if (keyword === "status") return statusReply(clinic, phone, lang);
  // "Cancel" half-way through booking a new visit stops that booking; it is not about a booked visit.
  if (keyword === "cancel" || isStopWord(text)) {
    const open = await freshConversation(clinic.id, phone);
    if (open && BOOKING_STATES.has(open.state) && !open.context?.rescheduleId) return stopFlow(clinic, phone, lang);
  }
  if (keyword === "cancel") return cancelReply(clinic, phone, lang);
  if (keyword === "change") return changeReply(booking, clinic, phone, lang);
  if (keyword === "rebook") return rebookReply(booking, clinic, phone, lang);
  if (keyword === "followup") return followUpReply(booking, clinic, phone, lang);
  if (keyword === "onway") {
    // "I will come" answers tomorrow's reminder; "On my way" is about today. Both mark the visit.
    const visit = await nextVisit(clinic, phone);
    const today = visit?.visitDate === getClinicToday(clinic.timezone);
    if (visit) await setPatientReply(visit.id, today ? "on_way" : "coming");
    if (today) await tellDesk(clinic, phone, "Patient is on the way", "replied that they are on the way", true);
    return withActions(lang, today ? t.onWay : t.confirmedComing, ["status", "location"]);
  }
  if (keyword === "here") return atClinicReply(clinic, phone, lang);
  if (keyword === "late") return lateReply(clinic, phone, lang);
  if (keyword === "help") return talkToClinic(clinic, phone, lang);
  if (keyword === "location") return withActions(lang, await addressReply(clinic, lang), ["book", "timings"]);
  if (keyword === "timings") return withActions(lang, await timingReply(clinic, lang), ["book", "location"]);
  if (keyword === "fees") return withActions(lang, await feesReply(clinic, lang), ["book", "location"]);
  if ((keyword === "rate_great" || keyword === "rate_good" || keyword === "rate_bad") && (await findPatientsByPhone(clinic.id, phone)).length > 0) {
    const label = keyword === "rate_great" ? "Excellent" : keyword === "rate_good" ? "Good" : "Not happy";
    return ratingReply(clinic, phone, keyword === "rate_great" ? 5 : keyword === "rate_good" ? 4 : 2, label, lang);
  }

  const conversation = await freshConversation(clinic.id, phone);
  const state = conversation?.state ?? "START";
  const context = conversation?.context ?? {};

  // After "Talk to the clinic", what the patient types is for a person, who sees it in Messages.
  // The first message gets a short "it reached them"; after that the bot stays out of the way.
  if (state === "DESK_CHAT") {
    // A person reads these: with the AI add-on, label it and sum up a long one for the desk.
    await triageLatestInbound(clinic, phone, text);
    if (context.acknowledged) return "";
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "DESK_CHAT", context: { acknowledged: "1" } });
    return deskCanReply(clinic) ? t.deskGotIt : t.deskGotItNoReply(clinic.phone);
  }

  // After a low rating: this message is what went wrong. It goes to the clinic team, not the bot.
  // Only a short command ("book", "status", "cancel visit") is not a note: a sentence that happens
  // to say "token" or "time" is still the patient's words.
  const shortCommand = text.trim().split(/\s+/).length <= 3 && Boolean(typedIntent(text));
  if (state === "FEEDBACK_NOTE" && context.feedbackId && !shortCommand) {
    await triageLatestInbound(clinic, phone, text);
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    const note = text.trim();
    if (note) {
      const saved = await setFeedbackComment(clinic.id, context.feedbackId, note);
      if (saved && planLimitsFor(clinic).allowStaffInbox) {
        const { pushClinicInbox } = await import("../inbox.notify.ts");
        await pushClinicInbox({
          clinicId: clinic.id,
          type: "support",
          title: "Patient feedback",
          body: `${saved.patientName}${saved.doctorName ? ` (${saved.doctorName})` : ""}: "${note.slice(0, 200)}"`,
          href: "/app/feedback",
        });
      }
    }
    // Every patient may review the clinic publicly, not only the happy ones (Google does not allow asking only them).
    const reviewUrl = planLimitsFor(clinic).allowGoogleReview ? clinic.googleReviewUrl : null;
    const review = reviewUrl ? `\n\nIf you wish, you can also share your experience on Google:\n${reviewUrl}` : "";
    return withActions(lang, `*Thank you* 🙏\n\nYour message has reached the ${clinic.name} team. They may call you to make it right.${review}`, ["book", "help"]);
  }

  const choosing = ["CHOOSE_DOCTOR", "CHOOSE_DAY", "CANCEL_PICK", "CANCEL_CONFIRM", "CHANGE_PICK", "ROW_PICK"].includes(state);
  const isAnswer =
    parseChoice(text) !== null ||
    (state === "CHOOSE_DOCTOR" && doctorByName(await bookableDoctors(clinic), text) !== undefined) ||
    ((state === "CANCEL_CONFIRM" || state === "CANCEL_PICK") && yesNo(text) !== null) ||
    isToday(text) ||
    isTomorrow(text) ||
    isDayAfterTomorrow(text) ||
    /^\d{4}-\d{2}-\d{2}$/.test(text.trim()) ||
    typedDay(text, (context.dayOptions ?? "").split(",").filter(Boolean)) !== null ||
    (state === "ROW_PICK" && typedTimes(text).length > 0);

  // Written in their own words ("date change karni hai", "reschedule", "kal nahi aa paunga"): do it,
  // instead of showing the menu. Never while a question expects free text, such as the name.
  if (state === "START" || (choosing && !isAnswer)) {
    const intent = typedIntent(text);
    if (intent === "change") return changeReply(booking, clinic, phone, lang);
    if (intent === "cancel") return cancelReply(clinic, phone, lang, true);
    if (intent === "status") return statusReply(clinic, phone, lang);
    if (!intent && saysRunningLate(text)) return lateReply(clinic, phone, lang);
    if (!intent && wantsPerson(text)) return talkToClinic(clinic, phone, lang);
    if (intent === "book" && state === "START") return bookingStart(clinic, phone, booking, lang);
  }

  // "kitne baje aana hai": their visit if they have one, otherwise when the clinic is open.
  if ((state === "START" || (choosing && !isAnswer)) && asksWhenToCome(text)) {
    const today = getClinicToday(clinic.timezone);
    const upcoming = (await activeForClinic(clinic.id, phone)).some((visit) => visit.visitDate >= today);
    return upcoming ? statusReply(clinic, phone, lang) : withActions(lang, await timingReply(clinic, lang), ["book", "location"]);
  }

  // The FAQ and rating shortcuts only apply outside a booking conversation. Inside one, replies such
  // as "1", "4", or a patient name that contains a keyword belong to the current question.
  if (state === "START") {
    // "ok", "thanks", 👍 close the chat: no reply, never the whole menu again.
    if (isAcknowledgement(text)) return "";
    const faqReply = await faqFor(clinic, phone, text, lang);
    if (faqReply) return faqReply;
  }
  if (BOOKING_STATES.has(state) && isBack(text)) return stepBack(booking, clinic, phone, state, context, lang);
  // "Fees kitni hai?" in the middle of the patient's details: answered, then the same question again.
  if (DETAIL_STATES.has(state) && isQuestion(text)) {
    const faqReply = await faqFor(clinic, phone, text, lang, { ratings: false });
    const again = await detailQuestion(clinic, state, context, lang);
    if (!faqReply) return again;
    const answer = typeof faqReply === "string" ? faqReply : faqReply.prompt;
    return typeof again === "string" ? `${answer}\n\n${again}` : { ...again, prompt: `${answer}\n\n${again.prompt}` };
  }
  // While choosing a doctor, a day, or a visit, a question ("where is the clinic?") is answered and
  // the choice stays open, instead of being read as a wrong day.
  if (choosing && !isAnswer) {
    const faqReply = await faqFor(clinic, phone, text, lang, { ratings: false });
    if (faqReply) return faqReply;
  }

  // Conversations saved before day choices were numbered.
  if (state === "CHANGE_DAY") return changeReply(booking, clinic, phone, lang);
  if (state === "CANCEL_PICK") return cancelPick(booking, clinic, phone, text, context, lang);
  if (state === "CANCEL_CONFIRM") return cancelConfirmAnswer(booking, clinic, phone, text, context, lang);
  if (state === "CHANGE_PICK") return changePick(booking, clinic, phone, text, context, lang);
  if (state === "ROW_PICK") return rowPick(booking, clinic, phone, text, context, lang);
  if (state === "START") {
    // Free text the keyword rules did not place: with the AI add-on on, find out what it wants.
    const ai = await aiFrontDesk(booking, clinic, phone, text, lang);
    if (ai !== undefined) return ai;
    return startMenu(clinic, phone, lang);
  }
  if (state === "CHOOSE_DOCTOR") return chooseDoctor(booking, clinic, phone, text, context, lang);
  if (state === "CHOOSE_DAY") return chooseDay(booking, clinic, phone, text, context, lang);
  if (state === "ASK_NAME") return askName(clinic, phone, text, context, lang);
  if (state === "ASK_GENDER") return askGender(clinic, phone, text, context, lang);
  if (state === "ASK_AGE") return askAge(clinic, phone, text, context, lang);
  if (state === "ASK_GUARDIAN") return askGuardian(clinic, phone, text, context, lang);
  if (state === "CONSENT") return confirmConsent(booking, clinic, phone, text, context, lang);
  return startMenu(clinic, phone, lang);
}

/** How many missed doses in a row bring the desk a note (once, at that count). */
const MISSED_DOSES_ALERT = 3;

async function lateReply(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const visit = await nextVisit(clinic, phone);
  // Nothing booked: never say the desk is keeping a place that does not exist.
  if (!visit) return withActions(lang, t.noActive, ["book", "help"]);
  await setPatientReply(visit.id, "late");
  // An open "Cancel this visit?" is answered by this: they are coming.
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  await tellDesk(clinic, phone, "Patient running late", "is running late. Please keep their place or call them next when they arrive.");
  return withActions(lang, t.late, ["status", "cancel"]);
}

/** Whether a person at the clinic can type in this chat (plan, and approved by ClinicTurn). */
function deskCanReply(clinic: ClinicRecord) {
  return clinic.chatRepliesAllowed && planLimitsFor(clinic).allowDedicatedWhatsApp;
}

/** The next message is for a person; the bot only says it got there (see DESK_CHAT). */
async function talkToClinic(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "DESK_CHAT", context: {} });
  await tellDesk(clinic, phone, "Patient wants to talk", deskCanReply(clinic) ? "asked to talk to the clinic on WhatsApp. Please reply from Messages." : "asked to talk to the clinic on WhatsApp. Please call them.");
  return deskCanReply(clinic) ? botText(lang).help : botText(lang).helpNoReply(clinic.phone);
}

async function doseAnswer(clinic: ClinicRecord, phone: string, taken: boolean) {
  const visit = await findLatestDoseVisit(clinic.id, phone, addDays(getClinicToday(clinic.timezone), -30));
  if (!visit?.lastSlot) return;
  await recordDoseAnswer({ clinicId: clinic.id, visitId: visit.id, patientId: visit.patientId, phone, slot: visit.lastSlot, taken });
  if (taken) return;
  const recent = (await listDoseAnswers(clinic.id, { patientId: visit.patientId, since: addDays(getClinicToday(clinic.timezone), -7) })).slice(0, MISSED_DOSES_ALERT);
  if (recent.length === MISSED_DOSES_ALERT && recent.every((row) => !row.taken)) {
    await tellDesk(clinic, phone, "Missed medicines", `has missed ${MISSED_DOSES_ALERT} doses in a row. A call may help them restart.`);
  }
}

/**
 * The AI front desk. AI only names what the patient wants; the reply is the bot's own: a booking
 * question goes to booking, a health question gets "please book an appointment" (never advice),
 * a possible emergency gets 108, and chit-chat gets no reply. The same note goes once a day at most.
 * Undefined means AI was not used (add-on off, out of credits, daily cap): the bot answers as before.
 */
async function aiFrontDesk(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, lang: BotLanguage): Promise<BotReply | undefined> {
  const intent = await classifyPatientMessage(clinic, phone, text);
  if (!intent) return undefined;
  if (intent === "capped") return "";
  const words = frontDeskText(lang);
  switch (intent) {
    case "book":
      return bookingStart(clinic, phone, booking, lang);
    case "status":
      return statusReply(clinic, phone, lang);
    case "cancel":
      return cancelReply(clinic, phone, lang);
    case "change":
      return changeReply(booking, clinic, phone, lang);
    case "timings":
      return withActions(lang, await timingReply(clinic, lang), ["book", "location"]);
    case "fees":
      return withActions(lang, await feesReply(clinic, lang), ["book", "location"]);
    case "location":
      return withActions(lang, await addressReply(clinic, lang), ["book", "timings"]);
    case "emergency":
      await labelLatestInbound(clinic, phone, "urgent", true);
      // Always answered: this one is never held back by the once-a-day rule.
      await tellDesk(clinic, phone, "Possible emergency", "wrote a message that may be an emergency. Please call them now.");
      return words.emergency(clinic.emergencyPhone || clinic.phone || "");
    case "medical":
      await labelLatestInbound(clinic, phone, "medical", false);
      return (await firstTimeToday(clinic, phone, "medical")) ? withActions(lang, words.medical, ["book", "timings"]) : "";
    case "greeting":
      return (await firstTimeToday(clinic, phone, "menu")) ? startMenu(clinic, phone, lang) : "";
    default:
      // Off-topic: no reply, so the chat does not run on.
      return "";
  }
}

/** The questions of a new booking, where "cancel" means "stop this booking". */
const BOOKING_STATES = new Set(["CHOOSE_DOCTOR", "CHOOSE_DAY", "ASK_NAME", "ASK_GENDER", "ASK_AGE", "ASK_GUARDIAN", "CONSENT"]);

/** The questions about the patient, where the next message is their own words. */
const DETAIL_STATES = new Set(["ASK_NAME", "ASK_GENDER", "ASK_AGE", "ASK_GUARDIAN", "CONSENT"]);

async function detailQuestion(clinic: ClinicRecord, state: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (state === "ASK_NAME") return t.askName;
  if (state === "ASK_GENDER") return { prompt: t.askGender, options: numbered(t.genders) };
  if (state === "ASK_AGE") return t.askAge;
  if (state === "ASK_GUARDIAN") return t.askGuardian;
  return consentPrompt(clinic, context, lang);
}

/** "Back": the question before this one, with everything else already answered kept. */
async function stepBack(booking: BookingService, clinic: ClinicRecord, phone: string, state: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  if (context.rescheduleId) return stopFlow(clinic, phone, lang);
  if (state === "CHOOSE_DOCTOR") return startMenu(clinic, phone, lang);
  if (state === "CHOOSE_DAY") {
    const severalDoctors = (await bookableDoctors(clinic)).length > 1;
    return severalDoctors ? bookingStart(clinic, phone, booking, lang, context.atDoor ? { atDoor: context.atDoor } : {}) : startMenu(clinic, phone, lang);
  }
  if (state === "ASK_NAME") {
    const doctor = await findDoctor(clinic.id, context.doctorId ?? "");
    return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, botText(lang).dayPrompt(doctor?.name ?? ""));
  }
  const before: Record<string, string> = {
    ASK_GENDER: "ASK_NAME",
    ASK_AGE: "ASK_GENDER",
    ASK_GUARDIAN: "ASK_AGE",
    CONSENT: context.guardianName ? "ASK_GUARDIAN" : "ASK_AGE",
  };
  const previous = before[state] ?? "ASK_NAME";
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: previous, context });
  return detailQuestion(clinic, previous, context, lang);
}

/** "Rehne do", "stop booking": leave the booking half-way. STOP alone stays the opt-out from reminders. */
function isStopWord(text: string) {
  return /^(stop booking|cancel booking|cancel karo|cancel kar do|exit|quit|rehne do|rehene do|rahne do|nahi chahiye|nahi karna|band karo|रहने दो|नहीं चाहिए|बुकिंग रोकें|રહેવા દો|નથી જોઈતું|બુકિંગ રોકો)$/i.test(
    text.trim().replace(/[.!।]+$/, ""),
  );
}

/** Leaves the booking or date change the patient is in. Nothing is saved; a visit being moved stays put. */
async function stopFlow(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const open = await freshConversation(clinic.id, phone);
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  const moving = open?.context?.rescheduleId
    ? (await activeForClinic(clinic.id, phone)).find((visit) => visit.id === open.context?.rescheduleId)
    : undefined;
  if (moving) return withActions(lang, t.changeStopped(visitDay(moving.visitDate, lang)), ["status", "cancel", "help"]);
  return withActions(lang, t.bookingStopped, ["book", "help"]);
}

async function faqFor(
  clinic: ClinicRecord,
  phone: string,
  text: string,
  lang: BotLanguage,
  options: { ratings?: boolean } = {},
): Promise<BotReply | undefined> {
  if (/\b(location|address|kahan|where|map|maps|direction|directions|pincode|landmark)\b/i.test(text)) {
    return withActions(lang, await addressReply(clinic, lang), ["book", "timings"]);
  }
  if (/\b(timing|timings|hours|time|schedule|open|close|khula|band|kab|sunday)\b/i.test(text)) {
    return withActions(lang, await timingReply(clinic, lang), ["book", "location"]);
  }
  if (/\b(fee|fees|charge|charges|cost|price|kitna|paisa|rate)\b/i.test(text)) {
    return withActions(lang, await feesReply(clinic, lang), ["book", "location"]);
  }
  if (/\b(doctor|doctors|specialist|specialty|specialties|qualification)\b/i.test(text)) {
    return withActions(lang, await doctorsListReply(clinic, lang), ["book", "timings"]);
  }
  if (/\b(review|rating|feedback|google|rate)\b/i.test(text)) {
    return reviewReply(clinic);
  }
  if (/\b(facility|facilities|parking|wheelchair|pharmacy|lab)\b/i.test(text)) {
    return withActions(lang, await facilitiesReply(clinic, lang), ["book", "location"]);
  }

  // 5-Star Reputation Engine: Smart Rating Filter
  if (options.ratings === false) return undefined;
  const trimmed = text.trim();
  // Someone who was never a patient here is not rating a visit, whatever digit they sent.
  if (/^[1-5*⭐]/.test(trimmed) && (await findPatientsByPhone(clinic.id, phone)).length === 0) return undefined;
  if (/^([1-5]|\*{1,5}|⭐{1,5}|[1-5]\s*stars?)$/i.test(trimmed)) {
    const stars = /^[1-5]/.test(trimmed) ? Number(trimmed[0]) : [...trimmed].filter((char) => char === "*" || char === "⭐").length;
    return ratingReply(clinic, phone, stars, trimmed, lang);
  }
  return undefined;
}

/**
 * Saves the rating against the patient's latest visit. A happy patient is asked for a public review;
 * an unhappy one is asked what went wrong, and that reaches the clinic team privately.
 */
async function ratingReply(clinic: ClinicRecord, phone: string, stars: number, rating: string, lang: BotLanguage): Promise<BotReply> {
  const saved = await recordFeedback({ clinicId: clinic.id, phoneE164: phone, rating: stars, today: getClinicToday(clinic.timezone) });
  if (stars >= 4) {
    const reviewUrl = planLimitsFor(clinic).allowGoogleReview ? clinic.googleReviewUrl : null;
    if (reviewUrl) {
      return `*Thank you for your rating* 🌟\n\nWe are glad your visit went well. Could you spare 15 seconds to share a review on Google? It helps other patients find ${clinic.name}.\n\n${reviewUrl}`;
    }
    return `*Thank you for your rating* 🌟\n\nWe truly appreciate your trust. Wishing you and your family good health.`;
  }
  if (planLimitsFor(clinic).allowStaffInbox) await forwardLowRating(clinic, phone, rating);
  // The next message is the patient's own words about what went wrong.
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "FEEDBACK_NOTE", context: { feedbackId: saved.id } });
  return `*Thank you for telling us* 🙏\n\nWe are sorry your visit did not go well. What went wrong? Please write it in one message; only the ${clinic.name} team will read it.`;
}

/** Puts a patient's tap in the desk inbox, with who they are and their visit today. */
async function tellDesk(clinic: ClinicRecord, phone: string, title: string, what: string, quiet = false, plain = false) {
  const today = getClinicToday(clinic.timezone);
  const visits = plain ? [] : (await activeForClinic(clinic.id, phone)).filter((visit) => visit.visitDate === today);
  // "On my way" for a visit on another day is not worth a desk alert.
  if (quiet && visits.length === 0) return;
  const patients = await findPatientsByPhone(clinic.id, phone);
  const who = plain
    ? "A patient"
    : visits.map((visit) => `${visit.patientName} (queue no. ${visit.tokenNo}, ${visit.doctorName})`).join(", ") ||
    patients.map((patient) => patient.name).join(", ") ||
    "A patient";
  const { pushClinicInbox } = await import("../inbox.notify.ts");
  await pushClinicInbox({
    clinicId: clinic.id,
    type: "support",
    title,
    body: `${who} · ${maskPhone(phone, clinic.country)} ${what}`,
    href: "/app/messages",
  });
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
    href: "/app/feedback",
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

/**
 * The clinic's name and everything the chat can do, with booking first. Without a visit booked,
 * the rows about a visit are left out: each would only answer "you have no visit".
 */
async function startMenu(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const hasVisit = (await activeForClinic(clinic.id, phone)).length > 0;
  const t = botText(lang);
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  const keys: Array<keyof Messages["actionHints"]> = hasVisit
    ? ["book", "status", "change", "cancel", "location", "timings", "fees", "help"]
    : ["book", "timings", "fees", "location", "help"];
  return {
    prompt: t.menuPrompt(clinic.name),
    // Language sits in the list as one more choice, instead of a line under every menu.
    options: [
      ...keys.map((key) => ({ id: `kw:${key}`, title: t.actions[key], description: key === "help" && !deskCanReply(clinic) ? t.helpHintNoReply : t.actionHints[key] })),
      { id: "kw:language", title: LANGUAGE_ROW.title, description: LANGUAGE_ROW.description },
    ],
    button: t.menuButton,
    footer: t.footer,
  };
}

/** The same in every language, so anyone can find it. */
const LANGUAGE_ROW = { title: "🌐 Language · भाषा", description: "English · हिंदी" };

/** Two buttons, English and Hindi. A tap sets the chat's language and opens the menu in it. */
function languageChoice(lang: BotLanguage): BotReply {
  return {
    prompt: "*Choose your language*\nभाषा चुनें",
    options: [
      { id: "kw:english", title: "English" },
      { id: "kw:hindi", title: "हिंदी" },
    ],
    footer: botText(lang).footer,
  };
}

/** WhatsApp shows 10 rows in a list; one is "Stop booking". A clinic with more doctors gets pages. */
const DOCTOR_ROWS = 9;

async function bookingStart(clinic: ClinicRecord, phone: string, booking: BookingService, lang: BotLanguage, extra: Context = {}, from = 0): Promise<BotReply> {
  const t = botText(lang);
  // A lab's patients choose tests, home or lab collection and a time, which fits the booking page.
  if (clinic.kind === "lab") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.labBookOnline(clinic.name, bookingPage(clinic, phone)), ["status", "location", "help"]);
  }
  const doctors = await bookableDoctors(clinic);
  if (doctors.length === 0) return withActions(lang, t.noDoctors(contactSuffix(clinic)), ["help"]);
  const doctor = doctors[0];
  // Booking can also happen on the web page, where the patient picks an exact time slot.
  const page = bookingPage(clinic, phone);
  if (doctors.length === 1 && doctor) {
    const link = bookingPage(clinic, phone, { doctor: doctor.id });
    return askForDay(booking, clinic, phone, { ...extra, doctorId: doctor.id }, doctor.name, lang, `${t.dayPrompt(doctor.name)}\n\n${t.pickTimeOnline(link)}`);
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "CHOOSE_DOCTOR", context: { ...extra, doctorOptions: doctors.map((row) => row.id).join(",") } });
  // The numbers run on across pages, so "12" typed on any page is still doctor 12.
  const rows = numbered(doctors.map((row) => row.name));
  const paged = rows.length > DOCTOR_ROWS;
  const size = paged ? DOCTOR_ROWS - 1 : DOCTOR_ROWS;
  const start = from < rows.length ? from : 0;
  const next = start + size < rows.length ? start + size : 0;
  return {
    prompt: `${t.chooseDoctor}\n\n${t.pickTimeOnline(page)}`,
    options: [
      ...rows.slice(start, start + size),
      ...(paged ? [{ id: `do:doctors:${next}`, title: t.moreDoctors }] : []),
      { id: "do:stop", title: t.stopBooking },
    ],
    button: t.chooseButton,
    footer: t.footer,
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
  // Moving a visit: its own day is not a choice, and neither is today or a past day.
  const today = getClinicToday(clinic.timezone);
  const days = (await booking.getAvailableDays(clinic.id, context.doctorId ?? "", undefined, { forPatients: true }))
    .filter((day) => day.date !== context.moveFrom && (!context.moveFrom || day.date > today))
    .slice(0, 5);
  if (days.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, botText(lang).noDays(doctorName), ["book", "help"]);
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CHOOSE_DAY",
    context: { ...context, dayOptions: days.map((day) => day.date).join(",") },
  });
  const t = botText(lang);
  return {
    // How to type a date, under every day list, so nobody has to guess the format.
    prompt: `${prompt}\n\n${t.dateHint}`,
    options: [
      ...numbered(days.map((day) => dayLabel(day.date, lang))),
      // A way out at every step: a booking stops, a date change keeps the old date.
      { id: "do:stop", title: context.rescheduleId ? t.keepDate : t.stopBooking },
    ],
    button: t.chooseButton,
    footer: t.footer,
  };
}

/** The doctors a patient can book now. */
async function bookableDoctors(clinic: ClinicRecord) {
  return (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive && doctor.onDuty);
}

/** "Dr Mehta" or "mehta" typed instead of tapped. Undefined unless it fits exactly one doctor. */
function doctorByName<T extends { name: string }>(doctors: T[], text: string): T | undefined {
  const words = (value: string) =>
    value.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter((word) => word && !["dr", "doctor", "ji", "sir", "madam", "mam"].includes(word));
  const typed = words(text);
  if (typed.length === 0 || typed.some((word) => word.length < 3)) return undefined;
  const found = doctors.filter((doctor) => {
    const name = words(doctor.name);
    return typed.every((word) => name.some((part) => part.startsWith(word)));
  });
  return found.length === 1 ? found[0] : undefined;
}

async function chooseDoctor(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const doctors = await bookableDoctors(clinic);
  // The numbers are those of the list the patient saw: a doctor going off duty since then must not
  // turn "3" into someone else. A tapped row also carries the name, which may be from an older list.
  const { doctorOptions, ...rest } = context;
  const shown = (doctorOptions ?? "").split(",").filter(Boolean);
  const choice = parseChoice(text);
  const everyone = await listDoctors(clinic.id);
  const numberedId = choice === null ? undefined : (shown.length ? shown : doctors.map((row) => row.id))[choice - 1];
  const byNumber = everyone.find((row) => row.id === numberedId);
  const tapped = text.trim().replace(/^\d{1,2}\.\s+/, "");
  const chosen =
    choice !== null && tapped !== text.trim() && byNumber?.name.trim() !== tapped
      ? (doctors.find((row) => row.name.trim() === tapped) ?? everyone.find((row) => row.name.trim() === tapped) ?? byNumber)
      : (byNumber ?? doctorByName(doctors, text));
  const doctor = doctors.find((row) => row.id === chosen?.id);
  if (chosen && !doctor) {
    const again = await bookingStart(clinic, phone, booking, lang, rest);
    const gone = botText(lang).doctorNotNow(chosen.name);
    return typeof again === "string" ? `${gone}\n\n${again}` : { ...again, prompt: `${gone}\n\n${again.prompt}` };
  }
  if (!doctor) {
    // The list again, with its buttons, instead of asking for a number they would have to scroll up for.
    const again = await bookingStart(clinic, phone, booking, lang, rest);
    return typeof again === "string" ? again : { ...again, prompt: `${botText(lang).notUnderstood}\n\n${again.prompt}` };
  }
  return askForDay(booking, clinic, phone, { ...rest, doctorId: doctor.id }, doctor.name, lang, botText(lang).dayPrompt(doctor.name));
}

async function chooseDay(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const doctorId = context.doctorId;
  if (!doctorId) return startMenu(clinic, phone, lang);
  const today = getClinicToday(clinic.timezone);
  const offered = (context.dayOptions ?? "").split(",").filter(Boolean);
  // "20/11", "20 Nov", or "friday" may be any open day, not only the five listed.
  const open = (await booking.getAvailableDays(clinic.id, doctorId, undefined, { forPatients: true })).map((day) => day.date);
  const written = typedDay(text, open, offered.length);
  // "2.11" is a date; a tapped "2. Wed, 18 Nov" is choice 2.
  const dateFirst = /^\d{1,2}[\/\-.]\d{1,2}\b/.test(text.trim()) && !/^\d{1,2}\.\s/.test(text.trim());
  const picked = dateFirst ? undefined : offered[(parseChoice(text) ?? 0) - 1];
  const selected = isToday(text) ? today : isTomorrow(text) ? addDays(today, 1) : isDayAfterTomorrow(text) ? addDays(today, 2) : (picked ?? written ?? text.trim());

  // Moving an existing visit: the patient's details are already on file. From "Change date or
  // time", the time on the new day is asked next.
  if (context.rescheduleId) {
    return context.pickTime ? timesOnNewDay(booking, clinic, phone, context, selected, lang) : moveVisit(booking, clinic, phone, context, selected, lang);
  }

  if (!open.includes(selected)) {
    // "Not open" only answers a day; anything else was simply not a day.
    const isDate = /\d/.test(text) || isValidIsoDate(selected);
    const doctor = await findDoctor(clinic.id, doctorId);
    return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, `${isDate ? t.dayNotOpen : t.notUnderstood}\n\n${t.dayPrompt(doctor?.name ?? "")}`);
  }
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_NAME",
    context: { ...context, visitDate: selected },
  });
  return t.askName;
}

/**
 * Moves a visit to the day the patient picked, with every rule the desk has: the day must still be
 * open (doctor working, not on leave, not full, today's shift not over), the patient must not
 * already be booked that day, and a time slot is kept only if nobody else holds it.
 */
async function moveVisit(
  booking: BookingService,
  clinic: ClinicRecord,
  phone: string,
  context: Context,
  selected: string,
  lang: BotLanguage,
  /** The time picked on the new day; null joins that day's queue; undefined keeps the old time if free. */
  slot?: string | null,
): Promise<BotReply> {
  const t = botText(lang);
  const doctorId = context.doctorId ?? "";
  const reask = async (reason: string) => {
    const doctor = await findDoctor(clinic.id, doctorId);
    return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, `${reason}\n\n${t.changePrompt(context.moveLabel ?? "")}`);
  };
  if (!isValidIsoDate(selected)) return reask(t.dayNotOpen);
  // A booked visit moves to an upcoming day only; a missed one may still be rebooked for today.
  if (context.moveFrom && selected <= getClinicToday(clinic.timezone)) return reask(t.futureOnly);
  // Re-read the visit: it must still be this phone's, still open, and not with the doctor right now.
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === context.rescheduleId);
  const missed = visit ? undefined : await findAppointment(clinic.id, context.rescheduleId ?? "");
  const target = visit ?? (missed?.status === "no_show" && missed.patientPhone === phone ? missed : undefined);
  if (!target) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.noActiveChange, ["book", "help"]);
  }
  if (target.status === "in_consultation") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.withDoctorNow, ["help"]);
  }
  if (target.visitDate === selected && target.status !== "no_show") return reask(t.sameDay(dayLabel(selected, lang)));
  const open = await booking.getAvailableDays(clinic.id, doctorId, undefined, { forPatients: true });
  if (!open.some((day) => day.date === selected)) return reask(t.dayNotOpen);

  let slotDropped = false;
  let newId = "";
  try {
    try {
      newId = await booking.reschedule(clinic.id, target.id, selected, undefined, slot, { confirmInChat: true });
    } catch (error) {
      // Someone else has that time on the new day. Never show their booking; join the queue instead.
      if (!(error instanceof AppError) || error.statusCode !== 409 || !/overlaps/i.test(error.message)) throw error;
      // A time the patient just picked was taken a moment ago: offer the times again.
      if (slot) return timesOnNewDay(booking, clinic, phone, context, selected, lang, botText(lang).slotTakenNow);
      newId = await booking.reschedule(clinic.id, target.id, selected, undefined, null, { confirmInChat: true });
      slotDropped = true;
    }
  } catch (error) {
    if (error instanceof AppError && /already has an open visit/i.test(error.message)) return reask(t.alreadyThatDay);
    if (error instanceof AppError && error.statusCode < 500 && !/overlaps/i.test(error.message)) return reask(error.message);
    console.error(`whatsapp reschedule failed: ${error instanceof Error ? error.message : String(error)}`);
    return reask(t.dayNotOpen);
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  const from = formatClinicDate(target.visitDate, clinic.dateFormat, { monthStyle: "short" });
  const to = formatClinicDate(selected, clinic.dateFormat, { monthStyle: "short" });
  await tellDesk(clinic, phone, "Patient moved a visit on WhatsApp", `moved ${target.patientName}'s visit with ${target.doctorName} from ${from} to ${to}.`, false, true);
  const created = await findAppointment(clinic.id, newId);
  const moved = created
    ? t.movedCard({ ...chatVisit(clinic, created, lang), was: target.status === "no_show" ? null : visitDay(target.visitDate, lang) })
    : t.moved(dayLabel(selected, lang));
  return withActions(lang, slotDropped ? `${moved}\n\n${t.slotDropped}` : moved, ["status", "cancel", "location"]);
}

async function askName(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (!/\p{L}.*\p{L}/u.test(text) || /\d/.test(text)) return t.nameAgain;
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
  const gender = parseGender(text);
  if (!gender) return { prompt: t.askGender, options: numbered(t.genders) };

  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ASK_AGE",
    context: { ...context, gender },
  });
  return t.askAge;
}

async function consentPrompt(clinic: ClinicRecord, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const doctor = await findDoctor(clinic.id, context.doctorId ?? "");
  const review = t.review({
    patient: context.name ?? "",
    age: Number(context.age ?? 0),
    doctor: doctor?.name ?? "",
    date: context.visitDate ? visitDay(context.visitDate, lang) : "",
  });
  return { prompt: `${review}\n\n${t.consent(clinic.name)}`, options: numbered(t.consentOptions) };
}

async function askAge(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const age = parseAge(text);
  if (age === null) return t.ageAgain;
  if (age < 18) {
    await saveConversation({
      clinicId: clinic.id,
      phoneE164: phone,
      state: "ASK_GUARDIAN",
      context: { ...context, age: String(age) },
    });
    return t.askGuardian;
  }
  // The age may have been corrected from a child's; an adult has no guardian.
  const { guardianName: _guardian, ...details } = context;
  const adult: Context = { ...details, age: String(age) };
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: adult,
  });
  return consentPrompt(clinic, adult, lang);
}

async function askGuardian(clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  if (text.trim().length < 2) return botText(lang).guardianAgain;
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CONSENT",
    context: { ...context, guardianName: text.trim() },
  });
  return consentPrompt(clinic, context, lang);
}

async function confirmConsent(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (!isConsent(text)) {
    // Only a clear "No" stops the booking. Anything else (a name typed again, "?") asks again,
    // so one stray message does not throw away everything the patient filled in.
    const no = yesNo(text) === false || text.trim().toLowerCase() === t.consentOptions[1].toLowerCase() || /^2\b/.test(text.trim());
    if (!no) return consentPrompt(clinic, context, lang);
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.consentDeclined, ["book"]);
  }
  const doctorId = context.doctorId;
  const visitDate = context.visitDate;
  const name = context.name;
  const gender = (context.gender as "male" | "female" | "other") || null;
  const age = Number(context.age);
  if (!doctorId || !visitDate || !name || Number.isNaN(age)) return startMenu(clinic, phone, lang);
  try {
    const id = await booking.book({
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
      confirmInChat: true,
    });
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    // Booked from the waiting-room QR for today: the patient is already here.
    if (context.atDoor && visitDate === getClinicToday(clinic.timezone)) {
      await updateStatus(id, "arrived", { arrivedAt: new Date().toISOString() }, "booked");
      await bumpClinic(clinic.id, ["queue"]);
    }
    // The whole visit in this one reply: no separate confirmation template, which would only repeat it.
    const visit = await findAppointment(clinic.id, id);
    if (!visit) return withActions(lang, t.confirmed, ["status", "change", "cancel"]);
    return withActions(lang, t.bookedCard(chatVisit(clinic, visit, lang)), ["status", "change", "cancel"]);
  } catch (error) {
    // Asking for consent again cannot help. The day may be full, so let them choose again.
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    if (!(error instanceof AppError)) {
      // An unexpected failure must reach the logs; the patient only sees a short line.
      console.error(`whatsapp booking failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    return withActions(lang, t.tryAgain(error instanceof AppError ? error.message : "The booking could not be saved."), ["book", "help"]);
  }
}

async function statusReply(clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const active = await activeForClinic(clinic.id, phone);
  if (active.length === 0) return withActions(lang, t.noActive, ["book", "help"]);
  // A family phone can hold several visits; show each one as its own card.
  const cards = active.slice(0, 6).map((visit) =>
    t.visitCard({
      patient: visit.patientName,
      doctor: visit.doctorName,
      date: visitDay(visit.visitDate, lang),
      queueNo: visit.tokenNo,
      status: t.statusLabel(visit.status),
    }),
  );
  const title = active.length > 1 ? t.visitsTitle(active.length) : t.visitTitle;
  return withActions(lang, `${title}\n\n${cards.join("\n\n")}`, ["change", "cancel", "location"]);
}

/** Most visits one cancel question can list: WhatsApp shows ten choices, and one is "keep". */
const MAX_CANCEL_CHOICES = 9;

/** One date format in every patient message, in the patient's language: "Mon, 16 Nov 2026". */
function visitDay(isoDate: string, lang: BotLanguage) {
  return `${dayLabel(isoDate, lang)} ${isoDate.slice(0, 4)}`;
}

/**
 * One visit as a list row: "1. Asha · 18 Nov" (WhatsApp cuts titles at 24 characters), with the
 * weekday, doctor, and queue number underneath, so two visits for one person never look the same.
 */
function visitRow(
  visit: { id: string; tokenNo: number; patientName: string; doctorName: string; visitDate: string },
  index: number,
  lang: BotLanguage,
  action: "cancel" | "change",
) {
  const day = shortDay(visit.visitDate, lang);
  const room = 24 - `${index + 1}. `.length - ` · ${day}`.length;
  const first = (visit.patientName.trim().split(/\s+/)[0] ?? "").slice(0, Math.max(room, 4));
  return {
    id: `do:${action}:${visit.id}`,
    title: `${index + 1}. ${first} · ${day}`.slice(0, 24),
    description: `${dayLabel(visit.visitDate, lang).split(/[ ,]/)[0]} · ${visit.doctorName} · ${botText(lang).queueShort} ${visit.tokenNo}`.slice(0, 72),
  };
}

function visitLine(_clinic: ClinicRecord, visit: { tokenNo: number; patientName: string; doctorName: string; visitDate: string }, lang: BotLanguage) {
  const date = visitDay(visit.visitDate, lang);
  return `${visit.patientName} · ${visit.doctorName} · ${date} · ${botText(lang).queueShort} ${visit.tokenNo}`;
}

/**
 * Asks before cancelling, because one family phone often holds several visits and a cancelled
 * token cannot come back. The patient picks the visit by number; the last choice keeps everything.
 */
async function cancelReply(clinic: ClinicRecord, phone: string, lang: BotLanguage, offerMove = false): Promise<BotReply> {
  const t = botText(lang);
  const open = await activeForClinic(clinic.id, phone);
  // A visit in progress is the desk's to close; cancelling it from the chat would empty the room.
  const active = open.filter((visit) => visit.status !== "in_consultation").slice(0, MAX_CANCEL_CHOICES);
  if (active.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    if (open.length > 0) return withActions(lang, t.withDoctorNowCancel, ["status", "help"]);
    return withActions(lang, t.noActiveCancel, ["book", "help"]);
  }
  // One visit: nothing to choose, so ask straight away whether to cancel it.
  if (active.length === 1) return askCancel(clinic, phone, active[0]!, lang, offerMove);
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "CANCEL_PICK",
    context: { cancelIds: active.map((visit) => visit.id).join(",") },
  });
  const lines = numbered(active.map((visit) => visitLine(clinic, visit, lang))).join("\n");
  // Each row carries its visit: a tap on this list later, even after another cancel, still means
  // that visit, and never "option 2" of whatever the chat is doing by then.
  return {
    prompt: t.cancelPick(lines),
    options: [
      ...active.map((visit, index) => visitRow(visit, index, lang, "cancel")),
      { id: "do:keep", title: `${active.length + 1}. ${t.cancelKeep}` },
    ],
    button: t.chooseButton,
    footer: t.footer,
  };
}

/** "yes"/"haan"/1 or "no"/"nahi"/2, in any of the patient's languages; null when it is neither. */
function yesNo(text: string): boolean | null {
  const word = text.trim().toLowerCase().replace(/[.!।]+$/, "");
  if (/^(1|yes|y|ok|okay|haan|haa|han|ha|ji|ji haan|confirm|cancel it|yes, cancel it|हाँ|हां|हाँ, रद्द करें|હા)$/.test(word)) return true;
  if (/^(2|no|n|nahi|nahin|na|keep|keep my visit|नहीं|ना|विज़िट रहने दें|ના)$/.test(word)) return false;
  return null;
}

/**
 * The last question before a visit is cancelled, since a cancelled queue number cannot come back.
 * The buttons carry the visit, so an old tap still means this visit.
 */
async function askCancel(clinic: ClinicRecord, phone: string, visit: ActiveVisit, lang: BotLanguage, offerMove = false): Promise<BotReply> {
  const t = botText(lang);
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "CANCEL_CONFIRM", context: { cancelId: visit.id } });
  return {
    prompt: t.cancelConfirm(visitLine(clinic, visit, lang)),
    options: [
      { id: `do:cancelyes:${visit.id}`, title: t.cancelYes },
      // "Kal nahi aa paunga" often means another day, not no visit at all.
      ...(offerMove ? [{ id: `do:change:${visit.id}`, title: t.actions.change }] : []),
      { id: "do:keep", title: t.cancelKeep },
    ],
  };
}

/** A visit picked to cancel, from a list or a message's button: ask first. */
async function confirmCancelFor(clinic: ClinicRecord, phone: string, visitId: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const open = await activeForClinic(clinic.id, phone);
  const visit = open.find((row) => row.id === visitId);
  if (!visit) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    const past = await findAppointment(clinic.id, visitId);
    if (past && past.patientPhone === phone && past.status === "cancelled") return withActions(lang, t.alreadyCancelled(past.tokenNo), ["status", "book"]);
    return withActions(lang, t.noActiveCancel, ["book", "help"]);
  }
  if (visit.status === "in_consultation") return withActions(lang, t.withDoctorNowCancel, ["status", "help"]);
  return askCancel(clinic, phone, visit, lang);
}

/** The typed answer to "Cancel this visit?". */
async function cancelConfirmAnswer(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const answer = yesNo(text);
  // Neither yes nor no: ask the same question again, with its buttons.
  if (answer === null) return confirmCancelFor(clinic, phone, context.cancelId ?? "", lang);
  if (!answer) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.cancelKept, ["status", "change"]);
  }
  return cancelVisitById(booking, clinic, phone, context.cancelId ?? "", lang);
}

/** Cancels one visit of this phone, whichever list or message the patient tapped it from. */
async function cancelVisitById(booking: BookingService, clinic: ClinicRecord, phone: string, visitId: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  // Re-read the visit: it must still belong to this clinic and this phone, and still be open.
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === visitId);
  if (!visit) {
    const past = await findAppointment(clinic.id, visitId);
    if (past && past.patientPhone === phone && past.status === "cancelled") {
      return withActions(lang, t.alreadyCancelled(past.tokenNo), ["status", "book"]);
    }
    return withActions(lang, t.noActiveCancel, ["book", "help"]);
  }
  // Called in while the patient was choosing.
  if (visit.status === "in_consultation") return withActions(lang, t.withDoctorNowCancel, ["status", "help"]);
  try {
    await booking.cancel(clinic.id, visit.id);
  } catch (error) {
    return withActions(lang, error instanceof AppError ? error.message : "The visit could not be cancelled.", ["status", "help"]);
  }
  const date = formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" });
  await tellDesk(clinic, phone, "Patient cancelled on WhatsApp", `cancelled ${visit.patientName}'s visit with ${visit.doctorName} on ${date} (queue no. ${visit.tokenNo}).`, false, true);
  return withActions(lang, t.cancelled(visit.tokenNo), ["book", "help"]);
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
  // "No" / "nahi" while choosing: keep everything, as the last row does.
  if (parseChoice(text) === null && yesNo(text) === false) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.cancelKept, ["status", "change"]);
  }
  const choice = parseChoice(text);
  if (choice === null || choice < 1 || choice > ids.length + 1) {
    const again = await cancelReply(clinic, phone, lang);
    return typeof again === "string" ? again : { ...again, prompt: `${t.notUnderstood}\n\n${again.prompt}` };
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  if (choice === ids.length + 1) return withActions(lang, t.cancelKept, ["status", "change"]);
  return confirmCancelFor(clinic, phone, ids[choice - 1] ?? "", lang);
}

/** Offers the next open days. A visit on the doctor's leave day is the one to move first. */
async function changeReply(booking: BookingService, clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const active = await activeForClinic(clinic.id, phone);
  if (active.length === 0) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.noActiveChange, ["book", "help"]);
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
      prompt: t.changePick(numbered(shown.map((row) => visitLine(clinic, row, lang))).join("\n")),
      options: shown.map((row, index) => visitRow(row, index, lang, "change")),
      button: t.chooseButton,
      footer: t.footer,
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
  if (choice === null || choice < 1 || choice > ids.length) {
    const again = await changeReply(booking, clinic, phone, lang);
    return typeof again === "string" ? again : { ...again, prompt: `${t.notUnderstood}\n\n${again.prompt}` };
  }
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === ids[choice - 1]);
  if (!visit) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return t.noActiveChange;
  }
  return askToMove(booking, clinic, phone, visit, lang);
}

type ActiveVisit = Awaited<ReturnType<typeof activeForClinic>>[number];

/**
 * "Change date or time": another time on the same day (the queue number stays), or another day
 * (then its time). The visit stays booked until the new one is picked, so nothing is lost half-way.
 */
async function askToMove(booking: BookingService, clinic: ClinicRecord, phone: string, visit: ActiveVisit, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  void booking;
  if (visit.status === "in_consultation") {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.withDoctorNow, ["help"]);
  }
  // With a signed link (always, in production): the change page shows the visit, the upcoming
  // days and their free times. The chat steps below stay for when no link can be made.
  const link = visit.status === "booked" ? visitChangeUrl(clinic, visit.id, phone) : null;
  if (link) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.changeLink(visitLine(clinic, visit, lang), visit.timeSlot?.trim() || null, link), ["status", "cancel", "help"]);
  }
  const today = getClinicToday(clinic.timezone);
  const rows: Row[] = [];
  if (visit.status === "booked" && visit.visitDate >= today) {
    rows.push({ id: `do:sametime:${visit.id}`, title: t.sameDayTime, description: visitDay(visit.visitDate, lang) });
  }
  rows.push({ id: `do:otherday:${visit.id}`, title: t.anotherDay }, { id: "do:keep", title: t.cancelKeep });
  return offerRows(clinic, phone, { rescheduleId: visit.id }, t.rescheduleAsk(visitLine(clinic, visit, lang), visit.timeSlot?.trim() || null), rows, lang);
}

type Row = { id: string; title: string; description?: string };

/** A WhatsApp list holds 10 rows: up to 8 times, then "another day" and "keep". */
const MAX_TIME_ROWS = 8;

/**
 * Sends a list and keeps its rows with the chat, so a typed "2" or "11:30" means the same row as
 * a tap. Each row id carries everything it needs, so an old list still works later.
 */
async function offerRows(clinic: ClinicRecord, phone: string, context: Context, prompt: string, rows: Row[], lang: BotLanguage, minutes: Array<number | null> = []): Promise<BotReply> {
  const t = botText(lang);
  await saveConversation({
    clinicId: clinic.id,
    phoneE164: phone,
    state: "ROW_PICK",
    context: { ...context, rows: rows.map((row) => row.id).join("|"), rowTimes: rows.map((_row, index) => minutes[index] ?? "").join(",") },
  });
  return {
    prompt,
    options: rows.map((row, index) => ({ ...row, title: `${index + 1}. ${row.title}`.slice(0, 24) })),
    button: t.chooseButton,
    footer: t.footer,
  };
}

/** A typed answer to a list: a row number, or a time ("11:30", "5 pm", "11 baje"). */
async function rowPick(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, context: Context, lang: BotLanguage): Promise<BotReply> {
  const rows = (context.rows ?? "").split("|").filter(Boolean);
  const times = (context.rowTimes ?? "").split(",");
  const asTime = typedTimes(text);
  // "5 pm" is a time, not row 5; a bare "2" is a row.
  const looksLikeTime = /[:.]\d{2}|am|pm|a\.m|p\.m|baje|बजे/i.test(text);
  let id: string | undefined;
  if (looksLikeTime || parseChoice(text) === null || (parseChoice(text) ?? 0) > rows.length) {
    const index = times.findIndex((value) => value !== "" && asTime.includes(Number(value)));
    if (index >= 0) id = rows[index];
  }
  if (!id && !looksLikeTime) id = rows[(parseChoice(text) ?? 0) - 1];
  if (id) return doAction(booking, clinic, phone, id, lang);
  const t = botText(lang);
  return asTime.length ? t.slotNotOffered : t.pickFromList;
}

/** "11:30", "11.30", "5 pm", "17:00", "11 baje": the minutes after midnight it may mean. */
function typedTimes(text: string): number[] {
  const match = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.?|p\.m\.?)?\s*(?:baje|बजे)?$/);
  if (!match) return [];
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (hour > 23 || minute > 59) return [];
  const period = match[3]?.[0];
  if (period === "p") return [((hour % 12) + 12) * 60 + minute];
  if (period === "a") return [(hour % 12) * 60 + minute];
  if (hour === 0 || hour >= 13) return [hour * 60 + minute];
  // "11" may be morning or night; "5" is usually evening. Both are tried against the free times.
  return [...new Set([(hour % 12) * 60 + minute, ((hour % 12) + 12) * 60 + minute, hour * 60 + minute])];
}

/** The free times closest to the visit's current time (or the earliest ones), in time order. */
function nearestSlots<T extends { slot: string }>(slots: T[], around: number | null, max: number) {
  if (around === null) return slots.slice(0, max);
  return [...slots]
    .sort((a, b) => Math.abs((slotStartMinutes(a.slot) ?? 0) - around) - Math.abs((slotStartMinutes(b.slot) ?? 0) - around))
    .slice(0, max)
    .sort((a, b) => (slotStartMinutes(a.slot) ?? 0) - (slotStartMinutes(b.slot) ?? 0));
}

/** Other free times on the same day. The queue number stays. */
async function timesSameDay(booking: BookingService, clinic: ClinicRecord, phone: string, visit: ActiveVisit, lang: BotLanguage, note = ""): Promise<BotReply> {
  const t = botText(lang);
  if (visit.status === "arrived") return withActions(lang, t.checkedInTime, ["status", "help"]);
  if (visit.status === "in_consultation") return withActions(lang, t.withDoctorNow, ["help"]);
  const day = visitDay(visit.visitDate, lang);
  const lead = note ? `${note}\n\n` : "";
  const current = slotStartMinutes(visit.timeSlot);
  const free = (await booking.freeSlots(clinic.id, visit.doctorId, visit.visitDate)).filter((row) => row.free && slotStartMinutes(row.slot) !== current);
  const tail: Row[] = [
    { id: `do:otherday:${visit.id}`, title: t.anotherDay },
    { id: "do:keep", title: t.cancelKeep },
  ];
  if (free.length === 0) return offerRows(clinic, phone, { rescheduleId: visit.id }, `${lead}${t.noOtherTime(day)}`, tail, lang);
  const shown = nearestSlots(free, current, MAX_TIME_ROWS);
  return offerRows(
    clinic,
    phone,
    { rescheduleId: visit.id },
    `${lead}${t.timePrompt(day, visit.timeSlot?.trim() || null)}\n\n${t.timeHint}`,
    [...shown.map((row) => ({ id: `do:settime:${visit.id}:${slotStartMinutes(row.slot)}`, title: row.slot })), ...tail],
    lang,
    shown.map((row) => slotStartMinutes(row.slot)),
  );
}

/** The free times on the new day the patient picked, or straight into its queue when it has none. */
async function timesOnNewDay(booking: BookingService, clinic: ClinicRecord, phone: string, context: Context, selected: string, lang: BotLanguage, note = ""): Promise<BotReply> {
  const t = botText(lang);
  const doctorId = context.doctorId ?? "";
  const reask = async (reason: string) => {
    const doctor = await findDoctor(clinic.id, doctorId);
    return askForDay(booking, clinic, phone, context, doctor?.name ?? "", lang, `${reason}\n\n${t.changePrompt(context.moveLabel ?? "")}`);
  };
  if (!isValidIsoDate(selected)) return reask(t.dayNotOpen);
  if (selected === context.moveFrom) return reask(t.sameDay(dayLabel(selected, lang)));
  if (selected <= getClinicToday(clinic.timezone)) return reask(t.futureOnly);
  const open = await booking.getAvailableDays(clinic.id, doctorId, undefined, { forPatients: true });
  if (!open.some((day) => day.date === selected)) return reask(t.dayNotOpen);
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === context.rescheduleId);
  if (!visit) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.noActiveChange, ["book", "help"]);
  }
  const free = (await booking.freeSlots(clinic.id, doctorId, selected)).filter((row) => row.free);
  // A doctor without fixed times that day: the visit joins the queue, as in any booking.
  if (free.length === 0) return moveVisit(booking, clinic, phone, context, selected, lang, null);
  const shown = nearestSlots(free, slotStartMinutes(visit.timeSlot), MAX_TIME_ROWS - 1);
  const lead = note ? `${note}\n\n` : "";
  return offerRows(
    clinic,
    phone,
    { rescheduleId: visit.id },
    `${lead}${t.dayTimePrompt(dayLabel(selected, lang))}\n\n${t.timeHint}`,
    [
      ...shown.map((row) => ({ id: `do:movetime:${visit.id}:${selected}:${slotStartMinutes(row.slot)}`, title: row.slot })),
      { id: `do:movequeue:${visit.id}:${selected}`, title: t.anyTimeQueue },
      { id: `do:otherday:${visit.id}`, title: t.anotherDay },
      { id: "do:keep", title: t.cancelKeep },
    ],
    lang,
    shown.map((row) => slotStartMinutes(row.slot)),
  );
}

/** The context moveVisit needs, rebuilt from the visit, so an old tapped row still works. */
function moveContext(clinic: ClinicRecord, visit: ActiveVisit, lang: BotLanguage): Context {
  return { doctorId: visit.doctorId, rescheduleId: visit.id, moveLabel: visitLine(clinic, visit, lang), moveFrom: visit.visitDate, pickTime: "1" };
}

/** Every tapped row ("do:…"): its id says what to do and to which visit. */
async function doAction(booking: BookingService, clinic: ClinicRecord, phone: string, text: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const [, action, visitId = "", first = "", second = ""] = text.split(":");
  // A visit tapped in a list or on its message: ask first. Only "Yes, cancel it" cancels.
  if (action === "cancel") return confirmCancelFor(clinic, phone, visitId, lang);
  if (action === "cancelyes") return cancelVisitById(booking, clinic, phone, visitId, lang);
  if (action === "stop") return stopFlow(clinic, phone, lang);
  if (action === "doctors") {
    // What the booking already knows (such as "at the clinic now") stays with it.
    const open = await freshConversation(clinic.id, phone);
    const context = open?.state === "CHOOSE_DOCTOR" ? open.context ?? {} : {};
    return bookingStart(clinic, phone, booking, lang, context, Number(visitId) || 0);
  }
  if (action === "keep") {
    const open = await freshConversation(clinic.id, phone);
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    const kept = open?.context?.rescheduleId ? (await activeForClinic(clinic.id, phone)).find((row) => row.id === open.context?.rescheduleId) : undefined;
    if (kept) return withActions(lang, t.changeStopped(visitDay(kept.visitDate, lang)), ["status", "location"]);
    return withActions(lang, t.cancelKept, ["status", "change"]);
  }
  if (action === "changego") return changeByRebooking(booking, clinic, phone, visitId, lang);
  if (!["change", "sametime", "otherday", "settime", "movetime", "movequeue"].includes(action ?? "")) return startMenu(clinic, phone, lang);

  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === visitId);
  if (!visit) {
    await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
    return withActions(lang, t.noActiveChange, ["book", "help"]);
  }
  if (action === "change") return askToMove(booking, clinic, phone, visit, lang);
  if (action === "sametime") return timesSameDay(booking, clinic, phone, visit, lang);
  if (action === "otherday") {
    if (visit.status === "in_consultation") return withActions(lang, t.withDoctorNow, ["help"]);
    const context = moveContext(clinic, visit, lang);
    return askForDay(booking, clinic, phone, context, visit.doctorName, lang, t.changePrompt(context.moveLabel ?? ""));
  }
  if (action === "settime") return setSameDayTime(booking, clinic, phone, visit, Number(first), lang);
  if (action === "movequeue") return moveVisit(booking, clinic, phone, moveContext(clinic, visit, lang), first, lang, null);
  // movetime: the time is re-checked on the day, since the list may be old.
  const context = moveContext(clinic, visit, lang);
  const slot = (await booking.freeSlots(clinic.id, visit.doctorId, first)).find((row) => slotStartMinutes(row.slot) === Number(second));
  if (!slot || !slot.free) return timesOnNewDay(booking, clinic, phone, context, first, lang, t.slotTakenNow);
  return moveVisit(booking, clinic, phone, context, first, lang, slot.slot);
}

/** Moves the visit to another free time on its own day; the queue number stays. */
async function setSameDayTime(booking: BookingService, clinic: ClinicRecord, phone: string, visit: ActiveVisit, minutes: number, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  if (visit.status === "arrived") return withActions(lang, t.checkedInTime, ["status", "help"]);
  let result: Awaited<ReturnType<BookingService["changeTime"]>>;
  try {
    result = await booking.changeTime(clinic.id, visit.id, minutes);
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500) return timesSameDay(booking, clinic, phone, visit, lang, error.message);
    throw error;
  }
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  if (result.changed) {
    const date = formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" });
    await tellDesk(
      clinic,
      phone,
      "Patient changed the time on WhatsApp",
      `moved ${visit.patientName}'s visit with ${visit.doctorName} on ${date} from ${result.previous ?? "queue order"} to ${result.timeSlot} (queue no. ${visit.tokenNo} stays).`,
      false,
      true,
    );
  }
  const updated = (await findAppointment(clinic.id, visit.id)) ?? visit;
  return withActions(lang, t.timeChanged({ ...chatVisit(clinic, updated, lang), was: result.changed ? result.previous : null }), ["status", "cancel", "location"]);
}

/**
 * The patient confirmed a date change: the old visit is cancelled (its place frees up for others),
 * the desk is told, and the patient gets the booking page with the same doctor chosen, to pick any
 * open day and time. "Book a visit" in the chat works too.
 */
async function changeByRebooking(booking: BookingService, clinic: ClinicRecord, phone: string, visitId: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  await saveConversation({ clinicId: clinic.id, phoneE164: phone, state: "START", context: {} });
  const visit = (await activeForClinic(clinic.id, phone)).find((row) => row.id === visitId);
  if (!visit) {
    const past = await findAppointment(clinic.id, visitId);
    // A second tap on the same message: the visit is already gone, so only the link is needed.
    if (past && past.patientPhone === phone && past.status === "cancelled") {
      return withActions(lang, t.changeCancelled(visitLine(clinic, past, lang), rebookLink(clinic, phone, past.doctorId, past.patientId)), ["book", "help"]);
    }
    return withActions(lang, t.noActiveChange, ["book", "help"]);
  }
  if (visit.status === "in_consultation") return withActions(lang, t.withDoctorNow, ["help"]);
  try {
    await booking.cancel(clinic.id, visit.id);
  } catch (error) {
    return withActions(lang, error instanceof AppError ? error.message : "The visit could not be changed.", ["status", "help"]);
  }
  const date = formatClinicDate(visit.visitDate, clinic.dateFormat, { monthStyle: "short" });
  await tellDesk(
    clinic,
    phone,
    "Patient is changing a date on WhatsApp",
    `cancelled ${visit.patientName}'s visit with ${visit.doctorName} on ${date} (queue no. ${visit.tokenNo}) to book a new day.`,
    false,
    true,
  );
  return withActions(lang, t.changeCancelled(visitLine(clinic, visit, lang), rebookLink(clinic, phone, visit.doctorId, visit.patientId)), ["book", "help"]);
}

/** The booking page with the same doctor already chosen. */
function rebookLink(clinic: ClinicRecord, phone: string, doctorId: string, patientId: string | null) {
  return bookingPage(clinic, phone, { doctor: doctorId }, patientId);
}

/**
 * The booking page, with a signed key for this WhatsApp number: the page then knows the family on
 * it (and which patient, after a date change), so nobody types their details again.
 */
function bookingPage(clinic: ClinicRecord, phone: string, query: Record<string, string> = {}, patientId: string | null = null) {
  const token = signRebookToken({ clinicId: clinic.id, phone, patientId });
  const params = new URLSearchParams({ ...query, ...(token ? { r: token } : {}) }).toString();
  return `${clinicBookingPageUrl(clinic)}${params ? `?${params}` : ""}`;
}

async function rebookReply(booking: BookingService, clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const since = addDays(getClinicToday(clinic.timezone), -14);
  const missed = await latestNoShowForPhone(clinic.id, phone, since);
  if (!missed) {
    // After a booking_cancelled message: a fresh booking with the same doctor, since a cancelled row cannot move.
    const cancelled = await latestNoShowForPhone(clinic.id, phone, since, "cancelled");
    if (!cancelled) return withActions(lang, t.rebookNone, ["book", "help"]);
    return askForDay(booking, clinic, phone, { doctorId: cancelled.doctorId }, cancelled.doctorName, lang, t.dayPrompt(cancelled.doctorName));
  }
  const moveLabel = visitLine(clinic, missed, lang);
  return askForDay(
    booking,
    clinic,
    phone,
    { doctorId: missed.doctorId, rescheduleId: missed.id, moveLabel },
    missed.doctorName,
    lang,
    t.changePrompt(moveLabel),
  );
}

/** A visit as the chat card shows it, with the same live-queue link the templates carry. */
function chatVisit(
  clinic: ClinicRecord,
  visit: { patientName: string; doctorName: string; doctorId: string; visitDate: string; timeSlot?: string | null; tokenNo: number },
  lang: BotLanguage,
) {
  return {
    patient: visit.patientName,
    doctor: visit.doctorName,
    date: visitDay(visit.visitDate, lang),
    time: visit.timeSlot?.trim() || null,
    queueNo: visit.tokenNo,
    link: queuePageUrl(clinic.slug, visit.doctorId, visit.tokenNo),
  };
}

/** "Book follow-up": the same doctor as the last finished visit, or the doctor list. */
async function followUpReply(booking: BookingService, clinic: ClinicRecord, phone: string, lang: BotLanguage): Promise<BotReply> {
  const t = botText(lang);
  const since = addDays(getClinicToday(clinic.timezone), -365);
  const last = await latestNoShowForPhone(clinic.id, phone, since, "done");
  const doctor = last ? (await listDoctors(clinic.id)).find((row) => row.id === last.doctorId && row.isActive) : undefined;
  if (!last || !doctor) {
    const menu = await bookingStart(clinic, phone, booking, lang);
    return typeof menu === "string" ? menu : { ...menu, prompt: `${t.followUpNone}\n\n${menu.prompt}` };
  }
  return askForDay(booking, clinic, phone, { doctorId: doctor.id }, doctor.name, lang, t.dayPrompt(doctor.name));
}

/**
 * "I'm at the clinic": today's booked visits on this phone are checked in, as the desk would do,
 * so no more queue messages go to them. The next message is the prescription or bill after the visit.
 * A family that came together is checked in together.
 */
/** "HERE clinic-code", the text the waiting-room QR fills in. */
export function isDoorCheckIn(text: string) {
  return /^HERE\s+[a-z0-9-]+$/i.test(text.trim());
}

async function atClinicReply(
  clinic: ClinicRecord,
  phone: string,
  lang: BotLanguage,
  door?: { atDoor: true; booking: BookingService },
): Promise<BotReply> {
  const t = botText(lang);
  const today = getClinicToday(clinic.timezone);
  const visits = (await activeForClinic(clinic.id, phone)).filter((visit) => visit.visitDate === today && visit.status !== "in_consultation");
  if (visits.length === 0) {
    // At the door with no visit today: book now; the booking is marked arrived when it is for today.
    if (door && clinic.kind !== "lab") return bookingStart(clinic, phone, door.booking, lang, { atDoor: "1" });
    return withActions(lang, t.notToday, ["status", "book"]);
  }
  const now = new Date().toISOString();
  for (const visit of visits) {
    if (visit.status === "booked" && (await updateStatus(visit.id, "arrived", { arrivedAt: now }, "booked"))) {
      await keepTimeIfDoctorBehind(visit, clinic.timezone);
    }
  }
  await bumpClinic(clinic.id, ["queue"]);
  const names = visits.map((visit) => visit.patientName).join(", ");
  await tellDesk(clinic, phone, "Patient is at the clinic", "says they are in the waiting room. Marked as arrived.", true);
  return withActions(lang, t.atClinic(names), ["status", "location"]);
}

/** The visit a "coming" or "late" tap is about: today's first, else the next one booked. */
async function nextVisit(clinic: ClinicRecord, phone: string) {
  const today = getClinicToday(clinic.timezone);
  const visits = (await activeForClinic(clinic.id, phone))
    .filter((visit) => visit.visitDate >= today && visit.status !== "in_consultation")
    .sort((a, b) => a.visitDate.localeCompare(b.visitDate) || a.tokenNo - b.tokenNo);
  return visits[0];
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

async function addressReply(clinic: ClinicRecord, lang: BotLanguage) {
  const words = botText(lang).info;
  const parts: string[] = [`📍 *${clinic.name} · ${words.location}*`];
  if (clinic.address) {
    parts.push(`\n*${words.address}*\n${clinic.address}`);
  }
  if (clinic.googleMapsUrl) {
    parts.push(`\n*${words.directions}*\n${clinic.googleMapsUrl}`);
  }
  if (clinic.emergencyPhone) {
    parts.push(`\n*${words.emergency}*\n${clinic.emergencyPhone}`);
  }
  return parts.join("\n");
}

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

function time12(hhmm: string) {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const period = h >= 12 ? "PM" : "AM";
  const hour = h % 12 || 12;
  return m ? `${hour}:${String(m).padStart(2, "0")} ${period}` : `${hour} ${period}`;
}

/** "Mon–Sat 9 AM–1 PM, 5–9 PM · Sun closed": the clinic's own weekly hours, days with the same hours grouped. */
function weeklyHoursLines(clinic: ClinicRecord, lang: BotLanguage): string[] {
  const words = botText(lang).info;
  const rows = clinic.clinicWeeklyHours ?? [];
  if (rows.length === 0) return [];
  const label = (weekday: number) => {
    const day = rows.find((row) => row.weekday === weekday);
    if (!day || day.closed) return words.closed;
    if (day.open24Hours) return words.open24;
    const shifts = Array.isArray(day.shifts) && day.shifts.length > 0 ? day.shifts : day.openTime && day.closeTime ? [{ openTime: day.openTime, closeTime: day.closeTime }] : [];
    return shifts.map((shift) => `${time12(shift.openTime)}–${time12(shift.closeTime)}`).join(", ") || words.closed;
  };
  const groups: Array<{ days: number[]; hours: string }> = [];
  for (const weekday of WEEK_ORDER) {
    const hours = label(weekday);
    const last = groups.at(-1);
    if (last && last.hours === hours) last.days.push(weekday);
    else groups.push({ days: [weekday], hours });
  }
  return groups.map(({ days, hours }) => {
    const span = days.length === 1 ? words.days[days[0]!] : `${words.days[days[0]!]}–${words.days[days.at(-1)!]}`;
    return `${span}: ${hours}`;
  });
}

async function timingReply(clinic: ClinicRecord, lang: BotLanguage) {
  const words = botText(lang).info;
  const parts: string[] = [`🕒 *${clinic.name} · ${words.timings}*`];
  const week = weeklyHoursLines(clinic, lang);
  if (week.length > 0) {
    parts.push(`\n${week.join("\n")}`);
  } else if (clinic.operatingHours) {
    parts.push(`\n${clinic.operatingHours}`);
  } else {
    // Patients plan a trip around this, so never guess hours the clinic did not give.
    parts.push(`\n${words.askReception(clinic.phone ?? "")}`);
  }
  // A closed day coming up is what a patient most needs to know before they travel.
  const today = getClinicToday(clinic.timezone);
  const closures = (clinic.clinicHolidays ?? [])
    .filter((row) => row.closed && row.date >= today && row.date <= addDays(today, 14))
    .map((row) => `${formatClinicDate(row.date, clinic.dateFormat, { monthStyle: "short" })}${row.label ? ` (${row.label})` : ""}`);
  if (closures.length > 0) parts.push(`\n*${words.closedOn}* ${closures.join(", ")}`);
  return parts.join("\n");
}

async function feesReply(clinic: ClinicRecord, lang: BotLanguage) {
  const words = botText(lang).info;
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = "₹";
  const parts: string[] = [`💳 *${clinic.name} · ${words.fees}*`];
  if (doctors.length === 0) {
    parts.push(`\n${words.noDoctors}`);
  } else {
    doctors.forEach((doc) => {
      let feeLine = `\n*${doc.name}* · ${doc.specialty || "General"}`;
      if (doc.qualification) feeLine += `\n${words.qualification}: ${doc.qualification}`;
      if (doc.consultationFee !== undefined && doc.consultationFee !== null) {
        feeLine += `\n${words.consultation}: ${sym}${doc.consultationFee}`;
      } else {
        feeLine += `\n${words.consultation}: ${words.askClinic}`;
      }
      if (doc.followUpFee !== undefined && doc.followUpFee !== null) {
        feeLine += `\n${words.followUp}: ${sym}${doc.followUpFee}`;
      }
      parts.push(feeLine);
    });
  }
  parts.push(`\n${words.payment}`);
  return parts.join("\n");
}

async function doctorsListReply(clinic: ClinicRecord, lang: BotLanguage) {
  const words = botText(lang).info;
  const doctors = (await listDoctors(clinic.id)).filter((d) => d.isActive);
  const sym = "₹";
  const parts: string[] = [`🩺 *${clinic.name} · ${words.doctors}*`];
  if (doctors.length === 0) {
    parts.push(`\n${words.noDoctors}`);
  } else {
    doctors.forEach((doc) => {
      let docInfo = `\n• *${doc.name}* - ${doc.specialty || "Specialist"}`;
      if (doc.qualification) docInfo += `\n   ${words.qualification}: ${doc.qualification}`;
      if (doc.experienceYears) docInfo += ` | ${words.experience(doc.experienceYears)}`;
      if (doc.roomNumber) docInfo += `\n   ${words.room}: ${doc.roomNumber}`;
      if (doc.consultationFee) docInfo += ` | ${words.fee}: ${sym}${doc.consultationFee}`;
      parts.push(docInfo);
    });
  }
  return parts.join("\n");
}

async function reviewReply(clinic: ClinicRecord) {
  const allowReview = planLimitsFor(clinic).allowGoogleReview;
  const parts: string[] = [`⭐ *Rate & Review ${clinic.name}:*`];
  parts.push("\nHow was your recent consultation? Reply *5* for Excellent or *1 to 3* for Private Feedback.");
  if (allowReview && clinic.googleReviewUrl) {
    parts.push(`\n👉 *Or tap here to leave a 5-Star Google Review directly:*\n${clinic.googleReviewUrl}`);
  } else {
    parts.push("\nPlease share your feedback with our reception desk. Thank you!");
  }
  return parts.join("\n");
}

async function facilitiesReply(clinic: ClinicRecord, lang: BotLanguage) {
  const words = botText(lang).info;
  const parts: string[] = [`🏥 *${clinic.name} · ${words.facilities}*`];
  const list = clinic.facilities ? clinic.facilities.split(",").map((f) => f.trim()).filter(Boolean) : [];
  if (list.length > 0) {
    list.forEach((fac) => {
      parts.push(`• ${fac}`);
    });
  } else {
    // A patient may rely on this (wheelchair access, for example), so never list what was not entered.
    parts.push(words.askReception(clinic.phone ?? ""));
  }
  if (clinic.emergencyPhone) {
    parts.push(`\n*${words.emergency}*\n${clinic.emergencyPhone}`);
  }
  return parts.join("\n");
}
