const axios = require("axios");

const searchCache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

module.exports = {
  name: "YouTube Search",
  category: "media",
  method: "GET",
  path: "/api/v1/media/yt/search",
  handler: async (req, res) => {
    try {
      const query = req.query.q?.trim();
      if (!query) {
        return res.status(400).json({ success: false, error: "Parameter 'q' is required" });
      }

      const cacheKey = query.toLowerCase();
      const cached = searchCache.get(cacheKey);
      if (cached && Date.now() - cached.time < CACHE_TTL) {
        return res.json({ success: true, cached: true, query, total: cached.results.length, results: cached.results });
      }

      // YouTube Innertube Search API (No HTML scraping, zero header overflow)
      const { data } = await axios.post(
        "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
        {
          context: {
            client: {
              clientName: "WEB",
              clientVersion: "2.20260101.00.00",
              hl: "en",
              gl: "US"
            }
          },
          query
        },
        {
          timeout: 10000,
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
          }
        }
      );

      const contents =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

      const results = [];

      for (const section of contents) {
        const items = section?.itemSectionRenderer?.contents || [];
        for (const item of items) {
          const video = item?.videoRenderer;
          if (!video || !video.videoId) continue;

          // Views count එක number එකක් විදියට parse කරගන්නවා
          const viewText = video.viewCountText?.simpleText || "0";
          const views = parseInt(viewText.replace(/[^0-9]/g, ""), 10) || 0;

          results.push({
            title: video.title?.runs?.[0]?.text || "No Title",
            videoId: video.videoId,
            url: `https://www.youtube.com/watch?v=${video.videoId}`,
            duration: video.lengthText?.simpleText || "LIVE",
            channel: video.ownerText?.runs?.[0]?.text || "Unknown",
            views,
            thumbnail:
              video.thumbnail?.thumbnails?.pop()?.url ||
              `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`
          });

          if (results.length >= 20) break;
        }
        if (results.length >= 20) break;
      }

      if (results.length > 0) {
        searchCache.set(cacheKey, { time: Date.now(), results });
      }

      res.json({ success: true, query, total: results.length, results });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
};
