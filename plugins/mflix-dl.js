const axios = require("axios");

const BASE_URL = "https://www.mflixlk.com";

function safeParseJsValue(jsCodeStr) {
  try {
    return new Function(`return (${jsCodeStr});`)();
  } catch {
    return null;
  }
}

function parseSeasonEpisode(text, fallbackSeason = 1) {
  const match = text.match(/S(\d+)\s*E(?:P)?(\d+)/i);
  if (match) {
    return {
      season: parseInt(match[1], 10),
      episode: parseInt(match[2], 10)
    };
  }
  const epOnly = text.match(/E(?:P)?(\d+)/i);
  return {
    season: parseInt(String(fallbackSeason).replace(/\D/g, ""), 10) || 1,
    episode: epOnly ? parseInt(epOnly[1], 10) : 1
  };
}

function buildGdriveDirectLink(driveId) {
  if (!driveId || driveId === "HIDE") return null;
  return `https://drive.usercontent.google.com/download?id=${driveId}&export=download&authuser=0&confirm=t`;
}

module.exports = {
  name: "MFlix · Direct DL & SRT Subtitles",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/dl",
  handler: async (req, res) => {
    try {
      let targetUrl = (req.query.url || "").trim();
      if (!targetUrl) {
        return res.status(400).json({
          success: false,
          error: "Parameter 'url' is required"
        });
      }

      try {
        targetUrl = decodeURIComponent(targetUrl);
      } catch {}

      const apiKey = req.query.api || req.headers["x-api-key"] || (req.headers.authorization || "").replace("Bearer ", "").trim();
      const hostBase = `${req.protocol}://${req.get("host")}`;

      const pageRes = await axios.get(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
          "Referer": `${BASE_URL}/`
        },
        timeout: 15000
      });

      const html = pageRes.data;

      // Extract Video Download Data
      let videoDownloads = [];
      const mflixDataMatch = html.match(/var\s+mflixData\s*=\s*(\[[\s\S]*?\]);/);
      if (mflixDataMatch) {
        const parsed = safeParseJsValue(mflixDataMatch[1]);
        if (Array.isArray(parsed)) videoDownloads = parsed;
      }

      // Extract Subtitle Data
      let subtitleDownloads = [];
      const subWidgetMatch = html.match(/renderMFlixWidget\(\s*(\{[\s\S]*?\})\s*\);/);
      if (subWidgetMatch) {
        const parsedSub = safeParseJsValue(subWidgetMatch[1]);
        if (parsedSub && Array.isArray(parsedSub.files)) {
          subtitleDownloads = parsedSub.files;
        }
      }

      const episodesMap = new Map();

      // 1. Group GDrive Direct Links
      for (const item of videoDownloads) {
        const gdriveDirectUrl = buildGdriveDirectLink(item.gdrive);
        if (!gdriveDirectUrl) continue;

        const { season, episode } = parseSeasonEpisode(item.title, item.s);
        const key = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

        if (!episodesMap.has(key)) {
          episodesMap.set(key, {
            episodeCode: key,
            season,
            episode,
            subtitles: [],
            downloads: []
          });
        }

        episodesMap.get(key).downloads.push({
          title: item.title,
          quality: item.quality || "HD",
          size: item.size || null,
          directDownloadUrl: gdriveDirectUrl
        });
      }

      // 2. Group Sinhala Subtitles with Direct .SRT Auto-Download Proxy URL
      for (const sub of subtitleDownloads) {
        if (!sub.url) continue;
        const { season, episode } = parseSeasonEpisode(sub.name, sub.s);
        const key = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

        if (!episodesMap.has(key)) {
          episodesMap.set(key, {
            episodeCode: key,
            season,
            episode,
            subtitles: [],
            downloads: []
          });
        }

        const subParams = new URLSearchParams({
          url: sub.url.trim(),
          name: sub.name || key
        });
        if (apiKey) subParams.set("api", apiKey);

        episodesMap.get(key).subtitles.push({
          name: `${sub.name} (.srt)`,
          language: "Sinhala",
          format: "srt",
          srtDownloadUrl: `${hostBase}/api/v1/movies/mflix/sub?${subParams.toString()}`
        });
      }

      // 3. Sort Episodes in Order (Season -> Episode)
      const episodes = Array.from(episodesMap.values()).sort((a, b) => {
        if (a.season !== b.season) return a.season - b.season;
        return a.episode - b.episode;
      });

      return res.json({
        success: true,
        postUrl: targetUrl,
        totalEpisodes: episodes.length,
        episodes
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "MFlix DL error: " + err.message
      });
    }
  }
};
