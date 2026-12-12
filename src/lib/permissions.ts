import type { Role, RoleAccess, StaffRecord } from "../domain.ts";

/**
 * What a reception or doctor login may open. The owner always has everything, and only the owner
 * changes these (Settings, staff and plans stay the owner's, so nobody can widen their own access).
 * A login with no saved list uses its role's defaults, which match how the desk worked before.
 */
export const PERMISSIONS = [
  "queue",
  "patients",
  "doctorDesk",
  "messages",
  "collections",
  "billing",
  "reports",
  "pharmacy",
  "packages",
  "plans",
  "feedback",
  "referrals",
  "attendance",
  /** Orders to the clinic's dental lab, and the lab's bills. */
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_DEFAULTS: Record<"receptionist" | "doctor", Permission[]> = {
  receptionist: ["queue", "patients", "doctorDesk", "messages", "collections", "pharmacy", "packages", "plans", "feedback", "referrals", "attendance"],
  doctor: ["queue", "patients", "doctorDesk", "billing", "pharmacy", "plans", "feedback", "attendance"],
};

export function isPermission(value: string): value is Permission {
  return (PERMISSIONS as readonly string[]).includes(value);
}

/** The pages a role opens in this clinic: the owner's list from Settings, else ClinicTurn's. */
export function clinicRoleDefaults(role: "receptionist" | "doctor", roleAccess?: RoleAccess | null): Permission[] {
  const saved = roleAccess?.[role];
  return Array.isArray(saved) ? PERMISSIONS.filter((key) => saved.includes(key)) : [...ROLE_DEFAULTS[role]];
}

/** The defaults for a login, or null for the owner (everything) and logins outside the clinic desk. */
export function roleDefaults(role: Role, soloDesk = false, roleAccess?: RoleAccess | null): Permission[] | null {
  if (role === "receptionist") return clinicRoleDefaults("receptionist", roleAccess);
  if (role === "doctor") {
    const doctor = clinicRoleDefaults("doctor", roleAccess);
    // A doctor running the clinic alone also does the desk's work.
    return soloDesk ? PERMISSIONS.filter((key) => doctor.includes(key) || clinicRoleDefaults("receptionist", roleAccess).includes(key)) : doctor;
  }
  return null;
}

type AccessStaff = Pick<StaffRecord, "role" | "soloDesk" | "permissions" | "roleAccess">;

/** What this login may open now; null means no limit (owner, admin). */
export function effectivePermissions(staff: AccessStaff): Permission[] | null {
  const defaults = roleDefaults(staff.role, staff.soloDesk === true, staff.roleAccess);
  if (defaults === null) return null;
  if (!Array.isArray(staff.permissions)) return defaults;
  return staff.permissions.filter(isPermission);
}

export function hasPermission(staff: AccessStaff, permission: Permission) {
  const allowed = effectivePermissions(staff);
  return allowed === null || allowed.includes(permission);
}

/**
 * The API routes each permission covers, by route pattern prefix. Checked before the route runs,
 * so a page the owner switched off is closed on the server too, not only hidden in the menu.
 * Routes not listed (sign-in, the dashboard, sync, own profile) follow the role checks they had.
 */
const ROUTE_PERMISSIONS: Array<[RegExp, Permission[]]> = [
  // The doctor's own work on a visit: either permission opens it, since the desk is built on the queue.
  [/^\/appointments\/:[^/]+\/(prescription|rx-help|notes|vitals|video)/, ["doctorDesk"]],
  [/^\/rx-templates/, ["doctorDesk"]],
  [/^\/rx-library/, ["doctorDesk"]],
  [/^\/queue$/, ["queue", "doctorDesk"]],
  [/^\/doctors\/:[^/]+\/(next|delay|pause)$/, ["queue", "doctorDesk"]],
  [/^\/(walk-ins|appointments)/, ["queue"]],
  // The doctor desk shows the patient's history and summary.
  [/^\/patients\/:[^/]+\/(history|brief|medical)$/, ["patients", "doctorDesk"]],
  // Finding a returning patient while adding a walk-in.
  [/^\/patients\/by-phone$/, ["patients", "queue"]],
  [/^\/patients\/:[^/]+\/treatment-plans|^\/treatment-plans/, ["plans"]],
  [/^\/patients\/:[^/]+\/memberships$/, ["packages", "patients"]],
  [/^\/patients|^\/care\//, ["patients"]],
  // The inbox also carries each doctor's own alerts, so its service checks Messages for the desk.
  [/^\/messages/, ["messages"]],
  [/^\/dashboard\/(day-close|day-expense|due-aging|refunds|patient-dues|settlement|overpays)/, ["collections"]],
  [/^\/billing/, ["billing"]],
  [/^\/(reports|lost-revenue|recall)/, ["reports"]],
  [/^\/pharmacy/, ["pharmacy"]],
  [/^\/(packages|memberships)/, ["packages"]],
  [/^\/feedback/, ["feedback"]],
  [/^\/referrals/, ["referrals"]],
  [/^\/attendance/, ["attendance"]],
];

/**
 * The only routes a dental lab's logins reach: sign-in, its settings and plan, its team, support,
 * the inbox and its lab desk. Every clinic route (queue, patients, prescriptions…) is closed to it.
 */
const DENTAL_LAB_ROUTES = /^\/(auth|settings|billing|clinic\/credits|clinic\/whatsapp|staff|support|inbox|upload|sync|client-errors|dental-lab|public|whatsapp|health|cron|pincode)(\/|$)/;

export function dentalLabMayOpen(routeUrl: string | undefined) {
  return Boolean(routeUrl && DENTAL_LAB_ROUTES.test(routeUrl));
}

/** The permissions that open a route (any one is enough), or null when the route is not gated. */
export function permissionsForRoute(routeUrl: string | undefined): Permission[] | null {
  if (!routeUrl) return null;
  for (const [pattern, permissions] of ROUTE_PERMISSIONS) if (pattern.test(routeUrl)) return permissions;
  return null;
}
