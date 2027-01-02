import { mock } from "node:test";
import nodemailer from "nodemailer";

const VALUES = { SMTP_HOST: "smtp.test", SMTP_USER: "fake-user", SMTP_PASSWORD: "fake-password" };

export type FakeMail = { to: string[]; subject: string; html: string; text: string; attachments?: { filename: string; content: string }[] };

/** Mail is "on", but nothing leaves the test: every message lands in `sent`. Call `restore` in a finally. */
export function fakeSmtp() {
  const sent: FakeMail[] = [];
  const before = Object.fromEntries(Object.keys(VALUES).map((key) => [key, process.env[key]]));
  Object.assign(process.env, VALUES);
  const create = mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (mail: FakeMail) => void sent.push(mail),
    close: () => {},
  }));
  return {
    sent,
    restore() {
      create.mock.restore();
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}
