import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { ClinicRecord } from "../../repositories/clinic.repository.ts";
import { formatClinicDate } from "../../lib/dates.ts";
import { scriptRuns } from "./rx-pdf.service.ts";

const require = createRequire(import.meta.url);
const fontFile = (pkg: string, file: string) => require.resolve(`@fontsource/${pkg}/files/${file}`);

const FONTS = {
  latin: fontFile("noto-sans-devanagari", "noto-sans-devanagari-latin-400-normal.woff"),
  devanagari: fontFile("noto-sans-devanagari", "noto-sans-devanagari-devanagari-400-normal.woff"),
  gujarati: fontFile("noto-sans-gujarati", "noto-sans-gujarati-gujarati-400-normal.woff"),
};

type SettlementDoctor = {
  doctorName: string;
  visits: number;
  collected: number;
  desk: number;
  online: number;
  pending: number;
  refundOpen: number;
};

type SettlementTotals = {
  collected: number;
  deskTotal: number;
  onlineTotal: number;
  pending: { amount: number };
  expectedCash: number;
  refundOnlineOpen: number;
  refundDeskOpen: number;
  expensesTotalInr?: number;
  netExpectedCash?: number;
  overpayOpen?: number;
};

/** Evening doctor-wise settlement slip for the owner. */
export function renderSettlementPdf(input: {
  clinic: ClinicRecord;
  date: string;
  totals: SettlementTotals;
  doctors: SettlementDoctor[];
}): Promise<Buffer> {
  const { clinic, date, totals, doctors } = input;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: `Settlement ${date}`, Author: clinic.name } });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    for (const [name, file] of Object.entries(FONTS)) doc.registerFont(name, file);

    const write = (text: string, size = 11, color = "#102f2b") => {
      // The rupee sign is only in the Devanagari file of the font; in the Latin one it prints as an empty box.
      const runs = scriptRuns(text).flatMap((run) =>
        run.script !== "latin" ? [run] : run.text.split(/(₹)/).filter(Boolean).map((part) => ({ script: part === "₹" ? ("devanagari" as const) : run.script, text: part })),
      );
      doc.fontSize(size).fillColor(color);
      runs.forEach((run, index) => {
        doc.font(run.script).text(run.text, { continued: index < runs.length - 1 });
      });
    };
    const money = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

    write(clinic.name, 18);
    if (clinic.address) write(clinic.address, 10, "#5b6f6a");
    doc.moveDown(0.5);
    write("Doctor settlement", 14);
    write(`Date: ${formatClinicDate(date, clinic.dateFormat, { monthStyle: "short" })}`, 10, "#5b6f6a");
    doc.moveDown(0.6);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor("#dce9e3").stroke();
    doc.moveDown(0.6);

    write(`Collected: ${money(totals.collected)}`);
    write(`Desk: ${money(totals.deskTotal)} · Online: ${money(totals.onlineTotal)}`, 10, "#5b6f6a");
    const drawer =
      typeof totals.netExpectedCash === "number" ? totals.netExpectedCash : totals.expectedCash;
    write(`Cash in drawer (expected): ${money(drawer)}`, 10, "#5b6f6a");
    if ((totals.expensesTotalInr ?? 0) > 0) {
      write(`Day expenses: ${money(totals.expensesTotalInr ?? 0)} (cash spends already cut from drawer)`, 10, "#5b6f6a");
    }
    if (totals.pending.amount > 0) write(`Still due: ${money(totals.pending.amount)}`, 10, "#5b6f6a");
    if (totals.refundOnlineOpen > 0 || totals.refundDeskOpen > 0) {
      write(
        `Refund still open · Online ${money(totals.refundOnlineOpen)} · Desk ${money(totals.refundDeskOpen)}`,
        10,
        "#9a3412",
      );
    }
    if ((totals.overpayOpen ?? 0) > 0) {
      write(`Double-pay still open (refund outside Razorpay): ${money(totals.overpayOpen ?? 0)}`, 10, "#9a3412");
    }

    doc.moveDown(0.8);
    write("By doctor", 9, "#5b6f6a");
    doc.moveDown(0.3);

    if (doctors.length === 0) {
      write("No paid visits today.", 11, "#5b6f6a");
    } else {
      for (const row of doctors) {
        const y = doc.y;
        write(`${row.doctorName} · ${row.visits} visit${row.visits === 1 ? "" : "s"}`);
        doc.font("latin").fontSize(11).fillColor("#102f2b").text(money(row.collected), 48, y, {
          width: 499,
          align: "right",
        });
        write(
          `Desk ${money(row.desk)} · Online ${money(row.online)}${
            row.pending > 0 ? ` · Due ${money(row.pending)}` : ""
          }${row.refundOpen > 0 ? ` · Refund open ${money(row.refundOpen)}` : ""}`,
          9,
          "#5b6f6a",
        );
        doc.moveDown(0.35);
      }
    }

    doc.moveDown(1.2);
    write("Printed for evening handover. Online amounts settle in Razorpay.", 9, "#5b6f6a");
    doc.end();
  });
}
