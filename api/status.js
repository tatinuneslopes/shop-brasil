// Vercel Serverless Function: Check transaction status via Webhook cache & Sunize API v2
const SUNIZE_API_BASE = (process.env.SUNIZE_API_BASE || "https://api.sunize.com.br/v2").replace(/\/$/, "");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,POST");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const { id, ref } = req.query || {};
  global.confirmedTx = global.confirmedTx || {};

  let isPaid = false;
  if (id && global.confirmedTx[String(id)]) {
    isPaid = true;
  }
  if (ref && global.confirmedTx[String(ref)]) {
    isPaid = true;
  }

  const apiKey = process.env.SUNIZE_API_KEY;
  const apiSecret = process.env.SUNIZE_API_SECRET;

  if (!isPaid && apiKey && apiSecret && (id || ref)) {
    try {
      const headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "x-api-secret": apiSecret
      };

      if (id && String(id).startsWith("tr_")) {
        const sunizeRes = await fetch(`${SUNIZE_API_BASE}/transactions/${encodeURIComponent(id)}`, { headers });
        if (sunizeRes.ok) {
          const tx = await sunizeRes.json();
          if (tx && String(tx.status || "").toUpperCase() === "AUTHORIZED") {
            isPaid = true;
            global.confirmedTx[String(id)] = true;
            if (tx.external_id) global.confirmedTx[String(tx.external_id)] = true;
          }
        }
      }

      if (!isPaid && ref) {
        const listRes = await fetch(
          `${SUNIZE_API_BASE}/transactions?external_id=${encodeURIComponent(ref)}&limit=5`,
          { headers }
        );
        if (listRes.ok) {
          const listData = await listRes.json();
          if (listData && Array.isArray(listData.data)) {
            const paidTx = listData.data.find(
              (tx) => String((tx && tx.status) || "").toUpperCase() === "AUTHORIZED"
            );
            if (paidTx) {
              isPaid = true;
              if (paidTx.id) global.confirmedTx[String(paidTx.id)] = true;
              global.confirmedTx[String(ref)] = true;
            }
          }
        }
      }
    } catch (e) {
      console.warn("Erro ao consultar status na Sunize:", e.message);
    }
  }

  return res.status(200).json({
    id: id || null,
    ref: ref || null,
    paid: isPaid,
    status: isPaid ? "approved" : "pending",
    gateway: "Sunize"
  });
};
