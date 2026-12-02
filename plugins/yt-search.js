const yts = require("yt-search");

// සරල in-memory cache එකක් (මිනිත්තු 10ක් cache වෙලා තියෙනවා)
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

      // Cache එකේ තියෙනවා නම් කෙලින්ම යවනවා
      const cacheKey = query.toLowerCase();
      const cached = searchCache.get(cacheKey);
      if (cached && Date.now() - cached.time < CACHE_TTL) {
        return res.json({ success: true, cached: true, query, total: cached.results.length, results: cached.results });
      }

      const search = await yts({
        query,
        hl: "en",
        gl: "US",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        }
      });

      // පළවෙනි results 20 ගන්නවා
      const results = (search.videos || []).slice(0, 20).map(v => ({
        title: v.title,
        videoId: v.videoId,
        url: v.url || `https://www.youtube.com/watch?v=${v.videoId}`,
        duration: v.timestamp,
        channel: v.author?.name || "Unknown",
        views: v.views || 0,
        thumbnail: v.thumbnail
      }));

      if (results.length > 0) {
        searchCache.set(cacheKey, { time: Date.now(), results });
      }

      res.json({ success: true, query, total: results.length, results });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
};
