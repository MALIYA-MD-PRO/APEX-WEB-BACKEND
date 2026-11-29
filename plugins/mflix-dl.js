const axios = require("axios");

const BLOG_ID = "4249735247950918917";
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

function vttToSrt(vttText) {
  const cleanText = String(vttText || "").replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const blocks = cleanText.split(/\n{2,}/);
  const srtBlocks = [];

  const watermarkText = [
    `<font color="#FFD700"><b>⚡ APEX API PRESENT ⚡</b></font>`,
    `<font color="#FFE600">POWERED BY MALIYA-MD | MADE BY MALIYA-MD</font>`
  ].join("\n");

  srtBlocks.push(`1\n00:00:01,000 --> 00:00:10,000\n${watermarkText}`);

  let counter = 2;

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith("WEBVTT") || trimmed.startsWith("NOTE")) continue;

    const lines = trimmed.split("\n");
    const timeLineIdx = lines.findIndex(line => line.includes("-->"));
    if (timeLineIdx === -1) continue;

    const srtTimeLine = lines[timeLineIdx].replace(
      /(\d{2}:\d{2}:\d{2})\.(\d{3})/g,
      "$1,$2"
    );

    const subtitleText = lines.slice(timeLineIdx + 1).join("\n").trim();
    if (subtitleText) {
      srtBlocks.push(`${counter}\n${srtTimeLine}\n${subtitleText}`);
      counter++;
    }
  }

  return srtBlocks.join("\n\n") + "\n";
}

async function fetchMflixPostHtml(targetUrl) {
  try {
    const { gotScraping } = await import("got-scraping");
    const res = await gotScraping({
      url: targetUrl,
      headerGeneratorOptions: {
        browsers: [{ name: "chrome", minVersion: 120 }],
        devices: ["desktop"],
        operatingSystems: ["windows"]
      },
      headers: { Referer: `${BASE_URL}/` },
      timeout: { request: 15000 }
    });
    if (res.statusCode === 200 && res.body) return res.body;
  } catch {}

  const pathname = new URL(targetUrl).pathname;
  const feedUrl = `https://www.blogger.com/feeds/${BLOG_ID}/posts/default?alt=json&path=${encodeURIComponent(pathname)}`;
  const feedRes = await axios.get(feedUrl, { timeout: 15000 });
  const entry = feedRes.data?.feed?.entry?.[0];
  if (entry?.content?.$t) return entry.content.$t;

  throw new Error("Unable to retrieve post content (403/Not Found)");
}

module.exports = {
  name: "MFlix · Direct DL & SRT Subtitles",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/dl",
  handler: async (req, res) => {
    try {
      // MODE 1: Direct .SRT Subtitle Download (?sub=<VTT_URL>&name=...)
      if (req.query.sub) {
        let vttUrl = String(req.query.sub).trim();
        try {
          vttUrl = decodeURIComponent(vttUrl);
        } catch {}

        const rawName = (req.query.name || "MFlix_Sinhala_Sub").trim();
        const safeFileName = `${rawName.replace(/[^a-zA-Z0-9._-\s]/g, "").replace(/\s+/g, "_")}.srt`;

        const subRes = await axios.get(vttUrl, {
          responseType: "text",
          timeout: 15000
        });

        const srtContent = vttToSrt(subRes.data);

        res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFileName}"`);
        return res.send(srtContent);
      }

      // MODE 2: Scrape All Episodes Direct GDrive Links + SRT Download Links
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

      const html = await fetchMflixPostHtml(targetUrl);

      let videoDownloads = [];
      const mflixDataMatch = html.match(/var\s+mflixData\s*=\s*(\[[\s\S]*?\]);/);
      if (mflixDataMatch) {
        const parsed = safeParseJsValue(mflixDataMatch[1]);
        if (Array.isArray(parsed)) videoDownloads = parsed;
      }

      let subtitleDownloads = [];
      const subWidgetMatch = html.match(/renderMFlixWidget\(\s*(\{[\s\S]*?\})\s*\);/);
      if (subWidgetMatch) {
        const parsedSub = safeParseJsValue(subWidgetMatch[1]);
        if (parsedSub && Array.isArray(parsedSub.files)) {
          subtitleDownloads = parsedSub.files;
        }
      }

      const episodesMap = new Map();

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
          sub: sub.url.trim(),
          name: sub.name || key
        });
        if (apiKey) subParams.set("api", apiKey);

        episodesMap.get(key).subtitles.push({
          name: `${sub.name} (.srt)`,
          language: "Sinhala",
          format: "srt",
          srtDownloadUrl: `${hostBase}/api/v1/movies/mflix/dl?${subParams.toString()}`
        });
      }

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
