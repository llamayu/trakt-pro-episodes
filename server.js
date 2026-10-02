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
        if (!backdrop) return null;

        return backdrop.image.startsWith('http')
            ? backdrop.image
            : `https://artworks.thetvdb.com/${backdrop.image.replace(/^\//, '')}`;
    } catch (err) {
        if (err.response?.status === 401 && !isRetry) {
            await getTvdbToken(true);
            return getTvdbBackdrop(tvdbId, true);
        }
        console.error(`TVDB backdrop fetch error for tvdbId ${tvdbId}:`, err.message);
        return null;
    }
}

async function getTmdbData(imdbId, season, episode) {
    try {
        const findRes = await axios.get(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`);
        if (!findRes.data.tv_results.length) return null;

        const tmdbShowId = findRes.data.tv_results[0].id;
        const epRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${season}/episode/${episode}?api_key=${TMDB_API_KEY}`);

        let backdropUrl = null;
        if (TVDB_API_KEY) {
            try {
                const extIdsRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/external_ids?api_key=${TMDB_API_KEY}`);
                if (extIdsRes.data.tvdb_id) {
                    backdropUrl = await getTvdbBackdrop(extIdsRes.data.tvdb_id);
                }
            } catch (error) {
                console.error(`TVDB backdrop fallback lookup failed for ${imdbId}:`, error.message);
            }
        }

        return {
            imageUrl: epRes.data.still_path
                ? `https://image.tmdb.org/t/p/original${epRes.data.still_path}`
                : backdropUrl,
            backdropUrl,
            airDate: epRes.data.air_date ? new Date(epRes.data.air_date) : null,
            runtime: epRes.data.runtime || null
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
