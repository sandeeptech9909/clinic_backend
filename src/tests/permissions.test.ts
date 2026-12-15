import { RedisMemoryServer } from "redis-memory-server";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../app.ts";
import { loadEnv } from "../config/env.ts";
import { closeDatabase, collection, openDatabase, seedIfEmpty } from "../db/database.ts";
import { effectivePermissions, hasPermission, permissionsForRoute, roleDefaults } from "../lib/permissions.ts";

describe("permissions", () => {
  test("defaults follow the role; a saved list replaces them; the owner has no limit", () => {
    assert.ok(hasPermission({ role: "receptionist", permissions: null }, "collections"));
    assert.ok(!hasPermission({ role: "receptionist", permissions: null }, "reports"));
    assert.ok(hasPermission({ role: "doctor", permissions: null }, "billing"));
    assert.ok(!hasPermission({ role: "doctor", permissions: null }, "messages"));
    assert.ok(hasPermission({ role: "doctor", soloDesk: true, permissions: null }, "collections"), "a solo doctor runs the desk");
    assert.deepEqual(effectivePermissions({ role: "receptionist", permissions: ["reports", "nonsense"] }), ["reports"]);
    assert.equal(effectivePermissions({ role: "owner", permissions: [] }), null);
    assert.equal(roleDefaults("owner"), null);
  });

  test("routes map to the pages that open them", () => {
    assert.deepEqual(permissionsForRoute("/lost-revenue"), ["reports"]);
    assert.deepEqual(permissionsForRoute("/reports/summary"), ["reports"]);
    assert.deepEqual(permissionsForRoute("/billing"), ["billing"]);
    assert.deepEqual(permissionsForRoute("/appointments/:appointmentId/prescription"), ["doctorDesk"]);
    assert.deepEqual(permissionsForRoute("/appointments/:appointmentId/payment"), ["queue"]);
    assert.deepEqual(permissionsForRoute("/queue"), ["queue", "doctorDesk"]);
    assert.deepEqual(permissionsForRoute("/patients/:patientId/brief"), ["patients", "doctorDesk"]);
    assert.deepEqual(permissionsForRoute("/patients/:patientId/treatment-plans"), ["plans"]);
    assert.deepEqual(permissionsForRoute("/dashboard/day-close"), ["collections"]);
    assert.equal(permissionsForRoute("/dashboard/overview"), null);
    assert.equal(permissionsForRoute("/settings"), null);
    assert.equal(permissionsForRoute("/staff/access"), null);
  });
});

describe("the API follows the owner's switches", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let redis: RedisMemoryServer;
  const login = async (email: string, password: string) => {
    const response = await app.inject({ method: "POST", url: "/auth/login", payload: { email, password } });
    assert.equal(response.statusCode, 200, response.body);
    const bearer = `Bearer ${response.json().token as string}`;
    return bearer;
  };

  before(async () => {
    await openDatabase({ ephemeral: true });
    await seedIfEmpty();
    // Keep the login counter independent of other suites and the developer's desk.
    redis = await RedisMemoryServer.create({ autoStart: true });
    const REDIS_URL = `redis://${await redis.getHost()}:${await redis.getPort()}`;
    app = await buildApp({ ...loadEnv(), REDIS_URL, MONGODB_URI: undefined, CRON_INTERVAL_MINUTES: 0, NODE_ENV: "test" } as never);
    await app.ready();
  });
  after(async () => {
    await app.close();
    await redis.stop();
    await closeDatabase();
  });

  test("only owners patch settings and each section leaves the others unchanged", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const patch = (authorization: string, payload: Record<string, unknown>) =>
      app.inject({ method: "PATCH", url: "/settings", headers: { authorization }, payload });
    const read = async () => (await app.inject({ method: "GET", url: "/auth/me", headers: { authorization: owner } })).json().clinic;
    const before = await read();
    for (const role of ["desk", "doctor"]) {
      const token = await login(role + "@cityclinic.test", role + "12345");
      assert.equal((await patch(token, { name: "Other clinic" })).statusCode, 403);
    }
    assert.equal((await patch(owner, {})).statusCode, 400);
    const ahead = before.turnAlertAhead === 1 ? 2 : 1;
    assert.equal((await patch(owner, { turnAlertAhead: ahead })).statusCode, 200);
    assert.equal((await patch(owner, { name: "Updated clinic" })).statusCode, 200);
    const after = await read();
    assert.equal(after.name, "Updated clinic");
    assert.equal(after.turnAlertAhead, ahead);
    for (const key of ["phone", "address", "defaultWalkInPaymentStatus", "gstin", "clinicWeeklyHours"]) {
      assert.deepEqual(after[key], before[key], key);
    }
    await patch(owner, { name: before.name, turnAlertAhead: before.turnAlertAhead });
  });

  test("reception: switched-off pages answer 403, granted ones open, only the owner changes them", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const desk = await login("desk@cityclinic.test", "desk12345");
    const get = (url: string, auth: string) => app.inject({ method: "GET", url, headers: { authorization: auth } });

    const access = await get("/staff/access", owner);
    assert.equal(access.statusCode, 200, access.body);
    const deskRow = (access.json().logins as Array<{ id: string; email: string; custom: boolean; permissions: string[] }>).find((row) => row.email === "desk@cityclinic.test")!;
    assert.ok(deskRow, "reception login is listed");
    assert.equal(deskRow.custom, false);
    assert.ok(!deskRow.permissions.includes("reports"));

    // Defaults: no reports, no billing.
    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 403);
    assert.equal((await get("/billing?from=2026-11-01&to=2026-11-28", desk)).statusCode, 403);

    // Reception cannot change its own access.
    const self = await app.inject({ method: "PUT", url: `/staff/${deskRow.id}/permissions`, headers: { authorization: desk }, payload: { permissions: ["reports"] } });
    assert.equal(self.statusCode, 403);

    // The owner grants Reports and Billing and takes away Packages.
    const next = deskRow.permissions.filter((key: string) => key !== "packages").concat(["reports", "billing"]);
    const saved = await app.inject({ method: "PUT", url: `/staff/${deskRow.id}/permissions`, headers: { authorization: owner }, payload: { permissions: next } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().custom, true);

    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 200, "reports granted");
    const billing = await get("/billing?from=2026-11-01&to=2026-11-28", desk);
    assert.equal(billing.statusCode, 200, billing.body);
    assert.equal(billing.json().scope, "clinic");
    assert.equal((await get("/packages", desk)).statusCode, 403, "packages taken away");
    const me = (await get("/auth/me", desk)).json();
    assert.ok(me.permissions.includes("reports") && !me.permissions.includes("packages"), "the session carries it for the menu");

    // Unknown keys are refused; null goes back to the defaults.
    const bad = await app.inject({ method: "PUT", url: `/staff/${deskRow.id}/permissions`, headers: { authorization: owner }, payload: { permissions: ["settings"] } });
    assert.equal(bad.statusCode, 400);
    const reset = await app.inject({ method: "PUT", url: `/staff/${deskRow.id}/permissions`, headers: { authorization: owner }, payload: { permissions: null } });
    assert.equal(reset.statusCode, 200);
    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 403, "back to defaults");
    assert.ok(await collection("audits").findOne({ action: "set_staff_permissions" } as never), "changes are audited");
  });

  test("role defaults: the owner sets what every reception login opens; a login changed one by one keeps its own", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const desk = await login("desk@cityclinic.test", "desk12345");
    const get = (url: string, auth: string) => app.inject({ method: "GET", url, headers: { authorization: auth } });
    const put = (url: string, auth: string, permissions: string[] | null) => app.inject({ method: "PUT", url, headers: { authorization: auth }, payload: { permissions } });

    assert.equal((await put("/staff/role-access/receptionist", desk, ["reports"])).statusCode, 403, "only the owner");
    assert.equal((await put("/staff/role-access/owner", owner, ["reports"])).statusCode, 400);
    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 403);

    // Every reception login now opens Reports and no longer Packages.
    const defaults = (await get("/staff/access", owner)).json().roles.find((row: { role: string }) => row.role === "receptionist");
    assert.equal(defaults.custom, false);
    const saved = await put("/staff/role-access/receptionist", owner, defaults.permissions.filter((key: string) => key !== "packages").concat("reports"));
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().custom, true);
    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 200, "the new role default applies at once");
    assert.equal((await get("/packages", desk)).statusCode, 403);
    const listed = (await get("/staff/access", owner)).json();
    const deskRow = listed.logins.find((row: { email: string }) => row.email === "desk@cityclinic.test");
    assert.equal(deskRow.custom, false, "still following the role");
    assert.ok(deskRow.defaults.includes("reports"));

    // Doctors are untouched.
    assert.ok(!listed.roles.find((row: { role: string }) => row.role === "doctor").custom);

    // Back to ClinicTurn's list.
    assert.equal((await put("/staff/role-access/receptionist", owner, null)).statusCode, 200);
    assert.equal((await get("/lost-revenue?days=30", desk)).statusCode, 403);
    assert.equal((await get("/packages", desk)).statusCode, 200);
  });

  test("reception details: added, masked, edited and removed by the owner only", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const desk = await login("desk@cityclinic.test", "desk12345");
    // Pro has room for a second desk login next to the demo one.
    await collection("clinics").updateOne({ slug: "city-clinic" } as never, { $set: { plan: "pro" } } as never);
    const base = {
      name: "Kavita Desai",
      email: `kavita.${Date.now()}@cityclinic.test`,
      password: "Kavita@2026x",
      profile: {
        mobile: "+91 98250 12345",
        altContactName: "Mahesh (husband)",
        altContactPhone: "9825099999",
        dob: "1994-05-12",
        gender: "female",
        location: { addressLine: "12 Station Road, near bus stand", city: "Vijapur", state: "Gujarat", pincode: "382870" },
        joinedOn: "2026-04-01",
        idProofType: "aadhaar",
        idProofNumber: "2345 6789 0123",
        shift: "Mon–Sat, 9 am – 6 pm",
        salary: 14000,
      },
    };
    const bad = await app.inject({ method: "POST", url: "/staff", headers: { authorization: owner }, payload: { ...base, profile: { ...base.profile, mobile: "12345" } } });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error ?? bad.body, /10-digit mobile/);
    const noDetails = await app.inject({ method: "POST", url: "/staff", headers: { authorization: owner }, payload: { name: base.name, email: base.email, password: base.password } });
    assert.equal(noDetails.statusCode, 400, "reception needs a mobile and joining date");

    const made = await app.inject({ method: "POST", url: "/staff", headers: { authorization: owner }, payload: base });
    assert.equal(made.statusCode, 200, made.body);
    const person = made.json();
    assert.equal(person.profile.mobile, "+919825012345");
    assert.equal(person.profile.idProofNumber, "XXXX XXXX 0123", "Aadhaar is never kept whole");
    assert.equal(person.profile.location.state, "Gujarat");
    const raw = await collection<{ profile: { idProofNumber: string } }>("staff").findOne({ _id: person.id } as never);
    assert.equal(raw!.profile.idProofNumber, "XXXX XXXX 0123");

    // Reception cannot read or change anyone's details.
    assert.equal((await app.inject({ method: "GET", url: "/staff", headers: { authorization: desk } })).statusCode, 403);
    assert.equal((await app.inject({ method: "PUT", url: `/staff/${person.id}`, headers: { authorization: desk }, payload: { name: "X Y", email: base.email, profile: base.profile } })).statusCode, 403);

    // Saving the form again with the mask shown keeps the stored ID; the shift changes.
    const edited = await app.inject({
      method: "PUT",
      url: `/staff/${person.id}`,
      headers: { authorization: owner },
      payload: { name: "Kavita Desai", email: base.email, profile: { ...base.profile, idProofNumber: "XXXX XXXX 0123", shift: "Evenings" } },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().profile.idProofNumber, "XXXX XXXX 0123");
    assert.equal(edited.json().profile.shift, "Evenings");
    assert.equal(edited.json().emailChanged, false);

    const staffLogin = await login(base.email, base.password);
    const removed = await app.inject({ method: "DELETE", url: `/staff/${person.id}`, headers: { authorization: owner } });
    assert.equal(removed.statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { authorization: staffLogin } })).statusCode, 401, "removed login stops at once");
    assert.equal((await app.inject({ method: "DELETE", url: `/staff/${person.id}`, headers: { authorization: owner } })).statusCode, 404);
  });

  test("the owner is never limited", async () => {
    const owner = await login("owner@cityclinic.test", "owner12345");
    const response = await app.inject({ method: "GET", url: "/lost-revenue?days=30", headers: { authorization: owner } });
    assert.equal(response.statusCode, 200, response.body);
  });
});
