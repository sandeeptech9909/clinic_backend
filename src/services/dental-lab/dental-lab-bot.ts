import { assertActiveSubscription } from "../../lib/subscription.ts";
import { ownLineLive } from "../../lib/whatsapp-line.ts";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { dentalItemId, ensureDentalLabCode, ensureDentalOrderKey, findDentalLabProfile, listDentalCases, listDentalClients, type DentalCaseStatus, type DentalLabClient } from "../../repositories/dental-lab.repository.ts";
import type { InteractiveReply } from "../../whatsapp/provider.ts";

const appUrl = () => (process.env.CLINIC_APP_URL || "http://localhost:3002").replace(/\/$/, "");

const STATUS: Record<DentalCaseStatus, string> = {
  placed: "Order sent, lab to confirm",
  received: "Received at lab",
  in_progress: "In progress",
  trial: "Ready for trial",
  dispatched: "Dispatched",
  delivered: "Delivered",
  rework: "Sent back for rework",
  cancelled: "Cancelled",
};

const MENU = [
  { id: "kw:lab-order", title: "New order" },
  { id: "kw:lab-status", title: "My orders" },
  { id: "kw:lab-call", title: "Call the lab" },
];

const last10 = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "").slice(-10);

/** The clinic (as the lab saved it) that this WhatsApp number belongs to. */
async function clinicFor(lab: ClinicRecord, phone: string): Promise<DentalLabClient | null> {
  const wanted = last10(phone);
  if (wanted.length < 10) return null;
  return (await listDentalClients(lab.id)).find((row) => row.active && last10(row.phone) === wanted) ?? null;
}

function intent(text: string): "order" | "status" | "call" | null {
  const word = text.trim().toLowerCase();
  if (word === "lab-order" || /^(order|new order|new|ऑर्डर|naya order)\b/.test(word)) return "order";
  if (word === "lab-status" || /^(status|my orders|orders|track)\b/.test(word)) return "status";
  if (word === "lab-call" || /^(call|talk|help)\b/.test(word)) return "call";
  return null;
}

/**
 * A clinic writes to a dental lab's own WhatsApp number. Only when the lab's own WhatsApp is
 * connected and live: otherwise nothing happens (null), as the lab has not set WhatsApp up.
 * The clinic is known by the mobile number the lab saved for it; there is no OTP. A new order is
 * filled on the clinic's own order page (the same one as its QR code), which also takes photos
 * and scans, and waits for the lab to accept it. No payment is asked.
 */
export async function dentalLabWhatsAppReply(lab: ClinicRecord, phone: string, text: string, kind: string): Promise<string | InteractiveReply | null> {
  if (lab.kind !== "dental_lab" || !ownLineLive(lab)) return null;
  const call = lab.phone ? `Call ${lab.name} on ${lab.phone}.` : `Please call ${lab.name}.`;
  try {
    assertActiveSubscription(lab);
  } catch {
    return `${lab.name} is not taking orders on WhatsApp right now. ${call}`;
  }
  const client = await clinicFor(lab, phone);
  if (!client) {
    return `This number is not saved with ${lab.name}. Ask the lab to add your clinic's mobile number, then you can send orders here.\n\n${call}`;
  }
  // The lab only makes bills: there is no order to send or follow.
  if (!(await findDentalLabProfile(lab.id)).trackOrders) return call;
  const footer = "Orders by ClinicTurn";
  const wants = kind === "text" ? intent(text) : "order";
  if (wants === "order") {
    const url = `${appUrl()}/order/${await ensureDentalOrderKey(client)}`;
    return [
      `*New order for ${lab.name}*`,
      "",
      "Tap the link, fill in the patient ref, item, teeth and shade, and add photos or scans:",
      url,
      "",
      "No payment now. The lab checks your order and confirms it here.",
      ...(kind !== "text" ? ["", "Photos sent in chat do not reach the order. Please add them on the order page."] : []),
    ].join("\n");
  }
  if (wants === "status") {
    const open = (await listDentalCases({ labId: lab.id, clientId: client.id, status: ["placed", "received", "in_progress", "trial", "dispatched", "rework"] }, 500))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 8);
    if (open.length === 0) return { prompt: `${client.name} has no open orders with ${lab.name}.`, options: MENU.slice(0, 2), footer };
    const code = await ensureDentalLabCode(lab.id, lab.name);
    const lines = open.map((row) => `${dentalItemId(code, row)} ${row.patientName} · ${row.workName}${row.units > 1 ? ` × ${row.units}` : ""}\n   ${STATUS[row.status]}${row.dueDate ? ` · needed by ${row.dueDate.split("-").reverse().join("-")}` : ""}`);
    return { prompt: [`*Open orders with ${lab.name}*`, "", ...lines].join("\n").slice(0, 1000), options: [MENU[0]!, MENU[2]!], footer };
  }
  if (wants === "call") return call;
  return { header: lab.name.slice(0, 60), prompt: `Hello ${client.name}. Send a new order or see your orders.`, options: MENU, footer };
}
