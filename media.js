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
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg", "audio/aac", "audio/3gpp"]) {
    try { if (MediaRecorder.isTypeSupported(t)) return t; } catch {}
  }
  return "";
}

export function baseMime(m) { return (m || "").split(";")[0].trim() || "audio/webm"; }
const EXT = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/ogg": "ogg", "audio/aac": "aac", "audio/3gpp": "3gp", "audio/amr": "amr", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "image/jpeg": "jpg" };
export function extOf(m) { return EXT[baseMime(m)] || "bin"; }

// what the phone/browser can actually do, so the UI can say something useful
export function voiceEnv() {
  const ua = navigator.userAgent || "";
  const webview = /(WhatsApp|Instagram|FBAN|FBAV|FB_IAB|Line\/|Snapchat|MicroMessenger|; wv\))/i.test(ua);
  const secure = (typeof window.isSecureContext === "boolean") ? window.isSecureContext : location.protocol === "https:";
  const hasGum = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const hasRec = typeof MediaRecorder !== "undefined";
  return { webview, secure, hasGum, hasRec };
}

// Arabic explanation for why recording could not start
export function voiceErrorText(code) {
  const env = voiceEnv();
  const openChrome = env.webview ? " أنت تفتح الرابط داخل تطبيق آخر (واتساب مثلًا)، وهذا التطبيق لا يمنح إذن الميكروفون. اضغط ⋮ في الأعلى واختر «فتح في Chrome»." : "";
  switch (code) {
    case "insecure":
      return "التسجيل يتطلب رابطًا آمنًا https. افتح الموقع من رابطه الأصلي." + openChrome;
    case "unsupported":
      return "متصفحك لا يدعم التسجيل الصوتي." + openChrome;
    case "NotAllowedError":
    case "PermissionDeniedError":
    case "SecurityError":
      return "رفض المتصفح إذن الميكروفون. اضغط أيقونة القفل بجانب العنوان واسمح بالميكروفون ثم حاول مرة أخرى." + openChrome;
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "لم يُعثر على ميكروفون على الجهاز.";
    case "NotReadableError":
    case "TrackStartError":
      return "الميكروفون مستخدم في تطبيق آخر. أغلق التطبيقات التي تستخدمه ثم حاول.";
    default:
      return "تعذّر بدء التسجيل." + openChrome;
  }
}

export class Recorder {
  async start(onTick) {
    const env = voiceEnv();
    if (!env.secure) { const e = new Error("insecure"); e.code = "insecure"; throw e; }
    if (!env.hasGum || !env.hasRec) { const e = new Error("unsupported"); e.code = "unsupported"; throw e; }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: 48000, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      const e = new Error((err && err.name) || "error"); e.code = (err && err.name) || "error"; throw e;
    }
    const preferred = audioMime();
    const tries = preferred ? [preferred, "audio/webm", "audio/mp4", "audio/ogg", ""] : [""];
    this.rec = null;
    for (const t of tries) {
      try { this.rec = new MediaRecorder(this.stream, t ? { mimeType: t, audioBitsPerSecond: 96000 } : { audioBitsPerSecond: 96000 }); break; } catch {}
    }
    if (!this.rec) {
      this.stream.getTracks().forEach((t) => t.stop());
      const e = new Error("unsupported"); e.code = "unsupported"; throw e;
    }
    this.chunks = [];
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
