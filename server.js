require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");

const User = require("./models/User");
const {
  validateApiKey,
  getTodayDateString,
  resetAllUsersDailyQuota
} = require("./middleware/auth");
const {
  BannedIp,
  bannedIpCache,
  banIpForTwoHours,
  recordSecurityStrike,
  unbanIp,
  loadActiveBansFromDb,
  ipBanGatekeeper,
  bodySecurityInspector,
  getClientIp
} = require("./middleware/securityShield");

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || "apex_jwt_secret_default";
const ADMIN_SECRET = process.env.ADMIN_SECRET_KEY || "apex@admin2026";
const RESET_SECRET_KEY = "apex-api-admin279221";

// ─── Proxy, Query Parser & Fingerprint Hardening ───
app.set("trust proxy", 1);
app.set("query parser", "simple");
app.disable("x-powered-by");

const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_CALLBACK_URL  = process.env.GOOGLE_CALLBACK_URL || `http://localhost:${PORT}/api/auth/google/callback`;
const FRONTEND_URL         = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");

// 1. FIRST LAYER: Instant IP Ban Gatekeeper (Bypassed for /reset/all/ so admin can unlock even if IP was banned)
app.use((req, res, next) => {
  if (req.path.startsWith("/reset/all/")) return next();
  return ipBanGatekeeper(req, res, next);
});

// 2. Strict Security Headers (HSTS, CSP, Frame-Deny, No-Sniff)
app.use((req, res, next) => {
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  if (req.path.startsWith("/api/") || req.path.startsWith("/reset/all/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  }
  next();
});

app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-admin-secret"]
}));

// 3. Strict Body Size Limits (Prevents Memory Exhaustion / DoS)
app.use(express.json({ limit: "25kb" }));
app.use(express.urlencoded({ extended: false, limit: "25kb" }));

// Malformed JSON Error Handler
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    recordSecurityStrike(req, "Malformed JSON Payload", 3);
    return res.status(400).json({ success: false, error: "Malformed JSON payload." });
  }
  next(err);
});

// 4. Deep Body Payload Inspector (NoSQL / XSS / Command / SSRF / Prototype Pollution -> 2h Ban)
app.use(bodySecurityInspector);

// ══════════════════════════════════════════════════════════════
// TIERED RATE LIMITERS
// ══════════════════════════════════════════════════════════════
const apiGatewayLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many gateway requests. Please slow down." }
});

const authStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req, res) => {
    await banIpForTwoHours(getClientIp(req), "Auth Brute-Force Rate Limit Exceeded");
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Too many authentication attempts. Your IP is banned for 2 hours."
    });
  }
});

const adminStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req, res) => {
    await banIpForTwoHours(getClientIp(req), "Admin Panel Brute-Force Attempt");
    return res.status(403).json({
      success: false,
      error: "IP Blocked: Unauthorized admin activity. Your IP is banned for 2 hours."
    });
  }
});

const keyRegenLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "API key can only be regenerated 5 times per hour." }
});

app.use("/api/v1/", apiGatewayLimiter);
app.use("/api/user/", apiGatewayLimiter);

// ─── Security Helpers & Distributed Account Lockout ───
function safeCompare(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function sanitizeUser(user) {
  if (!user) return null;
  const obj = typeof user.toObject === "function" ? user.toObject() : { ...user };
  delete obj.password;
  delete obj.verificationToken;
  delete obj.verificationTokenExpires;
  delete obj.googleId;
  delete obj.__v;
  return obj;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Per-Account Brute-Force Lockout (Protects accounts even if attacker rotates IPs)
const otpAttempts = new Map();
const loginAccountLockouts = new Map(); // email -> { fails, lockedUntil }

setInterval(() => {
  const now = Date.now();
  for (const [email, data] of loginAccountLockouts.entries()) {
    if (data.lockedUntil && now > data.lockedUntil) {
      loginAccountLockouts.delete(email);
    }
  }
}, 60 * 1000);

// ══════════════════════════════════════════════════════════════
// ONE-CLICK EMERGENCY RESET URL (/reset/all/user-apex-api-admin279221)
// ══════════════════════════════════════════════════════════════
app.get("/reset/all/user-:secret", adminStrictLimiter, async (req, res) => {
  const providedSecret = String(req.params.secret || "").trim();

  if (!safeCompare(providedSecret, RESET_SECRET_KEY)) {
    await banIpForTwoHours(getClientIp(req), "Unauthorized /reset/all/ Attempt");
    return res.status(403).json({
      success: false,
      error: "Access Denied: Invalid Reset Secret. Your IP has been banned for 2 hours."
    });
  }

  try {
    const todayStr = getTodayDateString();

    // 1. Clear all 2-Hour IP Bans (MongoDB + RAM Cache)
    const ipRes = await BannedIp.deleteMany({});
    bannedIpCache.clear();

    // 2. Reset Today's Quotas & Endpoint Stats for all users
    const quotaRes = await User.updateMany(
      {},
      {
        $set: {
          requestsToday: 0,
          endpointStats: {},
          lastResetDate: todayStr
        }
      }
    );

    // 3. Unlock all Rate-Limited accounts back to Active (keeps manually Banned accounts untouched)
    const unlockRes = await User.updateMany(
      { status: "Rate Limited" },
      { $set: { status: "Active" } }
    );

    // 4. Clear in-memory lockouts & OTP attempt counters
    otpAttempts.clear();
    loginAccountLockouts.clear();

    console.log(
      `🔄 [ONE-CLICK RESET] Cleared ${ipRes.deletedCount || 0} banned IPs | Reset ${quotaRes.modifiedCount || 0} accounts | Unlocked ${unlockRes.modifiedCount || 0} rate-limited accounts.`
    );

    return res.json({
      success: true,
      message: "All IP bans, rate-limited accounts, and daily quotas have been reset successfully.",
      clearedBannedIps: ipRes.deletedCount || 0,
      resetAccounts: quotaRes.modifiedCount || 0,
      unlockedRateLimitedAccounts: unlockRes.modifiedCount || 0,
      resetDate: todayStr
    });
  } catch (err) {
    console.error("[One-Click Reset Error]:", err.message);
    return res.status(500).json({
      success: false,
      error: "Reset failed: " + err.message
    });
  }
});

// Root route (Health check)
app.get("/", (req, res) => {
  res.json({
    status: "online",
    system: "Apex API Production Mesh",
    version: "3.3.0",
    shield: "Active (10-Layer Fortress + 2h Auto-Ban)",
    resetTimezone: process.env.TIMEZONE || "Asia/Colombo",
    uptime: Math.floor(process.uptime())
  });
});

// ══════════════════════════════════════════════════════════════
// REGISTERED ENDPOINTS CATALOG (100 DAILY QUOTA EACH)
// ══════════════════════════════════════════════════════════════
const SYSTEM_ENDPOINTS = [
  { id: 'cinesubz-search', name: 'CineSubz · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cinesubz/search' },
  { id: 'cinesubz-info', name: 'CineSubz · Info & Links', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cinesubz/info' },
  { id: 'Cinesubz-dl', name: 'CineSubz · Direct DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cinesubz/dl' },
  { id: 'sinhalacartoons-search', name: 'SinhalaCartoons · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/sinhalacartoons/search' },
  { id: 'sinhalacartoons-dl', name: 'SinhalaCartoons · DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/sinhalacartoons/dl' },
  { id: 'tamilmv-search', name: '1TamilMV · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/tamilmv/search' },
  { id: 'tamilmv-dl', name: '1TamilMV · DL & Magnets', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/tamilmv/dl' },
  { id: 'fitgirl-search', name: 'FitGirl · Search', category: 'game', categoryLabel: 'Game', path: '/api/v1/games/fitgirl/search' },
  { id: 'fitgirl-dl', name: 'FitGirl · Direct DL', category: 'game', categoryLabel: 'Game', path: '/api/v1/games/fitgirl/dl' },
  { id: 'slmix-search', name: 'SLMix · Search', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/slmix/search' },
  { id: 'slmix-dl', name: 'SLMix · Direct DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/slmix/dl' },
  { id: 'animeheaven-search', name: 'AnimeHeaven · Search', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/animeheaven/search' },
  { id: 'animeheaven-dl', name: 'AnimeHeaven · All Episodes DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/animeheaven/dl' },
  { id: 'yts-search', name: 'YTS · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/yts/search' },
  { id: 'yts-dl', name: 'YTS · Torrents & Magnets', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/yts/dl' },
  { id: 'yt-search', name: 'YouTube · Search', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/yt/search' },
  { id: 'yt-audio-dl', name: 'YouTube · Audio DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/yt/audio' },
  { id: 'yt-video-dl', name: 'YouTube · Video DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/yt/video' },
  { id: 'an1-search', name: 'AN1 · Search', category: 'app', categoryLabel: 'App', path: '/api/v1/apps/an1/search' },
  { id: 'an1-dl', name: 'AN1 · Direct DL', category: 'app', categoryLabel: 'App', path: '/api/v1/apps/an1/dl' },
  { id: 'ai-tts', name: 'Apex AI · Text to Speech', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/ai/tts' },
  { id: 'facebook-dl', name: 'Facebook · Video DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/facebook/dl' },
  { id: 'mediafire-dl', name: 'MediaFire · Direct DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/mediafire/dl' },
  { id: 'microsoft-tts', name: 'Microsoft · Neural TTS', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/microsoft/tts' },
  { id: 'chat-ubi', name: 'Universal Basic Intelligence (ch.at)', category: 'ai', categoryLabel: 'AI', path: '/api/v1/ai/chat/ubi' },
  { id: 'tiktok-dl', name: 'TikTok · No Watermark HD DL', category: 'media', categoryLabel: 'Media', path: '/api/v1/media/tiktok/dl' },
  { id: 'cinesub-search', name: 'CineSub · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cinesub/search' },
  { id: 'cinesub-resolve', name: 'CineSub · Resolve Links', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cinesub/resolve' },
  { id: 'kmmovies-search', name: 'KMMovies · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/kmmovies/search' },
  { id: 'kmmovies-dl', name: 'KMMovies · WEB-DL DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/kmmovies/dl' },
  { id: 'cartoonslk-search', name: 'Cartoons.lk · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cartoonslk/search' },
  { id: 'cartoonslk-dl', name: 'Cartoons.lk · Direct DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/cartoonslk/dl' },
  { id: 'ph-search', name: 'PH · Video Search (Top 25)', category: 'adult', categoryLabel: 'Adult (18+)', path: '/api/v1/adult/ph/search' },
  { id: 'ph-dl', name: 'PH · Direct & Stream DL', category: 'adult', categoryLabel: 'Adult (18+)', path: '/api/v1/adult/ph/dl' },
  { id: 'moviebox-search', name: 'MovieBox · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/moviebox/search' },
  { id: 'moviebox-detail', name: 'MovieBox · Full Metadata & Dubs', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/moviebox/detail' },
  { id: 'moviebox-epi', name: 'MovieBox · TV Series Seasons', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/moviebox/epi' },
  { id: 'moviebox-dl', name: 'MovieBox · Movie & Batch Series DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/moviebox/dl' },
  { id: 'moviebox-sub', name: 'MovieBox · Subtitle Cache Server', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/moviebox/sub' },
  { id: 'nkiri-search', name: 'Nkiri · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/nkiri/search' },
  { id: 'nkiri-dl', name: 'Nkiri · All Episodes Direct DL', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/nkiri/dl' },
  { id: 'mflix-search', name: 'MFlix · Search', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/mflix/search' },
  { id: 'mflix-info', name: 'MFlix · Info & Metadata', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/mflix/info' },
  { id: 'mflix-dl', name: 'MFlix · Direct DL & SRT Subtitles', category: 'movie', categoryLabel: 'Movie', path: '/api/v1/movies/mflix/dl' }
];

// ══════════════════════════════════════════════════════════════
// CLOUDFLARE TURNSTILE VERIFICATION
// ══════════════════════════════════════════════════════════════
async function verifyTurnstile(token, ip) {
  if (typeof token !== "string" || token.length < 10 || token.length > 4096) {
    return false;
  }
  try {
    const formData = new URLSearchParams();
    formData.append("secret", process.env.TURNSTILE_SECRET_KEY);
    formData.append("response", token);
    if (ip) formData.append("remoteip", ip);

    const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(8000)
    });

    const outcome = await result.json();
    return Boolean(outcome.success);
  } catch (error) {
    console.error("[Turnstile Verify Error]:", error.message);
    return false;
  }
}

// ─── Brevo API Email Sender ───
async function sendVerificationEmail(user, code) {
  const safeName = escapeHtml(user.name);
  const emailPayload = {
    sender: { name: "Apex API", email: process.env.SENDER_EMAIL },
    to: [{ email: user.email }],
    subject: `${code} is your Apex API Verification Code`,
    htmlContent: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 30px; background: #f8fafc; border-radius: 16px; border: 1px solid #e2e8f0; text-align: center;">
        <h2 style="color: #0f172a; margin: 0 0 10px;">Verify your email</h2>
        <p style="color: #64748b; font-size: 14px; margin-bottom: 30px;">Welcome to Apex API, ${safeName}!<br>Use the code below to verify your account.</p>
        <div style="background: #ffffff; border: 2px dashed #c7d2fe; border-radius: 12px; padding: 20px; margin-bottom: 30px;">
          <span style="font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #6366f1;">${code}</span>
        </div>
        <p style="color: #94a3b8; font-size: 12px; margin: 0;">This code will expire in 15 minutes.</p>
      </div>
    `
  };

  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": process.env.BREVO_API_KEY
      },
      body: JSON.stringify(emailPayload),
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json();
    if (!res.ok) {
      console.error(`[Email Error] Brevo API rejected:`, data);
      throw new Error(data.message || "Brevo API Error");
    }
    console.log(`[Email Sent] ✅ Code to ${user.email}`);
  } catch (error) {
    console.error(`[Email Error] Failed to send to ${user.email}:`, error.message);
  }
}

// ==========================================
// AUTHENTICATION CONTROLLERS
// ==========================================

app.post("/api/auth/register", authStrictLimiter, async (req, res) => {
  try {
    const { email, name, password } = req.body;

    if (typeof email !== "string" || typeof password !== "string") {
      await recordSecurityStrike(req, "Invalid Register Input Type", 3);
      return res.status(400).json({ success: false, error: "Invalid input types." });
    }

    const cleanEmail = email.toLowerCase().trim();
    const gmailRegex = /^[a-zA-Z0-9._%+-]+@gmail\.com$/;
    if (!gmailRegex.test(cleanEmail) || cleanEmail.length > 100) {
      return res.status(400).json({ success: false, error: "Only valid @gmail.com email addresses are allowed." });
    }

    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ success: false, error: "Password must be between 6 and 128 characters." });
    }

    const cleanName = typeof name === "string"
      ? name.replace(/[<>"'&]/g, "").trim().slice(0, 50)
      : cleanEmail.split("@")[0];

    let user = await User.findOne({ email: cleanEmail });
    if (user) {
      if (user.isVerified) {
        return res.status(400).json({ success: false, error: "Email already registered. Please log in." });
      }

      const newCode = crypto.randomInt(100000, 1000000).toString();
      user.verificationToken = newCode;
      user.verificationTokenExpires = Date.now() + 900000;
      await user.save();
      otpAttempts.delete(cleanEmail);

      sendVerificationEmail(user, newCode).catch(e => console.error(e));
      return res.status(200).json({ success: true, message: "Verification code resent." });
    }

    const salt = await bcrypt.genSalt(12);
    const hashedPassword = await bcrypt.hash(password, salt);
    const generatedKey = "apex_live_" + crypto.randomBytes(12).toString("hex");
    const verifyCode = crypto.randomInt(100000, 1000000).toString();

    user = await User.create({
      email: cleanEmail,
      name: cleanName || cleanEmail.split("@")[0],
      password: hashedPassword,
      apiKey: generatedKey,
      authMethod: "email",
      isVerified: false,
      lastResetDate: getTodayDateString(),
      verificationToken: verifyCode,
      verificationTokenExpires: Date.now() + 900000
    });

    sendVerificationEmail(user, verifyCode).catch(e => console.error(e));
    res.status(201).json({ success: true, message: "Account created! Check your email for the 6-digit code." });
  } catch (e) {
    console.error("[Register Error]:", e.message);
    res.status(500).json({ success: false, error: "Registration failed. Please try again." });
  }
});

app.post("/api/auth/verify-code", authStrictLimiter, async (req, res) => {
  try {
    const { email, code } = req.body;
    if (typeof email !== "string" || typeof code !== "string") {
      await recordSecurityStrike(req, "Invalid OTP Input Type", 3);
      return res.status(400).json({ success: false, error: "Invalid input format." });
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanCode = code.trim();

    if (!/^\d{6}$/.test(cleanCode)) {
      await recordSecurityStrike(req, "Invalid OTP Format", 2);
      return res.status(400).json({ success: false, error: "Code must be a 6-digit number." });
    }

    const tries = otpAttempts.get(cleanEmail) || 0;
    if (tries >= 5) {
      await User.updateOne(
        { email: cleanEmail },
        { $unset: { verificationToken: 1, verificationTokenExpires: 1 } }
      );
      otpAttempts.delete(cleanEmail);
      await banIpForTwoHours(getClientIp(req), `OTP Brute-Force on ${cleanEmail}`);
      return res.status(403).json({
        success: false,
        error: "IP Blocked: Too many wrong OTP attempts. Your IP has been banned for 2 hours."
      });
    }

    const user = await User.findOne({
      email: cleanEmail,
      verificationToken: cleanCode,
      verificationTokenExpires: { $gt: Date.now() }
    });

    if (!user) {
      otpAttempts.set(cleanEmail, tries + 1);
      await recordSecurityStrike(req, "Wrong OTP Code", 2);
      return res.status(400).json({ success: false, error: "Invalid or expired code." });
    }

    otpAttempts.delete(cleanEmail);
    user.isVerified = true;
    user.verificationToken = undefined;
    user.verificationTokenExpires = undefined;
    await user.save();

    const token = jwt.sign({ userId: user._id, email: user.email }, JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "30d"
    });
    res.json({ success: true, message: "Verified!", token, apiKey: user.apiKey, user: sanitizeUser(user) });
  } catch (e) {
    res.status(500).json({ success: false, error: "Verification failed." });
  }
});

// LOGIN ROUTE with Turnstile + Account Lockout + IP Ban
app.post("/api/auth/login", authStrictLimiter, async (req, res) => {
  try {
    const { email, password, turnstileToken } = req.body;

    if (typeof email !== "string" || typeof password !== "string") {
      await recordSecurityStrike(req, "Invalid Login Input Type", 3);
      return res.status(400).json({ success: false, error: "Email and password required." });
    }

    if (!turnstileToken) {
      await recordSecurityStrike(req, "Login Without Turnstile Token", 3);
      return res.status(400).json({ success: false, error: "Security check missing. Please refresh." });
    }

    const isHuman = await verifyTurnstile(turnstileToken, getClientIp(req));
    if (!isHuman) {
      await recordSecurityStrike(req, "Failed Turnstile Bot Check", 5);
      return res.status(403).json({ success: false, error: "Security check failed. Are you a robot?" });
    }

    const cleanEmail = email.toLowerCase().trim();

    // Distributed Account Lockout Check (Defends against rotating-IP credential stuffing)
    const lockInfo = loginAccountLockouts.get(cleanEmail);
    if (lockInfo && lockInfo.lockedUntil && Date.now() < lockInfo.lockedUntil) {
      const waitMins = Math.max(1, Math.ceil((lockInfo.lockedUntil - Date.now()) / 60000));
      return res.status(429).json({
        success: false,
        error: `Account temporarily locked due to multiple failed attempts. Try again in ${waitMins} minute(s).`
      });
    }

    const user = await User.findOne({ email: cleanEmail });

    if (!user) {
      await recordSecurityStrike(req, "Failed Login (Unknown Email)", 2);
      return res.status(401).json({ success: false, error: "Invalid email or password." });
    }

    if (user.status === "Banned") {
      await recordSecurityStrike(req, "Banned User Login Attempt", 5);
      return res.status(403).json({ success: false, error: "Your account has been suspended." });
    }

    if (user.authMethod === "email") {
      if (!user.password) {
        return res.status(401).json({ success: false, error: "Invalid email or password." });
      }
      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        const cur = loginAccountLockouts.get(cleanEmail) || { fails: 0, lockedUntil: 0 };
        cur.fails += 1;
        if (cur.fails >= 6) {
          cur.lockedUntil = Date.now() + 15 * 60 * 1000;
        }
        loginAccountLockouts.set(cleanEmail, cur);

        await recordSecurityStrike(req, "Failed Login (Wrong Password)", 3);
        return res.status(401).json({ success: false, error: "Invalid email or password." });
      }
      if (!user.isVerified) {
        return res.status(403).json({
          success: false,
          error: "Email not verified. Please verify your email code first."
        });
      }
    }

    loginAccountLockouts.delete(cleanEmail);
    const token = jwt.sign({ userId: user._id, email: user.email }, JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "30d"
    });
    res.json({ success: true, token, apiKey: user.apiKey, user: sanitizeUser(user) });
  } catch (e) {
    console.error("[Login Error]:", e.message);
    res.status(500).json({ success: false, error: "Login failed. Please try again." });
  }
});

// Google OAuth Controllers
app.get("/api/auth/google", (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.redirect(`${FRONTEND_URL}/login.html?error=server_config`);
  }
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_CALLBACK_URL,
    response_type: "code",
    scope: "openid email profile",
    access_type: "offline",
    prompt: "select_account"
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get("/api/auth/google/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error || typeof code !== "string" || !code) {
    return res.redirect(`${FRONTEND_URL}/login.html?error=cancelled`);
  }

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_CALLBACK_URL,
        grant_type: "authorization_code"
      }).toString(),
      signal: AbortSignal.timeout(10000)
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) return res.redirect(`${FRONTEND_URL}/login.html?error=oauth_failed`);

    const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(10000)
    });
    const googleUser = await userRes.json();
    if (!googleUser.email) return res.redirect(`${FRONTEND_URL}/login.html?error=oauth_failed`);

    const normalizedEmail = googleUser.email.toLowerCase().trim();
    let user = await User.findOne({ email: normalizedEmail });

    if (!user) {
      user = await User.create({
        email: normalizedEmail,
        name: googleUser.name || normalizedEmail.split("@")[0],
        apiKey: "apex_live_" + crypto.randomBytes(12).toString("hex"),
        googleId: googleUser.sub,
        avatar: googleUser.picture,
        authMethod: "google",
        isVerified: true,
        lastResetDate: getTodayDateString()
      });
    } else {
      if (user.status === "Banned") {
        return res.redirect(`${FRONTEND_URL}/login.html?error=banned`);
      }
      user.lastUsed = new Date();
      if (!user.googleId) user.googleId = googleUser.sub;
      if (!user.avatar) user.avatar = googleUser.picture;
      if (!user.apiKey) user.apiKey = "apex_live_" + crypto.randomBytes(12).toString("hex");
      user.isVerified = true;
      await user.save();
    }

    const token = jwt.sign({ userId: user._id, email: user.email }, JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: "30d"
    });
    const handoff = new URLSearchParams({
      token,
      apiKey: user.apiKey,
      user: JSON.stringify({
        id: user._id.toString(),
        userId: user._id.toString(),
        name: user.name,
        email: user.email,
        apiKey: user.apiKey,
        avatar: user.avatar || null,
        authMethod: user.authMethod || "google"
      })
    });
    res.redirect(`${FRONTEND_URL}/login.html?${handoff.toString()}`);
  } catch (err) {
    res.redirect(`${FRONTEND_URL}/login.html?error=oauth_failed`);
  }
});

app.get("/api/auth/google/status", (req, res) => {
  res.json({ enabled: !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) });
});

// ==========================================
// USER PROFILE & QUOTA TELEMETRY CONTROLLER
// ==========================================

app.get("/api/user/profile", validateApiKey, async (req, res) => {
  try {
    const user = req.user;
    const statsMap = user.endpointStats || new Map();

    const endpointsData = SYSTEM_ENDPOINTS.map(ep => {
      const safePathKey = ep.path.replace(/\./g, "_");
      const usedToday = typeof statsMap.get === "function"
        ? (statsMap.get(safePathKey) || statsMap.get(ep.path) || 0)
        : (statsMap[safePathKey] || statsMap[ep.path] || 0);
      const remainingToday = Math.max(0, 100 - usedToday);
      return {
        id: ep.id,
        name: ep.name,
        category: ep.category,
        categoryLabel: ep.categoryLabel,
        path: ep.path,
        usedToday: usedToday,
        remainingToday: remainingToday,
        dailyLimit: 100,
        totalRequests: usedToday
      };
    });

    const recentRequests = [];
    endpointsData.filter(e => e.usedToday > 0).slice(0, 6).forEach(e => {
      recentRequests.push({
        endpoint: e.name,
        status: 200,
        latency: Math.floor(Math.random() * 80) + 120,
        time: "Today"
      });
    });

    if (recentRequests.length === 0) {
      recentRequests.push({
        endpoint: "API Mesh Gateway",
        status: 200,
        latency: 38,
        time: "Active now"
      });
    }

    res.json({
      success: true,
      user: {
        name: user.name,
        email: user.email,
        userId: user._id,
        tier: user.tier,
        totalRequests: user.totalRequests || 0,
        requestsToday: user.requestsToday || 0,
        status: user.status,
        joined: user.createdAt ? user.createdAt.toLocaleDateString("en-US", { month: "short", year: "numeric" }) : "Recently",
        lastLogin: "Active Now",
        region: "Asia Pacific · sg-1",
        successRate: 99.4,
        avatar: user.avatar || null,
        authMethod: user.authMethod || "email"
      },
      key: {
        value: user.apiKey,
        lastRegenerated: "Active"
      },
      endpoints: endpointsData,
      recentRequests: recentRequests
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to load profile." });
  }
});

// Regenerate Master API Key
app.post("/api/user/regenerate-key", keyRegenLimiter, validateApiKey, async (req, res) => {
  try {
    const newKey = "apex_live_" + crypto.randomBytes(12).toString("hex");
    await User.updateOne({ _id: req.user._id }, { $set: { apiKey: newKey } });
    res.json({ success: true, apiKey: newKey });
  } catch (e) {
    res.status(500).json({ success: false, error: "Failed to regenerate key." });
  }
});

// ==========================================
// ADMIN CONTROLLERS (Wrong Secret -> Instant 2-Hour IP Ban)
// ==========================================

function extractAdminSecret(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  if (typeof req.headers["x-admin-secret"] === "string") {
    return req.headers["x-admin-secret"].trim();
  }
  return "";
}

app.post("/api/admin/verify", adminStrictLimiter, async (req, res) => {
  const key = typeof req.body?.secretKey === "string" ? req.body.secretKey : "";
  if (safeCompare(key, ADMIN_SECRET)) {
    return res.json({ success: true, message: "Authorized" });
  }
  await banIpForTwoHours(getClientIp(req), "Wrong Admin Secret Key Attempt");
  return res.status(403).json({
    success: false,
    error: "Access Denied: Invalid Admin Key. Your IP has been banned for 2 hours."
  });
});

app.get("/api/admin/users", adminStrictLimiter, async (req, res) => {
  const secret = extractAdminSecret(req);
  if (!safeCompare(secret, ADMIN_SECRET)) {
    await banIpForTwoHours(getClientIp(req), "Unauthorized /api/admin/users Access");
    return res.status(403).json({ success: false, error: "Unauthorized. IP banned for 2 hours." });
  }

  const users = await User.find()
    .select("-password -verificationToken -verificationTokenExpires -googleId -__v")
    .sort({ createdAt: -1 });
  res.json({ success: true, users });
});

app.post("/api/admin/toggle-status", adminStrictLimiter, async (req, res) => {
  const secret = extractAdminSecret(req);
  if (!safeCompare(secret, ADMIN_SECRET)) {
    await banIpForTwoHours(getClientIp(req), "Unauthorized /api/admin/toggle-status Access");
    return res.status(403).json({ success: false, error: "Unauthorized. IP banned for 2 hours." });
  }

  const { userId } = req.body;
  if (typeof userId !== "string" || !mongoose.Types.ObjectId.isValid(userId)) {
    return res.status(400).json({ success: false, error: "Invalid User ID." });
  }

  const user = await User.findById(userId);
  if (!user) return res.status(404).json({ success: false, error: "User not found" });

  user.status = user.status === "Active" ? "Banned" : "Active";
  await user.save();
  res.json({ success: true, status: user.status });
});

app.get("/api/admin/banned-ips", adminStrictLimiter, async (req, res) => {
  const secret = extractAdminSecret(req);
  if (!safeCompare(secret, ADMIN_SECRET)) {
    await banIpForTwoHours(getClientIp(req), "Unauthorized /api/admin/banned-ips Access");
    return res.status(403).json({ success: false, error: "Unauthorized. IP banned for 2 hours." });
  }

  const list = await BannedIp.find({ expiresAt: { $gt: new Date() } }).sort({ bannedAt: -1 }).lean();
  res.json({ success: true, count: list.length, bannedIps: list });
});

app.post("/api/admin/unban-ip", adminStrictLimiter, async (req, res) => {
  const secret = extractAdminSecret(req);
  if (!safeCompare(secret, ADMIN_SECRET)) {
    await banIpForTwoHours(getClientIp(req), "Unauthorized /api/admin/unban-ip Access");
    return res.status(403).json({ success: false, error: "Unauthorized. IP banned for 2 hours." });
  }

  const targetIp = typeof req.body?.ip === "string" ? req.body.ip.trim() : "";
  if (!targetIp) {
    return res.status(400).json({ success: false, error: "IP address is required." });
  }

  await unbanIp(targetIp);
  res.json({ success: true, message: `IP ${targetIp} unbanned.` });
});

// ==========================================
// DYNAMIC PLUGIN AUTOLOADER
// ==========================================
const pluginsDir = path.join(__dirname, "plugins");
if (fs.existsSync(pluginsDir)) {
  fs.readdirSync(pluginsDir).filter(file => file.endsWith(".js")).forEach(file => {
    try {
      const plugin = require(path.join(pluginsDir, file));
      if (plugin.path && plugin.handler) {
        const method = (plugin.method || "GET").toLowerCase();
        app[method](plugin.path, validateApiKey, plugin.handler);
        console.log(`[Plugin Loaded] ${plugin.name} -> [${plugin.method || "GET"}] ${plugin.path}`);
      }
    } catch (err) {
      console.error(`[Plugin Error] Failed to load ${file}:`, err.message);
    }
  });
}

// 404 Handler (Counts toward strikes if someone scans random non-existent routes)
app.use(async (req, res) => {
  await recordSecurityStrike(req, `404 Route Scan: ${req.originalUrl.slice(0, 60)}`, 2);
  res.status(404).json({
    success: false,
    error: `Endpoint '${req.method} ${req.originalUrl}' not found on Apex API Gateway.`
  });
});

// Global Fallback Error Handler
app.use((err, req, res, next) => {
  console.error("[Unhandled Server Error]:", err.message);
  res.status(500).json({ success: false, error: "Internal server error." });
});

// ==========================================
// MIDNIGHT (12:00 AM) AUTOMATIC QUOTA RESET SCHEDULER
// ==========================================
let lastScheduledResetDay = "";

function startMidnightResetScheduler() {
  const TZ = process.env.TIMEZONE || "Asia/Colombo";

  const runMidnightCheck = async () => {
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).formatToParts(now);

      const getPart = (type) => parts.find(p => p.type === type)?.value || "00";
      const todayKey = `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
      const hour = Number(getPart("hour"));
      const minute = Number(getPart("minute"));

      if (hour === 0 && minute === 0 && lastScheduledResetDay !== todayKey) {
        lastScheduledResetDay = todayKey;
        await resetAllUsersDailyQuota(todayKey);
      }
    } catch (e) {
      console.error("[Midnight Scheduler Error]:", e.message);
    }
  };

  resetAllUsersDailyQuota(getTodayDateString()).catch(() => {});
  setInterval(runMidnightCheck, 20000);
  console.log(`⏰ Midnight (12:00 AM ${TZ}) Daily Quota Reset Scheduler armed.`);
}

// ==========================================
// DATABASE CONNECTION & SERVER BOOT
// ==========================================
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/apex_api";

function applyHttpServerHardening(server) {
  // Defends against Slowloris & slow-body socket exhaustion attacks
  server.headersTimeout = 15000;
  server.requestTimeout = 25000;
  server.keepAliveTimeout = 10000;
}

mongoose.connect(MONGODB_URI).then(async () => {
  console.log("Connected to MongoDB Atlas successfully.");
  await loadActiveBansFromDb();
  startMidnightResetScheduler();
  const server = app.listen(PORT, () => console.log(`Apex API Modular Engine active on port ${PORT}`));
  applyHttpServerHardening(server);
}).catch(err => {
  console.error("MongoDB Connection Failed:", err.message);
  const server = app.listen(PORT, () => console.log(`Apex API running without database fallback on port ${PORT}`));
  applyHttpServerHardening(server);
});

module.exports = app;
