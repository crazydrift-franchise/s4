"use strict";
const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = parseInt(process.env.PORT || "3000", 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const DATA_FILE = path.join(DATA_DIR, "planner.json");
const YCLIENTS_CONFIG_FILE = path.join(DATA_DIR, "yclients_config.json");

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

console.log(`[server] Starting on port ${PORT}`);
console.log(`[server] Data dir: ${DATA_DIR}`);
console.log(`[server] __dirname: ${__dirname}`);

app.use(express.json({ limit: "10mb" }));

// CORS + OPTIONS preflight
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Request logger
app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ── Root health check (for Timeweb healthcheck) ─────────────────
app.get("/", (_req, res, next) => {
  // If Timeweb healthcheck hits /, return simple 200 JSON
  const ua = _req.headers["user-agent"] || "";
  if (ua.includes("kube-probe") || ua.includes("health") || _req.query.health !== undefined) {
    return res.json({ ok: true });
  }
  next(); // Otherwise serve index.html via SPA fallback
});

// ── Health check ────────────────────────────────────────────────
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, port: PORT, dataDir: DATA_DIR, ts: new Date().toISOString() });
});

// ── Load data ───────────────────────────────────────────────────
app.get("/api/data", (_req, res) => {
  try {
    if (fs.existsSync(DATA_FILE)) {
      res.json(JSON.parse(fs.readFileSync(DATA_FILE, "utf-8")));
    } else {
      res.json(null);
    }
  } catch (err) {
    console.error("Read error:", err);
    res.status(500).json({ error: "Failed to read data" });
  }
});

// ── Save data ───────────────────────────────────────────────────
app.post("/api/data", (req, res) => {
  try {
    const payload = req.body;
    payload.savedAt = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), "utf-8");
    res.json({ ok: true, savedAt: payload.savedAt });
  } catch (err) {
    console.error("Write error:", err);
    res.status(500).json({ error: "Failed to save data" });
  }
});

// ── Backup ──────────────────────────────────────────────────────
app.get("/api/backup", (_req, res) => {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf-8");
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      res.setHeader("Content-Disposition", `attachment; filename="planner_backup_${ts}.json"`);
      res.setHeader("Content-Type", "application/json");
      res.send(raw);
    } else {
      res.status(404).json({ error: "No data yet" });
    }
  } catch (err) {
    res.status(500).json({ error: "Failed to read backup" });
  }
});

// ── Restore ─────────────────────────────────────────────────────
app.post("/api/restore", (req, res) => {
  try {
    const payload = req.body;
    if (!payload || !payload.tasks) return res.status(400).json({ error: "Invalid backup" });
    payload.restoredAt = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), "utf-8");
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Failed to restore" });
  }
});

// ── YClients config ─────────────────────────────────────────────
app.get("/api/yclients/config", (_req, res) => {
  try {
    if (fs.existsSync(YCLIENTS_CONFIG_FILE)) {
      res.json(JSON.parse(fs.readFileSync(YCLIENTS_CONFIG_FILE, "utf-8")));
    } else {
      res.json({ partnerToken: "", userToken: "", companyId: "", autoSync: false, syncIntervalHours: 24 });
    }
  } catch {
    res.status(500).json({ error: "Failed to read yclients config" });
  }
});

app.post("/api/yclients/config", (req, res) => {
  try {
    fs.writeFileSync(YCLIENTS_CONFIG_FILE, JSON.stringify(req.body, null, 2), "utf-8");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to save yclients config" });
  }
});

// ── YClients auth ───────────────────────────────────────────────
app.post("/api/yclients/auth", async (req, res) => {
  const { partnerToken, login, password } = req.body || {};
  if (!partnerToken || !login || !password)
    return res.status(400).json({ error: "partnerToken, login, password required" });
  try {
    const r = await fetch("https://api.yclients.com/api/v1/auth", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/vnd.yclients.v2+json",
        "Authorization": `Bearer ${partnerToken}`,
      },
      body: JSON.stringify({ login, password }),
    });
    const rawText = await r.text();
    console.log(`[YClients auth] HTTP ${r.status}: ${rawText.slice(0, 200)}`);
    let data = {};
    try { data = JSON.parse(rawText); } catch (_) {
      return res.status(502).json({ error: `YClients вернул не-JSON (HTTP ${r.status})`, raw: rawText.slice(0, 200) });
    }
    if (!r.ok)
      return res.status(r.status).json({ error: data.meta?.message || data.message || `HTTP ${r.status}` });
    if (data.success && data.data?.user_token)
      return res.json({ ok: true, userToken: data.data.user_token });
    res.status(401).json({ error: data.meta?.message || "Авторизация не удалась" });
  } catch (err) {
    console.error("[YClients auth] error:", err);
    res.status(500).json({ error: String(err.message) });
  }
});

// ── YClients sync ───────────────────────────────────────────────
app.post("/api/yclients/sync", async (req, res) => {
  const { partnerToken, userToken, companyId } = req.body || {};
  if (!partnerToken || !userToken || !companyId)
    return res.status(400).json({ error: "partnerToken, userToken, companyId required" });

  const headers = {
    "Accept": "application/vnd.yclients.v2+json",
    "Authorization": `Bearer ${partnerToken}, User ${userToken}`,
    "Content-Type": "application/json",
  };

  // Helper: fetch all pages from a YClients endpoint
  async function fetchAllPages(urlBase) {
    let page = 1, all = [];
    while (true) {
      const r = await fetch(`${urlBase}&page=${page}&count=200`, { headers });
      const text = await r.text();
      let data = {};
      try { data = JSON.parse(text); } catch(_) {
        throw new Error(`YClients вернул не-JSON (HTTP ${r.status}): ${text.slice(0,100)}`);
      }
      console.log(`[sync] GET ${urlBase} page=${page} HTTP=${r.status} success=${data.success}`);
      if (!data.success) {
        throw new Error(data.meta?.message || data.message || `HTTP ${r.status}`);
      }
      const batch = Array.isArray(data.data) ? data.data : [];
      all.push(...batch);
      if (batch.length < 200 || page >= 50) break;
      page++;
    }
    return all;
  }

  try {
    const { periodDays = 365 } = req.body || {};
    let allClients = [];
    let syncMethod = "clients";

    const dateFrom = new Date(Date.now() - periodDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const dateTo = new Date().toISOString().slice(0, 10);

    // Always fetch records (for booking data + fallback)
    let allRecords = [];
    try {
      allRecords = await fetchAllPages(
        `https://api.yclients.com/api/v1/records/${companyId}?start_date=${dateFrom}&end_date=${dateTo}&`
      );
      console.log(`[sync] Got ${allRecords.length} records`);
    } catch (recErr) {
      console.warn(`[sync] /records failed: ${recErr.message}`);
    }

    // Build booking map: phone -> [{serviceCategory, serviceName, date, status}]
    const bookingMap = {};
    for (const rec of allRecords) {
      const client = rec.client;
      if (!client) continue;
      const rawPhone = String(client.phone || "").replace(/\D/g, "");
      if (!rawPhone) continue;
      if (!bookingMap[rawPhone]) bookingMap[rawPhone] = [];
      const services = Array.isArray(rec.services) ? rec.services : [];
      services.forEach(svc => {
        bookingMap[rawPhone].push({
          serviceCategory: svc.category?.title || svc.category_id || null,
          serviceName: svc.title || svc.id || null,
          date: rec.date ? rec.date.slice(0, 10) : null,
          status: rec.attendance === 1 ? "visited" : rec.attendance === -1 ? "cancelled" : "booked",
        });
      });
      if (services.length === 0) {
        bookingMap[rawPhone].push({ date: rec.date?.slice(0, 10) || null, status: "booked" });
      }
    }

    // Try /clients endpoint first
    try {
      allClients = await fetchAllPages(
        `https://api.yclients.com/api/v1/clients/${companyId}?`
      );
      console.log(`[sync] Got ${allClients.length} clients via /clients`);
    } catch (clientsErr) {
      console.warn(`[sync] /clients failed: ${clientsErr.message} — extracting from records`);
      syncMethod = "records";
      const seen = new Set();
      for (const rec of allRecords) {
        const client = rec.client;
        if (!client) continue;
        const phone = String(client.phone || "").replace(/\D/g, "");
        if (!phone || seen.has(phone)) continue;
        seen.add(phone);
        allClients.push({ name: client.name || client.phone || "Без имени", phone: client.phone, email: client.email || "", comment: client.comment || "" });
      }
      console.log(`[sync] Extracted ${allClients.length} unique clients from records`);
    }

    let plannerData = { contacts: [], touchTasks: [], tasks: [] };
    if (fs.existsSync(DATA_FILE)) plannerData = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
    const existing = plannerData.contacts || [];
    const existingPhones = new Set(existing.map(c => c.phone?.replace(/\D/g, "")));
    const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
    const fmt = (raw) => {
      const d = String(raw || "").replace(/\D/g, "");
      let n = d;
      if (n.startsWith("8") && n.length === 11) n = "7" + n.slice(1);
      if (n.startsWith("7") && n.length === 11) return `+7 ${n.slice(1,4)} ${n.slice(4,7)} ${n.slice(7,9)} ${n.slice(9,11)}`;
      if (n.length === 10) return `+7 ${n.slice(0,3)} ${n.slice(3,6)} ${n.slice(6,8)} ${n.slice(8,10)}`;
      return raw;
    };
    let added = 0;
    for (const yc of allClients) {
      const rawPhone = String(yc.phone || "").replace(/\D/g, "");
      if (!rawPhone || existingPhones.has(rawPhone)) continue;
      existingPhones.add(rawPhone);
      const phoneDigits = String(yc.phone || "").replace(/\D/g, "");
      const bookings = bookingMap[phoneDigits] || [];
      // Count actual visits (attendance=1 means visited)
      const visitedCount = bookings.filter(b => b.status === "visited").length;
      existing.push({ id: genId(), name: yc.name || yc.phone || "Без имени", phone: fmt(yc.phone), email: yc.email || undefined, source: "yclients", notes: yc.comment || undefined, createdAt: new Date().toISOString().slice(0, 10), tags: bookings.length > 0 ? ["yclients", "Были покупки"] : ["yclients"], yclientsBookings: bookings.slice(0, 10), hasYclientsBooking: bookings.length > 0, yclientsVisitCount: visitedCount || undefined });
      added++;
    }
    plannerData.contacts = existing;
    plannerData.savedAt = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(plannerData, null, 2), "utf-8");
    if (fs.existsSync(YCLIENTS_CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(YCLIENTS_CONFIG_FILE, "utf-8"));
      Object.assign(cfg, { lastSync: new Date().toISOString(), lastSyncAdded: added, lastSyncTotal: allClients.length });
      fs.writeFileSync(YCLIENTS_CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8");
    }
    res.json({ ok: true, total: allClients.length, added, skipped: allClients.length - added, method: syncMethod });
  } catch (err) {
    console.error("YClients sync error:", err);
    res.status(500).json({ error: String(err.message) });
  }
});

// ── CallerAPI — enrich phone ────────────────────────────────────
// Docs: https://callerapi.com/documentation
// Endpoint: GET https://callerapi.com/api/lookup/{phone}?hlr=true
// Also:     GET https://callerapi.com/api/phone/pic/{phone}   (base64 photo)
const CALLER_API_KEY = process.env.CALLER_API_KEY || "d80bd63c-e5c8-4231-b4ce-02bcd1f17861";
const CALLER_BASE    = "https://callerapi.com";

app.post("/api/enrich/:contactId", async (req, res) => {
  try {
    const { contactId } = req.params;
    console.log(`[CallerAPI] enrich request contactId=${contactId}`);

    // ── Get phone: prefer body param, fallback to planner.json ─
    let phoneRaw = req.body?.phone || null;
    let data = null;
    let contacts = [];

    if (!phoneRaw) {
      // Try loading from file
      if (fs.existsSync(DATA_FILE)) {
        try {
          data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
          contacts = Array.isArray(data.contacts) ? data.contacts : [];
          const contact = contacts.find(c => c.id === contactId);
          if (contact) phoneRaw = contact.phone;
        } catch (e) {
          console.warn("[CallerAPI] Could not parse DATA_FILE:", e.message);
        }
      }
    }

    if (!phoneRaw) {
      return res.status(400).json({
        error: "Не передан номер телефона. Убедитесь что данные синхронизированы с сервером."
      });
    }

    // ── Normalise phone to E.164 ────────────────────────────────
    let clean = phoneRaw.replace(/\D/g, "");
    if (!clean || clean.length < 7) {
      return res.status(400).json({ error: `Некорректный номер: "${phoneRaw}"` });
    }
    // Ensure leading + for E.164
    const e164 = "+" + clean;
    console.log(`[CallerAPI] phone="${contact.phone}" → e164="${e164}"`);

    // ── Request 1: Lookup (spam score + carrier + business info) ─
    const lookupUrl = `${CALLER_BASE}/api/lookup/${encodeURIComponent(e164)}?hlr=true`;
    console.log(`[CallerAPI] GET ${lookupUrl}`);
    const lookupRes = await fetch(lookupUrl, {
      headers: { "x-auth": CALLER_API_KEY, "Accept": "application/json" }
    });
    const lookupText = await lookupRes.text();
    console.log(`[CallerAPI] lookup status=${lookupRes.status} body=${lookupText.slice(0, 400)}`);
    let lookup = null;
    try { lookup = JSON.parse(lookupText); } catch { /* not JSON */ }

    // ── Request 2: Photo (optional) ────────────────────────────
    const picUrl = `${CALLER_BASE}/api/phone/pic/${clean}`;
    let picBase64 = null;
    try {
      const picRes = await fetch(picUrl, { headers: { "x-auth": CALLER_API_KEY } });
      if (picRes.ok) {
        const picText = await picRes.text();
        // Response is raw base64 string (not JSON)
        if (picText && picText.length > 100 && !picText.startsWith("{")) {
          picBase64 = picText.trim();
        }
      }
    } catch (picErr) {
      console.warn("[CallerAPI] photo fetch failed:", picErr.message);
    }

    // ── Parse lookup response ──────────────────────────────────
    // Real structure: { status, data: { phone, entity_type, reputation, is_spam, spam_score,
    //   total_complaints, business_info: { business_name, category, city, industry },
    //   carrier_info: { country, network: { carrier, type }, number: { type, ported, reachable } },
    //   complaints: [...] } }
    // Also eyecon/callapp fields from old endpoint if returned:
    //   { eyecon: "Name", callapp: { name, photoUrl, ... } }
    const d = lookup?.data ?? lookup ?? {};

    const callerName =
      d?.business_info?.business_name ||
      lookup?.callapp?.name ||
      lookup?.eyecon ||
      d?.callapp?.name ||
      null;

    const enriched = {
      callerName,
      entityType:       d?.entity_type   || null,          // BUSINESS | PERSON | UNKNOWN
      reputation:       d?.reputation    || null,          // SPAM | VERIFIED | UNKNOWN
      isSpam:           d?.is_spam       ?? false,
      spamScore:        d?.spam_score    ?? 0,
      totalComplaints:  d?.total_complaints ?? 0,
      // Business info
      businessName:     d?.business_info?.business_name  || null,
      businessCategory: d?.business_info?.category       || null,
      businessCity:     d?.business_info?.city           || null,
      businessIndustry: d?.business_info?.industry       || null,
      // Carrier info
      carrier:          d?.carrier_info?.network?.carrier || null,
      networkType:      d?.carrier_info?.network?.type    || null,  // MOBILE | LANDLINE | VOIP
      country:          d?.carrier_info?.country?.name    || null,
      ported:           d?.carrier_info?.number?.ported   ?? null,
      reachable:        d?.carrier_info?.number?.reachable || null,
      timezone:         d?.carrier_info?.number?.timezone  || null,
      // Top complaints
      complaints:       Array.isArray(d?.complaints) ? d.complaints.slice(0, 5) : [],
      // Photo
      photo:            picBase64 ? `data:image/jpeg;base64,${picBase64}` : (lookup?.callapp?.photoUrl || null),
      enrichedAt:       new Date().toISOString(),
      apiStatus:        lookupRes.status,
      raw:              lookup,
    };

    console.log(`[CallerAPI] result: callerName="${enriched.callerName}" spam=${enriched.isSpam} score=${enriched.spamScore} carrier="${enriched.carrier}"`);

    // ── Persist into planner.json (best-effort) ───────────────
    if (contacts.length > 0 && data) {
      const updatedContacts = contacts.map(c =>
        c.id === contactId ? { ...c, callerInfo: enriched } : c
      );
      try {
        fs.writeFileSync(DATA_FILE, JSON.stringify({ ...data, contacts: updatedContacts }, null, 2));
        console.log(`[CallerAPI] callerInfo saved to planner.json for ${contactId}`);
      } catch (writeErr) {
        console.warn("[CallerAPI] Could not write to planner.json:", writeErr.message);
        // Non-fatal: frontend will store the result in its own state
      }
    } else {
      console.log("[CallerAPI] Skipping persist — no file on disk yet, frontend will cache result");
    }

    res.json({ success: true, data: enriched });

  } catch (err) {
    console.error("[CallerAPI] Unexpected error:", err);
    res.status(500).json({ error: "Ошибка: " + String(err.message) });
  }
});

// ── Catch unknown /api/* before static ─────────────────────────
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found" });
});

// ── Serve static frontend ───────────────────────────────────────
const distPath = path.resolve(__dirname, "..", "dist");
console.log(`[server] Serving static from: ${distPath}, exists: ${fs.existsSync(distPath)}`);
app.use(express.static(distPath));

// ── SPA fallback ────────────────────────────────────────────────
app.get("*", (_req, res) => {
  const indexPath = path.join(distPath, "index.html");
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(503).send("Frontend not built. Run: npm run build");
  }
});

// Catch unhandled errors so container doesn't silently die
process.on("uncaughtException", (err) => {
  console.error("[FATAL] Uncaught exception:", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("[FATAL] Unhandled rejection:", reason);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on http://0.0.0.0:${PORT}`);
  console.log(`✅ Health check: http://0.0.0.0:${PORT}/api/health`);
});

// ── Auto-sync scheduler (runs at 22:05 Moscow time daily) ──────
function runAutoSync() {
  if (!fs.existsSync(YCLIENTS_CONFIG_FILE)) return;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(YCLIENTS_CONFIG_FILE, "utf-8")); } catch { return; }
  if (!cfg.autoSync || !cfg.partnerToken || !cfg.userToken || !cfg.companyId) return;

  console.log("[AutoSync] Starting scheduled YClients sync...");

  // Reuse sync logic by making internal HTTP request
  const postData = JSON.stringify({ partnerToken: cfg.partnerToken, userToken: cfg.userToken, companyId: cfg.companyId });
  const http = require("http");
  const req = http.request({
    hostname: "127.0.0.1", port: PORT, path: "/api/yclients/sync", method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(postData) }
  }, (res) => {
    let body = "";
    res.on("data", chunk => body += chunk);
    res.on("end", () => {
      try {
        const data = JSON.parse(body);
        console.log(`[AutoSync] Done: total=${data.total} added=${data.added}`);
      } catch { console.log("[AutoSync] Response:", body.slice(0, 200)); }
    });
  });
  req.on("error", err => console.error("[AutoSync] Error:", err.message));
  req.write(postData);
  req.end();
}

// Check every minute if it's 22:05 Moscow time
setInterval(() => {
  const now = new Date();
  // Moscow = UTC+3
  const moscowHour = (now.getUTCHours() + 3) % 24;
  const moscowMin = now.getUTCMinutes();
  if (moscowHour === 22 && moscowMin === 5) {
    const today = now.toISOString().slice(0, 10);
    // Prevent running twice in the same minute
    if (global._lastAutoSync !== today + "22:05") {
      global._lastAutoSync = today + "22:05";
      runAutoSync();
    }
  }
}, 60 * 1000);

console.log("[AutoSync] Scheduler started — will sync at 22:05 Moscow time if autoSync enabled");
