import assert from "node:assert/strict";
import test from "node:test";
import { templateBody, templateParam, textBody } from "../whatsapp/cloud.ts";
import { readWhatsAppEvents } from "../whatsapp/events.ts";

test("business messages are sent as WhatsApp templates", () => {
  const body = templateBody(
    {
      to: "+91 98765-43210",
      templateName: "visit_confirmed",
      templateParams: ["Asha\nShah", "Dr Mehta", "2026-10-27", "12"],
      text: "Hello Asha",
    },
    "en",
  );
  assert.equal(body.type, "template");
  assert.equal(body.to, "919876543210");
  assert.equal(body.template.name, "visit_confirmed");
  assert.equal(body.template.components?.[0]?.parameters[0]?.text, "Asha Shah");
});

test("template parameters are never empty", () => {
  assert.equal(templateParam("  \n"), "-");
});

test("chat replies stay plain text", () => {
  const body = textBody({ to: "+14155550123", text: "Reply 1 for Dr Mehta" });
  assert.equal(body.type, "text");
  assert.equal(body.text.body, "Reply 1 for Dr Mehta");
});

test("button replies are read as inbound text", () => {
  const events = readWhatsAppEvents({
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: "100", display_phone_number: "15550001111" },
              messages: [
                {
                  id: "wamid.1",
                  from: "919876543210",
                  type: "interactive",
                  interactive: { type: "button_reply", button_reply: { id: "yes", title: "YES" } },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(events.messages[0]?.text.body, "YES");
  assert.equal(events.messages[0]?.phoneNumberId, "100");
});

test("voice notes and photos are kept with a label instead of dropped", () => {
  const events = readWhatsAppEvents({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                { id: "wamid.voice", from: "919876543210", type: "audio", audio: { id: "m1" } },
                { id: "wamid.photo", from: "919876543210", type: "image", image: { id: "m2" } },
                { id: "wamid.text", from: "919876543210", type: "text", text: { body: "hello" } },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.deepEqual(
    events.messages.map((message) => [message.kind, message.text.body]),
    [
      ["audio", "[voice note]"],
      ["image", "[photo]"],
      ["text", "hello"],
    ],
  );
});
