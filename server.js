require('dotenv').config();
const express = require('express');
const axios = require('axios');
const sharp = require('sharp');

const app = express();
const port = process.env.PORT || 8000;

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TVDB_API_KEY = process.env.TVDB_API_KEY;

// --- API Helpers ---

let TVDB_TOKEN = null;
let tvdbTokenPromise = null;

async function getTvdbToken(forceRefresh = false) {
    if (!TVDB_API_KEY) return null;
    if (TVDB_TOKEN && !forceRefresh) return TVDB_TOKEN;
    if (tvdbTokenPromise) return tvdbTokenPromise;

    tvdbTokenPromise = (async () => {
        try {
            const res = await axios.post('https://api4.thetvdb.com/v4/login', { apikey: TVDB_API_KEY });
            TVDB_TOKEN = res.data.data.token;
            return TVDB_TOKEN;
        } catch (err) {
            console.error("Error fetching TVDB token:", err.message);
            return null;
        } finally {
            tvdbTokenPromise = null;
        }
    })();
    return tvdbTokenPromise;
}

async function getTvdbSeriesData(tvdbId, isRetry = false) {
    const token = await getTvdbToken();
    if (!token || !tvdbId) return null;

    try {
        const extRes = await axios.get(
            `https://api4.thetvdb.com/v4/series/${tvdbId}/extended?meta=episodes`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        return extRes.data?.data || null;
    } catch (err) {
        if (err.response?.status === 401 && !isRetry) {
            await getTvdbToken(true);
            return getTvdbSeriesData(tvdbId, true);
        }
        console.error(`TVDB series lookup failed for tvdbId ${tvdbId}:`, err.message);
        return null;
    }
}

function getTvdbImageUrl(image) {
    if (typeof image !== 'string' || !image) return null;
    return image.startsWith('http')
        ? image
        : `https://artworks.thetvdb.com/${image.replace(/^\//, '')}`;
}

async function getTvdbBackdrop(tvdbId, isRetry = false) {
    const token = await getTvdbToken();
    if (!token || !tvdbId) return null;

    try {
        const extRes = await axios.get(
            `https://api4.thetvdb.com/v4/series/${tvdbId}/extended?meta=artworks`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        const backdrop = extRes.data?.data?.artworks?.find(
            artwork => Number(artwork.type) === 3 && typeof artwork.image === 'string'
        );
        return getTvdbImageUrl(backdrop?.image);
    } catch (err) {
        if (err.response?.status === 401 && !isRetry) {
            await getTvdbToken(true);
            return getTvdbBackdrop(tvdbId, true);
        }
        console.error(`TVDB backdrop fetch error for tvdbId ${tvdbId}:`, err.message);
        return null;
    }
}

function getTvdbEpisode(seriesData, season, episode) {
    return seriesData?.episodes?.find(item =>
        Number(item.seasonNumber) === season &&
        (Number(item.number) === episode || Number(item.episodeNumber) === episode)
    ) || null;
}

function normalizeTitle(title) {
    return typeof title === 'string' ? title.normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim() : '';
}

function scoreMatchingEpisode(episodes, tvdbEpisode, requestedEpisode) {
    const targetTitle = normalizeTitle(tvdbEpisode.name);
    const titleMatches = targetTitle
        ? episodes.filter(item => normalizeTitle(item.name) === targetTitle)
        : [];
    if (titleMatches.length) {
        const titleAndDateMatches = titleMatches.filter(item => item.air_date === tvdbEpisode.aired);
        if (titleAndDateMatches.length === 1) return { episode: titleAndDateMatches[0], score: 3 };
        if (titleMatches.length === 1) return { episode: titleMatches[0], score: 2 };
        const titleAndNumberMatches = titleMatches.filter(item => item.episode_number === requestedEpisode);
        if (titleAndNumberMatches.length === 1) return { episode: titleAndNumberMatches[0], score: 2 };
        return null;
    }

    if (!tvdbEpisode.aired) return null;
    const dateMatches = episodes.filter(item => item.air_date === tvdbEpisode.aired);
    if (dateMatches.length === 1) return { episode: dateMatches[0], score: 1 };
    const dateAndNumberMatches = dateMatches.filter(item => item.episode_number === requestedEpisode);
    return dateAndNumberMatches.length === 1
        ? { episode: dateAndNumberMatches[0], score: 2 }
        : null;
}

async function findSplitTmdbEpisode(showName, originalTmdbId, tvdbEpisode, requestedEpisode) {
    if (!showName) return null;
    const searchRes = await axios.get('https://api.themoviedb.org/3/search/tv', {
        params: { api_key: TMDB_API_KEY, query: showName }
    });
    const matches = [];

    for (const candidate of searchRes.data.results || []) {
        if (candidate.id === originalTmdbId) continue;

        try {
            const seasonRes = await axios.get(
                `https://api.themoviedb.org/3/tv/${candidate.id}/season/1?api_key=${TMDB_API_KEY}`
            );
            const match = scoreMatchingEpisode(
                seasonRes.data.episodes || [],
                tvdbEpisode,
                requestedEpisode
            );
            if (match) matches.push(match);
        } catch (error) {
            if (error.response?.status !== 404) {
                console.error(`TMDB split-show lookup failed for ${candidate.id}:`, error.message);
            }
        }
    }

    if (!matches.length) return null;
    const bestScore = Math.max(...matches.map(match => match.score));
    const bestMatches = matches.filter(match => match.score === bestScore);
    return bestMatches.length === 1 ? bestMatches[0].episode : null;
}

async function getTmdbData(imdbId, season, episode) {
    try {
        const findRes = await axios.get(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`);
        if (!findRes.data.tv_results.length) return null;

        const showDetails = findRes.data.tv_results[0];
        const tmdbShowId = showDetails.id;
        let backdropUrl = showDetails.backdrop_path
            ? `https://image.tmdb.org/t/p/original${showDetails.backdrop_path}`
            : null;
        let tvdbId = null;
        if (TVDB_API_KEY) {
            try {
                const extIdsRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/external_ids?api_key=${TMDB_API_KEY}`);
                tvdbId = extIdsRes.data.tvdb_id;
                if (tvdbId) {
                    backdropUrl = await getTvdbBackdrop(tvdbId) || backdropUrl;
                }
            } catch (error) {
                console.error(`TVDB backdrop fallback lookup failed for ${imdbId}:`, error.message);
            }
        }

        let episodeData;
        let tvdbSeriesData = null;
        try {
            const epRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${season}/episode/${episode}?api_key=${TMDB_API_KEY}`);
            episodeData = epRes.data;
        } catch (error) {
            if (error.response?.status !== 404) throw error;

            if (tvdbId) {
                try {
                    tvdbSeriesData = await getTvdbSeriesData(tvdbId);
                    const tvdbEpisode = getTvdbEpisode(tvdbSeriesData, season, episode);
                    if (tvdbEpisode) {
                        episodeData = await findSplitTmdbEpisode(
                            showDetails.name || showDetails.original_name,
                            tmdbShowId,
                            tvdbEpisode,
                            episode
                        );
                    }
                } catch (fallbackError) {
                    console.error(`Split-season episode fallback failed for ${imdbId} S${season}E${episode}:`, fallbackError.message);
                }
            }
        }

        if (tvdbId && !tvdbSeriesData) {
            tvdbSeriesData = await getTvdbSeriesData(tvdbId);
        }

        const tvdbEpisode = getTvdbEpisode(tvdbSeriesData, season, episode);
        const episodeImageUrl = episodeData?.still_path
            ? `https://image.tmdb.org/t/p/original${episodeData.still_path}`
            : getTvdbImageUrl(tvdbEpisode?.image);

        return {
            imageUrl: episodeImageUrl || backdropUrl,
            backdropUrl,
            airDate: episodeData?.air_date ? new Date(episodeData.air_date) : null,
            runtime: episodeData?.runtime || null
        };
    } catch (error) {
        console.error(`TMDB lookup failed for ${imdbId} S${season}E${episode}:`, error.message);
        return null;
    }
}

// --- Image Processing ---

function buildSvgOverlay(width, height, content) {
    if (!content) return null;
    return Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
        <style>
            .font-sf { 
                font-family: 'SF Pro Display', sans-serif; 
                fill: white; 
                font-weight: 500; 
            }
            .text-main { font-size: 68px; }
        </style>
        <defs>
            <linearGradient id="tint" x1="0" y1="0" x2="0" y2="1">
                <stop offset="40%" stop-color="black" stop-opacity="0"/>
                <stop offset="100%" stop-color="black" stop-opacity="0.8"/>
            </linearGradient>
        </defs>
        <rect width="${width}" height="${height}" fill="url(#tint)"/>
        ${content}
    </svg>`);
}

async function createThumbnail(imageUrl, backdropUrl, tmdbData, showRuntime) {
    const CARD_WIDTH = 2000;
    const CARD_HEIGHT = 1125;
    const PADDING_X = 80;
    const now = new Date();

    let imageBuffer = null;
    const urlsToTry = [];
    if (imageUrl) urlsToTry.push(imageUrl);
    if (backdropUrl && backdropUrl !== imageUrl) urlsToTry.push(backdropUrl);

    for (const url of urlsToTry) {
        try {
            const response = await axios.get(url, { responseType: 'arraybuffer' });
            imageBuffer = Buffer.from(response.data, 'binary');
            break;
        } catch (error) {
            console.error(`Failed to fetch image from ${url}:`, error.message);
        }
    }

    if (!imageBuffer) {
        imageBuffer = await sharp({
            create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3, background: { r: 25, g: 25, b: 25 } }
        }).jpeg().toBuffer();
    }

    const baseBuffer = await sharp(imageBuffer)
        .resize({ width: CARD_WIDTH, height: CARD_HEIGHT, fit: 'cover', position: 'center' })
        .toBuffer();

    let overlayContent = '';
    const hasAired = tmdbData.airDate && tmdbData.airDate <= now;
    if (showRuntime && tmdbData.runtime && hasAired) {
        const totalMinutes = tmdbData.runtime;
        let runtimeText = '';

        if (totalMinutes >= 60) {
            const hours = Math.floor(totalMinutes / 60);
            const minutes = totalMinutes % 60;
            runtimeText = `${hours}h`;
            if (minutes > 0) runtimeText += ` ${minutes}m`;
        } else {
            runtimeText = `${totalMinutes}m`;
        }

        const textY = CARD_HEIGHT - 80;
        overlayContent = `<defs>
            <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="0" stdDeviation="5" flood-color="black" flood-opacity="1"/></filter>
        </defs>
        <text x="${PADDING_X}" y="${textY}" class="font-sf" style="font-size: 112px; font-weight: 600; fill: white; filter: url(#shadow);">${runtimeText}</text>`;
    }

    const overlaySvg = buildSvgOverlay(CARD_WIDTH, CARD_HEIGHT, overlayContent);
    if (!overlaySvg) return baseBuffer;

    return sharp(baseBuffer).composite([{ input: overlaySvg }]).jpeg({ quality: 90 }).toBuffer();
}

// --- Routing ---

async function handleThumbnailRequest(req, res, showRuntime) {
    const { imdb_id, filename } = req.params;
    const match = filename.match(/[sS](\d+)[eE](\d+)\.jpg/);
    if (!match) return res.status(400).send("Invalid filename");

    const season = parseInt(match[1], 10);
    const episode = parseInt(match[2], 10);

    try {
        const tmdb = await getTmdbData(imdb_id, season, episode);

        if (!tmdb) return res.status(404).send("Show not found");

        const finalImage = await createThumbnail(tmdb.imageUrl, tmdb.backdropUrl, tmdb, showRuntime);

        res.set('Content-Type', 'image/jpeg').send(finalImage);
    } catch (error) {
        console.error("Server Error:", error.message);
        res.status(500).send("Internal Server Error");
    }
}

app.get('/thumbnail/:imdb_id/:filename', (req, res) => handleThumbnailRequest(req, res, false));
app.get('/runtime/thumbnail/:imdb_id/:filename', (req, res) => handleThumbnailRequest(req, res, true));

app.listen(port, () => console.log(`Thumbnail server running on port ${port}`));
