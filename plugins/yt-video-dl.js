const axios = require("axios");
const yts = require("yt-search");

const CNV_HEADERS = {
  "Accept": "*/*",
  "Origin": "https://iframe.y2meta-uk.com",
  "Referer": "https://iframe.y2meta-uk.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
};

function extractVideoId(url) {
  const regex = /(?:youtube\.com\/(?:watch\?.*v=|embed\/|v\/|shorts\/)|youtu\.be\/)([\w-]{11})/;
  const match = url.match(regex);
  return match ? match[1] : null;
}

async function fetchCnvVideoLink(videoId, key, qualityValue) {
  try {
    const formData = new URLSearchParams();
    formData.append("link", `https://youtu.be/${videoId}`);
    formData.append("format", "mp4");
    formData.append("audioBitrate", "128");
    formData.append("videoQuality", String(qualityValue));
    formData.append("filenameStyle", "pretty");
    formData.append("vCodec", "h264");

    const res = await axios.post("https://cnv.cx/v2/converter", formData.toString(), {
      headers: {
        ...CNV_HEADERS,
        "Content-Type": "application/x-www-form-urlencoded",
        "key": key
      },
      timeout: 15000
    });

    if (res.data?.url) {
      return {
        quality: `${qualityValue}p`,
        filename: res.data.filename,
        url: res.data.url
      };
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
      if (!query) {
        return res.status(400).json({ success: false, error: "Parameter 'q' is required" });
      }

      let videoId = extractVideoId(query);
      let videoMeta = null;

      if (!videoId) {
        const s = await yts(query);
        if (!s?.videos?.length) {
          return res.status(404).json({ success: false, error: "No video found" });
        }
        videoMeta = s.videos[0];
        videoId = videoMeta.videoId;
      } else {
        try {
          videoMeta = await yts({ videoId });
        } catch (e) {}
      }

      const keyRes = await axios.get(`https://cnv.cx/v2/sanity/key?id=${videoId}`, {
        headers: {
          ...CNV_HEADERS,
          "Content-Type": "application/json"
        },
        timeout: 15000
      });

      const apiKey = keyRes.data?.key;
      if (!apiKey) {
        throw new Error("Could not acquire converter key");
      }

      // MP4 Qualities පමණක් resolve කිරීම
      const mp4Qualities = ["144", "240", "360", "480", "720", "1080"];
      const mp4Results = await Promise.all(
        mp4Qualities.map(q => fetchCnvVideoLink(videoId, apiKey, q))
      );

      res.json({
        success: true,
        creator: "Malindu Nadith",
        title: videoMeta?.title || "YouTube Video",
        videoId: videoId,
        duration: videoMeta?.timestamp || videoMeta?.duration?.timestamp || null,
        thumbnail: videoMeta?.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        requiredHeaders: {
          "Referer": "https://iframe.y2meta-uk.com/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        },
        downloads: mp4Results.filter(item => item !== null),
        expiresIn: 3600
      });

    } catch (err) {
      res.status(500).json({
        success: false,
        error: "YouTube MP4 resolve failed: " + err.message
      });
    }
  }
};
