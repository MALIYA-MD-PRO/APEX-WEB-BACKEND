const axios = require("axios");
const yts = require("yt-search");

const RAILWAY_AUDIO_API =
  process.env.YT_AUDIO_API_URL ||
  "https://yt-dl-my-production.up.railway.app/api/audio";

const api = axios.create({
  timeout: 65000,
});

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

      const response = await api.get(RAILWAY_AUDIO_API, {
        params: { url: targetUrl },
      });

      const data = response.data || {};
      const audioItem = data.audio || data.formats?.[0] || null;
      const downloadUrl = audioItem?.url || data.audioUrl || null;

      if (data.success && downloadUrl) {
        return res.json({
          success: true,
          title: data.title || "Unknown",
          youtubeUrl: targetUrl,
          duration: data.duration || null,
          audioUrl: downloadUrl,
          quality: audioItem?.quality || "128kbps",
          elapsedSeconds: data.elapsedSeconds ?? null,
        });
      }

      throw new Error(data.error || "Audio download URL generation failed");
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
