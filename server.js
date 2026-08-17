require('dotenv').config();
const express = require('express');
const axios = require('axios');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const app = express();
const port = process.env.PORT || 8000;

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TRAKT_CLIENT_ID = process.env.TRAKT_CLIENT_ID;
const TRAKT_CLIENT_SECRET = process.env.TRAKT_CLIENT_SECRET;
const TVDB_API_KEY = process.env.TVDB_API_KEY;

let TRAKT_ACCESS_TOKEN = process.env.TRAKT_ACCESS_TOKEN;
let TRAKT_REFRESH_TOKEN = process.env.TRAKT_REFRESH_TOKEN;

const tokenFilePath = path.join(__dirname, 'data', 'trakt_token.json');

function loadTraktTokens() {
    try {
        if (fs.existsSync(tokenFilePath)) {
            const data = JSON.parse(fs.readFileSync(tokenFilePath, 'utf8'));
            if (data.access_token) TRAKT_ACCESS_TOKEN = data.access_token;
            if (data.refresh_token) TRAKT_REFRESH_TOKEN = data.refresh_token;
        } else {
            const dir = path.dirname(tokenFilePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            saveTraktTokens(TRAKT_ACCESS_TOKEN, TRAKT_REFRESH_TOKEN);
        }
    } catch (err) {
        console.error("Error loading Trakt tokens:", err);
    }
}

function saveTraktTokens(access, refresh) {
    if (!access || !refresh) return;
    try {
        const data = { access_token: access, refresh_token: refresh };
        fs.writeFileSync(tokenFilePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        console.error("Error saving Trakt tokens:", err);
    }
}

loadTraktTokens();

let refreshPromise = null;

async function refreshTraktToken() {
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
        if (!TRAKT_REFRESH_TOKEN || !TRAKT_CLIENT_SECRET) {
            console.error("Missing TRAKT_REFRESH_TOKEN or TRAKT_CLIENT_SECRET. Cannot refresh token automatically.");
            throw new Error("Missing refresh token or client secret");
        }
        const body = {
            refresh_token: TRAKT_REFRESH_TOKEN,
            client_id: TRAKT_CLIENT_ID,
            client_secret: TRAKT_CLIENT_SECRET,
            redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
            grant_type: "refresh_token"
        };
        try {
            console.log("Refreshing Trakt token...");
            const res = await axios.post('https://api.trakt.tv/oauth/token', body);
            TRAKT_ACCESS_TOKEN = res.data.access_token;
            TRAKT_REFRESH_TOKEN = res.data.refresh_token;
            saveTraktTokens(TRAKT_ACCESS_TOKEN, TRAKT_REFRESH_TOKEN);
            console.log("Trakt token successfully refreshed!");
            return TRAKT_ACCESS_TOKEN;
        } catch (err) {
            console.error("Failed to refresh Trakt token:", err.response?.data || err.message);
            throw err;
        } finally {
            refreshPromise = null;
        }
    })();

    return refreshPromise;
}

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

async function getTvdbEpisodeImage(tvdbId, season, episode, isRetry = false) {
    const token = await getTvdbToken();
    if (!token || !tvdbId) return null;

    try {
        const extRes = await axios.get(`https://api4.thetvdb.com/v4/series/${tvdbId}/extended?meta=episodes`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (extRes.data?.data?.episodes) {
            const ep = extRes.data.data.episodes.find(e => e.seasonNumber === season && (e.number === episode || e.episodeNumber === episode));
            if (ep && ep.image) {
                return ep.image;
            }
        }
        return null;
    } catch (err) {
        if (err.response?.status === 401 && !isRetry) {
            await getTvdbToken(true);
            return getTvdbEpisodeImage(tvdbId, season, episode, true);
        }
        console.error(`TVDB fetch error for tvdbId ${tvdbId}:`, err.message);
        return null;
    }
}

async function getTmdbData(imdbId, season, episode) {
    try {
        const findRes = await axios.get(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`);
        if (!findRes.data.tv_results.length) return null;

        const showDetails = findRes.data.tv_results[0];
        const tmdbShowId = showDetails.id;
        const showBackdrop = showDetails.backdrop_path;

        const epRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${season}/episode/${episode}?api_key=${TMDB_API_KEY}`);

        let imageUrl = null;
        const backdropUrl = showBackdrop ? `https://image.tmdb.org/t/p/original${showBackdrop}` : null;

        if (epRes.data.still_path) {
            imageUrl = `https://image.tmdb.org/t/p/original${epRes.data.still_path}`;
        } else {
            let tvdbImageUrl = null;
            if (TVDB_API_KEY) {
                try {
                    const extIdsRes = await axios.get(`https://api.themoviedb.org/3/tv/${tmdbShowId}/external_ids?api_key=${TMDB_API_KEY}`);
                    if (extIdsRes.data.tvdb_id) {
                        tvdbImageUrl = await getTvdbEpisodeImage(extIdsRes.data.tvdb_id, season, episode);
                    }
                } catch (err) {
                    console.error("TVDB fallback error:", err.message);
                }
            }

            if (tvdbImageUrl) {
                if (!tvdbImageUrl.startsWith('http')) {
                    const cleanPath = tvdbImageUrl.replace(/^\//, '');
                    tvdbImageUrl = `https://artworks.thetvdb.com/${cleanPath.startsWith('banners/') ? '' : 'banners/'}${cleanPath}`;
                }
                imageUrl = tvdbImageUrl;
            } else if (showBackdrop) {
                imageUrl = backdropUrl;
            }
        }

        return {
            imageUrl: imageUrl,
            backdropUrl: backdropUrl,
            airDate: epRes.data.air_date ? new Date(epRes.data.air_date) : null,
            runtime: epRes.data.runtime || null
        };
    } catch (error) {
        return null;
    }
}

async function getTraktData(imdbId, season, episode, isRetry = false) {
    const headers = {
        "Content-Type": "application/json",
        "trakt-api-version": "2",
        "trakt-api-key": TRAKT_CLIENT_ID,
        "Authorization": `Bearer ${TRAKT_ACCESS_TOKEN}`
    };

    try {
        const [watchedRes, playbackRes, watchingRes] = await Promise.all([
            axios.get(`https://api.trakt.tv/shows/${imdbId}/progress/watched`, { headers }),
            axios.get("https://api.trakt.tv/sync/playback/episodes", { headers }),
            axios.get("https://api.trakt.tv/users/me/watching", { headers }).catch(() => ({ data: null }))
        ]);

        const data = watchedRes.data;

        const playback = playbackRes.data.find(item =>
            item.show?.ids?.imdb === imdbId && item.episode?.season === season && item.episode?.number === episode
        );

        let activeProgress = 0;
        const watching = watchingRes.data;
        if (watching && watching.type === 'episode' && watching.show?.ids?.imdb === imdbId && watching.episode?.season === season && watching.episode?.number === episode) {
            const startedAt = new Date(watching.started_at).getTime();
            const expiresAt = new Date(watching.expires_at).getTime();
            const now = new Date().getTime();

            if (expiresAt > startedAt && now >= startedAt) {
                activeProgress = ((now - startedAt) / (expiresAt - startedAt)) * 100;
                activeProgress = Math.max(1, Math.min(activeProgress, 99));
            } else {
                activeProgress = 5;
            }
        }

        const showHasPlayback = playbackRes.data.some(item => item.show?.ids?.imdb === imdbId);
        const isWatchingShow = watching && watching.type === 'episode' && watching.show?.ids?.imdb === imdbId;
        const hasStartedShow = (data.aired > 0 && data.completed > 0) || showHasPlayback || isWatchingShow;
        const isWatched = data.seasons?.find(s => s.number === season)?.episodes?.find(e => e.number === episode)?.completed;
        const isLastWatched = data.last_episode && data.last_episode.season === season && data.last_episode.number === episode;
        const nextEp = data.next_episode;

        let nextEpisodeLabel = "Next Episode";
        const lastWatchedAt = data.last_watched_at ? new Date(data.last_watched_at) : null;
        const nextAirDate = nextEp?.first_aired ? new Date(nextEp.first_aired) : null;

        const isNewRelease = lastWatchedAt && nextAirDate && nextAirDate > lastWatchedAt;
        const isSeasonPremiere = episode === 1 && season > 1;

        if (isSeasonPremiere) {
            nextEpisodeLabel = isNewRelease ? "New Season" : "Next Season";
        } else {
            nextEpisodeLabel = isNewRelease ? "New Episode" : "Next Episode";
        }

        // LOGIC UPGRADE: Calendar-aware "Coming Soon" & Exact Time Check
        let comingSoonText = null;
        const isThisNextEpisode = nextEp && nextEp.season === season && nextEp.number === episode;

        if (hasStartedShow && nextAirDate) {
            const now = new Date();
            if (nextAirDate > now) {
                // Apply countdown to BOTH the last watched card AND the upcoming un-aired card
                if (isLastWatched || isThisNextEpisode) {
                    const isToday = now.toLocaleDateString() === nextAirDate.toLocaleDateString();

                    const tomorrow = new Date(now);
                    tomorrow.setDate(tomorrow.getDate() + 1);
                    const isTomorrow = tomorrow.toLocaleDateString() === nextAirDate.toLocaleDateString();

                    if (isToday) {
                        const timeString = nextAirDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
                        comingSoonText = `Coming ${timeString}`;
                    } else if (isTomorrow) {
                        comingSoonText = "Coming Tomorrow";
                    } else {
                        const diffTime = nextAirDate.getTime() - now.getTime();
                        const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
                        if (diffDays <= 7) {
                            const day = nextAirDate.toLocaleDateString('en-US', { weekday: 'long' });
                            comingSoonText = `Coming ${day}`;
                        } else {
                            const exactDate = nextAirDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
                            comingSoonText = `Coming ${exactDate}`;
                        }
                    }
                }
            }
        }

        let finalProgress = 0;
        if (activeProgress > 0) {
            finalProgress = activeProgress;
        } else if (playback) {
            finalProgress = parseFloat(playback.progress);
        } else if (isWatched) {
            finalProgress = 100;
        }

        return {
            progress: finalProgress,
            isNext: isThisNextEpisode,
            comingSoonText,
            nextEpisodeLabel,
            hasStartedShow,
            nextSeasonNum: nextEp?.season,
            nextEpisodeNum: nextEp?.number,
            nextAirDate: nextAirDate ? nextAirDate.toISOString() : null // Passed to override TMDB
        };
    } catch (error) {
        if (error.response && error.response.status === 401 && !isRetry) {
            try {
                await refreshTraktToken();
                return getTraktData(imdbId, season, episode, true);
            } catch (refreshErr) {
                // Ignore refresh error here and return defaults
            }
        }
        return { progress: 0, isNext: false, comingSoonText: null, nextEpisodeLabel: "Next Episode", hasStartedShow: false, nextAirDate: null };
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

async function createThumbnail(imageUrl, backdropUrl, season, episode, traktStatus, tmdbData) {
    const { progress, isNext, comingSoonText, nextEpisodeLabel, hasStartedShow, nextSeasonNum, nextEpisodeNum, nextAirDate } = traktStatus;
    const CARD_WIDTH = 2000;
    const CARD_HEIGHT = 1125;
    const PADDING_X = 80;
    const BAR_WIDTH = CARD_WIDTH - (PADDING_X * 2);
    const now = new Date();

    let imageBuffer = null;
    const urlsToTry = [];
    if (imageUrl) urlsToTry.push(imageUrl);
    if (backdropUrl && backdropUrl !== imageUrl) urlsToTry.push(backdropUrl);

    for (const url of urlsToTry) {
        try {
            const response = await axios.get(url, { responseType: 'arraybuffer' });
            imageBuffer = Buffer.from(response.data, 'binary');
            break; // Stop at the first image that successfully downloads
        } catch (e) {
            console.error(`Failed to fetch image from ${url}:`, e.message);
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

    // LOGIC UPGRADE: Trakt Time Override
    const traktNextAirDate = nextAirDate ? new Date(nextAirDate) : null;
    let hasAired = tmdbData.airDate && tmdbData.airDate <= now;

    // If we are looking at the Next Episode, strictly trust Trakt's timestamp, not TMDB's day-level date
    if (isNext && traktNextAirDate) {
        hasAired = traktNextAirDate <= now;
    }

    let overlayContent = "";

    if (hasStartedShow) {
        if (progress > 0 && progress < 100 && hasAired) {
            // CONTINUE WATCHING
            overlayContent = `
                <text x="${PADDING_X}" y="990" class="font-sf text-main">Continue • S${season}, E${episode}</text>
                <rect x="${PADDING_X}" y="1040" width="${BAR_WIDTH}" height="20" rx="10" ry="10" fill="rgba(255,255,255,0.3)" />
                <rect x="${PADDING_X}" y="1040" width="${BAR_WIDTH * (progress / 100)}" height="20" rx="10" ry="10" fill="white" />`;
        } else if (progress === 0 && isNext && hasAired) {
            // NEXT EPISODE / NEW EPISODE / NEW SEASON
            overlayContent = `
                <text x="${PADDING_X}" y="990" class="font-sf text-main">${nextEpisodeLabel}</text>
                <text x="${PADDING_X}" y="1072" class="font-sf text-main">Season ${season}, Episode ${episode}</text>`;
        } else if (comingSoonText) {
            // COMING SOON (Both Previous Episode and Un-aired Next Episode)
            const targetSeason = nextSeasonNum !== undefined ? nextSeasonNum : season;
            const targetEpisode = nextEpisodeNum !== undefined ? nextEpisodeNum : episode + 1;

            overlayContent = `
                <text x="${PADDING_X}" y="990" class="font-sf text-main">${comingSoonText}</text>
                <text x="${PADDING_X}" y="1072" class="font-sf text-main">Season ${targetSeason}, Episode ${targetEpisode}</text>`;
        }
    }

    if (overlayContent === "" && tmdbData.runtime && hasAired) {
        const totalMinutes = tmdbData.runtime;
        let runtimeText = '';

        if (totalMinutes >= 60) {
            const hours = Math.floor(totalMinutes / 60);
            const minutes = totalMinutes % 60;
            runtimeText = `${hours}h`;
            if (minutes > 0) {
                runtimeText += ` ${minutes}m`;
            }
        } else {
            runtimeText = `${totalMinutes}m`;
        }

        const newFontSize = 112; // 102 * 1.1
        const textY = CARD_HEIGHT - 80; // Position from bottom

        overlayContent = `<defs>
            <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="0" stdDeviation="5" flood-color="black" flood-opacity="1"/></filter>
        </defs>
        <text x="${PADDING_X}" y="${textY}" class="font-sf" style="font-size: ${newFontSize}px; font-weight: 600; fill: white; filter: url(#shadow);">${runtimeText}</text>`;
    }

    const overlaySvg = buildSvgOverlay(CARD_WIDTH, CARD_HEIGHT, overlayContent);
    if (!overlaySvg) return baseBuffer;

    return await sharp(baseBuffer).composite([{ input: overlaySvg }]).jpeg({ quality: 90 }).toBuffer();
}

// --- Routing ---

app.get('/thumbnail/:imdb_id/:filename', async (req, res) => {
    const { imdb_id, filename } = req.params;
    const match = filename.match(/[sS](\d+)[eE](\d+)\.jpg/);
    if (!match) return res.status(400).send("Invalid filename");

    const season = parseInt(match[1], 10);
    const episode = parseInt(match[2], 10);

    try {
        const [tmdb, trakt] = await Promise.all([
            getTmdbData(imdb_id, season, episode),
            getTraktData(imdb_id, season, episode)
        ]);

        if (!tmdb) return res.status(404).send("Show not found");

        const finalImage = await createThumbnail(tmdb.imageUrl, tmdb.backdropUrl, season, episode, trakt, tmdb);

        res.set('Content-Type', 'image/jpeg').send(finalImage);
    } catch (error) {
        console.error("Server Error:", error.message);
        res.status(500).send("Internal Server Error");
    }
});

app.listen(port, () => console.log(`Thumbnail server running on port ${port}`));
