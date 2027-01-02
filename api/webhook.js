// Vercel Serverless Function: Mangofy Postback / Webhook Listener
// Security guarantees:
//   1. Accepts POST only (browser cannot spoof GET/PUT).
//   2. Validates HMAC-SHA256 / secret header if MANGOFY_WEBHOOK_SECRET is configured.
//   3. ALWAYS re-verifies payment status, external_code, and amount directly against
//      Mangofy's server-to-server API (GET /api/v1/payment/{payment_code}) before approving.
//   4. Idempotent: duplicate notifications for the same (payment_code, canonical_status)
//      return HTTP 200 without double-processing.

const crypto = require("crypto");

const MANGOFY_API_BASE = (process.env.MANGOFY_API_BASE || "https://checkout.mangofy.com.br/api/v1").replace(/\/$/, "");

global.confirmedTx = global.confirmedTx || {};
global.processedWebhooks = global.processedWebhooks || {};

function normalizeStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "approved" || s === "paid" || s === "completed") return "approved";
  if (s === "expired") return "expired";
  if (s === "canceled" || s === "cancelled" || s === "canceled_antifraud" || s === "refused") return "canceled";
  if (s === "refunded" || s === "partial_refunded" || s === "charge_back" || s === "charge_back_requested" || s === "in_dispute") {
    return "refunded";
  }
  return "pending";
}

function timingSafeMatch(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyOptionalWebhookSecret(req, rawBodyString) {
  const secret = process.env.MANGOFY_WEBHOOK_SECRET;
  if (!secret) return { checked: false, valid: true };

  const sigHeader =
    req.headers["x-mangofy-signature"] ||
    req.headers["x-webhook-signature"] ||
    req.headers["x-signature"] ||
    "";
  const secretHeader =
    req.headers["x-webhook-secret"] ||
    req.headers["x-mangofy-secret"] ||
    "";

  if (secretHeader && timingSafeMatch(secretHeader, secret)) {
    return { checked: true, valid: true };
  }

  if (sigHeader) {
    const expectedHex = crypto.createHmac("sha256", secret).update(rawBodyString).digest("hex");
    const cleanSig = String(sigHeader).replace(/^sha256=/i, "").trim();
    if (timingSafeMatch(cleanSig, expectedHex)) {
      return { checked: true, valid: true };
    }
  }

  return { checked: true, valid: false };
}

async function fetchMangofyTransaction(paymentCode, apiKey, storeCode) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(`${MANGOFY_API_BASE}/payment/${encodeURIComponent(paymentCode)}`, {
      method: "GET",
      headers: {
        "Authorization": apiKey,
        "Store-Code": storeCode,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, status: res.status, tx: null };
    const raw = await res.json().catch(() => ({}));
    const tx = (raw && raw.data) ? raw.data : raw;
    return { ok: true, status: res.status, tx };
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Store-Code, X-Mangofy-Signature, X-Webhook-Signature, X-Webhook-Secret"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed. Use POST." });
  }

  const rawBodyString = typeof req.body === "string"
    ? req.body
    : JSON.stringify(req.body || {});

  const sigCheck = verifyOptionalWebhookSecret(req, rawBodyString);
  if (!sigCheck.valid) {
    console.warn("[api/webhook] Rejected invalid webhook signature/secret");
    return res.status(401).json({ ok: false, error: "Invalid webhook signature" });
  }

  let data = {};
  try {
    data = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  } catch (e) {
    return res.status(400).json({ ok: false, error: "Invalid JSON payload" });
  }

  const paymentCode = String(data.payment_code || data.id || "").trim();
  const webhookExternalCode = String(data.external_code || data.external_reference || "").trim();
  const webhookStatus = normalizeStatus(data.payment_status || data.status);
  const rawWebhookAmount = Number(String(data.payment_amount ?? data.amount ?? 0).replace(",", "."));
  const webhookAmountValid = Number.isFinite(rawWebhookAmount) && rawWebhookAmount > 0;

  if (!paymentCode) {
    return res.status(400).json({ ok: false, error: "Missing payment_code" });
  }

  // Idempotência: evita reprocessar a mesma transição (payment_code + status)
  const idempotencyKey = `${paymentCode}:${webhookStatus}`;
  if (global.processedWebhooks[idempotencyKey]) {
    return res.status(200).json({
      ok: true,
      idempotent: true,
      saved: false,
      reason: "already_processed",
      payment_code: paymentCode,
      status: webhookStatus
    });
  }

  const apiKey = process.env.MANGOFY_API_KEY;
  const storeCode = process.env.MANGOFY_STORE_CODE;

  if (!apiKey || !storeCode) {
    console.error("[api/webhook] Missing MANGOFY_API_KEY / MANGOFY_STORE_CODE; cannot verify authenticity");
    return res.status(503).json({ ok: false, error: "Gateway credentials not configured" });
  }

  try {
    // Verificação server-to-server obrigatória na API oficial da Mangofy
    const check = await fetchMangofyTransaction(paymentCode, apiKey, storeCode);
    if (!check.ok || !check.tx) {
      console.warn("[api/webhook] Mangofy verification failed:", { paymentCode, httpStatus: check.status });
      // Retorna 400/502 para que a Mangofy reenvie caso seja erro transitório
      return res.status(check.status === 404 ? 400 : 502).json({
        ok: false,
        verified: false,
        error: "Could not verify transaction with Mangofy API"
      });
    }

    const tx = check.tx;
    const realStatusRaw = String(tx.payment_status || "").trim().toLowerCase();
    const realStatus = normalizeStatus(realStatusRaw);
    const realExternalCode = String(tx.external_code || "").trim();
    const realAmountCents = Number(tx.payment_amount || 0);

    // Conferência de correspondência de pedido e valor
    if (webhookExternalCode && realExternalCode && webhookExternalCode !== realExternalCode) {
      console.warn("[api/webhook] external_code mismatch:", { paymentCode, webhookExternalCode, realExternalCode });
      return res.status(400).json({ ok: false, error: "external_code mismatch" });
    }

    // A Mangofy envia payment_amount em REAIS em alguns webhooks (ex.: 89.9, 197, 6.9),
    // enquanto GET /api/v1/payment/{code} retorna em CENTAVOS (ex.: 8990, 19700, 690).
    if (webhookAmountValid && realAmountCents > 0) {
      const asCentsDirect = Math.round(rawWebhookAmount);
      const asReaisToCents = Math.round(rawWebhookAmount * 100);
      if (asCentsDirect !== realAmountCents && asReaisToCents !== realAmountCents) {
        console.warn("[api/webhook] payment_amount mismatch:", {
          paymentCode,
          rawWebhookAmount,
          asCentsDirect,
          asReaisToCents,
          realAmountCents
        });
        return res.status(400).json({ ok: false, error: "payment_amount mismatch" });
      }
    }

    const record = {
      paymentCode,
      externalCode: realExternalCode || webhookExternalCode || null,
      status: realStatus,
      amountCents: realAmountCents || (webhookAmountValid ? Math.round(rawWebhookAmount < 1000 && !Number.isInteger(rawWebhookAmount) ? rawWebhookAmount * 100 : rawWebhookAmount) : null),
      approvedAt: tx.approved_at || null,
      verifiedAt: new Date().toISOString(),
      verifiedByApi: true
    };

    // Grava o estado REAL verificado pela API (nunca o status alegado no body sem conferência)
    global.confirmedTx[paymentCode] = record;
    if (record.externalCode) {
      global.confirmedTx[record.externalCode] = record;
    }

    const realIdempotencyKey = `${paymentCode}:${realStatus}`;
    global.processedWebhooks[realIdempotencyKey] = Date.now();

    console.log("[api/webhook] Verified & processed:", {
      paymentCode,
      externalCode: record.externalCode,
      webhookStatus,
      realStatus,
      realStatusRaw,
      rawWebhookAmount,
      amountCents: record.amountCents
    });

    return res.status(200).json({
      ok: true,
      saved: true,
      verified: true,
      signatureChecked: sigCheck.checked,
      payment_code: paymentCode,
      external_code: record.externalCode,
      status: realStatus,
      amountCents: record.amountCents
    });
  } catch (err) {
    console.error("[api/webhook] Error verifying webhook:", err.message);
    return res.status(502).json({ ok: false, error: "Temporary error verifying transaction" });
  }
};
