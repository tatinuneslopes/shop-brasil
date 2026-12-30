// Vercel Serverless Function: Mangofy Postback / Webhook Listener
// Marks orders paid when payment_status === "approved" and returns 2xx quickly

global.confirmedTx = global.confirmedTx || {};
global.processedWebhooks = global.processedWebhooks || {};

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,POST");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, Store-Code"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const data = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const paymentCode = String(data.payment_code || data.id || "");
    const externalCode = String(data.external_code || data.external_reference || "");
    const status = String(data.payment_status || data.status || "").toLowerCase();
    const updatedAt = String(data.updated_at || "");
    const idempotencyKey = `${paymentCode || externalCode}:${status}:${updatedAt}`;

    console.log("Mangofy Webhook Received:", {
      payment_code: paymentCode,
      external_code: externalCode,
      payment_status: status
    });

    if (idempotencyKey && global.processedWebhooks[idempotencyKey]) {
      return res.status(200).json({ ok: true, saved: false, reason: "already_processed" });
    }
    global.processedWebhooks[idempotencyKey] = Date.now();

    if (status === "approved" || status === "paid" || status === "completed") {
      if (paymentCode) global.confirmedTx[paymentCode] = true;
      if (externalCode) global.confirmedTx[externalCode] = true;
      return res.status(200).json({
        ok: true,
        saved: true,
        status: "approved",
        payment_code: paymentCode,
        external_code: externalCode
      });
    }

    if (
      status === "refunded" ||
      status === "charge_back" ||
      status === "in_dispute" ||
      status === "canceled" ||
      status === "canceled_antifraud"
    ) {
      if (paymentCode) delete global.confirmedTx[paymentCode];
      if (externalCode) delete global.confirmedTx[externalCode];
    }

    return res.status(200).json({ ok: true, saved: false, status: status || "ignored" });
  } catch (err) {
    console.error("Mangofy webhook error:", err);
    return res.status(200).json({ ok: false, error: err.message });
  }
};
