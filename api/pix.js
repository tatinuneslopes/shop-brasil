// Vercel Serverless Function: Mangofy Checkout API v1 Pix Creator
// Docs base URL: https://checkout.mangofy.com.br/api/v1
// Required Vercel Environment Variables:
//   - MANGOFY_API_KEY    (sent in header "Authorization", no Bearer prefix)
//   - MANGOFY_STORE_CODE (sent in header "Store-Code")

const { applyApiSecurityHeaders, checkRateLimit, getClientIp } = require("./_security");

const MANGOFY_API_BASE = (process.env.MANGOFY_API_BASE || "https://checkout.mangofy.com.br/api/v1").replace(/\/$/, "");
const MAX_PIX_AMOUNT_CENTS = Number(process.env.MANGOFY_MAX_AMOUNT_CENTS || 20000); // R$ 200,00 (limite máximo aprovado na Mangofy)
const REQUEST_TIMEOUT_MS = 18000;
const VALID_UFS = new Set([
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG",
  "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"
]);

function generateValidCPF() {
  const n = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  let d1 = 0;
  for (let i = 0; i < 9; i++) d1 += n[i] * (10 - i);
  d1 = 11 - (d1 % 11);
  if (d1 >= 10) d1 = 0;
  n.push(d1);

  let d2 = 0;
  for (let i = 0; i < 10; i++) d2 += n[i] * (11 - i);
  d2 = 11 - (d2 % 11);
  if (d2 >= 10) d2 = 0;
  n.push(d2);

  return n.join("");
}

function isValidCPF(cpf) {
  const clean = String(cpf || "").replace(/\D/g, "");
  if (clean.length !== 11 || /^(\d)\1+$/.test(clean)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(clean[i]) * (10 - i);
  let d1 = 11 - (sum % 11);
  if (d1 >= 10) d1 = 0;
  if (d1 !== Number(clean[9])) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(clean[i]) * (11 - i);
  let d2 = 11 - (sum % 11);
  if (d2 >= 10) d2 = 0;
  return d2 === Number(clean[10]);
}

function formatPhoneDigits(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("55") && digits.length >= 12) {
    digits = digits.slice(2);
  }
  if (digits.length < 10 || digits.length > 11 || /^(\d)\1+$/.test(digits)) {
    digits = "11974382615";
  }
  return `55${digits}`;
}

function normalizeEmail(raw, fallbackKey) {
  const candidate = String(raw || "").trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(candidate)) {
    return candidate;
  }
  const suffix = String(fallbackKey || Date.now()).toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8) || Date.now();
  return `cliente.${suffix}@gmail.com`;
}

function normalizeUf(raw) {
  const uf = String(raw || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);
  return VALID_UFS.has(uf) ? uf : "SP";
}

function extractClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket && req.socket.remoteAddress) || "127.0.0.1";
}

function reconcileItems(rawItems, externalCode, fallbackDescription, paymentAmountCents) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [
      {
        code: externalCode,
        name: String(fallbackDescription || `Pedido ${externalCode} - Shopping Brasil`).substring(0, 120),
        amount: 1,
        total: paymentAmountCents
      }
    ];
  }

  const items = rawItems.map((it, idx) => {
    const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
    const unitCents = Math.max(100, Math.round(Number(it.price || 0) * 100));
    return {
      code: String(it.id || `item-${idx + 1}`).substring(0, 60),
      name: String(it.title || "Produto Shopping Brasil").substring(0, 120),
      amount: qty,
      total: unitCents * qty
    };
  });

  // Garantir que a soma dos itens bata exatamente com payment_amount (evita recusa 422 por arredondamento/valor mínimo)
  const itemsSum = items.reduce((acc, item) => acc + item.total, 0);
  if (itemsSum !== paymentAmountCents) {
    const diff = paymentAmountCents - itemsSum;
    const last = items[items.length - 1];
    if (last.total + diff >= 100) {
      last.total += diff;
    } else {
      return [
        {
          code: externalCode,
          name: String(items.map(i => i.name).join(" + ")).substring(0, 120) || `Pedido ${externalCode}`,
          amount: 1,
          total: paymentAmountCents
        }
      ];
    }
  }

  return items;
}

async function callMangofyCreatePayment(url, headers, payload) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = async (req, res) => {
  const sec = applyApiSecurityHeaders(req, res, "POST,OPTIONS");
  if (!sec.allowed) {
    console.warn("[api/pix] Blocked unauthorized origin:", sec);
    return res.status(403).json({
      success: false,
      gateway: "Mangofy",
      error: "Origem não autorizada para acessar esta API."
    });
  }

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }

  const rl = checkRateLimit("pix", getClientIp(req), 12, 60 * 1000);
  if (!rl.ok) {
    res.setHeader("Retry-After", String(rl.retryAfterSec));
    return res.status(429).json({
      success: false,
      gateway: "Mangofy",
      error: "Muitas tentativas seguidas. Aguarde alguns segundos e tente novamente."
    });
  }

  const apiKey = process.env.MANGOFY_API_KEY;
  const storeCode = process.env.MANGOFY_STORE_CODE;

  if (!apiKey || !storeCode) {
    console.error("[api/pix] Missing MANGOFY_API_KEY or MANGOFY_STORE_CODE");
    return res.status(503).json({
      success: false,
      gateway: "Mangofy",
      error: "Credenciais da Mangofy não configuradas na Vercel (MANGOFY_API_KEY e MANGOFY_STORE_CODE)."
    });
  }

  try {
    let body = {};
    if (typeof req.body === "string") {
      try {
        body = JSON.parse(req.body);
      } catch (e) {
        return res.status(400).json({
          success: false,
          gateway: "Mangofy",
          error: "Corpo da requisição inválido (JSON malformado)."
        });
      }
    } else {
      body = req.body || {};
    }

    const amountReais = Number(parseFloat(body.amount).toFixed(2));
    const paymentAmountCents = Math.round(amountReais * 100);

    if (isNaN(paymentAmountCents) || paymentAmountCents < 500) {
      return res.status(400).json({
        success: false,
        gateway: "Mangofy",
        error: "Valor inválido. O mínimo permitido na Mangofy é R$ 5,00."
      });
    }

    if (paymentAmountCents > MAX_PIX_AMOUNT_CENTS) {
      return res.status(400).json({
        success: false,
        gateway: "Mangofy",
        error: `O valor máximo permitido via Pix é de R$ ${(MAX_PIX_AMOUNT_CENTS / 100).toFixed(2).replace(".", ",")}.`
      });
    }

    const externalCode = String(
      body.identifier || body.external_code || `SHOP-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`
    ).replace(/^#/, "").replace(/[^a-zA-Z0-9_-]/g, "").substring(0, 100);

    const client = body.client || body.customer || {};
    const rawName = String(client.name || "").replace(/\s+/g, " ").trim();
    const customerName = rawName.split(" ").length >= 2 ? rawName : `${rawName || "Cliente"} Silva`;

    const customerEmail = normalizeEmail(client.email, externalCode);

    const rawDoc = String(client.document || "").replace(/\D/g, "");
    const customerDoc = (rawDoc.length === 14 || isValidCPF(rawDoc)) ? rawDoc : generateValidCPF();

    const customer = {
      email: customerEmail,
      name: customerName.substring(0, 100),
      document: customerDoc,
      phone: formatPhoneDigits(client.phone),
      ip: extractClientIp(req)
    };

    if (body.address && body.address.street) {
      const zipDigits = String(body.address.zipcode || body.address.cep || "").replace(/\D/g, "");
      customer.zip_code = zipDigits.length === 8 ? zipDigits : "01310200";
      customer.street = String(body.address.street).trim().substring(0, 120) || "Rua Principal";
      customer.number = String(body.address.number || "100").trim().substring(0, 20) || "100";
      customer.complement = String(body.address.complement || "").trim().substring(0, 60);
      customer.neighborhood = String(body.address.neighborhood || "Centro").trim().substring(0, 60) || "Centro";
      customer.city = String(body.address.city || "São Paulo").trim().substring(0, 60) || "São Paulo";
      customer.state = normalizeUf(body.address.state);
    }

    const items = reconcileItems(
      body.items,
      externalCode,
      body.description,
      paymentAmountCents
    );

    const host = req.headers["x-forwarded-host"] || req.headers.host || "shop-brasil.vercel.app";
    const proto = req.headers["x-forwarded-proto"] || "https";
    const postbackUrl = (host.includes("localhost") || host.includes("127.0.0.1"))
      ? "https://shop-brasil.vercel.app/api/webhook"
      : `${proto}://${host}/api/webhook`;

    const payload = {
      external_code: externalCode,
      payment_method: "pix",
      payment_format: "regular",
      installments: 1,
      payment_amount: paymentAmountCents,
      shipping_amount: 0,
      postback_url: postbackUrl,
      items: items,
      customer: customer,
      pix: {
        expires_in_days: 1
      },
      extra: {
        metadata: body.tracking && typeof body.tracking === "object" ? body.tracking : { source: "shop-brasil" }
      }
    };

    const headers = {
      "Authorization": apiKey,
      "Store-Code": storeCode,
      "Content-Type": "application/json",
      "Accept": "application/json"
    };

    let result;
    let lastError = null;

    // Tentativa 1 + 1 retry automático apenas em erro transitório (timeout/rede/5xx)
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        result = await callMangofyCreatePayment(`${MANGOFY_API_BASE}/payment`, headers, payload);
        if (result.ok || (result.status >= 400 && result.status < 500)) {
          break;
        }
        console.warn(`[api/pix] Attempt ${attempt} returned HTTP ${result.status}:`, JSON.stringify(result.data));
      } catch (fetchErr) {
        lastError = fetchErr;
        console.warn(`[api/pix] Attempt ${attempt} failed (${fetchErr.name}):`, fetchErr.message);
      }
    }

    if (!result) {
      const isTimeout = lastError && lastError.name === "AbortError";
      return res.status(isTimeout ? 504 : 502).json({
        success: false,
        gateway: "Mangofy",
        error: isTimeout
          ? "A Mangofy demorou muito para responder. Tente gerar o Pix novamente."
          : "Erro de comunicação com a Mangofy. Tente novamente em instantes.",
        details: lastError ? lastError.message : null
      });
    }

    const { ok, status, data } = result;
    if (!ok) {
      const rawErrMsg = data && (data.message || data.error || "");
      console.error("[api/pix] Mangofy rejected charge:", {
        status,
        externalCode,
        paymentAmountCents,
        message: rawErrMsg,
        errors: data && data.errors
      });
      return res.status(status >= 400 ? status : 502).json({
        success: false,
        gateway: "Mangofy",
        gatewayStatus: status,
        error: rawErrMsg || "Não foi possível gerar o Pix na Mangofy no momento.",
        details: (data && data.errors) || null
      });
    }

    const root = (data && data.data && (data.data.pix || data.data.payment_code)) ? data.data : data;
    const pixNode = root.pix || {};
    const pixCode = pixNode.pix_qrcode_text || pixNode.qrcode || pixNode.payload || null;

    if (!pixCode) {
      console.error("[api/pix] Mangofy missing pixCode:", { status, externalCode, keys: Object.keys(root || {}) });
      return res.status(502).json({
        success: false,
        gateway: "Mangofy",
        error: "A Mangofy não retornou o código Pix copia e cola."
      });
    }

    let qrImageSrc = pixNode.pix_qrcode_image || null;
    if (qrImageSrc && !qrImageSrc.startsWith("data:") && !qrImageSrc.startsWith("http")) {
      qrImageSrc = `data:image/png;base64,${qrImageSrc}`;
    }
    if (!qrImageSrc) {
      qrImageSrc = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&margin=10&data=${encodeURIComponent(pixCode)}`;
    }

    return res.status(200).json({
      success: true,
      gateway: "Mangofy",
      transactionId: root.payment_code || externalCode,
      identifier: root.external_code || externalCode,
      status: String(root.payment_status || "pending").toLowerCase(),
      pixCode: pixCode,
      qrImageSrc: qrImageSrc,
      amount: Number((((root.payment_amount || paymentAmountCents)) / 100).toFixed(2)),
      amountCents: Number(root.payment_amount || paymentAmountCents),
      expiresAt: pixNode.pix_expires_at || root.expires_at || null
    });
  } catch (err) {
    console.error("[api/pix] Unexpected error:", err);
    return res.status(500).json({
      success: false,
      gateway: "Mangofy",
      error: "Erro interno ao gerar o Pix na Mangofy.",
      message: err.message
    });
  }
};
