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
            hifiApi: [
                'https://triton.squid.wtf',
                'https://hifi.geeked.wtf',
                'https://wolf.qqdl.site',
                'https://maus.qqdl.site',
                'https://vogel.qqdl.site',
                'https://katze.qqdl.site',
                'https://hund.qqdl.site',
                'https://hifi-one.spotisaver.net'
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

    class PluginCache {
        constructor(api, ttlConfig) {
            this.api = api;
            this.ttl = ttlConfig;
            this.prefix = 'ums_cache_';
        }

        async get(key) {
            try {
                const cached = await this.api.storage.get(this.prefix + key);
                if (cached) {
                    const { value, timestamp } = JSON.parse(cached);
                    const age = Date.now() - timestamp;
                    const maxAge = this.ttl[key] || 300;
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
            } catch (e) {
                console.warn('Cache write error:', e);
            }
        }

        async clear() {
            try {
                const keys = await this.api.storage.get(this.prefix + 'cache_keys');
                if (keys) {
                    const keyList = JSON.parse(keys);
                    for (const key of keyList) {
                        await this.api.storage.remove(this.prefix + key);
                    }
                    await this.api.storage.remove(this.prefix + 'cache_keys');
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
        constructor(api, config) {
            this.api = api;
            this.config = config;
            this.cache = new PluginCache(api, config.cache);
            this.rateLimiter = new RateLimiter(config.rateLimit.maxRequestsPerMinute);
            this.activeEndpoints = {};
        }

        async init() {
            this.activeEndpoints = {
                monochrome: [...this.config.endpoints.monochrome],
                hifiApi: [...this.config.endpoints.hifiApi],
                ultramax: [...this.config.endpoints.ultramax],
                qobuz: [...this.config.endpoints.qobuz]
            };
            const savedEndpoints = await this.api.storage.get('ums_endpoints');
            if (savedEndpoints) {
                try {
                    const parsed = JSON.parse(savedEndpoints);
                    Object.keys(parsed).forEach(source => {
                        if (parsed[source] && parsed[source].length > 0) {
                            this.activeEndpoints[source] = parsed[source];
                        }
                    });
                } catch (e) {
                    console.warn('Failed to parse saved endpoints:', e);
                }
            }
        }

        async saveEndpoints() {
            await this.api.storage.set('ums_endpoints', JSON.stringify(this.activeEndpoints));
        }

        async addEndpoint(source, url) {
            if (!this.activeEndpoints[source]) {
                this.activeEndpoints[source] = [];
            }
            if (!this.activeEndpoints[source].includes(url)) {
                this.activeEndpoints[source].push(url);
                await this.saveEndpoints();
            }
        }

        async removeEndpoint(source, url) {
            if (this.activeEndpoints[source]) {
                this.activeEndpoints[source] = this.activeEndpoints[source].filter(u => u !== url);
                await this.saveEndpoints();
            }
        }

        async getWorkingEndpoint(source) {
            const endpoints = this.activeEndpoints[source] || [];
            for (const endpoint of endpoints) {
                try {
                    const testUrl = endpoint.endsWith('/') ? endpoint : endpoint + '/';
                    const response = await this.makeRequest(testUrl, { method: 'GET' }, null, 2000);
                    if (response.ok) {
                        return endpoint;
                    }
                } catch (e) {
                    continue;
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
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), timeout);
                const response = await this.api.fetch(url, {
                    ...options,
                    signal: controller.signal
                });
                clearTimeout(timeoutId);
                if (cacheKey && response.ok) {
                    const data = await response.clone().json();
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

        async searchMonochrome(endpoint, query, limit) {
            const url = `${endpoint}/search?q=${encodeURIComponent(query)}&limit=${limit}`;
            const response = await this.makeRequest(url, {}, `monochrome_search_${query}_${limit}`);
            if (!response.ok) throw new Error(`Monochrome search failed: ${response.status}`);
            const data = await response.json();
            if (data.tracks && data.tracks.items) {
                return data.tracks.items.map(track => ({
                    id: track.id,
                    title: track.title,
                    artist: track.artist?.name || 'Unknown',
                    album: track.album?.title || 'Unknown',
                    duration: track.duration,
                    cover: track.album?.cover || track.cover,
                    type: 'track',
                    sourceId: track.id,
                    sourceType: 'monochrome'
                }));
            }
            return [];
        }

        async searchHifiApi(endpoint, query, limit) {
            const url = `${endpoint}/search/?query=${encodeURIComponent(query)}&limit=${limit}`;
            const response = await this.makeRequest(url, {}, `hifi_search_${query}_${limit}`);
            if (!response.ok) throw new Error(`Hi-Fi API search failed: ${response.status}`);
            const data = await response.json();
            if (data.items && Array.isArray(data.items)) {
                return data.items.map(item => ({
                    id: item.id,
                    title: item.title,
                    artist: item.artist?.name || item.artists?.[0]?.name || 'Unknown',
                    album: item.album?.title || 'Unknown',
                    duration: item.duration,
                    cover: item.album?.cover,
                    type: item.type || 'track',
                    sourceId: item.id,
                    sourceType: 'tidal'
                }));
            }
            return [];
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

        async resolveStream(source, trackId, options = {}) {
            const quality = options.quality || this.config.quality[source];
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

        async resolveMonochromeStream(endpoint, trackId, quality) {
            const cacheKey = `stream_monochrome_${trackId}_${quality}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;
            const url = `${endpoint}/track/${trackId}?format=${quality.toLowerCase()}`;
            const response = await this.makeRequest(url, {}, cacheKey);
            if (!response.ok) throw new Error(`Monochrome stream failed: ${response.status}`);
            const data = await response.json();
            let streamUrl = data.url || data.stream_url || data.data?.url;
            if (streamUrl) {
                await this.cache.set(cacheKey, streamUrl);
                return streamUrl;
            }
            throw new Error('No stream URL found in Monochrome response');
        }

        async resolveHifiApiStream(endpoint, trackId, quality) {
            const cacheKey = `stream_hifi_${trackId}_${quality}`;
            const cached = await this.cache.get(cacheKey);
            if (cached) return cached;
            const url = `${endpoint}/track/?id=${trackId}&quality=${quality}`;
            const response = await this.makeRequest(url, {}, cacheKey);
            if (!response.ok) throw new Error(`Hi-Fi API stream failed: ${response.status}`);
            const data = await response.json();
            if (data.data && data.data.streamUrl) {
                await this.cache.set(cacheKey, data.data.streamUrl);
                return data.data.streamUrl;
            }
            if (data.data && data.data.manifests) {
                const manifestUrl = data.data.manifests.find(m =>
                    m.format === quality || m.format === quality.toUpperCase()
                )?.url;
                if (manifestUrl) {
                    await this.cache.set(cacheKey, manifestUrl);
                    return manifestUrl;
                }
            }
            throw new Error('No stream URL found in Hi-Fi API response');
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
            if (track.sourceType && track.sourceId) {
                sourcesToTry.push({ source: track.sourceType, id: track.sourceId });
            }
            if (track.id) {
                Object.keys(this.config.sourcePriority).forEach(source => {
                    sourcesToTry.push({ source, id: track.id });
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

    const UniversalMusicSourcePlugin = {
        name: 'Universal Music Source',

        async init(api) {
            this.api = api;
            this.config = { ...DEFAULT_CONFIG };
            this.sourceManager = new SourceManager(api, this.config);
            await this.sourceManager.init();
            this.registerStreamResolver();
            this.registerInterPluginRequests();
            console.log('Universal Music Source initialized');
        },

        async start() {
            this.addSettingsUI();
            this.addSearchUI();
            console.log('Universal Music Source started');
        },

        async stop() {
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
                    this.api.notifications.show(`Added ${source} endpoint`);
                } catch (e) {
                    this.api.notifications
