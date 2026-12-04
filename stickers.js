import { GIFEncoder, quantize, applyPalette } from "https://cdn.jsdelivr.net/npm/gifenc@1.0.3/dist/gifenc.esm.js";

export const MAX_BYTES = 1024 * 1024; // matches the storage bucket cap
const MAX_INPUT = 30 * 1024 * 1024;

const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

async function fromImage(file) {
  const bmp = await createImageBitmap(file);
  const S = 256;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const ctx = c.getContext("2d");
  const k = Math.min(S / bmp.width, S / bmp.height);
  const w = bmp.width * k, h = bmp.height * k;
  ctx.drawImage(bmp, (S - w) / 2, (S - h) / 2, w, h);
  let blob = await toBlob(c, "image/webp", 0.85);
  let ext = "webp";
  if (!blob || blob.type !== "image/webp") { blob = await toBlob(c, "image/png"); ext = "png"; }
  return { blob, ext, animated: false };
}

function seek(video, t) {
  return new Promise((res) => {
    const done = () => { video.removeEventListener("seeked", done); res(); };
    video.addEventListener("seeked", done);
    video.currentTime = t;
  });
}

async function fromVideo(file, onProgress) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true; video.preload = "auto"; video.src = url;
  await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = () => rej(new Error("video")); });
  const dur = Math.min(video.duration || 3, 3);
  try {
    // try a few sizes until it fits under the size cap
    for (const [S, fps] of [[220, 12], [180, 10], [140, 8], [110, 8]]) {
      const n = Math.max(2, Math.round(dur * fps));
      const c = document.createElement("canvas");
      c.width = c.height = S;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      const gif = GIFEncoder();
      const vw = video.videoWidth, vh = video.videoHeight, m = Math.min(vw, vh);
      for (let i = 0; i < n; i++) {
        await seek(video, (i * dur) / n);
        ctx.drawImage(video, (vw - m) / 2, (vh - m) / 2, m, m, 0, 0, S, S);
        const { data } = ctx.getImageData(0, 0, S, S);
        const palette = quantize(data, 128);
        const index = applyPalette(data, palette);
        gif.writeFrame(index, S, S, { palette, delay: Math.round(1000 / fps) });
        onProgress && onProgress(Math.round(((i + 1) / n) * 100));
      }
      gif.finish();
      const blob = new Blob([gif.bytes()], { type: "image/gif" });
      if (blob.size <= MAX_BYTES) return { blob, ext: "gif", animated: true };
    }
    throw new Error("too_big");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function makeSticker(file, onProgress) {
  if (file.size > MAX_INPUT) throw new Error("input_too_big");
  let r;
  if (file.type.startsWith("video/")) r = await fromVideo(file, onProgress);
  else if (file.type.startsWith("image/")) r = await fromImage(file);
  else throw new Error("type");
  if (r.blob.size > MAX_BYTES) throw new Error("too_big");
  return r;
}
