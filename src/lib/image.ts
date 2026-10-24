import { AppError } from "./errors.ts";

export type AllowedImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const extensionByType: Record<AllowedImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function imageExtension(type: AllowedImageType): string {
  return extensionByType[type];
}

export function contentTypeForExtension(extension: string): AllowedImageType | undefined {
  switch (extension.toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    default:
      return undefined;
  }
}

/** Identify an image by its magic bytes. The client-declared MIME type is never trusted. */
export function sniffImageType(buffer: Buffer): AllowedImageType | undefined {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

const dataUrlPattern = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

/** Decode an upload payload (data URL or bare base64) and verify it is a supported image. */
export function decodeImageUpload(payload: string): { buffer: Buffer; type: AllowedImageType } {
  const match = dataUrlPattern.exec(payload);
  const base64 = match ? (match[2] ?? "") : payload;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) throw new AppError(400, "Upload a JPEG, PNG, WebP, or GIF image");

  // Reject oversized input before allocating the decoded buffer.
  const approxBytes = Math.floor((base64.length * 3) / 4);
  if (approxBytes > MAX_IMAGE_BYTES + 1024) throw new AppError(400, "Image size must be under 5MB");

  const buffer = Buffer.from(base64, "base64");
  if (buffer.length === 0) throw new AppError(400, "Upload a JPEG, PNG, WebP, or GIF image");
  if (buffer.length > MAX_IMAGE_BYTES) throw new AppError(400, "Image size must be under 5MB");

  const type = sniffImageType(buffer);
  if (!type) throw new AppError(400, "Upload a JPEG, PNG, WebP, or GIF image");
  return { buffer, type };
}
