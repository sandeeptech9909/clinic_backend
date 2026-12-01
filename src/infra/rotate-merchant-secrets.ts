import { MongoClient } from "mongodb";
import { readMerchantSecret, sealMerchantSecret } from "../lib/merchant-secret.ts";

const uri = process.env.MONGODB_URI;
if (!uri || (process.env.MERCHANT_ENCRYPTION_KEY?.length ?? 0) < 32) {
  throw new Error("Set MONGODB_URI and MERCHANT_ENCRYPTION_KEY before running this command");
}
const client = new MongoClient(uri);
const apply = process.argv.includes("--apply");
const fields = ["razorpayKeySecret", "razorpayWebhookSecret"] as const;
let inspected = 0;
let written = 0;
try {
  const clinics = client.db("clinic_queue").collection<{ _id: string; razorpayKeySecret?: string; razorpayWebhookSecret?: string }>("clinics");
  for await (const row of clinics.find({}, { projection: { razorpayKeySecret: 1, razorpayWebhookSecret: 1 } })) {
    for (const field of fields) {
      const old = row[field];
      if (!old) continue;
      const plain = readMerchantSecret(row._id, field, old);
      inspected++;
      if (apply && plain) {
        const result = await clinics.updateOne({ _id: row._id, [field]: old }, { $set: { [field]: sealMerchantSecret(row._id, field, plain) } });
        written += result.modifiedCount;
      }
    }
  }
  console.log(JSON.stringify({ apply, inspected, written }));
} finally {
  await client.close();
}
