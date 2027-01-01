// Returns HTTP 403 for automated cloning tools and blocked internal file paths
module.exports = (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Cache-Control", "no-store");
  res.status(403).json({
    ok: false,
    error: "Acesso automatizado ou recurso interno não autorizado."
  });
};
