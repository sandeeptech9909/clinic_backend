import { S3Client, PutObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { mkdirSync, writeFileSync, unlinkSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Env } from "../../config/env.ts";
import { AppError } from "../../lib/errors.ts";
import { contentTypeForExtension } from "../../lib/image.ts";

export type UploadTarget = "clinic_logo" | "clinic_banner" | "doctor_photo";

export interface StorageService {
  isR2Enabled(): boolean;
  uploadClinicImage(
    clinicId: string,
    kind: "logo" | "banner",
    buffer: Buffer,
    contentType: string,
  ): Promise<{ url: string; key: string }>;
  uploadDoctorPhoto(
    clinicId: string,
    doctorId: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<{ url: string; key: string }>;
  getPresignedUploadUrl(
    clinicId: string,
    target: UploadTarget,
    doctorId?: string,
    extension?: string,
  ): Promise<{ uploadUrl: string; publicUrl: string; key: string }>;
  deleteFile(keyOrUrl: string): Promise<void>;
  /** Every file stored for one clinic (logo, banner, doctor and staff photos): for a permanent delete. */
  deleteClinicFiles(clinicId: string): Promise<void>;
}

export function createStorageService(env: Env): StorageService {
  const isR2 = Boolean(
    env.R2_ACCOUNT_ID &&
      env.R2_ACCESS_KEY_ID &&
      env.R2_SECRET_ACCESS_KEY &&
      env.R2_BUCKET_NAME,
  );

  let s3: S3Client | undefined;
  if (isR2) {
    s3 = new S3Client({
      region: "auto",
      endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID!,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
      },
    });
  }

  // Local storage root for zero-config fallback
  const localUploadsDir = fileURLToPath(new URL("../../../data/uploads", import.meta.url));

  function getExtension(contentType: string, fallback: string = "jpg"): string {
    const map: Record<string, string> = {
      "image/jpeg": "jpg",
      "image/jpg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/gif": "gif",
    };
    return map[contentType.toLowerCase()] || fallback;
  }

  function getPublicUrl(key: string): string {
    if (isR2) {
      if (env.R2_PUBLIC_URL) {
        const base = env.R2_PUBLIC_URL.replace(/\/$/, "");
        return `${base}/${key}`;
      }
      return `https://${env.R2_BUCKET_NAME}.${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${key}`;
    }
    // Local fallback URL served by Fastify /uploads/ route
    return `${env.API_PUBLIC_URL.replace(/\/$/, "")}/uploads/${key}`;
  }

  async function putFile(
    key: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<{ url: string; key: string }> {
    if (isR2 && s3) {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.R2_BUCKET_NAME!,
          Key: key,
          Body: buffer,
          ContentType: contentType,
          CacheControl: "public, max-age=31536000, immutable",
        }),
      );
    } else {
      // Local fallback write
      const fullPath = join(localUploadsDir, key);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, buffer);
    }
    return { url: getPublicUrl(key), key };
  }

  return {
    isR2Enabled() {
      return isR2;
    },

    async uploadClinicImage(
      clinicId: string,
      kind: "logo" | "banner",
      buffer: Buffer,
      contentType: string,
    ) {
      const ext = getExtension(contentType, "png");
      const timestamp = Date.now();
      // Scoped strictly to clinicId
      const key = `clinics/${clinicId}/${kind}-${timestamp}.${ext}`;
      return putFile(key, buffer, contentType);
    },

    async uploadDoctorPhoto(
      clinicId: string,
      doctorId: string,
      buffer: Buffer,
      contentType: string,
    ) {
      const ext = getExtension(contentType, "jpg");
      const timestamp = Date.now();
      // Scoped strictly to clinicId and doctorId
      const key = `clinics/${clinicId}/doctors/${doctorId}/photo-${timestamp}.${ext}`;
      return putFile(key, buffer, contentType);
    },

    async getPresignedUploadUrl(
      clinicId: string,
      target: UploadTarget,
      doctorId?: string,
      extension: string = "jpg",
    ) {
      const timestamp = Date.now();
      let key = "";
      if (target === "clinic_logo") {
        key = `clinics/${clinicId}/logo-${timestamp}.${extension}`;
      } else if (target === "clinic_banner") {
        key = `clinics/${clinicId}/banner-${timestamp}.${extension}`;
      } else if (target === "doctor_photo") {
        const docId = doctorId || "new";
        key = `clinics/${clinicId}/doctors/${docId}/photo-${timestamp}.${extension}`;
      }

      if (isR2 && s3) {
        const command = new PutObjectCommand({
          Bucket: env.R2_BUCKET_NAME!,
          Key: key,
          ContentType: contentTypeForExtension(extension) ?? "image/jpeg",
          CacheControl: "public, max-age=31536000, immutable",
        });
        const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 900 });
        return { uploadUrl, publicUrl: getPublicUrl(key), key };
      }

      // There is no direct-upload endpoint without R2. Use the validated JSON upload routes instead.
      throw new AppError(501, "Direct upload needs Cloudflare R2 to be configured");
    },

    async deleteFile(keyOrUrl: string) {
      try {
        let key = keyOrUrl;
        if (key.startsWith("http://") || key.startsWith("https://")) {
          const u = new URL(key);
          key = u.pathname.replace(/^\/(?:uploads\/)?/, "");
        }
        if (isR2 && s3) {
          await s3.send(
            new DeleteObjectCommand({
              Bucket: env.R2_BUCKET_NAME!,
              Key: key,
            }),
          );
        } else {
          const fullPath = join(localUploadsDir, key);
          if (existsSync(fullPath)) {
            unlinkSync(fullPath);
          }
        }
      } catch (err) {
        // Silently tolerate if file already gone
        console.warn("Storage delete error:", err);
      }
    },

    async deleteClinicFiles(clinicId: string) {
      // Ids are UUIDs; anything else must never widen the prefix to other clinics' files.
      if (!/^[A-Za-z0-9-]{8,64}$/.test(clinicId)) throw new Error("Refusing to delete files for an unexpected clinic id");
      const prefix = `clinics/${clinicId}/`;
      if (isR2 && s3) {
        let token: string | undefined;
        do {
          const page = await s3.send(new ListObjectsV2Command({ Bucket: env.R2_BUCKET_NAME!, Prefix: prefix, ContinuationToken: token }));
          const keys = (page.Contents ?? []).map((item) => item.Key).filter((key): key is string => Boolean(key));
          if (keys.length > 0) {
            await s3.send(new DeleteObjectsCommand({ Bucket: env.R2_BUCKET_NAME!, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
          }
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
      } else {
        rmSync(join(localUploadsDir, "clinics", clinicId), { recursive: true, force: true });
      }
    },
  };
}
