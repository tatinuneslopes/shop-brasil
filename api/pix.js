// Vercel Serverless Function: Sunize API v2 Pix Creator
// Credentials are loaded strictly from Vercel Environment Variables (SUNIZE_API_KEY, SUNIZE_API_SECRET)
// Docs: https://docs.sunize.com.br (URL base: https://api.sunize.com.br/v2)

const SUNIZE_API_BASE = (process.env.SUNIZE_API_BASE || "https://api.sunize.com.br/v2").replace(/\/$/, "");
const MAX_PIX_AMOUNT = Number(process.env.PIX_MAX_AMOUNT || 5000);
const IS_PHYSICAL = String(process.env.SUNIZE_IS_PHYSICAL || "false").toLowerCase() === "true";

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

function formatPhoneE164(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("55") && digits.length >= 12) {
    digits = digits.slice(2);
  }
  if (digits.length < 10 || digits.length > 11 || /^(\d)\1+$/.test(digits)) {
    digits = "11974382615";
  }
  return `+55${digits}`;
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
  return (req.socket && req.socket.remoteAddress) || "177.38.12.4";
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

  const apiKey = process.env.SUNIZE_API_KEY;
  const apiSecret = process.env.SUNIZE_API_SECRET;

  if (!apiKey || !apiSecret) {
    return res.status(503).json({
      success: false,
      error: "Credenciais da Sunize não configuradas no servidor (SUNIZE_API_KEY / SUNIZE_API_SECRET)."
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

    const amount = Number(parseFloat(body.amount).toFixed(2));
    if (isNaN(amount) || amount < 5.0) {
      return res.status(400).json({
        success: false,
        error: "Valor inválido. O valor mínimo permitido na Sunize é R$ 5,00."
      });
    }

    if (amount > MAX_PIX_AMOUNT) {
      return res.status(400).json({
        success: false,
        error: `O valor máximo permitido via Pix por pedido é de R$ ${MAX_PIX_AMOUNT.toFixed(2).replace(".", ",")}.`
      });
    }

    const externalId = String(
      body.identifier || body.external_id || `SHOP-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`
    ).replace(/^#/, "").substring(0, 100);

    const client = body.client || body.customer || {};
    const rawName = String(client.name || "").trim();
    const customerName = rawName.split(/\s+/).length >= 2 ? rawName : `${rawName || "Cliente"} Silva`;

    const rawEmail = String(client.email || "").trim().toLowerCase();
    const safeEmail = (rawEmail && !rawEmail.endsWith("@teste.com") && !rawEmail.endsWith("@email.com") && rawEmail.includes("@"))
      ? rawEmail
      : `cliente.${externalId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8) || Date.now()}@gmail.com`;

    const rawDoc = String(client.document || "").replace(/\D/g, "");
    const isCnpj = rawDoc.length === 14;
    const customerDoc = isCnpj ? rawDoc : (isValidCPF(rawDoc) ? rawDoc : generateValidCPF());
    const customerDocType = isCnpj ? "CNPJ" : "CPF";

    const customer = {
      name: customerName,
      email: safeEmail,
      phone: formatPhoneE164(client.phone),
      document_type: customerDocType,
      document: customerDoc
    };

    if (IS_PHYSICAL && body.address && body.address.street) {
      customer.address = {
        cep: String(body.address.cep || body.address.zipcode || "01310200").replace(/\D/g, ""),
        street: String(body.address.street),
        number: String(body.address.number || "100"),
        complement: String(body.address.complement || ""),
        neighborhood: String(body.address.neighborhood || "Centro"),
        city: String(body.address.city || "São Paulo"),
        state: String(body.address.state || "SP")
      };
    }

    const rawItems = Array.isArray(body.items) && body.items.length > 0 ? body.items : null;
    const items = rawItems
      ? rawItems.map((it, idx) => ({
          id: String(it.id || `item-${idx + 1}`).substring(0, 100),
          title: String(it.title || "Produto Shopping Brasil").substring(0, 120),
          description: String(it.description || it.variant || "Pedido Shopping Brasil").substring(0, 200),
          price: Number(Number(it.price || amount).toFixed(2)),
          quantity: Math.max(1, parseInt(it.quantity, 10) || 1),
          is_physical: IS_PHYSICAL
        }))
      : [
          {
            id: `pedido-${externalId}`,
            title: `Pedido ${externalId} - Shopping Brasil`,
            description: body.description || "Compra Shopping Brasil",
            price: amount,
            quantity: 1,
            is_physical: IS_PHYSICAL
          }
        ];

    const host = req.headers["x-forwarded-host"] || req.headers.host || "shop-brasil.vercel.app";
    const proto = req.headers["x-forwarded-proto"] || "https";
    const storeUrl = host.includes("localhost") ? "https://shop-brasil.vercel.app" : `${proto}://${host}`;

    const payload = {
      external_id: externalId,
      amount: amount,
      payment_method: "PIX",
      items: items,
      ip: extractClientIp(req),
      customer: customer,
      sales_channel: {
        type: "store",
        url: storeUrl
      }
    };

    if (body.tracking && typeof body.tracking === "object") {
      payload.tracking = body.tracking;
    }

    const targetUrl = `${SUNIZE_API_BASE}/transactions`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);

    const sunizeRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "x-api-key": apiKey,
        "x-api-secret": apiSecret
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    const data = await sunizeRes.json().catch(() => ({}));

    if (!sunizeRes.ok || data.hasError) {
      console.warn("Sunize API error:", sunizeRes.status, data);
      return res.status(sunizeRes.status >= 400 ? sunizeRes.status : 502).json({
        success: false,
        gateway: "Sunize",
        code: data.code || sunizeRes.status,
        error: data.error || data.message || "Não foi possível gerar o Pix na Sunize no momento.",
        requestId: data.requestId || data.request_id || null
      });
    }

    const pixPayload = (data.pix && (data.pix.payload || data.pix.qr_code || data.pix.code)) || null;
    if (!pixPayload) {
      return res.status(502).json({
        success: false,
        gateway: "Sunize",
        error: "A Sunize não retornou o código Pix copia e cola."
      });
    }

    const qrImageSrc = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&margin=10&data=${encodeURIComponent(pixPayload)}`;

    return res.status(200).json({
      success: true,
      gateway: "Sunize",
      transactionId: data.id,
      identifier: data.external_id || externalId,
      status: data.status || "PENDING",
      reused: Boolean(data.reused),
      pixCode: pixPayload,
      qrImageSrc: qrImageSrc,
      amount: data.amount || amount
    });
  } catch (err) {
    console.error("Erro interno ao gerar Pix na Sunize:", err);
    return res.status(500).json({
      success: false,
      gateway: "Sunize",
      error: "Erro ao conectar com a Sunize para gerar o Pix.",
      message: err.message
    });
  }
};
