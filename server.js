require("dotenv").config();

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const express = require("express");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} = require("@whiskeysockets/baileys");

const PORT = Number(process.env.PORT || 8787);
const SECRET =
  process.env.MAWSEM_WHATSAPP_QR_SERVICE_SECRET ||
  process.env.QR_SERVICE_SECRET ||
  process.env.QR_SECRET ||
  process.env.SERVICE_SECRET ||
  "";
const SESSION_DIR = path.resolve(process.env.MAWSEM_WHATSAPP_SESSION_DIR || "./sessions");
const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const app = express();
const sessions = new Map();

app.use(express.json({ limit: "1mb" }));

function safeShopId(value = "") {
  return String(value || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

function sessionPath(shopId) {
  return path.join(SESSION_DIR, safeShopId(shopId));
}

function metaPath(shopId) {
  return path.join(sessionPath(shopId), "meta.json");
}

function publicSession(session) {
  return {
    status: session.status || "not_connected",
    qr: session.qr || "",
    qr_image: session.qrImage || "",
    session_id: session.sessionId || "",
    phone_number: session.phoneNumber || "",
    phone_display_name: session.phoneNumber || "",
    last_error: session.lastError || "",
    updated_at: session.updatedAt || new Date().toISOString()
  };
}

async function resetSession(shopId) {
  const key = safeShopId(shopId);
  const session = sessions.get(key);
  if (session?.socket) {
    try { await session.socket.logout(); } catch {}
    try { session.socket.end(); } catch {}
  }
  sessions.delete(key);
  await fs.rm(sessionPath(shopId), { recursive: true, force: true }).catch(() => {});
}

async function saveMeta(shopId, patch = {}) {
  const dir = sessionPath(shopId);
  await fs.mkdir(dir, { recursive: true });
  const current = await readMeta(shopId);
  const next = { ...current, ...patch, updated_at: new Date().toISOString() };
  await fs.writeFile(metaPath(shopId), JSON.stringify(next, null, 2));
  return next;
}

async function readMeta(shopId) {
  try {
    return JSON.parse(await fs.readFile(metaPath(shopId), "utf8"));
  } catch {
    return {};
  }
}

function notify(session) {
  const waiters = session.waiters || [];
  session.waiters = [];
  waiters.forEach((resolve) => resolve(publicSession(session)));
}

function waitForQrOrConnected(session, timeoutMs = 25000) {
  if (session.qr || session.status === "connected" || session.status === "needs_relink") {
    return Promise.resolve(publicSession(session));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(publicSession(session)), timeoutMs);
    session.waiters.push((payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function verifySignature(req, res, next) {
  if (!SECRET) return res.status(500).json({ ok: false, error: "qr-secret-missing" });
  const ts = String(req.header("X-Mawsem-Timestamp") || "");
  const shop = String(req.header("X-Mawsem-Shop") || "");
  const sig = String(req.header("X-Mawsem-Signature") || "");
  const directSecret = String(req.header("x-qr-secret") || "");
  if (directSecret) {
    const directBuf = Buffer.from(directSecret);
    const expectedSecretBuf = Buffer.from(SECRET);
    if (directBuf.length === expectedSecretBuf.length && crypto.timingSafeEqual(directBuf, expectedSecretBuf)) {
      if (!req.body.shop_id || req.body.shop_id !== shop) {
        return res.status(401).json({ ok: false, error: "shop-signature-mismatch" });
      }
      return next();
    }
  }
  const now = Date.now();
  if (!ts || Math.abs(now - Number(ts)) > 5 * 60 * 1000) {
    return res.status(401).json({ ok: false, error: "signature-expired" });
  }
  const body = JSON.stringify(req.body || {});
  const expected = crypto.createHmac("sha256", SECRET).update(`${ts}.${shop}.${body}`).digest("hex");
  const sigBuf = Buffer.from(sig, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return res.status(401).json({ ok: false, error: "signature-invalid" });
  }
  if (!req.body.shop_id || req.body.shop_id !== shop) {
    return res.status(401).json({ ok: false, error: "shop-signature-mismatch" });
  }
  next();
}

function normalizeRecipient(value = "") {
  const digits = String(value || "").replace(/\D+/g, "");
  if (!/^9665\d{8}$/.test(digits)) return "";
  return `${digits}@s.whatsapp.net`;
}

async function startSocket(shopId) {
  const key = safeShopId(shopId);
  const existing = sessions.get(key);
  if (existing?.socket && ["connected", "qr_pending"].includes(existing.status)) return existing;

  const dir = sessionPath(shopId);
  await fs.mkdir(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();
  const session = {
    shopId,
    sessionId: key,
    status: "qr_pending",
    qr: "",
    qrImage: "",
    phoneNumber: "",
    lastError: "",
    waiters: [],
    updatedAt: new Date().toISOString()
  };
  sessions.set(key, session);

  const socket = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: logger.child({ shop_id: key }),
    browser: ["Mawsem", "Chrome", "1.0"]
  });
  session.socket = socket;

  socket.ev.on("creds.update", saveCreds);
  socket.ev.on("connection.update", async (update) => {
    try {
      if (update.qr) {
        session.qr = update.qr;
        session.qrImage = await QRCode.toDataURL(update.qr, { margin: 1, width: 320 });
        session.status = "qr_pending";
        session.updatedAt = new Date().toISOString();
        await saveMeta(shopId, { status: session.status, session_id: key });
        notify(session);
      }
      if (update.connection === "open") {
        const rawId = socket.user?.id || "";
        session.phoneNumber = rawId.split(":")[0].replace(/\D+/g, "");
        session.status = "connected";
        session.qr = "";
        session.qrImage = "";
        session.lastError = "";
        session.updatedAt = new Date().toISOString();
        await saveMeta(shopId, {
          status: "connected",
          session_id: key,
          phone_number: session.phoneNumber,
          last_connected_at: session.updatedAt,
          last_error: ""
        });
        notify(session);
      }
      if (update.connection === "close") {
        const code = update.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        session.status = loggedOut ? "needs_relink" : "not_connected";
        session.lastError = loggedOut ? "logged out from linked devices" : "connection closed";
        session.updatedAt = new Date().toISOString();
        await saveMeta(shopId, {
          status: session.status,
          last_error: session.lastError,
          last_disconnected_at: session.updatedAt
        });
        notify(session);
        if (!loggedOut) setTimeout(() => startSocket(shopId).catch(() => {}), 3000);
      }
    } catch (error) {
      logger.error({ err: error, shop_id: key }, "connection update failed");
    }
  });

  return session;
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "mawsem-whatsapp-qr-service", has_secret: Boolean(SECRET) });
});

app.post("/sessions/start", verifySignature, async (req, res) => {
  try {
    const shopId = req.body.shop_id;
    if (req.body.action === "reconnect" || req.body.force === true) {
      await resetSession(shopId);
    }
    const session = await startSocket(shopId);
    const payload = await waitForQrOrConnected(session);
    res.json({ ok: true, ...payload });
  } catch (error) {
    logger.error({ err: error }, "start session failed");
    res.status(500).json({ ok: false, error: "session-start-failed" });
  }
});

app.post("/sessions/status", verifySignature, async (req, res) => {
  try {
    const key = safeShopId(req.body.shop_id);
    const session = sessions.get(key);
    if (session) return res.json({ ok: true, ...publicSession(session) });
    const meta = await readMeta(req.body.shop_id);
    res.json({
      ok: true,
      status: meta.status || "not_connected",
      session_id: meta.session_id || key,
      phone_number: meta.phone_number || "",
      phone_display_name: meta.phone_number || "",
      last_error: meta.last_error || "",
      updated_at: meta.updated_at || ""
    });
  } catch (error) {
    logger.error({ err: error }, "status failed");
    res.status(500).json({ ok: false, error: "session-status-failed" });
  }
});

app.post("/sessions/disconnect", verifySignature, async (req, res) => {
  try {
    const key = safeShopId(req.body.shop_id);
    const session = sessions.get(key);
    if (session?.socket) {
      await session.socket.logout().catch(() => {});
      await session.socket.end().catch(() => {});
    }
    sessions.delete(key);
    const now = new Date().toISOString();
    await saveMeta(req.body.shop_id, {
      status: "not_connected",
      last_disconnected_at: now,
      last_error: ""
    });
    res.json({ ok: true, status: "not_connected", session_id: key });
  } catch (error) {
    logger.error({ err: error }, "disconnect failed");
    res.status(500).json({ ok: false, error: "session-disconnect-failed" });
  }
});

app.post("/messages/send", verifySignature, async (req, res) => {
  try {
    const key = safeShopId(req.body.shop_id);
    const session = sessions.get(key) || await startSocket(req.body.shop_id);
    if (!session?.socket || session.status !== "connected") {
      return res.status(409).json({ ok: false, error: "whatsapp-session-expired" });
    }

    const results = [];
    for (const item of Array.isArray(req.body.messages) ? req.body.messages : []) {
      const jid = normalizeRecipient(item.to);
      if (!jid) return res.status(400).json({ ok: false, error: "recipient-phone-invalid" });
      let sent;
      if (item.type === "document") {
        sent = await session.socket.sendMessage(jid, {
          document: { url: item.link },
          fileName: item.filename || "mawsem-invoice.pdf",
          mimetype: item.mimetype || "application/pdf",
          caption: item.caption || ""
        });
      } else {
        sent = await session.socket.sendMessage(jid, { text: item.text || "" });
      }
      results.push({ id: sent?.key?.id || "", type: item.type || "text" });
    }

    res.json({
      ok: true,
      message_id: results[0]?.id || "",
      document_message_id: results[1]?.id || "",
      messages: results
    });
  } catch (error) {
    logger.error({ err: error }, "send failed");
    res.status(502).json({ ok: false, error: "whatsapp-send-failed" });
  }
});

app.listen(PORT, async () => {
  await fs.mkdir(SESSION_DIR, { recursive: true });
  logger.info({ port: PORT, session_dir: SESSION_DIR }, "Mawsem WhatsApp QR service started");
});
