const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { recordSecurityStrike } = require("./securityShield");

const JWT_SECRET = process.env.JWT_SECRET || "apex_jwt_secret_default";
const TIMEZONE = process.env.TIMEZONE || "Asia/Colombo";

const API_KEY_REGEX = /^apex_live_[a-f0-9]{24}$/;
const JWT_FORMAT_REGEX = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/;

function getTodayDateString() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const y = parts.find(p => p.type === "year")?.value;
  const m = parts.find(p => p.type === "month")?.value;
  const d = parts.find(p => p.type === "day")?.value;
  return `${y}-${m}-${d}`;
}

async function resetAllUsersDailyQuota(todayStr = getTodayDateString()) {
  try {
    const res = await User.updateMany(
      { lastResetDate: { $ne: todayStr } },
      {
        $set: {
          requestsToday: 0,
          endpointStats: {},
          lastResetDate: todayStr
        }
      }
    );

    const unlockRes = await User.updateMany(
      { status: "Rate Limited" },
      { $set: { status: "Active" } }
    );

    if ((res.modifiedCount || 0) > 0 || (unlockRes.modifiedCount || 0) > 0) {
      console.log(
        `🕛 [MIDNIGHT RESET - ${todayStr}] Reset quotas for ${res.modifiedCount || 0} accounts | Restored ${unlockRes.modifiedCount || 0} rate-limited accounts.`
      );
    }
  } catch (err) {
    console.error("[Midnight Reset Error]:", err.message);
  }
}

function checkDailyReset(user) {
  const today = getTodayDateString();
  if (user.lastResetDate !== today) {
    user.requestsToday = 0;
    user.lastResetDate = today;
    user.endpointStats = new Map();
    if (user.status === "Rate Limited") {
      user.status = "Active";
    }
    return true;
  }
  return false;
}

async function validateApiKey(req, res, next) {
  try {
    const rawKey = req.query.api;

    // 1. Missing or polluted ?api= parameter
    if (typeof rawKey !== "string" || !rawKey.trim()) {
      await recordSecurityStrike(req, "Missing API Key", 3);
      return res.status(401).json({
        success: false,
        error: "Unauthorized: The 'api' query parameter is required. Append ?api=YOUR_KEY (or &api=YOUR_KEY) to every request."
      });
    }

    const cleanKey = rawKey.trim();
    const isApiKeyFormat = API_KEY_REGEX.test(cleanKey);
    const isJwtFormat = cleanKey.length <= 1024 && JWT_FORMAT_REGEX.test(cleanKey);

    if (!isApiKeyFormat && !isJwtFormat) {
      await recordSecurityStrike(req, "Malformed API Key", 4);
      return res.status(401).json({
        success: false,
        error: "Access Denied: Malformed API Key format."
      });
    }

    // 2. Resolve User (Strict HS256 algorithm lock on JWT to prevent 'alg: none' bypass)
    let user = null;

    if (isApiKeyFormat) {
      user = await User.findOne({ apiKey: cleanKey });
    } else if (isJwtFormat) {
      try {
        const decoded = jwt.verify(cleanKey, JWT_SECRET, { algorithms: ["HS256"] });
        if (decoded && decoded.userId) {
          user = await User.findById(decoded.userId);
        }
      } catch (_) {}
    }

    if (!user) {
      await recordSecurityStrike(req, "Invalid/Forged API Key", 3);
      return res.status(401).json({
        success: false,
        error: "Access Denied: Invalid or revoked API Key."
      });
    }

    // 3. Banned & Unverified Checks
    if (user.status === "Banned") {
      await recordSecurityStrike(req, "Banned Account API Access", 5);
      return res.status(403).json({
        success: false,
        error: "Forbidden: Your account has been suspended by the administrator."
      });
    }

    if (user.authMethod === "email" && user.isVerified === false) {
      await recordSecurityStrike(req, "Unverified Account API Access", 3);
      return res.status(403).json({
        success: false,
        error: "Forbidden: Please verify your email address before using the API."
      });
    }

    // 4. Daily Reset & Atomic Quota Increment
    const wasReset = checkDailyReset(user);
    if (wasReset) {
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            requestsToday: 0,
            endpointStats: {},
            lastResetDate: user.lastResetDate,
            ...(user.status === "Active" ? { status: "Active" } : {})
          }
        }
      );
    }

    if (!user.endpointStats || typeof user.endpointStats.get !== "function") {
      user.endpointStats = new Map();
    }

    const endpointPath = (req.baseUrl + req.path).replace(/\./g, "_");
    const currentCount = user.endpointStats.get(endpointPath) || 0;

    if (currentCount >= 100 && user.tier !== "Unlimited Developer") {
      if (user.status !== "Rate Limited") {
        await User.updateOne({ _id: user._id }, { $set: { status: "Rate Limited" } });
      }
      return res.status(429).json({
        success: false,
        error: "Limit Reached: Maximum 100 requests/day per endpoint exceeded for your tier (Resets at 12:00 AM)."
      });
    }

    await User.updateOne(
      { _id: user._id },
      {
        $inc: {
          [`endpointStats.${endpointPath}`]: 1,
          totalRequests: 1,
          requestsToday: 1
        },
        $set: { lastUsed: new Date() }
      }
    );

    user.endpointStats.set(endpointPath, currentCount + 1);
    user.totalRequests = (user.totalRequests || 0) + 1;
    user.requestsToday = (user.requestsToday || 0) + 1;

    req.user = user;
    next();
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Internal Auth Error."
    });
  }
}

module.exports = {
  validateApiKey,
  checkDailyReset,
  getTodayDateString,
  resetAllUsersDailyQuota
};
