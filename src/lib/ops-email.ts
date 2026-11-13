/** Platform team inbox for alerts and plan requests. Set OPS_ALERT_EMAIL; superadmins are added on top. */
export function opsEmail(): string {
  return (process.env.OPS_ALERT_EMAIL || "info@buildbysandeep.dev").trim().toLowerCase();
}
