const axios = require("axios");

const BLOG_ID = "4249735247950918917";
const BASE_URL = "https://www.mflixlk.com";

async function smartGetJson(url) {
  try {
    const dynamicImport = new Function('return import("got-scraping")');
    const mod = await dynamicImport();
    const res = await mod.gotScraping({
      url: url,
      headerGeneratorOptions: {
        browsers: [{ name: "chrome", minVersion: 120 }],
        devices: ["desktop"],
        operatingSystems: ["windows"]
      },
      responseType: "json",
      timeout: { request: 15000 }
    });
    return res.body;
  } catch (e) {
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
  name: "MFlix Search",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/search",
  handler: async function (req, res) {
    try {
      const q = String(req.query.q || req.query.query || "").trim();
      if (!q) {
        return res.status(400).json({
          success: false,
          error: "Parameter 'q' is required"
        });
      }

      const feedUrl = "https://www.blogger.com/feeds/" + BLOG_ID + "/posts/default?alt=json&q=" + encodeURIComponent(q) + "&max-results=25";
      let data;
      try {
        data = await smartGetJson(feedUrl);
      } catch (err) {
        data = await smartGetJson(BASE_URL + "/feeds/posts/default?alt=json&q=" + encodeURIComponent(q) + "&max-results=25");
      }

      const entries = (data && data.feed && data.feed.entry) ? data.feed.entry : [];
      const results = [];

      for (let i = 0; i < entries.length; i++) {
        const post = entries[i];
        const rawTitle = (post.title && post.title.$t) ? post.title.$t : "Unknown Title";
        const content = (post.content && post.content.$t) ? post.content.$t : ((post.summary && post.summary.$t) ? post.summary.$t : "");
        const links = post.link || [];
        const altObj = links.find(function (l) { return l.rel === "alternate"; });
        const altLink = altObj ? altObj.href : null;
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
        results: results
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "MFlix search error: " + err.message
      });
    }
  }
};
