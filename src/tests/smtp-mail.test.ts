import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { afterEach, describe, it } from "node:test";
import { mailProviderConfigured, sendBySmtp, smtpConfigured } from "../services/email/smtp-mail.ts";

const KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "RESEND_API_KEY"] as const;
const before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
let server: Server | null = null;

afterEach(() => {
  server?.close();
  server = null;
  for (const key of KEYS) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
});

const mail = { from: "ClinicTurn <noreply@support.clinicturn.com>", to: ["a@b.test"], subject: "Hi", html: "<p>Hi</p>", text: "Hi" };

describe("SMTP mail", () => {
  it("needs host, user and password; Resend alone still counts as a provider", () => {
    for (const key of KEYS) delete process.env[key];
    assert.equal(mailProviderConfigured(), false);
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_USER = "u";
    assert.equal(smtpConfigured(), false);
    process.env.SMTP_PASSWORD = "p";
    assert.equal(smtpConfigured(), true);
    delete process.env.SMTP_HOST;
    process.env.RESEND_API_KEY = "re_test";
    assert.equal(mailProviderConfigured(), true);
  });

  it("never logs in or sends over a connection without TLS, and reports it as not sent", async () => {
    const lines: string[] = [];
    server = createServer((socket) => {
      socket.on("error", () => {});
      socket.write("220 test\r\n");
      socket.on("data", (data) => {
        for (const line of data.toString().split("\r\n").filter(Boolean)) {
          lines.push(line);
          socket.write(/^EHLO/i.test(line) ? "250-test\r\n250 AUTH PLAIN LOGIN\r\n" : "502 no\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = String((server.address() as { port: number }).port);
    process.env.SMTP_USER = "u";
    process.env.SMTP_PASSWORD = "secret";
    assert.equal(await sendBySmtp(mail), false);
    assert.equal(lines.some((line) => /^(AUTH|MAIL|DATA)/i.test(line)), false);
  });
});
