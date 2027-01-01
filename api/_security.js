// Shared server-side security helper (prefixed with "_" so Vercel does NOT expose it as a route)
// Enforces official-domain origin validation, strict CORS, and per-IP rate limiting.

const DEFAULT_ALLOWED_ORIGINS = [
  "https://shop-brasil.vercel.app"
];

function getAllowedOrigins() {
  const extra = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

function getOriginFromUrl(urlStr) {
  if (!urlStr) return "";
  try {
    const parsed = new URL(urlStr);
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch (e) {
    return "";
  }
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function applyApiSecurityHeaders(req, res, allowedMethods = "GET,OPTIONS") {
  const allowed = getAllowedOrigins();
  const reqOrigin = getOriginFromUrl(req.headers.origin);
  const reqRefererOrigin = getOriginFromUrl(req.headers.referer);
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();

  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Access-Control-Allow-Methods", allowedMethods);
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, X-Requested-With"
  );

  // Only grant CORS header to the exact authorized origin (NEVER "*")
  if (reqOrigin && allowed.has(reqOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
  }

  // Block explicit cross-site browser requests or unauthorized Origin/Referer
  if (fetchSite === "cross-site") {
    return { allowed: false, reason: "cross_site_blocked" };
  }
  if (reqOrigin && !allowed.has(reqOrigin)) {
    return { allowed: false, reason: "origin_not_allowed", origin: reqOrigin };
  }
  if (!reqOrigin && reqRefererOrigin && !allowed.has(reqRefererOrigin)) {
    return { allowed: false, reason: "referer_not_allowed", origin: reqRefererOrigin };
  }

  return { allowed: true, origin: reqOrigin || reqRefererOrigin || "" };
}

function checkRateLimit(bucketName, ip, maxRequests, windowMs) {
  global.__sbRateLimits = global.__sbRateLimits || {};
  const key = `${bucketName}:${ip}`;
  const now = Date.now();
  const entry = global.__sbRateLimits[key];

  if (!entry || now - entry.windowStart >= windowMs) {
    global.__sbRateLimits[key] = { count: 1, windowStart: now };
    // Light pruning to avoid unbounded memory growth
    if (Object.keys(global.__sbRateLimits).length > 5000) {
      for (const k of Object.keys(global.__sbRateLimits)) {
        if (now - global.__sbRateLimits[k].windowStart >= windowMs) {
          delete global.__sbRateLimits[k];
        }
      }
    }
    return { ok: true, remaining: maxRequests - 1, retryAfterSec: 0 };
  }

  entry.count += 1;
  if (entry.count > maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - entry.windowStart)) / 1000));
    return { ok: false, remaining: 0, retryAfterSec };
  }
  return { ok: true, remaining: maxRequests - entry.count, retryAfterSec: 0 };
}

module.exports = {
  getAllowedOrigins,
  getClientIp,
  applyApiSecurityHeaders,
  checkRateLimit
};
