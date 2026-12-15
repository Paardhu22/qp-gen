"use client";

/**
 * Client-side logo validation and downscaling before upload.
 *
 * A school crest prints at 48–88px tall (max 320px wide on A4). Teachers often
 * upload 3–4 MB phone photos or full-bleed Canva exports; downscaling oversized
 * rasters on an offscreen canvas shrinks uploads by 10–30x and keeps PDF/DOCX
 * exports snappy without visibly softening print quality (800px is >250 DPI at
 * the widest printed logo box).
 */

export const ACCEPTED_LOGO_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_LOGO_EDGE_PX = 800;
const SKIP_REENCODE_BYTES = 350 * 1024;

export interface ScaledDimensions {
  width: number;
  height: number;
  scaled: boolean;
}

/**
 * Pure sizing math: preserves aspect ratio and caps the longest edge.
 * Exported separately so Node self-checks can verify it without a DOM.
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge: number = MAX_LOGO_EDGE_PX,
): ScaledDimensions {
  if (width <= 0 || height <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    return { width: 0, height: 0, scaled: false };
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width: Math.round(width), height: Math.round(height), scaled: false };
  }
  const ratio = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  };
}

/**
 * Quick synchronous validation before creating previews or hitting the server.
 * Returns a human-readable error message, or null when the file is usable.
 */
export function validateLogoFile(file: Pick<File, "type" | "size" | "name">): string | null {
  if (!file || file.size <= 0) {
    return "That file was empty.";
  }
  const mime = (file.type || "").toLowerCase().trim();
  if (!ACCEPTED_LOGO_TYPES.has(mime)) {
    return "Use a PNG, JPEG, WebP, or GIF image for your logo.";
  }
  if (file.size > MAX_RAW_INPUT_BYTES) {
    return "That image is too large (over 20 MB). Please choose a smaller file.";
  }
  if (mime === "image/gif" && file.size > MAX_UPLOAD_BYTES) {
    return "GIF logos must be under 4 MB.";
  }
  return null;
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode that image."));
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function replaceExtension(filename: string, ext: string): string {
  const base = filename.replace(/\.[^.]+$/, "");
  return `${base || "logo"}.${ext}`;
}

export interface PreparedLogo {
  file: File;
  width: number | null;
  height: number | null;
}

/**
 * Measures and (when oversized) downscales a logo image on the client.
 * Never throws on canvas limitations — falls back to the original file if it
 * still fits within `MAX_UPLOAD_BYTES`.
 */
export async function prepareLogoFile(file: File): Promise<PreparedLogo> {
  const validationError = validateLogoFile(file);
  if (validationError) {
    throw new Error(validationError);
  }

  const mime = (file.type || "").toLowerCase().trim();

  // Keep GIFs untouched so animations/palettes are preserved.
  if (mime === "image/gif") {
    return { file, width: null, height: null };
  }

  const probeUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(probeUrl);
    const naturalWidth = img.naturalWidth || 0;
    const naturalHeight = img.naturalHeight || 0;
    if (!naturalWidth || !naturalHeight) {
      if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error("That image is larger than 4 MB.");
      }
      return { file, width: null, height: null };
    }

    const target = computeScaledDimensions(naturalWidth, naturalHeight, MAX_LOGO_EDGE_PX);

    // Already crisp and lightweight — skip re-encoding entirely.
    if (!target.scaled && file.size <= SKIP_REENCODE_BYTES) {
      return { file, width: naturalWidth, height: naturalHeight };
    }

    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error("That image is larger than 4 MB.");
      }
      return { file, width: naturalWidth, height: naturalHeight };
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, target.width, target.height);

    const isJpeg = mime === "image/jpeg" || mime === "image/jpg";
    const preferredMime = isJpeg ? "image/jpeg" : mime === "image/webp" ? "image/webp" : "image/png";
    let blob = await canvasToBlob(
      canvas,
      preferredMime,
      preferredMime === "image/png" ? undefined : 0.9,
    );

    // If a photographic PNG is still bulky after downscaling, try lossless/high-quality WebP
    // (preserves alpha transparency and is accepted by both the backend and PDF/DOCX exports).
    if (blob && blob.size > MAX_UPLOAD_BYTES && preferredMime === "image/png") {
      const webpBlob = await canvasToBlob(canvas, "image/webp", 0.9);
      if (webpBlob && webpBlob.size < blob.size) {
        blob = webpBlob;
      }
    }

    if (!blob) {
      if (file.size > MAX_UPLOAD_BYTES) {
        throw new Error("That image is larger than 4 MB.");
      }
      return { file, width: naturalWidth, height: naturalHeight };
    }

    // Only swap in the re-encoded version if we actually shrank dimensions or bytes.
    if (!target.scaled && blob.size >= file.size && file.size <= MAX_UPLOAD_BYTES) {
      return { file, width: naturalWidth, height: naturalHeight };
    }

    if (blob.size > MAX_UPLOAD_BYTES) {
      throw new Error("That image is still larger than 4 MB after resizing. Try a smaller file.");
    }

    const outMime = blob.type || preferredMime;
    const outExt = outMime === "image/jpeg" ? "jpg" : outMime === "image/webp" ? "webp" : "png";
    const outFile = new File([blob], replaceExtension(file.name, outExt), {
      type: outMime,
      lastModified: file.lastModified,
    });

    return { file: outFile, width: target.width, height: target.height };
  } finally {
    URL.revokeObjectURL(probeUrl);
  }
}

/** Preload an image URL into the browser's memory cache so swapping from a blob URL never flickers. */
export function preloadImage(url: string): Promise<void> {
  if (!url) return Promise.resolve();
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => resolve();
    img.src = url;
  });
}
