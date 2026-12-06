// Best-effort secret redaction for log excerpts shown in the dashboard.
// Redaction cannot recognise every secret; excerpts stay short and bounded.

const PATTERNS = [
  /\b(?:sk|at|pk|rk)-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:token|secret|password|passwd|api[_-]?key|cookie|authorization|credential)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;]{4,}/gi,
  /([?&](?:token|key|code|sig|signature)=)[^&\s"']{6,}/gi,
];

export function redact(text) {
  let out = String(text ?? '');
  for (const re of PATTERNS) {
    out = out.replace(re, (match, prefix) => (typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

export function excerpt(text, max = 400) {
  const clean = redact(text);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
