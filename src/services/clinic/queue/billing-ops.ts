import { effectiveAutomation, type PaymentMode, type PaymentStatus, type StaffRecord, planLimitsFor } from "../../../domain.ts";
import { clinicOf } from "../../../lib/access.ts";
import { AppError } from "../../../lib/errors.ts";
import { assertActiveSubscription } from "../../../lib/subscription.ts";
import { getClinicToday } from "../../../lib/dates.ts";
import { readInvoiceToken } from "../../../lib/invoice-link.ts";
import { findAppointment, findAppointmentById, updateBillingLines, setCreditNoteDocumentId, updatePayment, type BillingLine } from "../../../repositories/appointment.repository.ts";
import { writeAudit } from "../../../repositories/audit.repository.ts";
import { findClinicById } from "../../../repositories/clinic.repository.ts";
import { afterVisitChanged } from "../after-visit.ts";
import { clearAdvancePaymentReceipt } from "../../../repositories/message.repository.ts";
import { findDoctor } from "../../../repositories/doctor.repository.ts";
import { assertDesk, assertDeskPaymentMode, buildInvoicePdf, doctorForStaff, issueCreditNoteForRefund, latestOutboundDelivery, paymentReminderSent, receiptSent, refundMoneyOnVisit, type QueueContext } from "./shared.ts";

/** Fees at the desk: payment status, payment reminders, receipts, invoice lines, invoice and credit-note PDFs. */
export function createBillingOps(ctx: QueueContext) {
  const { notifications, options } = ctx;
  return {
    /**
     * Due fee: desk asks the patient on WhatsApp to pay (Razorpay link, UPI id, or pay at desk).
     * Once per visit. Amount is remaining after any online advance.
     */
    async remindPayment(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      const today = getClinicToday(clinic?.timezone || "Asia/Kolkata");
      // Today or past Due (aging list). Future visits wait until the day.
      if (appointment.visitDate > today) {
        throw new AppError(409, "Payment reminders are for today’s or past Due visits.");
      }
      if (appointment.status === "cancelled" || appointment.status === "no_show") {
        throw new AppError(409, "This visit is closed. Open a new booking if they still need to pay.");
      }
      if (!["booked", "arrived", "in_consultation", "done"].includes(appointment.status)) {
        throw new AppError(409, "This visit cannot take a payment reminder right now.");
      }
      if (appointment.paymentStatus === "paid" || appointment.paymentStatus === "free") {
        throw new AppError(409, "This visit is already paid.");
      }
      const fee = appointment.consultationFee ?? 0;
      const advance = appointment.advancePaidInr ?? 0;
      const amount = Math.max(0, Math.round((fee - advance) * 100) / 100);
      if (fee <= 0) throw new AppError(400, "No fee is set on this visit.");
      if (amount <= 0) throw new AppError(409, "Nothing left to collect — advance already covers the fee.");
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number. Please call them.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages. Please call them.");
      if ((await paymentReminderSent(clinicOf(staff), appointment.id))) {
        const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
        return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
      }
      if (clinic && !effectiveAutomation(clinic.plan, clinic.automation).paymentReminder) {
        throw new AppError(409, "Payment reminders are switched off in Settings → Messages.");
      }

      // No online link or UPI: the desk. Reads as "How to pay: at the clinic desk (cash or UPI)".
      const AT_DESK = "at the clinic desk (cash or UPI)";
      let payHint = AT_DESK;
      if (clinic && planLimitsFor(clinic).allowDeskUpi) {
        const { createVisitPaymentLink, clinicHasRazorpay } = await import("../clinic-razorpay.service.ts");
        if (clinicHasRazorpay(clinic)) {
          const link = await createVisitPaymentLink({
            clinic,
            appointmentId: appointment.id,
            amountInr: amount,
            patientName: appointment.patientName,
            patientPhone: appointment.patientPhone,
            description: `${clinic.name} · token ${appointment.tokenNo}`,
          });
          if (link) payHint = link;
        }
        if (payHint === AT_DESK && clinic.deskUpiVpa) {
          payHint = `UPI ${clinic.deskUpiVpa} (₹${amount.toLocaleString("en-IN")})`;
        }
      }

      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: appointment.id,
          template: "visit_payment_due",
          to: appointment.patientPhone,
          params: [
            appointment.patientName,
            `₹${amount.toLocaleString("en-IN")}`,
            clinic?.name ?? "Clinic",
            String(appointment.tokenNo),
            payHint,
          ],
        });
      } catch (error) {
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) {
          const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
          return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
        }
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Payment reminders are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      // Desk action: send this message now (do not only enqueue — toast would always say "queued").
      if (queued.id) {
        try {
          await notifications.sendOne(queued.id);
        } catch {
          // Failure is stored on the message row; delivery status below tells the desk.
        }
      } else {
        await notifications.deliverQueued(clinicOf(staff));
      }
      const delivery = await latestOutboundDelivery(clinicOf(staff), appointment.id, "visit_payment_due");
      return { ok: true as const, alreadySent: false, delivery: delivery.status, failReason: delivery.failReason };
    },


    async setPayment(
      staff: StaffRecord,
      appointmentId: string,
      payment: { consultationFee?: number | null; paymentStatus: PaymentStatus; paymentMode?: PaymentMode | null },
    ) {
      const [appointment, payClinic] = await Promise.all([
        findAppointment(clinicOf(staff), appointmentId),
        findClinicById(clinicOf(staff)),
      ]);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      assertDeskPaymentMode(payClinic?.plan, payClinic?.country, payment.paymentStatus, payment.paymentMode);
      // Closing a Due visit that already took an online advance: keep advance on the row for the
      // collection strip (Online + desk remainder), mark source desk only when there was no advance.
      const priorAdvance = appointment.advancePaidInr ?? 0;
      const hadOnline = appointment.paymentSource === "razorpay" || priorAdvance > 0;
      await updatePayment(appointment.id, {
        ...payment,
        ...(payment.paymentStatus === "paid"
          ? {
              paymentSource: hadOnline ? ("razorpay" as const) : ("desk" as const),
              // Keep advance amount so dashboard can split Online vs desk; clear only when none.
              advancePaidInr: hadOnline && priorAdvance > 0 ? priorAdvance : null,
            }
          : {}),
      });
      // Snapshot tax invoice / receipt for the GST register (Enterprise CSV).
      const saveTaxDocument = async () => {
        if (!payClinic || (payment.paymentStatus !== "paid" && payment.paymentStatus !== "free")) return;
        try {
          const refreshed = (await findAppointment(clinicOf(staff), appointmentId)) ?? appointment;
          const fee = payment.consultationFee ?? refreshed.consultationFee ?? 0;
          const { findLabVisit } = await import("../../../repositories/lab.repository.ts");
          const lab = await findLabVisit(payClinic.id, refreshed.id);
          const lines = lab?.tests?.length
            ? [
                ...lab.tests.map((test) => ({ description: test.name, amountInr: test.price })),
                ...(lab.homeCharge ? [{ description: "Home collection", amountInr: lab.homeCharge }] : []),
                ...(lab.discount?.amount
                  ? [
                      {
                        description: `Discount${lab.discount.reason ? ` (${lab.discount.reason})` : ""}`,
                        amountInr: -lab.discount.amount,
                      },
                    ]
                  : []),
              ]
            : refreshed.billingLines?.length
              ? refreshed.billingLines.map((row) => ({ description: row.description, amountInr: row.amountInr }))
              : [{ description: "Consultation fee", amountInr: fee }];
          const totalInr = lab?.total ?? fee;
          const {
            deriveInvoiceNo,
            ensureSaleDocument,
          } = await import("../../../repositories/tax-document.repository.ts");
          await ensureSaleDocument({
            clinicId: payClinic.id,
            appointmentId: refreshed.id,
            documentNo: deriveInvoiceNo(payClinic.invoicePrefix, refreshed.visitDate, refreshed.tokenNo),
            kind: payClinic.gstin && payClinic.gstRatePercent > 0 ? "tax_invoice" : "receipt",
            visitDate: refreshed.visitDate,
            patientName: refreshed.patientName,
            doctorName: refreshed.doctorName,
            lines,
            totalInr,
            gstRatePercent: payClinic.gstRatePercent,
            gstin: payClinic.gstin,
            paymentMode: payment.paymentMode ?? refreshed.paymentMode ?? null,
          });
        } catch {
          // Payment is saved; register snapshot must not undo the desk action.
        }
      };
      // Auto WhatsApp receipt when the desk marks Paid/Free (idempotent once per visit).
      // If an online advance already sent a receipt, clear it so the final amount goes out.
      const sendReceiptMessage = async () => {
        if (
          (payment.paymentStatus !== "paid" && payment.paymentStatus !== "free") ||
          !payClinic ||
          !effectiveAutomation(payClinic.plan, payClinic.automation).paymentReceipt ||
          !appointment.patientPhone ||
          appointment.noWhatsApp ||
          !options.invoiceLink
        ) {
          return;
        }
        try {
          await clearAdvancePaymentReceipt(appointment.id);
          // The bill goes with the prescription as one message when both are ready (after-visit.ts).
          await afterVisitChanged(notifications, payClinic.id, appointment.id);
        } catch {
          // Payment is saved; WhatsApp failure must not undo the desk action.
        }
      };
      // Neither needs the other, so the desk waits for the longer one, not for both in turn.
      await Promise.all([saveTaxDocument(), sendReceiptMessage()]);
      return { ok: true as const, appointmentId, payment };
    },


    /** Desk tap: send (or re-check) the receipt WhatsApp with a private PDF link. */
    async sendReceipt(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (clinic) assertActiveSubscription(clinic);
      const appointment = await findAppointment(clinicOf(staff), appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.paymentStatus !== "paid" && appointment.paymentStatus !== "free") {
        throw new AppError(409, "Record payment first, then send the receipt.");
      }
      if (!appointment.patientPhone) throw new AppError(400, "This patient has no WhatsApp number.");
      if (appointment.noWhatsApp) throw new AppError(400, "This patient asked for no WhatsApp messages.");
      if (!options.invoiceLink) throw new AppError(500, "Receipt links are not configured.");
      if (clinic && !effectiveAutomation(clinic.plan, clinic.automation).paymentReceipt) {
        throw new AppError(409, "Payment receipts are switched off in Settings → Messages.");
      }
      // Full settle after online advance: drop the advance-only receipt so the final amount can send.
      await clearAdvancePaymentReceipt(appointment.id);
      if (await receiptSent(clinicOf(staff), appointment.id)) {
        const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
        return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
      }
      const fee = appointment.consultationFee ?? 0;
      let queued: Awaited<ReturnType<typeof notifications.queueTemplate>>;
      try {
        queued = await notifications.queueTemplate({
          clinicId: clinicOf(staff),
          appointmentId: appointment.id,
          template: "payment_receipt",
          to: appointment.patientPhone,
          params: [
            appointment.patientName.split(" ")[0] ?? appointment.patientName,
            fee > 0 ? `₹${Math.round(fee).toLocaleString("en-IN")}` : "Free",
            clinic?.name ?? "Clinic",
            String(appointment.tokenNo),
            options.invoiceLink(appointment.id),
          ],
        });
      } catch (error) {
        if (error instanceof Error && /E11000|duplicate key/i.test(error.message)) {
          const prior = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
          return { ok: true as const, alreadySent: true, delivery: prior.status, failReason: prior.failReason };
        }
        throw error;
      }
      if (queued.skipped === "off") throw new AppError(409, "Payment receipts are switched off in Settings → Messages.");
      if (queued.skipped === "credits") throw new AppError(409, "No WhatsApp credits left this month. Add credits in Settings.");
      if (queued.id) {
        try {
          await notifications.sendOne(queued.id);
        } catch {
          // Delivery status below.
        }
      } else {
        await notifications.deliverQueued(clinicOf(staff));
      }
      const delivery = await latestOutboundDelivery(clinicOf(staff), appointment.id, "payment_receipt");
      return { ok: true as const, alreadySent: false, delivery: delivery.status, failReason: delivery.failReason };
    },


    /** Tax invoice / receipt PDF for a paid visit (GSTIN from clinic settings when set). */
    /** Pro+: itemized consultation + procedure / add-on lines. Total syncs to consultationFee. */
    async setBillingLines(
      staff: StaffRecord,
      appointmentId: string,
      lines: Array<{ kind?: BillingLine["kind"]; description: string; amountInr: number }>,
    ) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Itemized billing needs Pro or Enterprise.");
      }
      if (clinic.kind === "lab") {
        throw new AppError(409, "Lab bills use the test catalogue — edit tests on the sample desk.");
      }
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (lines.length > 20) throw new AppError(400, "Keep the bill to 20 lines or fewer.");
      // Empty list clears itemized lines (desk switched back to a single fee).
      if (lines.length === 0) {
        await updateBillingLines(appointment.id, null);
        await writeAudit({
          clinicId: clinic.id,
          actor: staff.id,
          action: "billing_lines_clear",
          entity: "appointment",
          entityId: appointment.id,
        });
        return {
          ok: true as const,
          appointmentId,
          billingLines: [] as BillingLine[],
          consultationFee: appointment.consultationFee ?? 0,
        };
      }
      const normalized: BillingLine[] = lines.map((row, index) => ({
        id: crypto.randomUUID(),
        kind: row.kind === "procedure" || row.kind === "addon" || row.kind === "other" ? row.kind : "consultation",
        description: row.description.trim().slice(0, 80) || (index === 0 ? "Consultation fee" : `Item ${index + 1}`),
        amountInr: Math.max(0, Math.round(Number(row.amountInr) || 0)),
      }));
      if (normalized.every((row) => row.amountInr <= 0)) throw new AppError(400, "Enter at least one amount.");
      await updateBillingLines(appointment.id, normalized);
      const total = normalized.reduce((sum, row) => sum + row.amountInr, 0);
      await writeAudit({
        clinicId: clinic.id,
        actor: staff.id,
        action: "billing_lines",
        entity: "appointment",
        entityId: appointment.id,
      });
      return { ok: true as const, appointmentId, billingLines: normalized, consultationFee: total };
    },


    async invoicePdf(staff: StaffRecord, appointmentId: string) {
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      await doctorForStaff(staff, appointment.doctorId);
      if (appointment.paymentStatus !== "paid" && appointment.paymentStatus !== "free") {
        throw new AppError(409, "Record payment first, then download the invoice.");
      }
      return buildInvoicePdf(clinic, appointment, "full");
    },


    /** Public receipt link (full paid, or online advance only). */
    async publicInvoicePdf(token: string, secret: string) {
      const appointmentId = readInvoiceToken(token, secret);
      if (!appointmentId) return null;
      const appointment = await findAppointmentById(appointmentId);
      // Token is the credential — phone not required (walk-in / online pay both).
      if (!appointment) return null;
      const clinic = await findClinicById(appointment.clinicId);
      if (!clinic || clinic.deletedAt) return null;
      const advance = appointment.advancePaidInr ?? 0;
      const full = appointment.paymentStatus === "paid" || appointment.paymentStatus === "free";
      if (!full && advance <= 0) return null;
      return buildInvoicePdf(clinic, appointment, full ? "full" : "advance");
    },


    async creditNotePdf(staff: StaffRecord, appointmentId: string) {
      assertDesk(staff);
      const clinic = await findClinicById(clinicOf(staff));
      if (!clinic) throw new AppError(404, "Clinic not found");
      if (!planLimitsFor(clinic).allowReports) {
        throw new AppError(403, "Credit notes need Pro or Enterprise.");
      }
      const appointment = await findAppointment(clinic.id, appointmentId);
      if (!appointment) throw new AppError(404, "Visit not found");
      const { findCreditNote, findSaleDocument } = await import("../../../repositories/tax-document.repository.ts");
      let note = await findCreditNote(clinic.id, appointmentId);
      if (!note) {
        const money = refundMoneyOnVisit(appointment);
        const amount = money.online + money.desk;
        if (amount <= 0 || !appointment.refundOutsideAt) {
          throw new AppError(404, "No credit note for this visit yet. Mark refunded outside first.");
        }
        note = await issueCreditNoteForRefund(clinic, appointment, amount, appointment.refundOutsideNote ?? null);
        if (note) await setCreditNoteDocumentId(appointment.id, note.id);
      }
      if (!note) throw new AppError(404, "Credit note not found.");
      const sale = await findSaleDocument(clinic.id, appointmentId);
      const { renderInvoicePdf } = await import("../invoice-pdf.service.ts");
      const { fetchLogo } = await import("../rx-pdf.service.ts");
      const pdf = await renderInvoicePdf({
        clinic,
        logo: await fetchLogo(clinic.logoUrl),
        appointment,
        lines: note.lines.map((line) => ({ description: line.description, amountInr: Math.abs(line.amountInr) })),
        totalInr: Math.abs(note.totalInr),
        paymentMode: note.paymentMode,
        kind: "credit_note",
        registrationNumber: (await findDoctor(clinic.id, appointment.doctorId))?.registrationNumber ?? null,
        documentNo: note.documentNo,
        relatesToDocumentNo: note.relatesToDocumentNo ?? sale?.documentNo ?? null,
      });
      return { pdf, fileName: `${note.documentNo}.pdf` };
    },
  };
}
