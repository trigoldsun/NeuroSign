export async function computeFingerprint(): Promise<string> {
  const parts: string[] = [];
  try {
    parts.push(`${screen.width}x${screen.height}x${window.devicePixelRatio}`);
    parts.push(String(new Date().getTimezoneOffset()));
    parts.push(Intl.DateTimeFormat().resolvedOptions().timeZone || "");
    parts.push(navigator.language || "");
    parts.push(String(navigator.hardwareConcurrency || 0));
    parts.push(String(navigator.maxTouchPoints || 0));
    parts.push(String(screen.colorDepth || 0));
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 60;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.textBaseline = "top";
      ctx.font = "16px 'Noto Sans SC', 'PingFang SC', sans-serif";
      ctx.fillStyle = "#171512";
      ctx.fillRect(0, 0, 240, 60);
      ctx.fillStyle = "#F4F0E8";
      ctx.fillText("契印 Qiyin 可信浏览器 2026", 8, 8);
      ctx.strokeStyle = "#B53A2D";
      ctx.beginPath();
      ctx.arc(200, 30, 16, 0, Math.PI * 1.5);
      ctx.stroke();
      parts.push(canvas.toDataURL());
    }
    const gl = document.createElement("canvas").getContext("webgl");
    if (gl) {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) parts.push(String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || ""));
    }
  } catch {
    /* fall back to static environment */
  }
  parts.push(`${navigator.platform || ""}|${navigator.userAgent || ""}`);
  const data = new TextEncoder().encode(parts.join("||"));
  if (crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Array.from(data).map((b) => (b % 16).toString(16)).join("").padEnd(64, "0").slice(0, 64);
}
