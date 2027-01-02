// Vercel Serverless Function: Read-only transaction status checker
// ALWAYS queries the official Mangofy API v1 (source of truth) and never allows
// browser requests to mutate or force payment approval.

const { applyApiSecurityHeaders, checkRateLimit, getClientIp } = require("./_security");

const MANGOFY_API_BASE = (process.env.MANGOFY_API_BASE || "https://checkout.mangofy.com.br/api/v1").replace(/\/$/, "");

global.confirmedTx = global.confirmedTx || {};

const STATUS_MESSAGES = {
  approved: "Pagamento confirmado com sucesso!",
  pending: "Pagamento ainda não identificado. Conclua o Pix no aplicativo do seu banco.",
  expired: "Este Pix expirou. Gere um novo código para continuar.",
  canceled: "Pagamento cancelado ou recusado.",
  refunded: "Pagamento estornado ou em disputa."
};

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

module.exports = async (req, res) => {
  const sec = applyApiSecurityHeaders(req, res, "GET,OPTIONS");
  if (!sec.allowed) {
    console.warn("[api/status] Blocked unauthorized origin:", sec);
    return res.status(403).json({
      paid: false,
      status: "pending",
      error: "Origem não autorizada para consultar status."
    });
  }

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  // Bloqueia POST/PUT/PATCH para impedir que o navegador altere o status diretamente
  if (req.method !== "GET") {
    return res.status(405).json({
      ok: false,
      error: "Method not allowed. Use GET."
    });
  }

  const rl = checkRateLimit("status", getClientIp(req), 60, 60 * 1000);
  if (!rl.ok) {
    res.setHeader("Retry-After", String(rl.retryAfterSec));
    return res.status(429).json({
      paid: false,
      status: "pending",
      error: "Limite de consultas atingido. Aguarde alguns segundos."
    });
  }

  const id = String((req.query && req.query.id) || "").trim();
  const ref = String((req.query && req.query.ref) || "").trim();

  if (!id && !ref) {
    return res.status(400).json({
      paid: false,
      status: "pending",
      message: "Identificador da transação não informado.",
      gateway: "Mangofy"
    });
  }

  const apiKey = process.env.MANGOFY_API_KEY;
  const storeCode = process.env.MANGOFY_STORE_CODE;

  // 1. Consulta direta (server-to-server) na API da Mangofy — fonte da verdade real
  if (apiKey && storeCode && id) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const mangofyRes = await fetch(`${MANGOFY_API_BASE}/payment/${encodeURIComponent(id)}`, {
        method: "GET",
        headers: {
          "Authorization": apiKey,
          "Store-Code": storeCode,
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        signal: controller.signal
      });

      if (mangofyRes.ok) {
        const raw = await mangofyRes.json().catch(() => ({}));
        const tx = (raw && raw.data) ? raw.data : raw;
        const realExternalCode = String((tx && tx.external_code) || "").trim();

        // Garante que o ref consultado corresponde ao pedido real (se informado)
        if (ref && realExternalCode && ref !== realExternalCode) {
          return res.status(400).json({
            id: id || null,
            ref: ref || null,
            paid: false,
            status: "pending",
            message: "Identificador de pedido não corresponde à transação.",
            gateway: "Mangofy"
          });
        }

        const rawGatewayStatus = String((tx && tx.payment_status) || "").trim().toLowerCase();
        const normalizedStatus = normalizeStatus(rawGatewayStatus);
        const record = {
          paymentCode: (tx && tx.payment_code) || id,
          externalCode: realExternalCode || ref || null,
          status: normalizedStatus,
          gatewayStatus: rawGatewayStatus || null,
          amountCents: Number((tx && tx.payment_amount) || 0) || null,
          approvedAt: (tx && tx.approved_at) || null,
          verifiedAt: new Date().toISOString(),
          verifiedByApi: true
        };

        global.confirmedTx[record.paymentCode] = record;
        if (record.externalCode) {
          global.confirmedTx[record.externalCode] = record;
        }

        return res.status(200).json({
          id: record.paymentCode,
          ref: record.externalCode,
          paid: normalizedStatus === "approved",
          status: normalizedStatus,
          gatewayStatus: record.gatewayStatus,
          amountCents: record.amountCents,
          approvedAt: record.approvedAt,
          message: STATUS_MESSAGES[normalizedStatus] || STATUS_MESSAGES.pending,
          source: "mangofy_api",
          gateway: "Mangofy"
        });
      }

      if (mangofyRes.status === 404) {
        return res.status(200).json({
          id: id || null,
          ref: ref || null,
          paid: false,
          status: "pending",
          message: "Transação ainda não encontrada na Mangofy.",
          source: "mangofy_api",
          gateway: "Mangofy"
        });
      }
    } catch (e) {
      console.warn("[api/status] Erro ao consultar Mangofy API:", e.message);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // 2. Fallback apenas para registro já VERIFICADO pelo webhook server-to-server
  const cached = (id && global.confirmedTx[id]) || (ref && global.confirmedTx[ref]) || null;
  if (cached && cached.verifiedByApi === true) {
    if (ref && cached.externalCode && ref !== cached.externalCode) {
      return res.status(400).json({
        id: id || null,
        ref: ref || null,
        paid: false,
        status: "pending",
        message: "Identificador de pedido não corresponde à transação.",
        gateway: "Mangofy"
      });
    }
    const st = normalizeStatus(cached.status);
    return res.status(200).json({
      id: cached.paymentCode || id || null,
      ref: cached.externalCode || ref || null,
      paid: st === "approved",
      status: st,
      amountCents: cached.amountCents || null,
      approvedAt: cached.approvedAt || null,
      message: STATUS_MESSAGES[st] || STATUS_MESSAGES.pending,
      source: "webhook_cache",
      gateway: "Mangofy"
    });
  }

  // Sem confirmação legítima da Mangofy → sempre retorna pending (nunca approved!)
  return res.status(200).json({
    id: id || null,
    ref: ref || null,
    paid: false,
    status: "pending",
    message: STATUS_MESSAGES.pending,
    source: "unverified_fallback",
    gateway: "Mangofy"
  });
};
