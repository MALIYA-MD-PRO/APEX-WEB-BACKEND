const mongoose = require("mongoose");

const BAN_DURATION_MS = 2 * 60 * 60 * 1000; // 2 Hours
const STRIKE_WINDOW_MS = 10 * 60 * 1000;    // 10 Minutes strike window
const BAN_THRESHOLD = 10;                   // 10 Strike Points = 2-Hour Ban

// Burst Flood Protection (Max 35 requests per 5 seconds per IP — safe for normal bots, blocks floods)
const BURST_WINDOW_MS = 5000;
const BURST_MAX_REQS = 35;

// Fast RAM Stores
const bannedIpCache = new Map(); // ip -> { expiresAt, reason }
const strikeCache = new Map();   // ip -> { points, lastStrike, reasons }
const burstCache = new Map();    // ip -> { count, windowStart }

// MongoDB TTL Schema (Auto-expires in MongoDB after 2 hours)
const bannedIpSchema = new mongoose.Schema({
  ip: { type: String, required: true, unique: true, index: true },
  reason: { type: String, default: "Security Violation" },
  bannedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
});

const BannedIp = mongoose.models.BannedIp || mongoose.model("BannedIp", bannedIpSchema);

// Extract & Normalize Real Client IP (Cloudflare / Railway / Reverse Proxy safe)
function getClientIp(req) {
  const cfIp = req.headers["cf-connecting-ip"];
  const raw = (typeof cfIp === "string" && cfIp.trim())
    ? cfIp.trim()
    : (req.ip || req.socket?.remoteAddress || "unknown");
  return String(raw).replace(/^::ffff:/, "").trim();
}

function isLocalhost(ip) {
  return !ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1";
}

// Immediately Ban an IP for 2 Hours (RAM + MongoDB)
async function banIpForTwoHours(ip, reason = "Malicious Activity Detected") {
  if (isLocalhost(ip)) return;

  const expiresAtMs = Date.now() + BAN_DURATION_MS;
  bannedIpCache.set(ip, { expiresAt: expiresAtMs, reason });
  strikeCache.delete(ip);
  burstCache.delete(ip);

  console.warn(`🚫 [IP BANNED - 2 HOURS] IP: ${ip} \vert{} Reason:${reason}`);

  try {
    if (mongoose.connection.readyState === 1) {
      await BannedIp.updateOne(
        { ip },
        {
          $set: {
            ip,
            reason,
            bannedAt: new Date(),
            expiresAt: new Date(expiresAtMs)
          }
        },
        { upsert: true }
      );
    }
  } catch (_) {}
}

// Add Strike Points (Auto-bans IP when points reach 10)
async function recordSecurityStrike(req, reason, points = 3) {
  const ip = getClientIp(req);
  if (isLocalhost(ip)) return;

  if (points >= BAN_THRESHOLD) {
    await banIpForTwoHours(ip, reason);
    return;
  }

  const now = Date.now();
  let entry = strikeCache.get(ip);

  if (!entry || now - entry.lastStrike > STRIKE_WINDOW_MS) {
    entry = { points: 0, lastStrike: now, reasons: [] };
  }

  entry.points += points;
  entry.lastStrike = now;
  entry.reasons.push(reason);
  strikeCache.set(ip, entry);

  if (entry.points >= BAN_THRESHOLD) {
    await banIpForTwoHours(ip, `Repeated Violations (${entry.reasons.slice(-2).join(", ")})`); } }  // Unban an IP Manually (Admin) async function unbanIp(ip) { const cleanIp = String(ip \vert{}\vert{} "").replace(/^::ffff:/, "").trim(); bannedIpCache.delete(cleanIp); strikeCache.delete(cleanIp); burstCache.delete(cleanIp); if (mongoose.connection.readyState === 1) { await BannedIp.deleteOne({ ip: cleanIp }); } }  // Restore active bans from MongoDB on server boot async function loadActiveBansFromDb() { try { if (mongoose.connection.readyState !== 1) return; const now = new Date(); const activeBans = await BannedIp.find({ expiresAt: { $gt: now } }).lean(); for (const b of activeBans) { bannedIpCache.set(b.ip, { expiresAt: new Date(b.expiresAt).getTime(), reason: b.reason }); } if (activeBans.length > 0) { console.log(`🛡️ [SHIELD] Restored ${activeBans.length} active 2-hour IP bans from database.`);
    }
  } catch (_) {}
}

// Periodic RAM cleanup
setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of bannedIpCache.entries()) {
    if (now >= data.expiresAt) bannedIpCache.delete(ip);
  }
  for (const [ip, data] of strikeCache.entries()) {
    if (now - data.lastStrike > STRIKE_WINDOW_MS) strikeCache.delete(ip);
  }
  for (const [ip, data] of burstCache.entries()) {
    if (now - data.windowStart > BURST_WINDOW_MS) burstCache.delete(ip);
  }
}, 60 * 1000);

// ══════════════════════════════════════════════════════════════
// ATTACK SIGNATURES & SSRF DETECTORS
// ══════════════════════════════════════════════════════════════
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const ALLOWED_HTTP_METHODS = new Set(["GET", "POST", "OPTIONS", "HEAD"]);

// 1. Automated Hacking / Scanner User-Agents
const SCANNER_UA_REGEX = /(sqlmap|nikto|nmap|masscan|zgrab|gobuster|dirbuster|dirb|wfuzz|ffuf|acunetix|nessus|openvas|nuclei|havij|wpscan|joomscan|arachni|netsparker|burpsuite|hydra|medusa|metasploit|commix|xsstrike|dalfox)/i;

// 2. Malicious URL / Path Traversal / Config File Probes / CRLF Injection
const MALICIOUS_URL_REGEX = /(\.\.|%2e%2e|%00|\0|%0d|%0a|\.env\b|wp-admin|wp-login|wp-content|wp-includes|phpinfo|phpmyadmin|\.git\/|\.svn\/|\.hg\/|\.aws\/|\.ssh\/|\.DS_Store|\/etc\/passwd|\/etc\/shadow|\/proc\/self|\/windows\/win\.ini|actuator\/|cgi-bin\/|eval\(|base64_decode|php:\/\/|expect:\/\/|zip:\/\/)/i;

// 3. Injection Signatures (XSS, SQLi, Command Injection, SSTI, XXE, Log4Shell)
const MALICIOUS_VALUE_REGEX = /(<\s*script\b|<\s*iframe\b|<\s*object\b|<\s*embed\b|<\s*svg[^>]*\bonload\b|\bjavascript\s*:|\bvbscript\s*:|\bon(error|load|mouseover|focus|click)\s*=|\$\{\s*jndi\s*:|\{\{.*?\}\}|<%=.*?%>|<!DOCTYPE\b|<!ENTITY\b|SYSTEM\s+["']file:\/\/|[;&|`]\s*(rm|wget|curl|bash|sh|zsh|nc|netcat|python|python3|perl|ruby|php|cat|chmod|chown|whoami|uname|id)\b|\$\(\s*(cat|id|whoami|curl|wget|bash|sh)\b|\b(union\s+all\s+select|union\s+select|drop\s+table|drop\s+database|truncate\s+table|insert\s+into\s+users|delete\s+from\s+users|xp_cmdshell|information_schema|pg_sleep\s*\(|waitfor\s+delay|benchmark\s*\(|sleep\s*\(\s*\d+\s*\))\b|'\s*(or|and)\s+['"]?\d+['"]?\s*=\s*['"]?\d+['"]?)/i;

// 4. SSRF Detector (Blocks private IPs, localhost, cloud metadata, & dangerous URI schemes)
const URL_PARAM_KEYS = new Set(["url", "link", "uri", "target", "src", "redirect", "callback", "webhook", "domain", "host", "site", "endpoint"]);

function isSsrfTarget(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;

  // Block dangerous URI schemes immediately
  if (/^(file|gopher|dict|ftp|sftp|ldap|ldaps|tftp|jar|php|data|expect):\/\//i.test(trimmed)) {
    return true;
  }

  // Only inspect strings that look like HTTP(S) URLs
  if (!/^https?:\/\//i.test(trimmed)) return false;

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^[|]$/g, "");

    // Loopback & internal hostnames
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "::" ||
      host === "metadata.google.internal"
    ) {
      return true;
    }

    // Numeric / Hex / Octal IP obfuscation (e.g., http://2130706433 or http://0x7f000001)
    if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
      return true;
    }

    // IPv4 Private, Loopback & Link-Local (AWS/GCP/Azure 169.254.169.254) ranges
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (
        a === 0 ||                               // 0.0.0.0/8
        a === 10 ||                              // 10.0.0.0/8 (Private)
        a === 127 ||                             // 127.0.0.0/8 (Loopback)
        (a === 169 && b === 254) ||              // 169.254.0.0/16 (Cloud Metadata SSRF)
        (a === 172 && b >= 16 && b <= 31) ||     // 172.16.0.0/12 (Private)
        (a === 192 && b === 168) ||              // 192.168.0.0/16 (Private)
        (a === 100 && b >= 64 && b <= 127)       // 100.64.0.0/10 (Carrier-grade NAT)
      ) {
        return true;
      }
    }

    // IPv6 Private / Link-local (fc00::/7, fe80::/10)
    if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

function inspectObjectForAttacks(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 5) return null;

  const keys = Object.keys(obj);
  if (keys.length > 25) {
    return "Excessive Parameters (Parameter Flood)";
  }

  for (const key of keys) {
    if (DANGEROUS_KEYS.has(key)) {
      return `Prototype Pollution (${key})`;
    }
    if (key.startsWith("$")) {
      return `NoSQL Operator Injection (${key})`;
    }

    const val = obj[key];
    if (typeof val === "string") {
      if (val.length > 2000) return `Oversized Parameter (${key})`;
      if (val.includes("\0") || /[\r\n]/.test(key)) return "Null/CRLF Injection";

      // Check SSRF on URL parameters or any URL string
      if ((URL_PARAM_KEYS.has(key.toLowerCase()) || /^https?:\/\/|^[a-z]+:\/\//i.test(val.trim())) && isSsrfTarget(val)) {
        return `SSRF Internal Network Probe (${key})`;
      }

      if (MALICIOUS_VALUE_REGEX.test(val)) {
        return `Injection Payload Detected in '${key}'`;
      }
    } else if (typeof val === "object" && val !== null) {
      const nested = inspectObjectForAttacks(val, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

// 1. Primary Gatekeeper Middleware (Runs BEFORE body parsing & routes)
function ipBanGatekeeper(req, res, next) {
  const ip = getClientIp(req);

  // A. Check Active 2-Hour IP Ban List (Instant RAM lookup)
  const banInfo = bannedIpCache.get(ip);
  if (banInfo) {
    if (Date.now() < banInfo.expiresAt) {
      const remainingMins = Math.max(1, Math.ceil((banInfo.expiresAt - Date.now()) / 60000));
      return res.status(403).json({
        success: false,
        error: `IP Blocked: Your IP has been banned for 2 hours due to suspicious/unauthorized activity. Try again in ${remainingMins} minute(s).`
      });
    }
    bannedIpCache.delete(ip);
  }

  // B. HTTP Method & Method-Override Tampering Check
  if (!ALLOWED_HTTP_METHODS.has(req.method) || req.headers["x-http-method-override"]) {
    banIpForTwoHours(ip, `Disallowed HTTP Method/Override (${req.method})`);
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Unauthorized HTTP method detected. Your IP is banned for 2 hours."
    });
  }

  // C. Anti-Burst DDoS Flood Check
  if (!isLocalhost(ip)) {
    const now = Date.now();
    let burst = burstCache.get(ip);
    if (!burst || now - burst.windowStart > BURST_WINDOW_MS) {
      burst = { count: 1, windowStart: now };
    } else {
      burst.count += 1;
    }
    burstCache.set(ip, burst);

    if (burst.count > BURST_MAX_REQS) {
      banIpForTwoHours(ip, `High-Speed Request Flood (${burst.count} reqs / 5s)`);
      return res.status(403).json({
        success: false,
        error: "IP Blocked: Flood attack detected. Your IP has been banned for 2 hours."
      });
    }
  }

  // D. Hacking Scanner User-Agent & Probe Header Check
  const userAgent = String(req.headers["user-agent"] || "");
  if (
    SCANNER_UA_REGEX.test(userAgent) ||
    req.headers["acunetix-product"] ||
    req.headers["x-scanner"]
  ) {
    banIpForTwoHours(ip, `Exploit Scanner Detected (${userAgent.slice(0, 50)})`);
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Automated security scanner detected. Your IP is banned for 2 hours."
    });
  }

  // E. Raw URL Length & Malicious Path Probe Check
  const rawUrl = req.originalUrl || req.url || "";
  if (rawUrl.length > 2048) {
    banIpForTwoHours(ip, "Oversized URL Buffer Probe");
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Request URL exceeds maximum allowed length. IP banned for 2 hours."
    });
  }

  if (MALICIOUS_URL_REGEX.test(rawUrl)) {
    banIpForTwoHours(ip, `Malicious URL Probe: ${rawUrl.slice(0, 80)}`);
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Malicious request detected. Your IP is banned for 2 hours."
    });
  }

  // F. Deep Query Parameter Inspection (NoSQL, SSRF, XSS, SQLi, Command Injection)
  if (req.query && typeof req.query === "object") {
    for (const [k, v] of Object.entries(req.query)) {
      if (DANGEROUS_KEYS.has(k) || k.startsWith("$")) {
        banIpForTwoHours(ip, `Query Operator Injection: ${k}`);
        return res.status(403).json({
          success: false,
          error: "IP Blocked: Injection attempt detected. Your IP is banned for 2 hours."
        });
      }
      if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        banIpForTwoHours(ip, `Nested Query Object Injection: ${k}`);
        return res.status(403).json({
          success: false,
          error: "IP Blocked: Parameter injection detected. Your IP is banned for 2 hours."
        });
      }
    }
    const queryAttack = inspectObjectForAttacks(req.query);
    if (queryAttack) {
      banIpForTwoHours(ip, queryAttack);
      return res.status(403).json({
        success: false,
        error: "IP Blocked: Malicious query payload. Your IP is banned for 2 hours."
      });
    }
  }

  next();
}

// 2. Body Inspector Middleware (Runs right after express.json)
function bodySecurityInspector(req, res, next) {
  if (req.body && typeof req.body === "object") {
    const bodyAttack = inspectObjectForAttacks(req.body);
    if (bodyAttack) {
      const ip = getClientIp(req);
      banIpForTwoHours(ip, bodyAttack);
      return res.status(403).json({
        success: false,
        error: "IP Blocked: Malicious body payload detected. Your IP is banned for 2 hours."
      });
    }
  }
  next();
}

module.exports = {
  BannedIp,
  bannedIpCache,
  getClientIp,
  banIpForTwoHours,
  recordSecurityStrike,
  unbanIp,
  loadActiveBansFromDb,
  ipBanGatekeeper,
  bodySecurityInspector
};
