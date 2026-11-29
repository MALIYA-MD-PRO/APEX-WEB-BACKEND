const BLOG_ID = "4249735247950918917";
const BASE_URL = "https://www.mflixlk.com";

async function smartGetJson(url) {
  try {
    const { gotScraping } = await import("got-scraping");
    const res = await gotScraping({
      url,
      headerGeneratorOptions: {
        browsers: [{ name: "chrome", minVersion: 120 }],
        devices: ["desktop"],
        operatingSystems: ["windows"]
      },
      responseType: "json",
      timeout: { request: 15000 }
    });
    return res.body;
  } catch {
    const axios = require("axios");
    const res = await axios.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        "Accept": "application/json"
      },
      timeout: 15000
    });
    return res.data;
  }
}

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

      // Blogger native feed URL (Bypasses custom domain Cloudflare 403 blocks)
      const feedUrl = `https://www.blogger.com/feeds/${BLOG_ID}/posts/default?alt=json&q=${encodeURIComponent(q)}&max-results=25`;
      let data;
      try {
        data = await smartGetJson(feedUrl);
      } catch {
        data = await smartGetJson(`${BASE_URL}/feeds/posts/default?alt=json&q=${encodeURIComponent(q)}&max-results=25`);
      }

      const entries = data?.feed?.entry || [];
      const results = [];

      for (const post of entries) {
        const rawTitle = post.title?.$t || "Unknown Title";
        const content = post.content?.$t \vert{}\vert{} post.summary?.$t || "";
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
