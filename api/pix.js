// Vercel Serverless Function: Mangofy Checkout API v1 Pix Creator
// Docs base URL: https://checkout.mangofy.com.br/api/v1
// Required Vercel Environment Variables:
//   - MANGOFY_API_KEY    (sent in header "Authorization", no Bearer prefix)
//   - MANGOFY_STORE_CODE (sent in header "Store-Code")

const MANGOFY_API_BASE = (process.env.MANGOFY_API_BASE || "https://checkout.mangofy.com.br/api/v1").replace(/\/$/, "");
const MAX_PIX_AMOUNT_CENTS = Number(process.env.MANGOFY_MAX_AMOUNT_CENTS || 20000); // R$ 200,00 (limite máximo aprovado na Mangofy)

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

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }

  const apiKey = process.env.MANGOFY_API_KEY;
  const storeCode = process.env.MANGOFY_STORE_CODE;

  if (!apiKey || !storeCode) {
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
        body = {};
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
    ).replace(/^#/, "").substring(0, 100);

    const client = body.client || body.customer || {};
    const rawName = String(client.name || "").trim();
    const customerName = rawName.split(/\s+/).length >= 2 ? rawName : `${rawName || "Cliente"} Silva`;

    const rawEmail = String(client.email || "").trim().toLowerCase();
    const safeEmail = (rawEmail && rawEmail.includes("@"))
      ? rawEmail
      : `cliente.${externalCode.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8) || Date.now()}@gmail.com`;

    const rawDoc = String(client.document || "").replace(/\D/g, "");
    const customerDoc = (rawDoc.length === 14 || isValidCPF(rawDoc)) ? rawDoc : generateValidCPF();

    const customer = {
      email: safeEmail,
      name: customerName,
      document: customerDoc,
      phone: formatPhoneDigits(client.phone),
      ip: extractClientIp(req)
    };

    if (body.address && body.address.street) {
      const zip = String(body.address.zipcode || body.address.cep || "01310200").replace(/\D/g, "");
      customer.zip_code = zip;
      customer.street = String(body.address.street);
      customer.number = String(body.address.number || "100");
      customer.complement = String(body.address.complement || "");
      customer.neighborhood = String(body.address.neighborhood || "Centro");
      customer.city = String(body.address.city || "São Paulo");
      customer.state = String(body.address.state || "SP");
    }

    const rawItems = Array.isArray(body.items) && body.items.length > 0 ? body.items : null;
    const items = rawItems
      ? rawItems.map((it, idx) => {
          const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
          const unitCents = Math.max(100, Math.round(Number(it.price || amountReais) * 100));
          return {
            code: String(it.id || `item-${idx + 1}`).substring(0, 60),
            name: String(it.title || "Produto Shopping Brasil").substring(0, 120),
            amount: qty,
            total: unitCents * qty
          };
        })
      : [
          {
            code: externalCode,
            name: body.description || `Pedido ${externalCode} - Shopping Brasil`,
            amount: 1,
            total: paymentAmountCents
          }
        ];

    const host = req.headers["x-forwarded-host"] || req.headers.host || "shop-brasil.vercel.app";
    const proto = req.headers["x-forwarded-proto"] || "https";
    const postbackUrl = host.includes("localhost")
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

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);

    const mangofyRes = await fetch(`${MANGOFY_API_BASE}/payment`, {
      method: "POST",
      headers: {
        "Authorization": apiKey,
        "Store-Code": storeCode,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    const data = await mangofyRes.json().catch(() => ({}));

    if (!mangofyRes.ok) {
      console.warn("Mangofy API error:", mangofyRes.status, data);
      return res.status(mangofyRes.status >= 400 ? mangofyRes.status : 502).json({
        success: false,
        gateway: "Mangofy",
        status: mangofyRes.status,
        error: data.message || data.error || "Não foi possível gerar o Pix na Mangofy no momento.",
        details: data.errors || null
      });
    }

    const pixNode = data.pix || {};
    const pixCode = pixNode.pix_qrcode_text || pixNode.qrcode || pixNode.payload || null;

    if (!pixCode) {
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
      transactionId: data.payment_code || externalCode,
      identifier: data.external_code || externalCode,
      status: data.payment_status || "pending",
      pixCode: pixCode,
      qrImageSrc: qrImageSrc,
      amount: Number(((data.payment_amount || paymentAmountCents) / 100).toFixed(2)),
      expiresAt: pixNode.pix_expires_at || data.expires_at || null
    });
  } catch (err) {
    console.error("Erro interno ao gerar Pix na Mangofy:", err);
    return res.status(500).json({
      success: false,
      gateway: "Mangofy",
      error: "Erro ao conectar com a Mangofy para gerar o Pix.",
      message: err.message
    });
  }
};
