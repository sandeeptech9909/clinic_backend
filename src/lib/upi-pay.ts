/** Common Indian UPI VPA shape (oksbi, paytm, ybl, …). */
const UPI_VPA_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/;

export function isValidUpiVpa(vpa: string): boolean {
  const clean = vpa.trim();
  if (!clean || clean.length > 320) return false;
  return UPI_VPA_RE.test(clean);
}

/** NPCI upi://pay intent for advance / desk collection. */
export function buildUpiPayUrl(input: {
  vpa: string;
  payeeName: string;
  amount?: number | null;
  note?: string;
}): string | null {
  const pa = input.vpa.trim();
  if (!isValidUpiVpa(pa)) return null;
  const params = new URLSearchParams({
    pa,
    pn: input.payeeName.trim() || "Clinic",
    cu: "INR",
  });
  const amount = input.amount == null ? null : Number(input.amount);
  if (amount != null) {
    if (!Number.isFinite(amount) || amount <= 0) return null;
    params.set("am", amount.toFixed(2));
  }
  const note = input.note?.trim();
  if (note) params.set("tn", note.slice(0, 80));
  return `upi://pay?${params.toString()}`;
}
