/**
 * Universal Music Source Plugin for Audion
 * Aggregates multiple music sources with smart fallback
 *
 * Sources (in priority order):
 * 1. Monochrome (Qobuz Hi-Res -> Tidal Hi-Res -> Tidal FLAC)
 * 2. Hi-Fi API instances (Tidal)
 * 3. Ultramax (Deezer with ARL)
 * 4. Qobuz proxies
 */

(function() {
    'use strict';

    const DEFAULT_CONFIG = {
        sourcePriority: {
            'monochrome': 40,
            'hifi-api': 30,
            'ultramax': 20,
            'qobuz': 10
        },
        endpoints: {
            monochrome: [
                'https://api.monochrome.tf',
                'https://monochrome-api.samidy.com'
            ],
            // Render-hosted hifi-api forks with a live Tidal upstream. Free tier,
            // so they sleep when idle and the first request can be slow.
            hifiApi: [
                'https://hifi-api-w9y8.onrender.com',
                'https://hifi-api-bffw.onrender.com'
            ],
            ultramax: [],
            qobuz: []
        },
        quality: {
            monochrome: 'LOSSLESS',
            hifiApi: 'LOSSLESS',
            ultramax: 'FLAC',
            qobuz: 27
        },
        cache: {
            searchResults: 300,
            streamUrls: 3600,
            metadata: 86400
        },
        rateLimit: {
            maxRequestsPerMinute: 60
        }
    };

    // Hosts that shipped as defaults but are no longer usable. They are stripped
    // from persisted settings too, so an earlier install does not keep timing
    // out on them. Re-adding one by hand still works.
    //   NXDOMAIN: geeked.wtf, katze/hund.qqdl.site, triton.squid.wtf, spotisaver
    //   Cloudflare bot challenge (never returns JSON): wolf/maus/vogel.qqdl.site
    const RETIRED_ENDPOINTS = [
        'https://triton.squid.wtf',
        'https://hifi.geeked.wtf',
        'https://wolf.qqdl.site',
        'https://maus.qqdl.site',
        'https://vogel.qqdl.site',
        'https://katze.qqdl.site',
        'https://hund.qqdl.site',
        'https://hifi-one.spotisaver.net'
    ];

    // How long a probed-good endpoint is reused before being re-checked.
    const ENDPOINT_CACHE_MS = 60000;

    // api.storage only exists when storage:local is granted. Falling back to
    // memory keeps search working instead of failing the whole plugin.
    function createMemoryStorage() {
        const map = new Map();
        return {
            get: async key => (map.has(key) ? map.get(key) : null),
            set: async (key, value) => { map.set(key, value); },
            isFallback: true
        };
    }

    class PluginCache {
        constructor(storage, ttlConfig) {
            this.api = { storage };
            this.ttl = ttlConfig;
            this.prefix = 'ums_cache_';
        }

        categoryFor(key) {
            if (key.startsWith('stream_')) return 'streamUrls';
            if (key.includes('search')) return 'searchResults';
            return 'metadata';
        }

        async get(key) {
            try {
                const cached = await this.api.storage.get(this.prefix + key);
                if (cached) {
                    const { value, timestamp } = JSON.parse(cached);
                    const age = Date.now() - timestamp;
                    const maxAge = this.ttl[this.categoryFor(key)] || 300;
                    if (age < maxAge * 1000) {
                        return value;
                    }
                }
            } catch (e) {
                console.warn('Cache read error:', e);
            }
            return null;
        }

        async set(key, value) {
            try {
                const cacheEntry = {
                    value: value,
                    timestamp: Date.now()
                };
                await this.api.storage.set(this.prefix + key, JSON.stringify(cacheEntry));
                await this.trackKey(key);
            } catch (e) {
                console.warn('Cache write error:', e);
            }
        }

        async trackKey(key) {
            const indexKey = this.prefix + 'cache_keys';
            const existing = await this.api.storage.get(indexKey);
            let keys = [];
            if (existing) {
                try {
                    keys = JSON.parse(existing);
                } catch (e) {
                    keys = [];
                }
            }
            if (!keys.includes(key)) {
                keys.push(key);
                await this.api.storage.set(indexKey, JSON.stringify(keys));
            }
        }

        async clear() {
            // The plugin storage API only exposes get/set, so entries are
            // blanked rather than deleted; get() treats an empty value as a miss.
            try {
                const keys = await this.api.storage.get(this.prefix + 'cache_keys');
                if (keys) {
                    const keyList = JSON.parse(keys);
                    for (const key of keyList) {
                        await this.api.storage.set(this.prefix + key, '');
                    }
                    await this.api.storage.set(this.prefix + 'cache_keys', '[]');
                }
            } catch (e) {
                console.warn('Cache clear error:', e);
            }
        }
    }

    class RateLimiter {
        constructor(maxPerMinute = 60) {
            this.maxPerMinute = maxPerMinute;
            this.queue = [];
        }

        async wait() {
            const now = Date.now();
            this.queue = this.queue.filter(timestamp => now - timestamp < 60000);
            if (this.queue.length >= this.maxPerMinute) {
                const oldest = this.queue[0];
                const waitTime = 60000 - (now - oldest);
                if (waitTime > 0) {
                    await new Promise(resolve => setTimeout(resolve, waitTime));
                    this.queue.shift();
                }
            }
            this.queue.push(now);
        }
    }

    class SourceManager {
        constructor(api, config, storage) {
            this.api = api;
            this.config = config;
            this.storage = storage || createMemoryStorage();
            this.cache = new PluginCache(this.storage, config.cache);
            this.rateLimiter = new RateLimiter(config.rateLimit.maxRequestsPerMinute);
            this.activeEndpoints = {};
            // Avoids re-probing every endpoint on each search and stream call.
            this.endpointCache = {};
        }

        async init() {
            this.activeEndpoints = {
                monochrome: [...this.config.endpoints.monochrome],
                hifiApi: [...this.config.endpoints.hifiApi],
                ultramax: [...this.config.endpoints.ultramax],
                qobuz: [...this.config.endpoints.qobuz]
            };
            const savedEndpoints = await this.storage.get('ums_endpoints');
            if (savedEndpoints) {
                try {
                    const parsed = JSON.parse(savedEndpoints);
                    let pruned = false;
                    Object.keys(parsed).forEach(source => {
                        if (!Array.isArray(parsed[source])) return;
                        const kept = parsed[source].filter(url => {
                            const dead = RETIRED_ENDPOINTS.includes(url.replace(/\/$/, ''));
                            if (dead) pruned = true;
                            return !dead;
                        });
                        if (kept.length > 0) {
                            this.activeEndpoints[source] = kept;
                        } else if (parsed[source].length > 0) {
                            this.activeEndpoints[source] = [];
                        }
                    });
                    if (pruned) {
                        console.log('Removed retired endpoints from saved settings');
                        await this.saveEndpoints();
                    }
                } catch (e) {
                    console.warn('Failed to parse saved endpoints:', e);
                }
            }
        }

        async saveEndpoints() {
            await this.storage.set('ums_endpoints', JSON.stringify(this.activeEndpoints));
        }

        async addEndpoint(source, url) {
            const key = this.endpointKey(source);
            this.endpointCache = {};
            if (!this.activeEndpoints[key]) {
                this.activeEndpoints[key] = [];
            }
            if (!this.activeEndpoints[key].includes(url)) {
                this.activeEndpoints[key].push(url);
                await this.saveEndpoints();
            }
        }

        async removeEndpoint(source, url) {
            const key = this.endpointKey(source);
            this.endpointCache = {};
            if (this.activeEndpoints[key]) {
                this.activeEndpoints[key] = this.activeEndpoints[key].filter(u => u !== url);
                await this.saveEndpoints();
            }
        }

        // sourcePriority uses 'hifi-api'; the endpoint map uses 'hifiApi'.
        endpointKey(source) {
            return source === 'hifi-api' ? 'hifiApi' : source;
        }

        async getWorkingEndpoint(source) {
            const key = this.endpointKey(source);
            const endpoints = this.activeEndpoints[key] || [];
            if (endpoints.length === 0) return null;

            const cached = this.endpointCache[key];
            if (cached && Date.now() - cached.at < ENDPOINT_CACHE_MS) {
                return cached.url;
            }

            // Fast pass first; if nothing answers, retry patiently, since a
            // sleeping free-tier host can take half a minute to wake up.
            for (const timeout of [3000, 25000]) {
                for (const endpoint of endpoints) {
                    try {
                        const testUrl = endpoint.endsWith('/') ? endpoint : endpoint + '/';
                        const response = await this.makeRequest(testUrl, { method: 'GET' }, null, timeout);
                        if (response.ok) {
                            this.endpointCache[key] = { url: endpoint, at: Date.now() };
                            return endpoint;
                        }
                    } catch (e) {
                        continue;
                    }
                }
            }
            return null;
        }

        async makeRequest(url, options = {}, cacheKey = null, timeout = 10000) {
            await this.rateLimiter.wait();
            if (cacheKey) {
                const cached = await this.cache.get(cacheKey);
                if (cached !== null) {
                    return new Response(JSON.stringify(cached), {
                        ok: true,
                        status: 200,
                        json: async () => cached
                    });
                }
            }
            try {
                // api.fetch proxies through the backend and ignores AbortSignal,
                // so the timeout has to be enforced by racing it.
                let timeoutId;
                const response = await Promise.race([
                    this.api.fetch(url, options),
                    new Promise((_, reject) => {
                        timeoutId = setTimeout(
                            () => reject(new Error(`Request timed out after ${timeout}ms`)),
                            timeout
                        );
                    })
                ]);
                clearTimeout(timeoutId);
                if (cacheKey && response.ok) {
                    // api.fetch returns a plain object, not a real Response, so
                    // there is no clone(); json() re-parses a buffered string.
                    const data = await response.json();
                    await this.cache.set(cacheKey, data);
                }
                return response;
            } catch (e) {
                console.error('Request failed:', url, e);
                throw e;
            }
        }

        async search(query, limit = 10) {
            const cacheKey = `search_${query}_${limit}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;

            const results = [];
            const seenIds = new Set();
            const sources = Object.entries(this.config.sourcePriority)
                .sort((a, b) => b[1] - a[1])
                .map(([source]) => source);

            for (const source of sources) {
                try {
                    const sourceResults = await this.searchSource(source, query, limit);
                    if (sourceResults && sourceResults.length > 0) {
                        for (const result of sourceResults) {
                            const resultId = this.getResultId(result, source);
                            if (resultId && !seenIds.has(resultId)) {
                                seenIds.add(resultId);
                                results.push({
                                    ...result,
                                    source: source,
                                    sourcePriority: this.config.sourcePriority[source]
                                });
                            }
                        }
                    }
                } catch (e) {
                    console.warn(`Search failed for ${source}:`, e.message);
                    continue;
                }
                if (results.length >= limit) break;
            }

            results.sort((a, b) => {
                if (a.sourcePriority !== b.sourcePriority) {
                    return b.sourcePriority - a.sourcePriority;
                }
                return (b.score || 0) - (a.score || 0);
            });

            await this.cache.set(cacheKey, results.slice(0, limit));
            return results.slice(0, limit);
        }

        async searchSource(source, query, limit) {
            const endpoint = await this.getWorkingEndpoint(source);
            if (!endpoint) return [];
            const cacheKey = `search_${source}_${query}_${limit}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;

            try {
                let results = [];
                switch (source) {
                    case 'monochrome':
                        results = await this.searchMonochrome(endpoint, query, limit);
                        break;
                    case 'hifi-api':
                        results = await this.searchHifiApi(endpoint, query, limit);
                        break;
                    case 'ultramax':
                        results = await this.searchUltramax(endpoint, query, limit);
                        break;
                    case 'qobuz':
                        results = await this.searchQobuz(endpoint, query, limit);
                        break;
                    default:
                        return [];
                }
                await this.cache.set(cacheKey, results);
                return results;
            } catch (e) {
                console.warn(`Search ${source} failed:`, e);
                return [];
            }
        }

        // Tidal cover fields are bare UUIDs, not URLs.
        tidalCoverUrl(cover) {
            if (!cover || typeof cover !== 'string') return null;
            if (cover.startsWith('http')) return cover;
            return `https://resources.tidal.com/images/${cover.replace(/-/g, '/')}/320x320.jpg`;
        }

        // Both Monochrome hosts and the qqdl/squid instances run hifi-api,
        // which answers /search/?s=<query> with { data: { items: [...] } }.
        parseHifiItems(data, sourceType) {
            const items = data?.data?.items;
            if (!Array.isArray(items)) return [];
            return items.map(item => ({
                id: item.id,
                title: item.title,
                artist: item.artist?.name || item.artists?.[0]?.name || 'Unknown',
                album: item.album?.title || 'Unknown',
                duration: item.duration,
                cover: this.tidalCoverUrl(item.album?.cover),
                isrc: item.isrc || null,
                type: 'track',
                sourceId: item.id,
                sourceType: sourceType
            }));
        }

        async searchHifiCompatible(endpoint, query, limit, sourceType, cachePrefix) {
            const url = `${endpoint}/search/?s=${encodeURIComponent(query)}&limit=${limit}`;
            const response = await this.makeRequest(url, {}, `${cachePrefix}_${query}_${limit}`);
            if (!response.ok) throw new Error(`${sourceType} search failed: ${response.status}`);
            const data = await response.json();
            return this.parseHifiItems(data, sourceType).slice(0, limit);
        }

        async searchMonochrome(endpoint, query, limit) {
            return this.searchHifiCompatible(endpoint, query, limit, 'monochrome', 'monochrome_search');
        }

        async searchHifiApi(endpoint, query, limit) {
            return this.searchHifiCompatible(endpoint, query, limit, 'tidal', 'hifi_search');
        }

        async searchUltramax(endpoint, query, limit) {
            const url = `${endpoint}/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
            const response = await this.makeRequest(url, {}, `ultramax_search_${query}_${limit}`);
            if (!response.ok) throw new Error(`Ultramax search failed: ${response.status}`);
            const data = await response.json();
            if (data.data && Array.isArray(data.data)) {
                return data.data.map(track => ({
                    id: track.id,
                    title: track.title,
                    artist: track.artist?.name || 'Unknown',
                    album: track.album?.title || 'Unknown',
                    duration: track.duration,
                    cover: track.album?.cover,
                    type: 'track',
                    sourceId: track.id,
                    sourceType: 'deezer'
                }));
            }
            return [];
        }

        async searchQobuz(endpoint, query, limit) {
            const url = `${endpoint}/search?q=${encodeURIComponent(query)}&limit=${limit}`;
            const response = await this.makeRequest(url, {}, `qobuz_search_${query}_${limit}`);
            if (!response.ok) throw new Error(`Qobuz search failed: ${response.status}`);
            const data = await response.json();
            if (data.tracks && data.tracks.items) {
                return data.tracks.items.map(track => ({
                    id: track.id,
                    title: track.title,
                    artist: track.artist?.name || 'Unknown',
                    album: track.album?.title || 'Unknown',
                    duration: track.duration,
                    cover: track.album?.image,
                    type: 'track',
                    sourceId: track.id,
                    sourceType: 'qobuz'
                }));
            }
            return [];
        }

        getResultId(result, source) {
            if (result.id) return `${source}_${result.id}`;
            if (result.sourceId) return `${source}_${result.sourceId}`;
            return null;
        }

        normalizeSource(source) {
            const aliases = {
                tidal: 'hifi-api',
                deezer: 'ultramax',
                spotify: 'hifi-api'
            };
            return aliases[source] || source;
        }

        async resolveStream(rawSource, trackId, options = {}) {
            const source = this.normalizeSource(rawSource);
            const qualityKey = source === 'hifi-api' ? 'hifiApi' : source;
            const quality = options.quality || this.config.quality[qualityKey];
            try {
                const endpoint = await this.getWorkingEndpoint(source);
                if (!endpoint) return null;
                let streamUrl;
                switch (source) {
                    case 'monochrome':
                        streamUrl = await this.resolveMonochromeStream(endpoint, trackId, quality);
                        break;
                    case 'hifi-api':
                        streamUrl = await this.resolveHifiApiStream(endpoint, trackId, quality);
                        break;
                    case 'ultramax':
                        streamUrl = await this.resolveUltramaxStream(endpoint, trackId, quality);
                        break;
                    case 'qobuz':
                        streamUrl = await this.resolveQobuzStream(endpoint, trackId, quality);
                        break;
                    default:
                        return null;
                }
                return streamUrl;
            } catch (e) {
                console.warn(`Stream resolution failed for ${source}:${trackId}:`, e.message);
                return null;
            }
        }

        decodeBase64(value) {
            if (typeof atob === 'function') return atob(value);
            return Buffer.from(value, 'base64').toString('binary');
        }

        // hifi-api returns the stream inside a base64 manifest. The BTS variant
        // decodes to JSON holding a direct FLAC/AAC URL; the Hi-Res variant is a
        // DASH manifest, which an <audio> element cannot play.
        extractManifestUrl(payload) {
            if (!payload || !payload.manifest) return null;
            if (payload.manifestMimeType !== 'application/vnd.tidal.bts') return null;
            try {
                const manifest = JSON.parse(this.decodeBase64(payload.manifest));
                return manifest.urls?.[0] || null;
            } catch (e) {
                console.warn('Failed to decode hifi-api manifest:', e);
                return null;
            }
        }

        async resolveHifiCompatibleStream(endpoint, trackId, quality, cacheKey, label) {
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;

            // HI_RES_LOSSLESS answers with DASH, so fall back to the directly
            // playable LOSSLESS manifest when the preferred quality yields none.
            const qualities = [quality];
            if (quality !== 'LOSSLESS') qualities.push('LOSSLESS');

            let lastStatus = null;
            for (const q of qualities) {
                const url = `${endpoint}/track/?id=${trackId}&quality=${q}`;
                const response = await this.makeRequest(url, {});
                if (!response.ok) {
                    lastStatus = response.status;
                    continue;
                }
                const data = await response.json();
                if (data.detail) {
                    throw new Error(`${label} upstream error: ${data.detail}`);
                }
                const streamUrl = this.extractManifestUrl(data.data);
                if (streamUrl) {
                    await this.cache.set(cacheKey, streamUrl);
                    return streamUrl;
                }
            }
            throw new Error(
                lastStatus
                    ? `${label} stream failed: ${lastStatus}`
                    : `No playable stream URL in ${label} response`
            );
        }

        async resolveMonochromeStream(endpoint, trackId, quality) {
            return this.resolveHifiCompatibleStream(
                endpoint, trackId, quality, `stream_monochrome_${trackId}_${quality}`, 'Monochrome'
            );
        }

        async resolveHifiApiStream(endpoint, trackId, quality) {
            return this.resolveHifiCompatibleStream(
                endpoint, trackId, quality, `stream_hifi_${trackId}_${quality}`, 'Hi-Fi API'
            );
        }

        async resolveUltramaxStream(endpoint, trackId, quality) {
            const cacheKey = `stream_ultramax_${trackId}_${quality}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;
            const url = `${endpoint}/api/track/${trackId}?format=${quality.toLowerCase()}`;
            const response = await this.makeRequest(url, {}, cacheKey);
            if (!response.ok) throw new Error(`Ultramax stream failed: ${response.status}`);
            const data = await response.json();
            let streamUrl = data.url || data.stream_url || data.data?.url;
            if (streamUrl) {
                await this.cache.set(cacheKey, streamUrl);
                return streamUrl;
            }
            throw new Error('No stream URL found in Ultramax response');
        }

        async resolveQobuzStream(endpoint, trackId, quality) {
            const cacheKey = `stream_qobuz_${trackId}_${quality}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;
            const url = `${endpoint}/track/${trackId}?format=${quality}`;
            const response = await this.makeRequest(url, {}, cacheKey);
            if (!response.ok) throw new Error(`Qobuz stream failed: ${response.status}`);
            const data = await response.json();
            let streamUrl = data.stream_url || data.url;
            if (streamUrl) {
                await this.cache.set(cacheKey, streamUrl);
                return streamUrl;
            }
            throw new Error('No stream URL found in Qobuz response');
        }

        async resolveStreamWithFallback(track, options = {}) {
            const sourcesToTry = [];
            const seen = new Set();
            const addCandidate = (source, id) => {
                const normalized = this.normalizeSource(source);
                const key = `${normalized}_${id}`;
                if (!id || seen.has(key)) return;
                seen.add(key);
                sourcesToTry.push({ source: normalized, id });
            };
            if (track.sourceType && track.sourceId) {
                addCandidate(track.sourceType, track.sourceId);
            }
            if (track.id) {
                Object.keys(this.config.sourcePriority).forEach(source => {
                    addCandidate(source, track.id);
                });
            }
            sourcesToTry.sort((a, b) => {
                const aPriority = this.config.sourcePriority[a.source] || 0;
                const bPriority = this.config.sourcePriority[b.source] || 0;
                return bPriority - aPriority;
            });
            for (const { source, id } of sourcesToTry) {
                try {
                    const streamUrl = await this.resolveStream(source, id, options);
                    if (streamUrl) {
                        console.log(`Stream resolved from ${source}: ${id}`);
                        return streamUrl;
                    }
                } catch (e) {
                    console.warn(`Failed to resolve from ${source}:`, e.message);
                    continue;
                }
            }
            return null;
        }
    }

    const SEARCH_SOURCE_ID = 'universal-music-source';

    const UniversalMusicSourcePlugin = {
        name: 'Universal Music Source',

        async init(api) {
            this.api = api;
            this.capabilities = this.reportCapabilities();
            this.storage = api.storage || createMemoryStorage();
            this.config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
            await this.loadConfig();
            this.sourceManager = new SourceManager(api, this.config, this.storage);
            await this.sourceManager.init();
            this.guard('registerStreamResolver', () => this.registerStreamResolver());
            this.guard('registerInterPluginRequests', () => this.registerInterPluginRequests());
            console.log('Universal Music Source initialized');
        },

        // The host calls start() without awaiting or catching, so an exception
        // here is swallowed and every later step is skipped. Isolate each one.
        guard(label, fn) {
            try {
                fn();
                return true;
            } catch (e) {
                console.error(`[Universal Music Source] ${label} failed:`, e);
                return false;
            }
        },

        // Each API is only present when its permission was granted, so log what
        // is actually available. Check this first if the UI does not appear.
        reportCapabilities() {
            const api = this.api;
            const caps = {
                'ui:inject -> api.ui': !!(api.ui && api.ui.registerSlot),
                'storage:local -> api.storage': !!(api.storage && api.storage.get),
                'network:fetch -> api.fetch': typeof api.fetch === 'function',
                'player:control -> api.stream': !!(api.stream && api.stream.registerResolver),
                'player:control -> api.player': !!(api.player && api.player.setTrack),
                'library:write -> api.library': !!(api.library && api.library.addExternalTrack),
                'search registry -> api.search': !!(api.search && api.search.registerSource)
            };
            console.log('[Universal Music Source] available APIs:', caps);

            const missing = Object.keys(caps).filter(k => !caps[k]);
            if (missing.length) {
                console.warn(
                    '[Universal Music Source] UNAVAILABLE (permission likely not granted): ' +
                    missing.join(', ')
                );
            }
            return caps;
        },

        async start() {
            if (!this.capabilities || !this.capabilities['ui:inject -> api.ui']) {
                console.error(
                    '[Universal Music Source] api.ui is unavailable, so no button can be ' +
                    'added. Grant the ui:inject permission in Plugin Manager, then ' +
                    'disable and re-enable the plugin.'
                );
            }
            this.guard('registerSearchSource', () => this.registerSearchSource());
            this.guard('addSettingsUI', () => this.addSettingsUI());
            this.guard('addSearchUI', () => this.addSearchUI());
            console.log('Universal Music Source started');
        },

        async stop() {
            this.unregisterSearchSource();
            this.removeUI();
            console.log('Universal Music Source stopped');
        },

        async destroy() {
            this.sourceManager = null;
            console.log('Universal Music Source destroyed');
        },

        registerStreamResolver() {
            const sourceTypes = ['monochrome', 'tidal', 'deezer', 'qobuz', 'spotify'];
            sourceTypes.forEach(sourceType => {
                this.api.stream.registerResolver(sourceType, async (externalId, options) => {
                    console.log(`Attempting to resolve ${sourceType}:${externalId}`);
                    const track = {
                        id: externalId,
                        sourceType: sourceType,
                        sourceId: externalId
                    };
                    return await this.sourceManager.resolveStreamWithFallback(track, options);
                });
            });

            this.api.stream.registerResolver('universal', async (externalId, options) => {
                console.log(`Universal resolver attempting: ${externalId}`);
                let sourceType = 'tidal';
                if (typeof externalId === 'string') {
                    if (externalId.startsWith('sp_') || externalId.includes('spotify')) {
                        sourceType = 'spotify';
                    } else if (externalId.length > 15 && !isNaN(externalId)) {
                        sourceType = 'deezer';
                    } else if (externalId.length <= 8 && !isNaN(externalId)) {
                        sourceType = 'tidal';
                    }
                }
                const track = {
                    id: externalId,
                    sourceType: sourceType,
                    sourceId: externalId
                };
                return await this.sourceManager.resolveStreamWithFallback(track, options);
            });
        },

        // Audion fans a query out to every registered source and expects
        // exactly one result back per source, so pick the single best match.
        registerSearchSource() {
            if (!this.api.search || typeof this.api.search.registerSource !== 'function') {
                console.warn('Search source registry unavailable; skipping registration');
                return;
            }
            this.api.search.registerSource(SEARCH_SOURCE_ID, (query, onResult) => {
                let reported = false;
                const report = (result) => {
                    if (reported) return;
                    reported = true;
                    onResult({ sourceId: SEARCH_SOURCE_ID, ...result });
                };

                const terms = [query.artist, query.title].filter(Boolean).join(' ').trim();
                if (!terms) {
                    report({ status: 'not_found' });
                    return;
                }

                this.sourceManager.search(terms, 25)
                    .then(results => {
                        const best = this.pickBestMatch(query, results);
                        if (!best) {
                            report({ status: 'not_found' });
                            return;
                        }
                        report({
                            status: 'success',
                            title: best.track.title,
                            artist: best.track.artist,
                            album: best.track.album,
                            duration: best.track.duration,
                            external_id: String(best.track.sourceId || best.track.id),
                            source_type: best.track.sourceType || best.track.source,
                            cover_url: best.track.cover || null,
                            score: best.score,
                            metadata_json: {
                                isrc: best.track.isrc || null,
                                ums_source: best.track.source
                            },
                            raw: best.track
                        });
                    })
                    .catch(e => {
                        console.warn('Search source query failed:', e);
                        report({ status: 'error', error: e });
                    });
            });
        },

        unregisterSearchSource() {
            if (this.api.search && typeof this.api.search.unregisterSource === 'function') {
                this.api.search.unregisterSource(SEARCH_SOURCE_ID);
            }
        },

        normalizeTitle(value) {
            return String(value || '')
                .toLowerCase()
                .normalize('NFKD')
                .replace(/[\u0300-\u036f]/g, '')
                .replace(/\((feat|ft|with)[^)]*\)/g, '')
                .replace(/\b(remaster(ed)?|explicit|album version)\b[^)]*/g, '')
                .replace(/[^a-z0-9]+/g, ' ')
                .trim();
        },

        textScore(a, b) {
            const x = this.normalizeTitle(a);
            const y = this.normalizeTitle(b);
            if (!x || !y) return 0;
            if (x === y) return 1;
            if (x.startsWith(y) || y.startsWith(x)) return 0.8;
            if (x.includes(y) || y.includes(x)) return 0.6;
            return 0;
        },

        pickBestMatch(query, results) {
            if (!Array.isArray(results) || results.length === 0) return null;

            // An ISRC match is authoritative; nothing else needs weighing.
            if (query.isrc) {
                const exact = results.find(
                    r => r.isrc && r.isrc.toUpperCase() === String(query.isrc).toUpperCase()
                );
                if (exact) return { track: exact, score: 1 };
            }

            let best = null;
            for (const track of results) {
                const titleScore = this.textScore(track.title, query.title);
                if (titleScore === 0) continue;

                let artistScore = 0.5;
                if (query.artist) {
                    artistScore = this.textScore(track.artist, query.artist);
                    if (artistScore === 0) continue;
                }

                let durationScore = 0.5;
                if (query.duration_ms && track.duration) {
                    const delta = Math.abs(track.duration - query.duration_ms / 1000);
                    durationScore = delta <= 3 ? 1 : delta <= 10 ? 0.6 : 0;
                }

                const score = titleScore * 0.5 + artistScore * 0.3 + durationScore * 0.2;
                if (!best || score > best.score) {
                    best = { track, score };
                }
            }

            return best && best.score >= 0.5 ? best : null;
        },

        registerInterPluginRequests() {
            this.api.handleRequest('ums-search', async (params) => {
                const { query, limit = 10 } = params;
                return await this.sourceManager.search(query, limit);
            });
            this.api.handleRequest('ums-resolve', async (params) => {
                const { track, options = {} } = params;
                return await this.sourceManager.resolveStreamWithFallback(track, options);
            });
            this.api.handleRequest('ums-config', async () => {
                return {
                    config: this.config,
                    endpoints: this.sourceManager.activeEndpoints
                };
            });
        },

        uiElements: [],

        addSettingsUI() {
            const settingsContainer = document.createElement('div');
            settingsContainer.id = 'ums-settings-container';
            settingsContainer.style.cssText = `
                padding: var(--spacing-md);
                background: var(--bg-surface);
                border-radius: var(--radius-md);
                margin: var(--spacing-sm) 0;
                border: 1px solid var(--border-color);
            `;

            settingsContainer.innerHTML = `
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: var(--spacing-sm);">
                    <h3 style="margin: 0; color: var(--text-primary);">Universal Music Source</h3>
                    <button id="ums-toggle-settings" style="
                        background: none; border: none;
                        color: var(--text-secondary);
                        cursor: pointer; padding: var(--spacing-xs);
                    ">⚙️</button>
                </div>
                <div id="ums-settings-content" style="display: none;">
                    <div style="margin-bottom: var(--spacing-md);">
                        <h4 style="margin: 0 0 var(--spacing-xs) 0; color: var(--text-primary);">Custom Endpoints</h4>
                        <div id="ums-endpoints-list"></div>
                        <div style="margin-top: var(--spacing-sm);">
                            <select id="ums-source-select" style="
                                padding: var(--spacing-xs) var(--spacing-sm);
                                background: var(--bg-base); color: var(--text-primary);
                                border: 1px solid var(--border-color); border-radius: var(--radius-sm);
                                margin-right: var(--spacing-xs);
                            ">
                                <option value="monochrome">Monochrome</option>
                                <option value="hifi-api">Hi-Fi API</option>
                                <option value="ultramax">Ultramax</option>
                                <option value="qobuz">Qobuz</option>
                            </select>
                            <input type="text" id="ums-endpoint-input" placeholder="https://api.example.com"
                                style="
                                    padding: var(--spacing-xs) var(--spacing-sm);
                                    background: var(--bg-base); color: var(--text-primary);
                                    border: 1px solid var(--border-color); border-radius: var(--radius-sm);
                                    flex-grow: 1; margin-right: var(--spacing-xs);
                                ">
                            <button id="ums-add-endpoint" style="
                                padding: var(--spacing-xs) var(--spacing-sm);
                                background: var(--accent-primary); color: white;
                                border: none; border-radius: var(--radius-sm); cursor: pointer;
                            ">Add</button>
                        </div>
                    </div>
                    <div style="margin-bottom: var(--spacing-md);">
                        <h4 style="margin: 0 0 var(--spacing-xs) 0; color: var(--text-primary);">Quality Settings</h4>
                        <div style="display: flex; gap: var(--spacing-sm); flex-wrap: wrap;">
                            <div>
                                <label style="display: block; margin-bottom: var(--spacing-xs); color: var(--text-secondary); font-size: 0.8em;">Monochrome</label>
                                <select id="ums-quality-monochrome" style="padding: var(--spacing-xs) var(--spacing-sm); background: var(--bg-base); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
                                    <option value="LOSSLESS">Lossless (Auto)</option>
                                    <option value="HI_RES_LOSSLESS">Hi-Res Lossless</option>
                                </select>
                            </div>
                            <div>
                                <label style="display: block; margin-bottom: var(--spacing-xs); color: var(--text-secondary); font-size: 0.8em;">Hi-Fi API</label>
                                <select id="ums-quality-hifi" style="padding: var(--spacing-xs) var(--spacing-sm); background: var(--bg-base); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
                                    <option value="LOSSLESS">FLAC Lossless</option>
                                    <option value="FLAC_HIRES">FLAC Hi-Res</option>
                                    <option value="HIGH">High (AAC 320)</option>
                                </select>
                            </div>
                            <div>
                                <label style="display: block; margin-bottom: var(--spacing-xs); color: var(--text-secondary); font-size: 0.8em;">Ultramax</label>
                                <select id="ums-quality-ultramax" style="padding: var(--spacing-xs) var(--spacing-sm); background: var(--bg-base); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
                                    <option value="FLAC">FLAC</option>
                                    <option value="MP3_320">MP3 320kbps</option>
                                    <option value="MP3_128">MP3 128</option>
                                </select>
                            </div>
                            <div>
                                <label style="display: block; margin-bottom: var(--spacing-xs); color: var(--text-secondary); font-size: 0.8em;">Qobuz</label>
                                <select id="ums-quality-qobuz" style="padding: var(--spacing-xs) var(--spacing-sm); background: var(--bg-base); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
                                    <option value="27">FLAC 24-bit/192kHz</option>
                                    <option value="7">FLAC 24-bit/96kHz</option>
                                    <option value="6">FLAC 16-bit</option>
                                    <option value="5">MP3 320</option>
                                </select>
                            </div>
                        </div>
                    </div>
                    <div style="display: flex; gap: var(--spacing-sm); margin-top: var(--spacing-md);">
                        <button id="ums-save-settings" style="
                            padding: var(--spacing-sm) var(--spacing-md);
                            background: var(--accent-primary); color: white;
                            border: none; border-radius: var(--radius-sm); cursor: pointer;
                            flex-grow: 1;
                        ">Save Settings</button>
                        <button id="ums-clear-cache" style="
                            padding: var(--spacing-sm) var(--spacing-md);
                            background: var(--bg-base); color: var(--text-primary);
                            border: 1px solid var(--border-color); border-radius: var(--radius-sm); cursor: pointer;
                            flex-grow: 1;
                        ">Clear Cache</button>
                    </div>
                </div>
            `;

            this.api.ui.registerSlot('sidebar:bottom', settingsContainer, 10);
            this.uiElements.push({ slot: 'sidebar:bottom', element: settingsContainer });
            this.setupSettingsEventListeners(settingsContainer);
        },

        setupSettingsEventListeners(container) {
            container.querySelector('#ums-toggle-settings').addEventListener('click', () => {
                const content = container.querySelector('#ums-settings-content');
                content.style.display = content.style.display === 'none' ? 'block' : 'none';
            });

            container.querySelector('#ums-add-endpoint').addEventListener('click', async () => {
                const source = container.querySelector('#ums-source-select').value;
                const endpoint = container.querySelector('#ums-endpoint-input').value.trim();
                if (!endpoint) return;
                try {
                    await this.sourceManager.addEndpoint(source, endpoint);
                    this.refreshEndpointsList(container);
                    container.querySelector('#ums-endpoint-input').value = '';
                    this.notify(`Added ${source} endpoint`);
                } catch (e) {
                    this.notify(`Failed to add endpoint: ${e.message}`);
                }
            });

            container.querySelector('#ums-save-settings').addEventListener('click', async () => {
                this.config.quality.monochrome = container.querySelector('#ums-quality-monochrome').value;
                this.config.quality.hifiApi = container.querySelector('#ums-quality-hifi').value;
                this.config.quality.ultramax = container.querySelector('#ums-quality-ultramax').value;
                this.config.quality.qobuz = parseInt(container.querySelector('#ums-quality-qobuz').value, 10);
                try {
                    await this.saveConfig();
                    this.notify('Settings saved');
                } catch (e) {
                    this.notify(`Failed to save settings: ${e.message}`);
                }
            });

            container.querySelector('#ums-clear-cache').addEventListener('click', async () => {
                try {
                    await this.sourceManager.cache.clear();
                    this.notify('Cache cleared');
                } catch (e) {
                    this.notify(`Failed to clear cache: ${e.message}`);
                }
            });

            container.querySelector('#ums-endpoint-input').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    container.querySelector('#ums-add-endpoint').click();
                }
            });

            this.applyQualityToUI(container);
            this.refreshEndpointsList(container);
        },

        applyQualityToUI(container) {
            const map = {
                '#ums-quality-monochrome': String(this.config.quality.monochrome),
                '#ums-quality-hifi': String(this.config.quality.hifiApi),
                '#ums-quality-ultramax': String(this.config.quality.ultramax),
                '#ums-quality-qobuz': String(this.config.quality.qobuz)
            };
            Object.entries(map).forEach(([selector, value]) => {
                const select = container.querySelector(selector);
                if (select) select.value = value;
            });
        },

        refreshEndpointsList(container) {
            const list = container.querySelector('#ums-endpoints-list');
            if (!list) return;
            list.innerHTML = '';

            const endpoints = this.sourceManager.activeEndpoints || {};
            const hasAny = Object.values(endpoints).some(urls => urls && urls.length > 0);
            if (!hasAny) {
                const empty = document.createElement('div');
                empty.style.cssText = 'color: var(--text-secondary); font-size: 0.8em;';
                empty.textContent = 'No endpoints configured';
                list.appendChild(empty);
                return;
            }

            Object.entries(endpoints).forEach(([source, urls]) => {
                (urls || []).forEach(url => {
                    const row = document.createElement('div');
                    row.style.cssText = `
                        display: flex; align-items: center; gap: var(--spacing-xs);
                        padding: var(--spacing-xs) 0; font-size: 0.8em;
                        color: var(--text-secondary);
                    `;

                    const label = document.createElement('span');
                    label.style.cssText = 'flex-grow: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
                    label.textContent = `${source}: ${url}`;
                    label.title = url;

                    const remove = document.createElement('button');
                    remove.textContent = '✕';
                    remove.title = 'Remove endpoint';
                    remove.style.cssText = `
                        background: none; border: none; cursor: pointer;
                        color: var(--text-secondary); padding: 0 var(--spacing-xs);
                    `;
                    remove.addEventListener('click', async () => {
                        await this.sourceManager.removeEndpoint(source, url);
                        this.refreshEndpointsList(container);
                        this.notify(`Removed ${source} endpoint`);
                    });

                    row.appendChild(label);
                    row.appendChild(remove);
                    list.appendChild(row);
                });
            });
        },

        // Audion's own search bar only queries the local library, so this button
        // is the only way in. It goes in the player bar and in the plugin
        // drawer, which is where Audion users look for plugin UI.
        addSearchUI() {
            if (!this.api.ui || typeof this.api.ui.registerSlot !== 'function') {
                throw new Error('api.ui unavailable (ui:inject not granted)');
            }
            const makeButton = (label, extraCss) => {
                const button = document.createElement('button');
                button.title = 'Search all configured music sources';
                button.textContent = label;
                button.style.cssText = `
                    padding: var(--spacing-xs) var(--spacing-sm);
                    background: var(--bg-surface); color: var(--text-primary);
                    border: 1px solid var(--border-color); border-radius: var(--radius-sm);
                    cursor: pointer;
                    ${extraCss || ''}
                `;
                button.addEventListener('click', () => this.openSearchPanel());
                return button;
            };

            const barButton = makeButton('🔍 Universal Search');
            barButton.id = 'ums-search-button';
            this.api.ui.registerSlot('playerbar:right', barButton, 10);
            this.uiElements.push({ slot: 'playerbar:right', element: barButton });

            const drawerButton = makeButton(
                '🔍 Universal Search',
                'width: 100%; text-align: left; margin: var(--spacing-xs) 0;'
            );
            drawerButton.id = 'ums-search-button-drawer';
            this.api.ui.registerSlot('playerbar:menu', drawerButton, 10);
            this.uiElements.push({ slot: 'playerbar:menu', element: drawerButton });
        },

        openSearchPanel() {
            if (this.searchPanel) {
                this.searchPanel.style.display = 'flex';
                this.searchPanel.querySelector('#ums-search-input').focus();
                return;
            }

            const panel = document.createElement('div');
            panel.id = 'ums-search-panel';
            panel.style.cssText = `
                position: fixed; inset: 0; z-index: 9999;
                display: flex; align-items: flex-start; justify-content: center;
                background: rgba(0, 0, 0, 0.5); padding: 10vh var(--spacing-md);
            `;

            const dialog = document.createElement('div');
            dialog.style.cssText = `
                width: 100%; max-width: 640px; max-height: 70vh;
                display: flex; flex-direction: column;
                background: var(--bg-surface); color: var(--text-primary);
                border: 1px solid var(--border-color); border-radius: var(--radius-md);
                padding: var(--spacing-md); overflow: hidden;
            `;
            dialog.innerHTML = `
                <div style="display: flex; gap: var(--spacing-xs); margin-bottom: var(--spacing-sm);">
                    <input type="text" id="ums-search-input" placeholder="Search tracks, albums, artists…"
                        style="
                            flex-grow: 1; padding: var(--spacing-xs) var(--spacing-sm);
                            background: var(--bg-base); color: var(--text-primary);
                            border: 1px solid var(--border-color); border-radius: var(--radius-sm);
                        ">
                    <button id="ums-search-submit" style="
                        padding: var(--spacing-xs) var(--spacing-sm);
                        background: var(--accent-primary); color: white;
                        border: none; border-radius: var(--radius-sm); cursor: pointer;
                    ">Search</button>
                    <button id="ums-search-close" style="
                        padding: var(--spacing-xs) var(--spacing-sm);
                        background: none; color: var(--text-secondary);
                        border: none; cursor: pointer;
                    ">✕</button>
                </div>
                <div id="ums-search-status" style="color: var(--text-secondary); font-size: 0.8em;"></div>
                <div id="ums-search-results" style="overflow-y: auto; margin-top: var(--spacing-sm);"></div>
            `;

            panel.appendChild(dialog);
            document.body.appendChild(panel);
            this.searchPanel = panel;

            const close = () => { panel.style.display = 'none'; };
            const input = dialog.querySelector('#ums-search-input');

            dialog.querySelector('#ums-search-close').addEventListener('click', close);
            panel.addEventListener('click', (e) => { if (e.target === panel) close(); });
            panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
            dialog.querySelector('#ums-search-submit').addEventListener('click', () => this.runSearch(dialog));
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.runSearch(dialog); });

            input.focus();
        },

        async runSearch(dialog) {
            const query = dialog.querySelector('#ums-search-input').value.trim();
            const status = dialog.querySelector('#ums-search-status');
            const list = dialog.querySelector('#ums-search-results');
            if (!query) return;

            status.textContent = 'Searching…';
            list.innerHTML = '';

            let results = [];
            try {
                results = await this.sourceManager.search(query, 25);
            } catch (e) {
                status.textContent = `Search failed: ${e.message}`;
                return;
            }

            if (!results.length) {
                status.textContent = 'No results found';
                return;
            }

            status.textContent = `${results.length} result${results.length === 1 ? '' : 's'}`;
            results.forEach(track => list.appendChild(this.buildResultRow(track)));
        },

        buildResultRow(track) {
            const row = document.createElement('div');
            row.style.cssText = `
                display: flex; align-items: center; gap: var(--spacing-sm);
                padding: var(--spacing-xs); border-radius: var(--radius-sm);
                cursor: pointer;
            `;
            row.addEventListener('mouseenter', () => { row.style.background = 'var(--bg-base)'; });
            row.addEventListener('mouseleave', () => { row.style.background = 'none'; });

            if (track.cover) {
                const cover = document.createElement('img');
                cover.src = track.cover;
                cover.alt = '';
                cover.style.cssText = 'width: 40px; height: 40px; border-radius: var(--radius-sm); object-fit: cover;';
                row.appendChild(cover);
            }

            const info = document.createElement('div');
            info.style.cssText = 'flex-grow: 1; min-width: 0;';

            const title = document.createElement('div');
            title.style.cssText = 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
            title.textContent = track.title || 'Unknown title';

            const subtitle = document.createElement('div');
            subtitle.style.cssText = 'color: var(--text-secondary); font-size: 0.8em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
            subtitle.textContent = `${track.artist || 'Unknown'} — ${track.album || 'Unknown'} · ${track.source}`;

            info.appendChild(title);
            info.appendChild(subtitle);
            row.appendChild(info);

            const addButton = document.createElement('button');
            addButton.textContent = '+';
            addButton.title = 'Add to library';
            addButton.style.cssText = `
                background: none; border: 1px solid var(--border-color);
                border-radius: var(--radius-sm); color: var(--text-primary);
                cursor: pointer; padding: 0 var(--spacing-sm);
            `;
            addButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.addToLibrary(track);
            });
            row.appendChild(addButton);

            row.addEventListener('click', () => this.playTrack(track));
            return row;
        },

        async playTrack(track) {
            try {
                const streamUrl = await this.sourceManager.resolveStreamWithFallback(track);
                if (!streamUrl) {
                    this.notify(`No playable source for "${track.title}"`);
                    return;
                }
                // api.player.play() takes no arguments; the track is staged first.
                await this.api.player.setTrack({
                    title: track.title,
                    artist: track.artist,
                    album: track.album,
                    duration: track.duration,
                    cover_url: track.cover,
                    source_type: track.sourceType || track.source,
                    external_id: String(track.sourceId || track.id),
                    stream_url: streamUrl
                });
                await this.api.player.play();
            } catch (e) {
                console.error('Playback failed:', e);
                this.notify(`Playback failed: ${e.message}`);
            }
        },

        async addToLibrary(track) {
            try {
                await this.api.library.addExternalTrack({
                    title: track.title,
                    artist: track.artist,
                    album: track.album,
                    duration: track.duration,
                    cover_url: track.cover,
                    source_type: track.sourceType || track.source,
                    external_id: String(track.sourceId || track.id)
                });
                this.notify(`Added "${track.title}" to library`);
            } catch (e) {
                console.error('Add to library failed:', e);
                this.notify(`Failed to add to library: ${e.message}`);
            }
        },

        async loadConfig() {
            try {
                const saved = await this.storage.get('ums_config');
                if (!saved) return;
                const parsed = JSON.parse(saved);
                if (parsed.quality) {
                    this.config.quality = { ...this.config.quality, ...parsed.quality };
                }
                if (parsed.sourcePriority) {
                    this.config.sourcePriority = { ...this.config.sourcePriority, ...parsed.sourcePriority };
                }
            } catch (e) {
                console.warn('Failed to load saved config:', e);
            }
        },

        async saveConfig() {
            await this.storage.set('ums_config', JSON.stringify({
                quality: this.config.quality,
                sourcePriority: this.config.sourcePriority
            }));
        },

        // The runtime has no notification API; surface messages in the UI when
        // one exists, and always log.
        notify(message) {
            console.log(`[Universal Music Source] ${message}`);
            const status = this.searchPanel && this.searchPanel.querySelector('#ums-search-status');
            if (status) status.textContent = message;
        },

        removeUI() {
            this.uiElements.forEach(({ slot, element }) => {
                try {
                    if (typeof this.api.ui.unregisterSlot === 'function') {
                        this.api.ui.unregisterSlot(slot);
                    } else if (element.parentNode) {
                        element.parentNode.removeChild(element);
                    }
                } catch (e) {
                    console.warn('Failed to remove UI element:', e);
                }
            });
            this.uiElements = [];

            if (this.searchPanel && this.searchPanel.parentNode) {
                this.searchPanel.parentNode.removeChild(this.searchPanel);
            }
            this.searchPanel = null;
        }
    };

    if (typeof Audion !== 'undefined' && Audion.register) {
        Audion.register(UniversalMusicSourcePlugin);
    } else if (typeof window !== 'undefined') {
        // Legacy fallback: the runtime looks for the manifest name without
        // spaces, or AudionPlugin.
        window.UniversalMusicSource = UniversalMusicSourcePlugin;
        window.AudionPlugin = UniversalMusicSourcePlugin;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = UniversalMusicSourcePlugin;
    }

    return UniversalMusicSourcePlugin;
})();
