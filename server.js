// Server proxy untuk tikgrab. Node 18+ , tanpa dependensi.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");

const PORT = process.env.PORT || 3000;
const UPSTREAM = "https://www.tikwm.com/api/";
const TT = /^https?:\/\/([\w-]+\.)?tiktok\.com\//i;
const ALLOWED = ["tikwm.com", "tiktokcdn.com", "tiktokcdn-us.com", "tiktokv.com", "tiktokv.us", "byteoversea.com", "ibytedtos.com", "muscdn.com", "byteimg.com"];
const CACHE_TTL = 10 * 60 * 1000;
const LIMIT = Number(process.env.RATE_LIMIT || 60); // permintaan per menit per IP
const TRUST_PROXY = process.env.TRUST_PROXY === "1"; // nyalakan jika di belakang nginx/Cloudflare

const cache = new Map();
const hits = new Map();

const hostOk = (h) => ALLOWED.some((a) => h === a || h.endsWith("." + a));
const abs = (u) => (u && !/^https?:/.test(u) ? "https://www.tikwm.com" + u : u);

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(obj));
}

function limited(req) {
  const ip = (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress;
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now > h.reset) { hits.set(ip, { n: 1, reset: now + 60000 }); return false; }
  return ++h.n > LIMIT;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (n > v.reset) hits.delete(k); }, 60000).unref();

async function getInfo(link) {
  const c = cache.get(link);
  if (c && Date.now() - c.t < CACHE_TTL) return c.d;
  const r = await fetch(UPSTREAM + "?hd=1&url=" + encodeURIComponent(link), {
    signal: AbortSignal.timeout(15000),
    headers: { "user-agent": "Mozilla/5.0" },
  });
  const j = await r.json();
  if (j.code !== 0 || !j.data) throw Object.assign(new Error(j.msg || "Video tidak ditemukan."), { status: 404 });
  const d = j.data;
  for (const k of ["play", "hdplay", "music", "cover", "origin_cover"]) if (d[k]) d[k] = abs(d[k]);
  delete d.wmplay; // tidak dipakai
  if (cache.size >= 500) cache.delete(cache.keys().next().value);
  cache.set(link, { t: Date.now(), d });
  return d;
}

async function handleInfo(req, res, q) {
  const link = (q.get("url") || "").trim();
  if (!TT.test(link)) return send(res, 400, { error: "Tautan TikTok tidak valid." });
  try {
    send(res, 200, { data: await getInfo(link) });
  } catch (e) {
    send(res, e.status || 502, { error: e.status ? e.message : "Server sumber sedang bermasalah, coba lagi sebentar." });
  }
}

async function handleDl(req, res, q) {
  let u;
  try { u = new URL(q.get("u")); } catch { return send(res, 400, { error: "URL tidak valid." }); }
  const name = (q.get("name") || "tiktok").replace(/[^\w.\-]/g, "_").slice(0, 80) || "tiktok";
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  req.on("close", () => ctl.abort());
  try {
    let up;
    for (let i = 0; i < 4; i++) { // ikuti redirect manual, tiap hop dicek whitelist
      if (u.protocol !== "https:" || !hostOk(u.hostname)) return send(res, 400, { error: "Sumber tidak diizinkan." });
      up = await fetch(u, { redirect: "manual", signal: ctl.signal, headers: { "user-agent": "Mozilla/5.0", referer: "https://www.tiktok.com/" } });
      if (up.status >= 300 && up.status < 400 && up.headers.get("location")) { u = new URL(up.headers.get("location"), u); continue; }
      break;
    }
    clearTimeout(timer);
    if (!up.ok || !up.body) return send(res, 502, { error: "Gagal mengambil file." });
    const h = {
      "Content-Type": up.headers.get("content-type") || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    };
    const len = up.headers.get("content-length");
    if (len) h["Content-Length"] = len;
    res.writeHead(200, h);
    const body = Readable.fromWeb(up.body);
    res.on("close", () => body.destroy());
    body.on("error", () => res.destroy());
    body.pipe(res);
  } catch (e) {
    clearTimeout(timer);
    if (!res.headersSent) send(res, 502, { error: "Gagal mengambil file." });
    else res.destroy();
  }
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method !== "GET") return send(res, 405, { error: "Metode tidak didukung." });
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const idx = [path.join(__dirname, "public", "index.html"), path.join(__dirname, "index.html")].find((p) => fs.existsSync(p));
    return fs.readFile(idx || "", (err, buf) => {
      if (err) return send(res, 500, { error: "index.html tidak ditemukan." });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff" });
      res.end(buf);
    });
  }
  if (url.pathname.startsWith("/api/")) {
    if (limited(req)) return send(res, 429, { error: "Terlalu banyak permintaan. Tunggu semenit lalu coba lagi." });
    if (url.pathname === "/api/info") return handleInfo(req, res, url.searchParams);
    if (url.pathname === "/api/dl") return handleDl(req, res, url.searchParams);
  }
  send(res, 404, { error: "Tidak ditemukan." });
}).listen(PORT, () => console.log("tikgrab jalan di http://localhost:" + PORT));
