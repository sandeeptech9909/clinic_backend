import { AppError } from "../../lib/errors.ts";
import { canRunDesk, planLimitsFor } from "../../domain.ts";
import { clinicBookingLink, clinicBookingPageUrl } from "../../lib/booking-link.ts";
import { isTrialExpired } from "../../lib/subscription.ts";
import { findClinicBySlug, type ClinicRecord } from "../../repositories/clinic.repository.ts";
import { findDoctor, listDoctors } from "../../repositories/doctor.repository.ts";
import type { createBookingService } from "../clinic/booking.service.ts";
import type { NotificationService } from "../whatsapp/notification.service.ts";
import type { LabService } from "../lab/lab.service.ts";
import { getLabSettings, listLabTests, type LabTest } from "../../repositories/lab.repository.ts";
import { findStaffById } from "../../repositories/staff.repository.ts";
import { findPatientsByPhone } from "../../repositories/patient.repository.ts";
import { maskPhone } from "../../lib/phone.ts";
import { normalizeEmail, readDeskToken, readEmailProof, readPhoneProof, readRebookToken } from "../../lib/rebook-link.ts";
import { toE164 } from "../../lib/phone.ts";
import { buildUpiPayUrl } from "../../lib/upi-pay.ts";
import { clinicHasRazorpay, createVisitPaymentLink } from "../clinic/clinic-razorpay.service.ts";
import { cleanExternalReferral } from "../clinic/referral.service.ts";

type BookingService = ReturnType<typeof createBookingService>;

export type PublicBookingInput = {
  doctorId: string;
  visitDate: string;
  firstName: string;
  lastName?: string | null;
  /** Not needed with `rebookToken`: the number comes from the signed link. */
  phone?: string | null;
  age: number;
  gender?: "male" | "female" | "other" | null;
  guardianName?: string | null;
  /** A time picked on the page, "10:30 AM - 10:45 AM". Without one the patient joins the day's queue. */
  timeSlot?: string | null;
  /** Labs only: the tests picked, and where the sample is taken. */
  tests?: string[] | null;
  collection?: "lab" | "home" | null;
  address?: { line: string; pincode: string; landmark?: string | null; location?: { lat: number; lng: number } | null } | null;
  /** Labs only: the doctor who sent the patient, if the patient says. */
  referredBy?: string | null;
  /** From a "book your new day" link: the WhatsApp number (and family) the link was sent to. */
  rebookToken?: string | null;
  /** One of that number's patients; their saved details are used. */
  patientId?: string | null;
  /** The patient's email: the booking code goes there (see the booking OTP service). */
  email?: string | null;
  /** From the code sent to that email. */
  emailProof?: string | null;
  /** From the code sent to the WhatsApp number (once Meta approved the code template). */
  phoneProof?: string | null;
  /** From the lab desk's "New booking" button: reception books for the patient, without a code. */
  deskToken?: string | null;
  consent: true;
};

/**
 * The page a patient reaches from the clinic's QR stand: pick a doctor and a day, give their
 * details, and the visit is booked at once, with the confirmation sent on WhatsApp. It works
 * even when the WhatsApp chat bot cannot, because nothing waits on an incoming message.
 */
export function createPublicBookingService(
  booking: BookingService,
  notifications: NotificationService,
  lab?: LabService,
  /** The live API checks every web booking's WhatsApp number with a code (or a link sent to it). */
  options: { requirePhoneCheck?: boolean; codeChannel?: () => Promise<"whatsapp" | "email"> } = {},
) {
  async function openClinic(slug: string) {
    const clinic = await findClinicBySlug(slug.trim().toLowerCase());
    if (!clinic || clinic.deletedAt) throw new AppError(404, "We could not find this clinic. Please scan the QR again or ask the reception.");
    return clinic;
  }

  function closedReason(clinic: ClinicRecord) {
    if ((clinic.status && clinic.status !== "active") || isTrialExpired(clinic)) {
      // The plan and billing are between the clinic and ClinicTurn; patients only need the next step.
      return `Online booking is paused right now. Please contact the reception${clinic.phone ? ` at ${clinic.phone}` : ""}.`;
    }
    return null;
  }

  return {
    async info(slug: string) {
      const clinic = await openClinic(slug);
      const reason = closedReason(clinic);
      const doctors = reason ? [] : (await listDoctors(clinic.id)).filter((doctor) => doctor.isActive && doctor.onDuty);
      const withDays = await Promise.all(
        doctors.map(async (doctor) => ({
          id: doctor.id,
          name: doctor.name,
          specialty: doctor.specialty ?? null,
          qualification: doctor.qualification ?? null,
          photoUrl: doctor.photoUrl ?? null,
          consultationFee: doctor.consultationFee ?? null,
          labCounter: doctor.labCounter ?? null,
          // This month and next: the page shows the first few and the rest on a tap.
          days: await booking.getAvailableDays(clinic.id, doctor.id, undefined, { forPatients: true }),
        })),
      );
      return {
        clinic: {
          name: clinic.name,
          slug: clinic.slug,
          logoUrl: clinic.logoUrl ?? null,
          address: clinic.address ?? null,
          phone: clinic.phone ?? null,
          googleMapsUrl: clinic.googleMapsUrl ?? null,
          country: clinic.country || "IN",
          currencySymbol: clinic.currencySymbol || "₹",
        },
        kind: clinic.kind,
        open: !reason,
        closedReason: reason,
        // A lab offers its two counters; home collection only on plans that include it.
        doctors:
          clinic.kind === "lab"
            ? withDays.filter((row) => row.labCounter && (row.labCounter !== "home" || planLimitsFor(clinic).allowHomeCollection))
            : withDays,
        // A lab's test menu: what each costs, how to prepare, and whether it can be done at home.
        tests: clinic.kind === "lab" && !reason ? publicTests(await listLabTests(clinic.id)) : [],
        // What home collection costs, so the page can show it before the patient books.
        homeCollection: clinic.kind === "lab"
          ? await getLabSettings(clinic.id).then(({ homeCharge, freeAbove }) => ({ homeCharge, freeAbove }))
          : null,
        whatsappLink: clinicBookingLink(clinic),
        pageUrl: clinicBookingPageUrl(clinic),
        // Where the booking code goes: WhatsApp once Meta approved it, email until then.
        codeBy: options.codeChannel ? await options.codeChannel() : ("email" as const),
      };
    },

    /** Times to pick for one doctor on one open day. */
    async slots(slug: string, doctorId: string, visitDate: string) {
      const clinic = await openClinic(slug);
      if (closedReason(clinic)) return { slots: [] };
      const doctor = (await listDoctors(clinic.id)).find((row) => row.id === doctorId && row.isActive && row.onDuty);
      if (!doctor) throw new AppError(404, "This doctor is not taking bookings right now.");
      const open = await booking.getAvailableDays(clinic.id, doctor.id, undefined, { forPatients: true });
      if (!open.some((day) => day.date === visitDate)) return { slots: [] };
      return { slots: await booking.freeSlots(clinic.id, doctor.id, visitDate) };
    },

    /**
     * The people already booked from the WhatsApp number a link was sent to, so the page can show
     * them by name. The number stays masked; a forged, expired or other clinic's link shows nothing.
     */
    async knownPatients(slug: string, token: string) {
      const clinic = await openClinic(slug);
      const key = readRebookToken(token);
      if (!key || key.clinicId !== clinic.id) return { patients: [], phoneMasked: null, preferredId: null };
      const patients = (await findPatientsByPhone(clinic.id, key.phone)).slice(0, 8);
      return {
        phoneMasked: maskPhone(key.phone, clinic.country),
        preferredId: patients.some((row) => row.id === key.patientId) ? key.patientId : (patients[0]?.id ?? null),
        patients: patients.map((row) => {
          const [first = row.name, ...rest] = row.name.trim().split(/\s+/);
          return {
            id: row.id,
            firstName: row.firstName?.trim() || first,
            lastName: row.lastName?.trim() || rest.join(" ") || null,
            age: row.age ?? null,
            gender: row.gender ?? null,
          };
        }),
      };
    },

    async book(slug: string, input: PublicBookingInput) {
      const clinic = await openClinic(slug);
      const reason = closedReason(clinic);
      if (reason) throw new AppError(403, reason);
      if (input.consent !== true) throw new AppError(400, "Please agree to the clinic storing your details to book.");
      // From a "book your new day" link: the number is the one the link went to, and a chosen
      // family member keeps their saved details.
      let phone = input.phone?.trim() ?? "";
      let known: Awaited<ReturnType<typeof findPatientsByPhone>>[number] | undefined;
      if (input.rebookToken) {
        const key = readRebookToken(input.rebookToken);
        if (!key || key.clinicId !== clinic.id) throw new AppError(400, "This link has expired. Please enter the patient's details to book.");
        phone = key.phone;
        if (input.patientId) {
          known = (await findPatientsByPhone(clinic.id, key.phone)).find((row) => row.id === input.patientId);
          if (!known) throw new AppError(400, "Please choose who the visit is for again.");
        }
      }
      if (phone.replace(/\D/g, "").length < 8) throw new AppError(400, "Enter a WhatsApp number");
      // A link sent to the WhatsApp number proves the patient already; otherwise the code sent to
      // the number (WhatsApp) or to the email must have been entered.
      let phoneVerified: boolean | null = input.rebookToken ? true : null;
      let email: string | null = null;
      let atDesk = false;
      if (input.deskToken) {
        const desk = readDeskToken(input.deskToken);
        // The login must still work here: a removed or switched-off person cannot keep booking.
        const person = desk && desk.clinicId === clinic.id ? await findStaffById(desk.staffId) : null;
        if (!person || person.clinicId !== clinic.id || person.deletedAt || !canRunDesk(person)) {
          throw new AppError(403, "This desk page has expired. Open New booking from the lab desk again.");
        }
        atDesk = true;
      }
      if (!input.rebookToken && !atDesk && (options.requirePhoneCheck || input.emailProof || input.phoneProof)) {
        const byPhone = readPhoneProof(input.phoneProof);
        const e164 = toE164(phone.replace(/\D/g, "").replace(/^91(?=\d{10}$)/, ""), clinic.country || "IN");
        const phoneOk = byPhone !== null && byPhone.clinicId === clinic.id && byPhone.phone === e164;
        const byEmail = readEmailProof(input.emailProof);
        const typed = normalizeEmail(input.email);
        const emailOk = byEmail !== null && byEmail.clinicId === clinic.id && byEmail.email === typed;
        if (!phoneOk && !emailOk) throw new AppError(403, "Please verify with the code we send, then book.");
        if (emailOk) email = typed;
        phoneVerified = true;
      }
      const firstName = known ? known.firstName?.trim() || known.name.split(/\s+/)[0] || known.name : input.firstName.trim();
      const lastName = known ? known.lastName?.trim() || known.name.split(/\s+/).slice(1).join(" ") || null : input.lastName?.trim() || null;
      const name = known ? known.name : [firstName, lastName ?? ""].map((part) => part.trim()).filter(Boolean).join(" ");
      // The day must still be open: the page may have been left open while it filled up or the shift ended.
      const open = await booking.getAvailableDays(clinic.id, input.doctorId, undefined, { forPatients: true });
      if (!open.some((day) => day.date === input.visitDate)) {
        throw new AppError(409, "That day just filled up or is no longer open. Please pick another day.");
      }
      const timeSlot = input.timeSlot?.trim() || null;
      // A lab booking carries its tests; the counter must match where the sample is taken.
      let labVisit = null;
      if (clinic.kind === "lab") {
        if (!lab) throw new AppError(503, "Lab booking is not available right now.");
        const counter = (await listDoctors(clinic.id)).find((row) => row.id === input.doctorId);
        const collectionPlace = input.collection === "home" ? "home" : "lab";
        if (!counter || counter.labCounter !== (collectionPlace === "home" ? "home" : "visit")) {
          throw new AppError(400, collectionPlace === "home" ? "Choose a home collection time." : "Choose a lab visit time.");
        }
        labVisit = await lab.buildVisit(clinic, { testIds: input.tests ?? [], collection: collectionPlace, address: input.address ?? null, referredBy: input.referredBy ?? null });
        // The collector plans the route by time: a home collection always has one.
        if (collectionPlace === "home" && !input.timeSlot) throw new AppError(400, "Choose a home collection time window.");
      }
      if (timeSlot) {
        const offered = await booking.freeSlots(clinic.id, input.doctorId, input.visitDate);
        if (!offered.some((row) => row.slot === timeSlot && row.free)) {
          throw new AppError(409, "That time was just taken. Please pick another time.");
        }
      }
      // Pro+: optional advance when the clinic has UPI and/or their own Razorpay (clinic or lab).
      const canCollect =
        Boolean(clinic.deskUpiVpa) || clinicHasRazorpay(clinic);
      const holdOn =
        clinic.webBookingHoldEnabled === true &&
        planLimitsFor(clinic).allowDeskUpi &&
        canCollect;
      const doctor = holdOn && !labVisit ? await findDoctor(clinic.id, input.doctorId) : null;
      const holdAmount = holdOn
        ? clinic.webBookingHoldAmountInr && clinic.webBookingHoldAmountInr > 0
          ? clinic.webBookingHoldAmountInr
          : labVisit && labVisit.total > 0
            ? labVisit.total
            : doctor?.consultationFee && doctor.consultationFee > 0
              ? doctor.consultationFee
              : null
        : null;
      let appointment;
      try {
        appointment = await booking.bookAndNotify({
        clinicId: clinic.id,
        doctorId: input.doctorId,
        visitDate: input.visitDate,
        name,
        firstName,
        lastName,
        gender: known ? (known.gender ?? null) : (input.gender ?? null),
        phone,
        age: known ? (known.age ?? input.age) : input.age,
        patientId: known?.id ?? null,
        guardianName: input.guardianName?.trim() || null,
        source: "web",
        // Reception's own booking is a desk booking, not an online one.
        selfBooked: !atDesk,
        phoneVerified,
        email,
        consent: true,
        timeSlot,
        ...(holdAmount
          ? { consultationFee: holdAmount, paymentStatus: "pending" as const }
          : {}),
        ...(!labVisit && input.referredBy?.trim()
          ? { referredBy: cleanExternalReferral({ name: input.referredBy, phone: null }) }
          : {}),
        // A lab sends its own confirmation, with the tests, price and how to prepare.
        ...(labVisit ? { confirmInChat: true } : {}),
      });
      } catch (error) {
        // Never show who holds a time: the desk's message names the other patient.
        if (error instanceof AppError && /overlaps/i.test(error.message)) {
          throw new AppError(409, "That time was just taken. Please pick another time.");
        }
        throw error;
      }
      if (labVisit && lab) {
        const { setLabVisit } = await import("../../repositories/lab.repository.ts");
        await setLabVisit(appointment.id, labVisit);
        await lab.sendBooked(clinic, appointment, labVisit);
      }
      const upiPayUrl =
        holdAmount && clinic.deskUpiVpa
          ? buildUpiPayUrl({
              vpa: clinic.deskUpiVpa,
              payeeName: clinic.name,
              amount: holdAmount,
              note: `Token ${appointment.tokenNo} ${clinic.name}`.slice(0, 80),
            })
          : null;
      let razorpayPayUrl: string | null = null;
      if (holdAmount && clinicHasRazorpay(clinic)) {
        razorpayPayUrl = await createVisitPaymentLink({
          clinic,
          appointmentId: appointment.id,
          amountInr: holdAmount,
          patientName: appointment.patientName,
          patientPhone: phone,
          description: `${clinic.name} · Token ${appointment.tokenNo}`.slice(0, 200),
        });
      }
      // Always expose the advance amount when the visit is Due — even if Razorpay link mint failed
      // and there is no UPI QR (patient still pays at the desk).
      const hold = holdAmount
        ? {
            amount: holdAmount,
            currency: "INR" as const,
            upiPayUrl,
            razorpayPayUrl,
          }
        : null;
      return {
        hold,
        lab: labVisit
          ? { total: labVisit.total, homeCharge: labVisit.homeCharge ?? 0, tests: labVisit.tests.map((row) => row.name), collection: labVisit.collection, fastingHours: labVisit.fastingHours }
          : null,
        timeSlot: appointment.timeSlot ?? null,
        tokenNo: appointment.tokenNo,
        visitDate: appointment.visitDate,
        doctorName: appointment.doctorName,
        patientName: appointment.patientName,
        queueUrl: notifications.queueLink(clinic.slug, appointment.doctorId, appointment.tokenNo),
      };
    },
  };
}

/**
 * The lab's menu for patients: packages first, each with the tests inside and what it saves
 * against booking them one by one. Hidden tests still count inside a package.
 */
function publicTests(all: LabTest[]) {
  const byId = new Map(all.map((row) => [row.id, row]));
  return all
    .filter((test) => test.active)
    .map((test) => {
      const inside = test.includes.map((id) => byId.get(id)).filter((row): row is LabTest => Boolean(row));
      const separate = inside.reduce((sum, row) => sum + row.price, 0);
      return {
        id: test.id,
        name: test.name,
        price: test.price,
        sampleType: test.sampleType,
        fastingHours: test.fastingHours,
        reportTime: test.reportTime,
        homeCollection: test.homeCollection,
        includes: inside.map((row) => ({ id: row.id, name: row.name })),
        saves: inside.length ? Math.max(0, separate - test.price) : 0,
      };
    })
    .sort((a, b) => Number(b.includes.length > 0) - Number(a.includes.length > 0));
}
