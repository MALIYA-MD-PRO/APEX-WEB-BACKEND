const axios = require("axios");

const BLOG_ID = "4249735247950918917";
const BASE_URL = "https://www.mflixlk.com";

function safeParseJsValue(jsCodeStr) {
  try {
    return new Function("return (" + jsCodeStr + ");")();
  } catch (e) {
    return null;
  }
}

function parseSeasonEpisode(text, fallbackSeason) {
  const match = String(text || "").match(/S(\d+)\s*E(?:P)?(\d+)/i);
  if (match) {
    return {
      season: parseInt(match[1], 10),
      episode: parseInt(match[2], 10)
    };
  }
  const epOnly = String(text || "").match(/E(?:P)?(\d+)/i);
  return {
    season: parseInt(String(fallbackSeason || "1").replace(/\D/g, ""), 10) || 1,
    episode: epOnly ? parseInt(epOnly[1], 10) : 1
  };
}

function buildGdriveDirectLink(driveId) {
  if (!driveId || driveId === "HIDE") return null;
  return "https://drive.usercontent.google.com/download?id=" + driveId + "&export=download&authuser=0&confirm=t";
}

function timeToMs(t) {
  const parts = t.trim().split(/[:,]/);
  return (
    parseInt(parts[0], 10) * 3600000 +
    parseInt(parts[1], 10) * 60000 +
    parseInt(parts[2], 10) * 1000 +
    parseInt(parts[3], 10)
  );
}

function msToTime(ms) {
  const h = String(Math.floor(ms / 3600000)).padStart(2, "0");
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, "0");
  const mmm = String(ms % 1000).padStart(3, "0");
  return h + ":" + m + ":" + s + "," + mmm;
}

// VTT -> SRT Converter with Non-Destructive Yellow Watermark (00:00:01 - 00:00:10)
function vttToSrt(vttText) {
  const cleanText = String(vttText || "").replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const blocks = cleanText.split(/\n{2,}/);

  const watermarkText = [
    '<font color="#FFD700"><b>⚡ APEX API PRESENT ⚡</b></font>',
    '<font color="#FFE600">POWERED BY MALIYA-MD | MADE BY MALINDU NADITH</font>'
  ].join("\n");

  const WM_START = 1000;  // 00:00:01,000
  const WM_END = 10000;   // 00:00:10,000

  const rawCues = [];
  for (let i = 0; i < blocks.length; i++) {
    const trimmed = blocks[i].trim();
    if (!trimmed || trimmed.startsWith("WEBVTT") || trimmed.startsWith("NOTE")) continue;

    const lines = trimmed.split("\n");
    const timeLineIdx = lines.findIndex(function (line) { return line.includes("-->"); });
    if (timeLineIdx === -1) continue;

    const srtTimeLine = lines[timeLineIdx].replace(
      /(\d{2}:\d{2}:\d{2})\.(\d{3})/g,
      "$1,$2"
    );
    const timeMatch = srtTimeLine.match(/(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})/);
    if (!timeMatch) continue;

    const subtitleText = lines.slice(timeLineIdx + 1).join("\n").trim();
    if (!subtitleText) continue;

    rawCues.push({
      startMs: timeToMs(timeMatch[1]),
      endMs: timeToMs(timeMatch[2]),
      text: subtitleText
    });
  }

  const finalCues = [];
  let watermarkInserted = false;

  for (let i = 0; i < rawCues.length; i++) {
    const cue = rawCues[i];
    if (!watermarkInserted && cue.startMs < WM_END && cue.endMs > WM_START) {
      watermarkInserted = true;

      if (cue.startMs < WM_START) {
        finalCues.push({
          startMs: cue.startMs,
          endMs: WM_START,
          text: cue.text
        });
      }

      finalCues.push({
        startMs: WM_START,
        endMs: WM_END,
        text: watermarkText + "\n" + cue.text
      });

      if (cue.endMs > WM_END) {
        finalCues.push({
          startMs: WM_END,
          endMs: cue.endMs,
          text: cue.text
        });
      }
    } else {
      finalCues.push(cue);
    }
  }

  if (!watermarkInserted) {
    finalCues.unshift({
      startMs: WM_START,
      endMs: WM_END,
      text: watermarkText
    });
  }

  return (
    finalCues
      .map(function (c, idx) {
        return (idx + 1) + "\n" + msToTime(c.startMs) + " --> " + msToTime(c.endMs) + "\n" + c.text;
      })
      .join("\n\n") + "\n"
  );
}

async function fetchMflixPostHtml(targetUrl) {
  try {
    const dynamicImport = new Function('return import("got-scraping")');
    const mod = await dynamicImport();
    const res = await mod.gotScraping({
      url: targetUrl,
      headerGeneratorOptions: {
        browsers: [{ name: "chrome", minVersion: 120 }],
        devices: ["desktop"],
        operatingSystems: ["windows"]
      },
      headers: { Referer: BASE_URL + "/" },
      timeout: { request: 15000 }
    });
    if (res.statusCode === 200 && res.body) return res.body;
  } catch (e) {}

  const pathname = new URL(targetUrl).pathname;
  const feedUrl = "https://www.blogger.com/feeds/" + BLOG_ID + "/posts/default?alt=json&path=" + encodeURIComponent(pathname);
  const feedRes = await axios.get(feedUrl, { timeout: 15000 });
  const entry = feedRes.data && feedRes.data.feed && feedRes.data.feed.entry && feedRes.data.feed.entry[0];
  if (entry && entry.content && entry.content.$t) return entry.content.$t;

  throw new Error("Unable to retrieve post content (403/Not Found)");
}

module.exports = {
  name: "MFlix Direct DL & SRT Subtitles",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/dl",
  handler: async function (req, res) {
    try {
      // MODE 1: Direct .SRT Subtitle Download (?sub=<VTT_URL>&name=...)
      if (req.query.sub) {
        let vttUrl = String(req.query.sub).trim();
        try {
          vttUrl = decodeURIComponent(vttUrl);
        } catch (e) {}

        const rawName = String(req.query.name || "MFlix_Sinhala_Sub").trim();
        const safeFileName = rawName.replace(/[^a-zA-Z0-9._-\s]/g, "").replace(/\s+/g, "_") + ".srt";

        const subRes = await axios.get(vttUrl, {
          responseType: "text",
          timeout: 15000
        });

        const srtContent = vttToSrt(subRes.data);

        res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="' + safeFileName + '"');
        return res.send(srtContent);
      }

      // MODE 2: Scrape All Episodes Direct GDrive Links + SRT Download Links
      let targetUrl = String(req.query.url || "").trim();
      if (!targetUrl) {
        return res.status(400).json({
          success: false,
          error: "Parameter 'url' is required"
        });
      }

      try {
        targetUrl = decodeURIComponent(targetUrl);
      } catch (e) {}

      const apiKey =
        req.query.api ||
        req.headers["x-api-key"] ||
        String(req.headers.authorization || "").replace("Bearer ", "").trim();
      const hostBase = req.protocol + "://" + req.get("host");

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

      // 1. Group Direct GDrive Links
      for (let i = 0; i < videoDownloads.length; i++) {
        const item = videoDownloads[i];
        const gdriveDirectUrl = buildGdriveDirectLink(item.gdrive);
        if (!gdriveDirectUrl) continue;

        const parsedEp = parseSeasonEpisode(item.title, item.s);
        const key = "S" + String(parsedEp.season).padStart(2, "0") + "E" + String(parsedEp.episode).padStart(2, "0");

        if (!episodesMap.has(key)) {
          episodesMap.set(key, {
            episodeCode: key,
            season: parsedEp.season,
            episode: parsedEp.episode,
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

      // 2. Group Sinhala Subtitles pointing to this same /dl?sub=... route
      for (let i = 0; i < subtitleDownloads.length; i++) {
        const sub = subtitleDownloads[i];
        if (!sub.url) continue;

        const parsedEp = parseSeasonEpisode(sub.name, sub.s);
        const key = "S" + String(parsedEp.season).padStart(2, "0") + "E" + String(parsedEp.episode).padStart(2, "0");

        if (!episodesMap.has(key)) {
          episodesMap.set(key, {
            episodeCode: key,
            season: parsedEp.season,
            episode: parsedEp.episode,
            subtitles: [],
            downloads: []
          });
        }

        const subParams = new URLSearchParams({
          sub: String(sub.url).trim(),
          name: sub.name || key
        });
        if (apiKey) subParams.set("api", apiKey);

        episodesMap.get(key).subtitles.push({
          name: sub.name + " (.srt)",
          language: "Sinhala",
          format: "srt",
          srtDownloadUrl: hostBase + "/api/v1/movies/mflix/dl?" + subParams.toString()
        });
      }

      // 3. Sort Episodes in Order (Season -> Episode)
      const episodes = Array.from(episodesMap.values()).sort(function (a, b) {
        if (a.season !== b.season) return a.season - b.season;
        return a.episode - b.episode;
      });

      return res.json({
        success: true,
        postUrl: targetUrl,
        totalEpisodes: episodes.length,
        episodes: episodes
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "MFlix DL error: " + err.message
      });
    }
  }
};
