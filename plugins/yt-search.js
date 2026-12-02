const axios = require("axios");

const searchCache = new Map();
const CACHE_TTL = 30 * 60 * 1000;
const MAX_CACHE_ITEMS = 500;

const YT_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Origin": "https://www.youtube.com",
  "Referer": "https://www.youtube.com/"
};

const YT_CONTEXT = {
  client: {
    clientName: "WEB",
    clientVersion: "2.20260101.00.00",
    hl: "en",
    gl: "US"
  }
};

function extractVideos(contents, results, limit = 30) {
  let continuationToken = null;

  for (const section of contents) {
    if (section?.continuationItemRenderer) {
      continuationToken = section.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || null;
    }

    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const video = item?.videoRenderer;
      if (!video || !video.videoId) continue;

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

      if (results.length >= limit) break;
    }
    if (results.length >= limit) break;
  }

  return continuationToken;
}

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

      // 1st page (results ~20)
      const { data: firstData } = await axios.post(
        "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
        { context: YT_CONTEXT, query },
        { timeout: 10000, headers: YT_HEADERS }
      );

      const firstContents =
        firstData?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

      const results = [];
      const continuationToken = extractVideos(firstContents, results, 30);

      // 2nd page (ඉතුරු results ටික 30 වෙනකන් ගන්නවා)
      if (results.length < 30 && continuationToken) {
        const { data: nextData } = await axios.post(
          "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
          { context: YT_CONTEXT, continuation: continuationToken },
          { timeout: 10000, headers: YT_HEADERS }
        );

        const continuationItems =
          nextData?.onResponseReceivedCommands?.[0]?.appendContinuationItemsAction?.continuationItems || [];

        extractVideos(continuationItems, results, 30);
      }

      if (results.length > 0) {
        if (searchCache.size >= MAX_CACHE_ITEMS) {
          const oldestKey = searchCache.keys().next().value;
          searchCache.delete(oldestKey);
        }
        searchCache.set(cacheKey, { time: Date.now(), results });
      }

      res.json({ success: true, query, total: results.length, results });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
};
