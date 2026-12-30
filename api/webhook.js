// Vercel Serverless Function: Sunize API v2 Webhook Listener
// Validates X-Webhook-Signature (HMAC-SHA256) when SUNIZE_WEBHOOK_SECRET is configured
// Idempotent by event_id; marks orders paid when status === "AUTHORIZED"

const crypto = require("crypto");

global.confirmedTx = global.confirmedTx || {};
global.processedWebhooks = global.processedWebhooks || {};

function verifySunizeSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const parts = {};
  String(header).split(",").forEach((segment) => {
    const idx = segment.indexOf("=");
    if (idx > 0) {
      parts[segment.slice(0, idx).trim()] = segment.slice(idx + 1).trim();
    }
  });
  const t = Number(parts.t);
  const v1 = parts.v1 || "";
  if (!t || !v1 || Math.abs(Date.now() / 1000 - t) > 300) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const receivedBuf = Buffer.from(v1, "utf8");
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.body === "string") return resolve(req.body);
    if (req.rawBody) return resolve(String(req.rawBody));
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length > 0) return resolve(Buffer.concat(chunks).toString("utf8"));
      resolve(req.body ? JSON.stringify(req.body) : "{}");
    });
    req.on("error", reject);
  });
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,POST");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, x-api-secret, X-Webhook-Signature"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const rawBody = await readRawBody(req);
    const webhookSecret = process.env.SUNIZE_WEBHOOK_SECRET;
    const signatureHeader = req.headers["x-webhook-signature"] || "";

    if (webhookSecret && !verifySunizeSignature(rawBody, signatureHeader, webhookSecret)) {
      console.warn("Sunize webhook rejected: invalid signature");
      return res.status(401).json({ ok: false, error: "Invalid webhook signature" });
    }

    const data = typeof req.body === "object" && req.body !== null ? req.body : JSON.parse(rawBody || "{}");
    const eventId = String(data.event_id || data.id || "");
    const status = String(data.status || "").toUpperCase();
    const txId = String(data.id || "");
    const externalId = String(data.external_id || data.external_reference || "");

    console.log("Sunize Webhook Received:", {
      eventId,
      txId,
      externalId,
      status
    });

    if (eventId && global.processedWebhooks[eventId]) {
      return res.status(200).json({ ok: true, saved: false, reason: "already_processed" });
    }

    if (eventId) {
      global.processedWebhooks[eventId] = Date.now();
    }

    // Handle test ping
    if (data.event === "test" || data.type === "test") {
      return res.status(200).json({ ok: true, message: "Sunize webhook test received" });
    }

    if (status === "AUTHORIZED") {
      if (txId) global.confirmedTx[txId] = true;
      if (externalId) global.confirmedTx[externalId] = true;
      return res.status(200).json({
        ok: true,
        saved: true,
        status: "approved",
        id: txId,
        external_id: externalId
      });
    }

    if (status === "REFUNDED" || status === "CHARGEBACK" || status === "IN_DISPUTE") {
      if (txId) delete global.confirmedTx[txId];
      if (externalId) delete global.confirmedTx[externalId];
    }

    return res.status(200).json({ ok: true, saved: false, status });
  } catch (err) {
    console.error("Sunize webhook error:", err);
    return res.status(200).json({ ok: false, error: err.message });
  }
};
