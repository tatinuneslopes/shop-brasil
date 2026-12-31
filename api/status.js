// Vercel Serverless Function: Check transaction status via Webhook cache & Mangofy API v1
const MANGOFY_API_BASE = (process.env.MANGOFY_API_BASE || "https://checkout.mangofy.com.br/api/v1").replace(/\/$/, "");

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

  const apiKey = process.env.MANGOFY_API_KEY;
  const storeCode = process.env.MANGOFY_STORE_CODE;

  if (!isPaid && apiKey && storeCode && id) {
    try {
      const mangofyRes = await fetch(`${MANGOFY_API_BASE}/payment/${encodeURIComponent(id)}`, {
        headers: {
          "Authorization": apiKey,
          "Store-Code": storeCode,
          "Content-Type": "application/json",
          "Accept": "application/json"
        }
      });

      if (mangofyRes.ok) {
        const raw = await mangofyRes.json();
        const tx = (raw && raw.data) ? raw.data : raw;
        const st = String((tx && tx.payment_status) || "").toLowerCase();
        if (st === "approved" || st === "paid" || st === "completed") {
          isPaid = true;
          global.confirmedTx[String(id)] = true;
          if (tx.external_code) global.confirmedTx[String(tx.external_code)] = true;
        }
      }
    } catch (e) {
      console.warn("Erro ao consultar status na Mangofy:", e.message);
    }
  }

  return res.status(200).json({
    id: id || null,
    ref: ref || null,
    paid: isPaid,
    status: isPaid ? "approved" : "pending",
    gateway: "Mangofy"
  });
};
