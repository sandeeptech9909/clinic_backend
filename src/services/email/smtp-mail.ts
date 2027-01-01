import nodemailer, { type Transporter } from "nodemailer";

export type OutgoingMail = {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  /** Base64 content. */
  attachments?: { filename: string; content: string }[];
};

/** Oracle Email Delivery (or any SMTP server). All three values are needed. */
export function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD);
}

/** True when mail can really leave this server, by SMTP or by Resend. */
export function mailProviderConfigured() {
  return smtpConfigured() || Boolean(process.env.RESEND_API_KEY);
}

let cached: { key: string; transport: Transporter } | null = null;

function transport() {
  const host = process.env.SMTP_HOST!;
  const port = Number(process.env.SMTP_PORT) || 587;
  const user = process.env.SMTP_USER!;
  const pass = process.env.SMTP_PASSWORD!;
  const key = [host, port, user, pass].join("\n");
  if (cached?.key !== key) {
    cached?.transport.close();
    cached = {
      key,
      transport: nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        // Never send the password or a login code over a plain connection.
        requireTLS: port !== 465,
        auth: { user, pass },
        connectionTimeout: 8_000,
        greetingTimeout: 8_000,
        socketTimeout: 15_000,
      }),
    };
  }
  return cached.transport;
}

/** True when the mail server took the message. A bounce that comes later is not known here. */
export async function sendBySmtp(mail: OutgoingMail): Promise<boolean> {
  try {
    await transport().sendMail({
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      attachments: mail.attachments?.map((file) => ({ filename: file.filename, content: file.content, encoding: "base64" })),
    });
    return true;
  } catch (err) {
    // The server's reply can repeat the address, so only the codes are logged.
    const { code, responseCode } = err as { code?: string; responseCode?: number };
    console.error(`[EMAIL SERVICE] SMTP did not send the message (${[code, responseCode].filter(Boolean).join(" ") || "error"})`);
    return false;
  }
}
