const axios = require("axios");
const yts = require("yt-search");

const VIDEO_API_ENDPOINTS = [
  "https://yt-dl-my-production.up.railway.app/api/video",
  "https://yt-dl-my2-production.up.railway.app/api/video",
  "https://yt-dl-my3-production.up.railway.app/api/video",
];

function getVideoEndpoints() {
  const envMulti = (process.env.YT_VIDEO_API_URLS || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  if (envMulti.length > 0) return envMulti;

  if (process.env.YT_VIDEO_API_URL && process.env.YT_VIDEO_API_URL.trim()) {
    return [process.env.YT_VIDEO_API_URL.trim()];
  }

  return VIDEO_API_ENDPOINTS;
}

const api = axios.create({
  timeout: 75000,
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let queueTail = Promise.resolve();
let rrCounter = 0;

function enqueueRequest(taskFn) {
  const run = queueTail.then(() => taskFn(), () => taskFn());
  queueTail = run.catch(() => {});
  return run;
}

function extractVideoId(inputUrl) {
  try {
    const u = new URL(inputUrl);
    if (u.hostname.includes("youtu.be")) {
      return u.pathname.replace(/^\/+/, "").split("/")[0] || null;
    }
    const v = u.searchParams.get("v");
    if (v) return v;
    const parts = u.pathname.split("/").filter(Boolean);
    const embedIdx = parts.findIndex((p) => p === "embed" || p === "shorts" || p === "v");
    if (embedIdx !== -1 && parts[embedIdx + 1]) return parts[embedIdx + 1];
  } catch {}
  const match = String(inputUrl).match(/(?:v=|\/)([a-zA-Z0-9_-]{11})(?:[&?/]|$)/);
  return match ? match[1] : null;
}

async function resolveTargetUrl(query) {
  const trimmed = String(query).trim();

  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return `https://www.youtube.com/watch?v=${trimmed}`;
  }

  if (!/(youtube\.com|youtu\.be)/i.test(trimmed)) {
    const s = await yts(trimmed);
    if (!s?.videos?.length) {
      throw new Error("No video found");
    }
    return s.videos[0].url;
  }

  return trimmed;
}

function normalizeVideoDownloads(data) {
  if (Array.isArray(data.downloads) && data.downloads.length > 0) {
    return data.downloads
      .filter((item) => item && item.url)
      .map((item) => ({
        quality: item.quality,
        url: item.url,
      }));
  }

  if (Array.isArray(data.formats) && data.formats.length > 0) {
    return data.formats
      .filter((item) => item && item.url && item.type !== "MP3")
      .map((item) => ({
        quality: item.quality,
        url: item.url,
      }));
  }

  return [];
}

async function fetchVideoWithRetry(targetUrl, maxAttempts = 6) {
  const endpoints = getVideoEndpoints();
  const startOffset = rrCounter++;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const endpoint = endpoints[(startOffset + attempt) % endpoints.length];

    try {
      const response = await api.get(endpoint, {
        params: { url: targetUrl },
        validateStatus: (status) => status < 500 || status === 429,
      });

      if (response.status === 429) {
        lastError = new Error(`Endpoint busy (429): ${endpoint}`);
        await delay(900 * (attempt + 1));
        continue;
      }

      if (response.status >= 400) {
        lastError = new Error(`Endpoint HTTP ${response.status}: ${endpoint}`);
        continue;
      }

      const data = response.data || {};
      const downloads = normalizeVideoDownloads(data);

      if (data.success && downloads.length > 0) {
        return { data, downloads };
      }

      lastError = new Error(data.error || "No video download links returned");
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxAttempts - 1) {
      await delay(800 * (attempt + 1));
    }
  }

  throw lastError || new Error("YouTube MP4 resolve failed");
}

module.exports = {
  name: "YouTube Video DL (All Qualities)",
  category: "media",
  method: "GET",
  path: "/api/v1/media/yt/video",
  handler: async (req, res) => {
    try {
      const query = req.query.q || req.query.url;
      if (!query || typeof query !== "string") {
        return res.status(400).json({
          success: false,
          error: "Parameter 'q' is required",
        });
      }

      const targetUrl = await resolveTargetUrl(query);
      const videoId = extractVideoId(targetUrl);

      const { data, downloads } = await enqueueRequest(() =>
        fetchVideoWithRetry(targetUrl)
      );

      res.json({
        success: true,
        title: data.title || "Unknown",
        videoId: data.videoId || videoId,
        duration: data.duration || null,
        thumbnail:
          data.thumbnail ||
          (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null),
        downloads,
        expiresIn: 3600,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: "YouTube MP4 resolve failed: " + err.message,
      });
    }
  },
};
