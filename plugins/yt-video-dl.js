const axios = require("axios");
const crypto = require("crypto");
const yts = require("yt-search");

const SAVETUBE_KEY = Buffer.from("C5D58EF67A7584E4A29F6C35BBC4EB12", "hex");
const FALLBACK_QUALITIES = ["144", "240", "360", "480", "720", "1080", "1440", "2160"];

function decryptSaveTube(encryptedData) {
  const rawBuffer = Buffer.from(encryptedData.replace(/\s/g, ""), "base64");
  const iv = rawBuffer.subarray(0, 16);
  const data = rawBuffer.subarray(16);
  const decipher = crypto.createDecipheriv("aes-128-cbc", SAVETUBE_KEY, iv);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf-8"));
}

// decrypted payload එකේ තියෙන සියලුම video qualities dynamic විදිහට ගැනීම
function extractVideoQualities(decrypted) {
  const found = new Set();

  const collectFromList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item) continue;
      if (typeof item === "string" || typeof item === "number") {
        const match = String(item).match(/\d{3,4}/);
        if (match) found.add(match[0]);
      } else if (typeof item === "object") {
        const rawQ = item.quality ?? item.resolution ?? item.height ?? item.label ?? item.name;
        const match = rawQ ? String(rawQ).match(/\d{3,4}/) : null;
        if (match) found.add(match[0]);
      }
    }
  };

  collectFromList(decrypted.qualities);
  collectFromList(decrypted.formats);
  collectFromList(decrypted.videos);
  collectFromList(decrypted.data?.qualities);
  collectFromList(decrypted.data?.formats);

  const list = found.size > 0 ? Array.from(found) : FALLBACK_QUALITIES;
  return list.sort((a, b) => Number(a) - Number(b));
}

async function fetchSaveTubeQualityUrl(cdnHost, videoId, downloadKey, quality, headers) {
  try {
    const dlRes = await axios.post(
      `https://${cdnHost}/download`,
      {
        id: videoId,
        key: downloadKey,
        downloadType: "video",
        quality: String(quality)
      },
      { headers, timeout: 15000 }
    );
    if (dlRes.data?.status && dlRes.data?.data?.downloadUrl) {
      return dlRes.data.data.downloadUrl;
    }
  } catch (e) {
    return null;
  }
  return null;
}

module.exports = {
  name: "YouTube Video DL (All Qualities)",
  category: "media",
  method: "GET",
  path: "/api/v1/media/yt/video",
  handler: async (req, res) => {
    try {
      const query = req.query.q;
      if (!query) return res.status(400).json({ success: false, error: "Parameter 'q' is required" });

      let targetUrl = query;
      if (!/(youtube\.com|youtu\.be)/i.test(query)) {
        const s = await yts(query);
        if (!s?.videos?.length) return res.status(404).json({ success: false, error: "No video found" });
        targetUrl = s.videos[0].url;
      }

      const headers = {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/155.0.0.0 Safari/537.36",
        Origin: "https://ytshortdown.com",
        Referer: "https://ytshortdown.com/"
      };

      const cdnRes = await axios.get("https://media.savetube.vip/api/random-cdn", { headers, timeout: 15000 });
      const cdnHost = cdnRes.data?.cdn;
      if (!cdnHost) throw new Error("Could not acquire SaveTube CDN host");

      const infoRes = await axios.post(`https://${cdnHost}/v2/info`, { url: targetUrl }, { headers, timeout: 20000 });
      const decrypted = decryptSaveTube(infoRes.data.data);
      const videoId = decrypted.id;
      const downloadKey = decrypted.key;

      // වීඩියෝවට අදාළ සියලුම qualities එකවර resolve කිරීම
      const qualities = extractVideoQualities(decrypted);
      const resolvedQualities = await Promise.all(
        qualities.map(async (q) => ({
          quality: `${q}p`,
          url: await fetchSaveTubeQualityUrl(cdnHost, videoId, downloadKey, q, headers)
        }))
      );

      res.json({
        success: true,
        title: decrypted.title,
        videoId: decrypted.id,
        duration: decrypted.durationLabel,
        thumbnail: decrypted.thumbnail,
        downloads: resolvedQualities.filter((item) => item.url !== null),
        expiresIn: 3600
      });
    } catch (err) {
      res.status(500).json({ success: false, error: "YouTube MP4 resolve failed: " + err.message });
    }
  }
};
