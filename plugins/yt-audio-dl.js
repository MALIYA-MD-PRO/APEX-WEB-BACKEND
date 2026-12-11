
const axios = require("axios");
const crypto = require("crypto");
const yts = require("yt-search");

const SAVETUBE_KEY = Buffer.from(
  "C5D58EF67A7584E4A29F6C35BBC4EB12",
  "hex"
);

const api = axios.create({
  timeout: 20000,
  headers: {
    "Content-Type": "application/json",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    Origin: "https://ytshortdown.com",
    Referer: "https://ytshortdown.com/"
  }
});

function decryptSaveTube(encryptedData) {
  if (
    typeof encryptedData !== "string" ||
    !encryptedData.trim()
  ) {
    throw new Error(
      "SaveTube returned empty encrypted data. Its API may have changed."
    );
  }

  const rawBuffer = Buffer.from(
    encryptedData.replace(/\s/g, ""),
    "base64"
  );

  if (rawBuffer.length <= 16) {
    throw new Error("Invalid encrypted response from SaveTube");
  }

  const iv = rawBuffer.subarray(0, 16);
  const data = rawBuffer.subarray(16);

  const decipher = crypto.createDecipheriv(
    "aes-128-cbc",
    SAVETUBE_KEY,
    iv
  );

  const decrypted = Buffer.concat([
    decipher.update(data),
    decipher.final()
  ]).toString("utf8");

  return JSON.parse(decrypted);
}

async function getVideoUrl(query) {
  let targetUrl = query.trim();

  if (/^[a-zA-Z0-9_-]{11}$/.test(targetUrl)) {
    return `https://www.youtube.com/watch?v=${targetUrl}`;
  }

  if (!/^https?:\/\//i.test(targetUrl)) {
    const result = await yts(targetUrl);

    if (!result?.videos?.length) {
      throw new Error("No YouTube video found");
    }

    return result.videos[0].url;
  }

  const parsedUrl = new URL(targetUrl);

  const allowedHosts = [
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "www.youtube-nocookie.com"
  ];

  if (!allowedHosts.includes(parsedUrl.hostname)) {
    throw new Error("Invalid YouTube URL");
  }

  return targetUrl;
}

async function getSaveTubeCDN() {
  const response = await api.get(
    "https://media.savetube.vip/api/random-cdn"
  );

  const cdn = response.data?.cdn;

  if (
    typeof cdn !== "string" ||
    !/^[a-zA-Z0-9.-]+$/.test(cdn)
  ) {
    throw new Error("Could not acquire SaveTube CDN host");
  }

  return cdn;
}

module.exports = {
  name: "YouTube Audio DL",
  category: "media",
  method: "GET",
  path: "/api/v1/media/yt/audio",

  handler: async (req, res) => {
    try {
      const query = req.query.q || req.query.url;

      if (!query || typeof query !== "string") {
        return res.status(400).json({
          success: false,
          error: "Parameter 'q' or 'url' is required"
        });
      }

      // Get YouTube URL
      const targetUrl = await getVideoUrl(query);

      // Get CDN
      const cdnHost = await getSaveTubeCDN();

      // Get video information
      const infoRes = await api.post(
        `https://${cdnHost}/v2/info`,
        {
          url: targetUrl
        }
      );

      // Validate response before decrypting
      const encryptedData = infoRes.data?.data;

      if (!encryptedData) {
        console.error(
          "SaveTube info response:",
          infoRes.data
        );

        throw new Error(
          "SaveTube did not return encrypted data. The API may be unavailable or changed."
        );
      }

      // Decrypt video information
      const decrypted = decryptSaveTube(encryptedData);

      if (!decrypted?.id || !decrypted?.key) {
        throw new Error(
          "Invalid decrypted video information"
        );
      }

      // Generate audio download
      const dlRes = await api.post(
        `https://${cdnHost}/download`,
        {
          id: decrypted.id,
          key: decrypted.key,
          downloadType: "audio",
          quality: "128"
        }
      );

      const downloadUrl =
        dlRes.data?.data?.downloadUrl;

      if (
        dlRes.data?.status &&
        typeof downloadUrl === "string" &&
        downloadUrl.startsWith("https://")
      ) {
        return res.json({
          success: true,
          title: decrypted.title || "Unknown",
          videoId: decrypted.id,
          youtubeUrl: targetUrl,
          duration: decrypted.durationLabel || null,
          audioUrl: downloadUrl,
          bitrate: "128kbps",
          mimeType: "audio/mp4",
          expiresIn: 3600
        });
      }

      console.error(
        "SaveTube download response:",
        dlRes.data
      );

      throw new Error(
        "Audio download URL generation failed"
      );

    } catch (err) {
      console.error(
        "YouTube Audio DL Error:",
        err.response?.data || err.message
      );

      return res.status(500).json({
        success: false,
        error: err.message || "Internal server error"
      });
    }
  }
};
