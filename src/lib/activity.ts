/**
 * The owner's activity log: what each action is called, which group it belongs to, and which API
 * writes are recorded automatically (so every desk change lands in the log without each service
 * having to remember to write it).
 */
export const ACTIVITY_GROUPS = ["visits", "payments", "patients", "prescriptions", "staff", "attendance", "settings"] as const;
export type ActivityGroup = (typeof ACTIVITY_GROUPS)[number];

/** Every action the log knows: its words and its group. Older audit actions are included. */
export const ACTIONS: Record<string, { label: string; group: ActivityGroup }> = {
  visit_create: { label: "Added a walk-in", group: "visits" },
  visit_book: { label: "Booked a visit", group: "visits" },
  visit_status: { label: "Changed a visit's status", group: "visits" },
  visit_cancel: { label: "Cancelled a visit", group: "visits" },
  visit_reschedule: { label: "Moved a visit", group: "visits" },
  visit_handoff: { label: "Sent a patient to another doctor", group: "visits" },
  visit_finish: { label: "Finished a visit", group: "visits" },
  call_next: { label: "Called the next patient", group: "visits" },
  vitals: { label: "Recorded vitals", group: "visits" },
  visit_notes: { label: "Wrote visit notes", group: "visits" },
  cancel: { label: "Cancelled a visit", group: "visits" },
  payment: { label: "Changed a payment", group: "payments" },
  billing_lines: { label: "Changed bill lines", group: "payments" },
  billing_lines_clear: { label: "Cleared bill lines", group: "payments" },
  refund_outside: { label: "Marked a refund", group: "payments" },
  day_close: { label: "Closed the day", group: "payments" },
  day_expense: { label: "Added a day expense", group: "payments" },
  lab_discount: { label: "Gave a lab discount", group: "payments" },
  doctor_payout_paid: { label: "Paid a doctor's share", group: "payments" },
  export_visits: { label: "Downloaded the visits file", group: "payments" },
  export_invoices: { label: "Downloaded the invoices file", group: "payments" },
  view_patient: { label: "Opened a patient's file", group: "patients" },
  patient_create: { label: "Added a patient", group: "patients" },
  patient_medical: { label: "Changed allergies or conditions", group: "patients" },
  reveal_phone: { label: "Saw a patient's full number", group: "patients" },
  export_patient: { label: "Downloaded a patient's record", group: "patients" },
  export_all_patients: { label: "Downloaded the whole patient list", group: "patients" },
  export_all_history: { label: "Downloaded every patient's history", group: "patients" },
  import_patients: { label: "Imported patients from a file", group: "patients" },
  delete_patient: { label: "Deleted a patient", group: "patients" },
  prescription: { label: "Saved a prescription", group: "prescriptions" },
  create_staff: { label: "Added a login", group: "staff" },
  update_staff: { label: "Edited a login", group: "staff" },
  delete_staff: { label: "Removed a login", group: "staff" },
  reset_staff_password: { label: "Reset a password", group: "staff" },
  set_staff_permissions: { label: "Changed a login's access", group: "staff" },
  set_role_access: { label: "Changed access", group: "staff" },
  delete_doctor: { label: "Deleted a doctor", group: "staff" },
  doctor_duty: { label: "Changed a doctor's duty", group: "staff" },
  punch: { label: "Punched in or out", group: "attendance" },
  attendance_mark: { label: "Marked attendance", group: "attendance" },
  settings: { label: "Changed clinic settings", group: "settings" },
  org_branch_retire: { label: "Closed a branch", group: "settings" },
  lab_handover: { label: "Handed over lab work", group: "settings" },
};

type Body = Record<string, unknown> | null | undefined;
const rupees = (value: unknown) => (typeof value === "number" ? `₹${Math.round(value).toLocaleString("en-IN")}` : null);
const words = (value: unknown) => (typeof value === "string" ? value.replace(/_/g, " ") : null);

/** API writes recorded on success: method and route → action, the id it is about, and a detail line. */
const RECORDED: Array<{ method: string; route: string; action: string; entity: string; idParam?: string; detail?: (body: Body) => string | null }> = [
  { method: "POST", route: "/walk-ins", action: "visit_create", entity: "appointment" },
  { method: "POST", route: "/appointments", action: "visit_book", entity: "appointment", detail: (b) => (typeof b?.visitDate === "string" ? `For ${b.visitDate}` : null) },
  { method: "PATCH", route: "/appointments/:appointmentId/status", action: "visit_status", entity: "appointment", idParam: "appointmentId", detail: (b) => (words(b?.status) ? `Now ${words(b?.status)}` : null) },
  { method: "POST", route: "/appointments/:appointmentId/cancel", action: "visit_cancel", entity: "appointment", idParam: "appointmentId" },
  { method: "POST", route: "/appointments/:appointmentId/reschedule", action: "visit_reschedule", entity: "appointment", idParam: "appointmentId", detail: (b) => (typeof b?.visitDate === "string" ? `To ${b.visitDate}${typeof b.timeSlot === "string" ? ` ${b.timeSlot}` : ""}` : null) },
  { method: "POST", route: "/appointments/:appointmentId/handoff", action: "visit_handoff", entity: "appointment", idParam: "appointmentId" },
  { method: "POST", route: "/appointments/:appointmentId/finish", action: "visit_finish", entity: "appointment", idParam: "appointmentId" },
  {
    method: "PATCH",
    route: "/appointments/:appointmentId/payment",
    action: "payment",
    entity: "appointment",
    idParam: "appointmentId",
    detail: (b) => [b?.paymentStatus === "paid" ? "Paid" : b?.paymentStatus === "free" ? "Made free" : "Marked due", rupees(b?.consultationFee), typeof b?.paymentMode === "string" ? `by ${b.paymentMode.toUpperCase()}` : null].filter(Boolean).join(" "),
  },
  { method: "POST", route: "/appointments/:appointmentId/refund-outside", action: "refund_outside", entity: "appointment", idParam: "appointmentId" },
  { method: "POST", route: "/appointments/:appointmentId/prescription", action: "prescription", entity: "appointment", idParam: "appointmentId", detail: (b) => (Array.isArray(b?.medicines) ? `${b.medicines.length} medicine${b.medicines.length === 1 ? "" : "s"}${typeof b.diagnosis === "string" && b.diagnosis ? ` · ${b.diagnosis.slice(0, 60)}` : ""}` : null) },
  { method: "PATCH", route: "/appointments/:appointmentId/vitals", action: "vitals", entity: "appointment", idParam: "appointmentId" },
  { method: "PUT", route: "/appointments/:appointmentId/notes", action: "visit_notes", entity: "appointment", idParam: "appointmentId" },
  { method: "POST", route: "/doctors/:doctorId/next", action: "call_next", entity: "doctor", idParam: "doctorId" },
  { method: "PATCH", route: "/doctors/:doctorId/duty", action: "doctor_duty", entity: "doctor", idParam: "doctorId", detail: (b) => (b?.onDuty === true ? "On duty" : b?.onDuty === false ? "Off duty" : null) },
  { method: "POST", route: "/patients", action: "patient_create", entity: "patient" },
  { method: "PUT", route: "/patients/:patientId/medical", action: "patient_medical", entity: "patient", idParam: "patientId" },
  { method: "POST", route: "/attendance/punch", action: "punch", entity: "staff", detail: (b) => (b?.action === "in" ? "In" : b?.action === "out" ? "Out" : null) },
  { method: "PUT", route: "/attendance/mark", action: "attendance_mark", entity: "staff", detail: (b) => [typeof b?.date === "string" ? b.date : null, words(b?.mark)].filter(Boolean).join(" · ") || null },
  { method: "POST", route: "/dashboard/day-expense", action: "day_expense", entity: "clinic", detail: (b) => rupees(b?.amount) },
  { method: "PATCH", route: "/settings", action: "settings", entity: "clinic" },
  { method: "PUT", route: "/settings/care-tools", action: "settings", entity: "clinic", detail: () => "Care tools" },
];

export function recordedWrite(method: string, route: string | undefined) {
  if (!route) return null;
  return RECORDED.find((row) => row.method === method && row.route === route) ?? null;
}

export function actionsInGroup(group: ActivityGroup) {
  return Object.entries(ACTIONS)
    .filter(([, value]) => value.group === group)
    .map(([key]) => key);
}
