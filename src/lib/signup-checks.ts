/**
 * Checks that keep made-up data out of clinic signup: names that are clearly not names, throwaway
 * email addresses, and common typos in email domains. The clinic desk runs the same rules while
 * typing (clinic_frontend/src/lib/signup-checks.ts), so people see the problem before they submit.
 */

/** Words people type when they are only trying the form. */
const PLACEHOLDER_WORDS = new Set([
  "test",
  "testing",
  "tester",
  "demo",
  "dummy",
  "sample",
  "example",
  "abc",
  "abcd",
  "abcde",
  "xyz",
  "xxx",
  "asdf",
  "asd",
  "qwerty",
  "qwe",
  "aaa",
  "na",
  "n/a",
  "none",
  "null",
  "undefined",
  "fake",
  "temp",
  "hello",
  "hi",
  "foo",
  "bar",
  "clinic",
  "hospital",
  "doctor",
  "dr",
  "name",
]);

/** Self-signup is closed unless SELF_SIGNUP=open: ClinicTurn creates accounts from admin. */
export const selfSignupOpen = () => process.env.SELF_SIGNUP === "open";

/** Why this does not look like a real name, or null when it does. */
export function nameProblem(value: string, what: "clinic" | "person"): string | null {
  const clean = value.replace(/\s+/g, " ").trim();
  const label = what === "clinic" ? "clinic name" : "name";
  if (clean.length < 2) return `Enter the ${label}.`;
  const letters = clean.replace(/[^\p{L}]/gu, "");
  if (letters.length < 2) return `The ${label} needs letters, not only numbers or symbols.`;
  const digits = clean.replace(/\D/g, "").length;
  if (digits > letters.length) return `The ${label} should not be a number.`;
  const words = clean.toLowerCase().split(/[\s.,&'\-/()]+/).filter(Boolean);
  // "Test", "Abc Clinic", "Demo Hospital": every word is a placeholder or a generic word.
  if (words.length > 0 && words.every((word) => PLACEHOLDER_WORDS.has(word) || /^\d+$/.test(word))) {
    return what === "clinic" ? "Enter your clinic's real name, as patients know it." : "Enter your real name.";
  }
  // "aaaa", "xxxxxx": one letter repeated.
  if (/^(\p{L})\1{2,}$/u.test(letters.toLowerCase())) return `Enter a real ${label}.`;
  // Keyboard mashing: a long run with no vowel ("sdfghjk"). Indian scripts are not checked this way.
  if (/^[a-z\s]+$/i.test(clean) && words.some((word) => word.length >= 5 && !/[aeiouy]/i.test(word))) {
    return `That does not look like a real ${label}.`;
  }
  return null;
}

/** Providers that hand out throwaway inboxes. A clinic login must reach a real person. */
const DISPOSABLE = new Set([
  "mailinator.com",
  "yopmail.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "sharklasers.com",
  "10minutemail.com",
  "10minutemail.net",
  "tempmail.com",
  "temp-mail.org",
  "temp-mail.io",
  "tempmail.net",
  "tempmailo.com",
  "throwawaymail.com",
  "trashmail.com",
  "getnada.com",
  "nada.email",
  "dispostable.com",
  "maildrop.cc",
  "mailnesia.com",
  "mintemail.com",
  "fakeinbox.com",
  "emailondeck.com",
  "mohmal.com",
  "moakt.com",
  "tempinbox.com",
  "spamgourmet.com",
  "mailcatch.com",
  "burnermail.io",
  "inboxkitten.com",
  "1secmail.com",
  "1secmail.org",
  "byom.de",
  "dropmail.me",
  "emailfake.com",
  "fakemail.net",
  "tmail.ws",
  "tmpmail.org",
  "minuteinbox.com",
  "discard.email",
  "mail.tm",
]);

const COMMON_DOMAINS = [
  "gmail.com",
  "yahoo.com",
  "yahoo.co.in",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "rediffmail.com",
  "protonmail.com",
  "zoho.com",
  "aol.com",
];

/** Well-known misspellings, and anything one or two keystrokes away from a common domain. */
const KNOWN_TYPOS: Record<string, string> = {
  "gmial.com": "gmail.com",
  "gmai.com": "gmail.com",
  "gamil.com": "gmail.com",
  "gmail.co": "gmail.com",
  "gmail.con": "gmail.com",
  "gmail.cm": "gmail.com",
  "gmail.in": "gmail.com",
  "gnail.com": "gmail.com",
  "gmaill.com": "gmail.com",
  "yaho.com": "yahoo.com",
  "yahoo.con": "yahoo.com",
  "yahoo.in": "yahoo.co.in",
  "hotmial.com": "hotmail.com",
  "hotmai.com": "hotmail.com",
  "outlok.com": "outlook.com",
  "outllok.com": "outlook.com",
  "redifmail.com": "rediffmail.com",
  "rediff.com": "rediffmail.com",
  "iclod.com": "icloud.com",
};

function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}

/** "asha@gmial.com" -> "asha@gmail.com"; null when the domain looks right. */
export function emailSuggestion(email: string): string | null {
  const [local, domain] = email.trim().toLowerCase().split("@");
  if (!local || !domain) return null;
  if (COMMON_DOMAINS.includes(domain)) return null;
  const fixed = KNOWN_TYPOS[domain] ?? COMMON_DOMAINS.find((known) => Math.abs(known.length - domain.length) <= 2 && distance(known, domain) <= (known.length > 9 ? 2 : 1));
  return fixed ? `${local}@${fixed}` : null;
}

export function isDisposableEmail(email: string) {
  const domain = email.trim().toLowerCase().split("@")[1] ?? "";
  return DISPOSABLE.has(domain) || [...DISPOSABLE].some((known) => domain.endsWith(`.${known}`));
}

/** Why this email cannot be a clinic login, or null when it can. */
export function emailProblem(email: string): string | null {
  const clean = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(clean)) return "Enter a valid email address.";
  if (isDisposableEmail(clean)) return "Throwaway email addresses cannot be used. Use the email you check every day.";
  return null;
}

/** Google Maps links people paste: the app share link, the website, and the short forms. */
export function isGoogleMapsLink(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "maps.app.goo.gl" || host === "g.page" || host === "maps.google.com" || host === "maps.google.co.in") return true;
  if (host === "goo.gl" && url.pathname.startsWith("/maps")) return true;
  if ((host === "google.com" || host === "google.co.in") && url.pathname.startsWith("/maps")) return true;
  return false;
}
