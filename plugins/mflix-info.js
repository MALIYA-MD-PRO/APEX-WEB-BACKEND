const axios = require("axios");

const BASE_URL = "https://www.mflixlk.com";
const TMDB_API_KEY = "d47254c07ef330e4b87b48d8d3cbd771";

function safeParseJsValue(jsCodeStr) {
  try {
    return new Function(`return (${jsCodeStr});`)();
  } catch {
    return null;
  }
}

module.exports = {
  name: "MFlix · Info & Metadata",
  category: "movie",
  method: "GET",
  path: "/api/v1/movies/mflix/info",
  handler: async (req, res) => {
    try {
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

      const pageRes = await axios.get(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
          "Referer": `${BASE_URL}/`
        },
        timeout: 15000
      });

      const html = pageRes.data;
      const tmdbMatch = html.match(/(movie|tv):(\d+)/i);
      if (!tmdbMatch) {
        return res.status(404).json({
          success: false,
          error: "Could not detect TMDB ID from this MFlix page"
        });
      }

      const type = tmdbMatch[1].toLowerCase();
      const tmdbId = tmdbMatch[2];

      // Check available episodes & subtitles count from post HTML
      let availableVideoCount = 0;
      const mflixDataMatch = html.match(/var\s+mflixData\s*=\s*(\[[\s\S]*?\]);/);
      if (mflixDataMatch) {
        const parsed = safeParseJsValue(mflixDataMatch[1]);
        if (Array.isArray(parsed)) {
          availableVideoCount = parsed.filter(i => i.gdrive && i.gdrive !== "HIDE").length;
        }
      }

      // Fetch full TMDB metadata
      const tmdbRes = await axios.get(
        `https://api.themoviedb.org/3/${type}/${tmdbId}?api_key=${TMDB_API_KEY}&append_to_response=credits,videos,release_dates,content_ratings`,
        { timeout: 15000 }
      );
      const d = tmdbRes.data;

      let certification = "NR";
      if (type === "movie" && d.release_dates?.results) {
        const us = d.release_dates.results.find(r => r.iso_3166_1 === "US");
        const kr = d.release_dates.results.find(r => r.iso_3166_1 === "KR");
        certification = us?.release_dates?.[0]?.certification || kr?.release_dates?.[0]?.certification || "NR";
      } else if (type === "tv" && d.content_ratings?.results) {
        const us = d.content_ratings.results.find(r => r.iso_3166_1 === "US");
        const kr = d.content_ratings.results.find(r => r.iso_3166_1 === "KR");
        certification = us?.rating || kr?.rating || "NR";
      }

      const network = type === "tv"
        ? (d.networks?.[0]?.name || null)
        : (d.production_companies?.[0]?.name || null);

      const runtimeVal = d.runtime || (d.episode_run_time?.length ? d.episode_run_time[0] : null);
      const trailerObj = d.videos?.results?.find(v => v.type === "Trailer" && v.site === "YouTube") || d.videos?.results?.[0];

      return res.json({
        success: true,
        type,
        tmdbId,
        postUrl: targetUrl,
        title: d.title || d.name,
        originalTitle: d.original_title || d.original_name || null,
        year: (d.release_date || d.first_air_date || "").split("-")[0] || null,
        releaseDate: d.release_date || d.first_air_date || null,
        rating: d.vote_average ? Number(d.vote_average.toFixed(1)) : null,
        votes: d.vote_count || 0,
        status: type === "movie" ? "Released" : (d.status === "Ended" || d.status === "Canceled" ? "Ended" : "Ongoing"),
        certification,
        language: (d.original_language || "").toUpperCase() || null,
        network,
        runtime: runtimeVal ? `${runtimeVal}m` : null,
        totalSeasons: d.number_of_seasons || 1,
        totalEpisodes: d.number_of_episodes || 1,
        availableGdriveLinks: availableVideoCount,
        genres: d.genres?.map(g => g.name) || [],
        poster: d.poster_path ? `https://image.tmdb.org/t/p/w500${d.poster_path}` : null,
        backdrop: d.backdrop_path ? `https://image.tmdb.org/t/p/original${d.backdrop_path}` : null,
        trailer: trailerObj?.key ? `https://www.youtube.com/watch?v=${trailerObj.key}` : null,
        overview: d.overview || null,
        cast: (d.credits?.cast || []).slice(0, 10).map(c => ({
          name: c.name,
          character: c.character || null,
          profile: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : null
        }))
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: "MFlix info error: " + err.message
      });
    }
  }
};
