import { NextResponse } from "next/server";
import { requireUser, jsonError } from "@/lib/api";
import { readStoredFile } from "@/lib/storage";
import { verifyDeviceToken } from "@/lib/device-token";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const key = url.searchParams.get("key");
  if (!key || key.includes("..") || key.includes("/") || key.includes("\\")) {
    return jsonError("Invalid key", 400);
  }

  // <img> cannot send Authorization — allow ?token= for device-linked media.
  const queryToken = url.searchParams.get("token");
  if (queryToken) {
    const payload = verifyDeviceToken(queryToken);
    if (!payload?.sub) return jsonError("Unauthorized", 401);
  } else {
    const { error } = await requireUser();
    if (error) return error;
  }

  const stored = await readStoredFile(key);
  if (!stored) return jsonError("Not found", 404);

  const mimeType = (stored.mimeType || "application/octet-stream").toLowerCase();
  // Uploaded files are served from the app's own origin, so anything a browser
  // could execute (HTML, SVG, XML, JS …) must never render inline — otherwise a
  // workspace member could upload a page that runs script as whoever opens it.
  const inline = INLINE_SAFE_TYPES.has(mimeType);
  // Keys are "<uuid>-<sanitized name>"; re-sanitize in case the query was crafted.
  const fileName =
    key.split("-").slice(5).join("-").replace(/[^a-zA-Z0-9._-]/g, "_") || "attachment";

  return new NextResponse(new Uint8Array(stored.data), {
    headers: {
      "Content-Type": inline ? mimeType : "application/octet-stream",
      "Cache-Control": "private, max-age=3600",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${fileName}"`,
      "X-Content-Type-Options": "nosniff",
      // Chrome will not render PDFs inside a sandboxed document.
      ...(mimeType === "application/pdf"
        ? {}
        : { "Content-Security-Policy": "default-src 'none'; sandbox" }),
    },
  });
}

/** Types that are safe to display in the browser (no script execution). */
const INLINE_SAFE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "application/pdf",
  "text/plain",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "video/mp4",
  "video/webm",
]);
