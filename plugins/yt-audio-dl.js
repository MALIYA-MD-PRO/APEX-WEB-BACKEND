const axios = require("axios");
const yts = require("yt-search");

const AUDIO_API_ENDPOINTS = [
  "https://yt-dl-my-production.up.railway.app/api/audio",
  "https://yt-dl-my2-production.up.railway.app/api/audio",
  "https://yt-dl-my3-production.up.railway.app/api/audio",
];

function getAudioEndpoints() {
  const envMulti = (process.env.YT_AUDIO_API_URLS || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  if (envMulti.length > 0) return envMulti;

  if (process.env.YT_AUDIO_API_URL && process.env.YT_AUDIO_API_URL.trim()) {
    return [process.env.YT_AUDIO_API_URL.trim()];
  }

  return AUDIO_API_ENDPOINTS;
}

const api = axios.create({
  timeout: 70000,
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let queueTail = Promise.resolve();
let rrCounter = 0;

function enqueueRequest(taskFn) {
  const run = queueTail.then(() => taskFn(), () => taskFn());
  queueTail = run.catch(() => {});
  return run;
}

async function getVideoUrl(query) {
  const targetUrl = query.trim();

  if (/^[a-zA-Z0-9_-]{11}$/.test(targetUrl)) {
    return `https://www.youtube.com/watch?v=${targetUrl}`;
  }

  if (!/^https?:\/\//i.test(targetUrl)) {
    const result = await yts(targetUrl);

    if (!result?.videos?.length) {
      throw new Error("No YouTube video found");
    }

    return result.videos[0].url;
  }

  const parsedUrl = new URL(targetUrl);
  const allowedHosts = [
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "www.youtube-nocookie.com",
  ];

  if (!allowedHosts.includes(parsedUrl.hostname)) {
    throw new Error("Invalid YouTube URL");
  }

  return targetUrl;
}

async function fetchAudioWithRetry(targetUrl, maxAttempts = 6) {
  const endpoints = getAudioEndpoints();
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
      const audioItem = data.audio || data.formats?.[0] || null;
      const downloadUrl = audioItem?.url || data.audioUrl || null;

      if (data.success && downloadUrl) {
        return { data, audioItem, downloadUrl };
      }

      lastError = new Error(data.error || "Audio download URL generation failed");
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxAttempts - 1) {
      await delay(800 * (attempt + 1));
    }
  }

  throw lastError || new Error("Audio download URL generation failed");
}

module.exports = {
  name: "YouTube Audio DL",
  category: "media",
  method: "GET",
  path: "/api/v1/media/yt/audio",

  handler: async (req, res) => {
    try {
      const query = req.query.q || req.query.url;

      if (!query || typeof query !== "string") {
        return res.status(400).json({
          success: false,
          error: "Parameter 'q' or 'url' is required",
        });
      }

      const targetUrl = await getVideoUrl(query);

      const { data, audioItem, downloadUrl } = await enqueueRequest(() =>
        fetchAudioWithRetry(targetUrl)
      );

      return res.json({
        success: true,
        title: data.title || "Unknown",
        youtubeUrl: targetUrl,
        duration: data.duration || null,
        audioUrl: downloadUrl,
        quality: audioItem?.quality || "128kbps",
        elapsedSeconds: data.elapsedSeconds ?? null,
      });
    } catch (err) {
      console.error(
        "YouTube Audio DL Error:",
        err.response?.data || err.message
      );

      return res.status(500).json({
        success: false,
        error: err.message || "Internal server error",
      });
    }
  },
};
