const axios = require("axios");

const BASE_URL = "https://www.mflixlk.com";

module.exports = {
  name: "MFlix · Search",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/search",
  handler: async (req, res) => {
    try {
      const q = (req.query.q || req.query.query || "").trim();
      if (!q) {
        return res.status(400).json({
          success: false,
          error: "Parameter 'q' is required"
        });
      }

      const searchUrl = `${BASE_URL}/feeds/posts/default?alt=json&q=${encodeURIComponent(q)}&max-results=25`;
      const response = await axios.get(searchUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
          "Accept": "application/json"
        },
        timeout: 15000
      });

      const entries = response.data?.feed?.entry || [];
      const results = [];

      for (const post of entries) {
        const rawTitle = post.title?.$t || "Unknown Title";
        const content = post.content?.$t || post.summary?.$t || "";
        const altLink = post.link?.find(l => l.rel === "alternate")?.href;
        const tmdbMatch = content.match(/(movie|tv):(\d+)/i);

        if (altLink && tmdbMatch) {
          results.push({
            title: rawTitle.replace(/\|.*$/, "").trim(),
            fullTitle: rawTitle,
            type: tmdbMatch[1].toLowerCase(),
            tmdbId: tmdbMatch[2],
            url: altLink
          });
        }
      }

      return res.json({
        success: true,
        query: q,
        total: results.length,
        results
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "MFlix search error: " + err.message
      });
    }
  }
};
