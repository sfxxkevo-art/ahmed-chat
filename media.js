// images (resized to JPEG) and voice recording; nothing leaves the browser until the user sends
export const MAX_VOICE_SECS = 180;

export async function compressImage(file) {
  if (!file.type.startsWith("image/")) throw new Error("type");
  if (file.size > 25 * 1024 * 1024) throw new Error("input_too_big");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("type")); i.src = url; });
    for (const [max, q] of [[1600, 0.82], [1280, 0.75], [1024, 0.7], [800, 0.65]]) {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const x = c.getContext("2d");
      x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
      x.drawImage(img, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", q));
      if (blob && blob.size <= 1.5 * 1024 * 1024) return blob;
    }
    throw new Error("too_big");
  } finally { URL.revokeObjectURL(url); }
}

export function audioMime() {
  if (typeof MediaRecorder === "undefined") return null;
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return "";
}

export function baseMime(m) { return (m || "").split(";")[0] || "audio/webm"; }
export function extOf(m) { return { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg", "image/jpeg": "jpg" }[baseMime(m)] || "bin"; }

export class Recorder {
  async start(onTick) {
    const mime = audioMime();
    if (mime === null) throw new Error("unsupported");
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.chunks = [];
    this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 });
    this.rec.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.t0 = Date.now();
    this.done = false;
    this.rec.start(500);
    this.timer = setInterval(() => {
      const s = Math.floor((Date.now() - this.t0) / 1000);
      onTick && onTick(s);
      if (s >= MAX_VOICE_SECS && this.onMax) this.onMax();
    }, 250);
  }
  _release() {
    clearInterval(this.timer);
    this.stream && this.stream.getTracks().forEach((t) => t.stop());
  }
  // stop and keep the audio
  stop() {
    return new Promise((resolve) => {
      const secs = Math.max(1, Math.round((Date.now() - this.t0) / 1000));
      this.rec.onstop = () => {
        this._release();
        const type = this.rec.mimeType || "audio/webm";
        resolve({ blob: new Blob(this.chunks, { type }), secs, mime: type });
      };
      try { this.rec.stop(); } catch { this._release(); resolve(null); }
    });
  }
  // stop and throw the audio away
  cancel() {
    try { this.rec.onstop = null; this.rec.ondataavailable = null; if (this.rec.state !== "inactive") this.rec.stop(); } catch {}
    this._release();
    this.chunks = [];
  }
}
