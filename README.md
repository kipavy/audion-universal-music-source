# Universal Music Source - Audion Plugin

[![GitHub stars](https://img.shields.io/github/stars/kipavy/audion-universal-music-source)](https://github.com/kipavy/audion-universal-music-source/stargazers)
[![GitHub license](https://img.shields.io/github/license/kipavy/audion-universal-music-source)](https://github.com/kipavy/audion-universal-music-source/blob/main/LICENSE)

A powerful **Audion plugin** that aggregates multiple music streaming sources with **smart fallback** to provide lossless audio.

## Features

- **Multi-Source Streaming**: Monochrome (Qobuz/Tidal), Hi-Fi API (Tidal), Ultramax (Deezer), Qobuz
- **Smart Fallback**: Automatically tries next source if one fails
- **Lossless Quality**: FLAC, Hi-Res FLAC (24-bit/192kHz), high-quality AAC
- **Unified Search**: Search across all sources simultaneously
- **Caching**: Intelligent caching for performance
- **Rate Limiting**: 60 requests/minute protection
- **Customizable**: Add endpoints, configure quality

## Installation

### Copy to plugins directory:

Linux/macOS: ~/.config/audion/plugins/
Windows: %APPDATA%\audion\plugins\

Then restart Audion and enable the plugin.

## Usage

1. Click **🔍 Universal Search** button in player bar
2. Search for tracks, albums, artists
3. Click to play or **+** to add to library
4. Click **⚙️** in plugin panel for settings

## Supported Sources

| Source | Quality | Bundled Instances |
|--------|---------|-------------------|
| Monochrome | 24-bit/192kHz FLAC | api.monochrome.tf, monochrome-api.samidy.com |
| Hi-Fi API | FLAC, FLAC_HIRES | none — add your own |
| Ultramax | FLAC (free accounts) | Self-host required |
| Qobuz | 24-bit/192kHz FLAC | User-configured |

> **State of the public instances.** Both Monochrome hosts run
> [hifi-api](https://github.com/uimaxbai/hifi-api), which proxies Tidal with its
> own account token. They answer search fine but return `Upstream API error` for
> `/track/`, so **search works and playback does not**.
>
> The Hi-Fi API list shipped empty as of v1.1.1 because every host that used to
> be there is gone: `hifi.geeked.wtf`, `katze`/`hund.qqdl.site`,
> `triton.squid.wtf` and `hifi-one.spotisaver.net` no longer resolve at all, and
> `wolf`/`maus`/`vogel.qqdl.site` sit behind a Cloudflare bot challenge that
> never returns JSON. Retired hosts are also stripped from saved settings on
> startup so they stop costing you a timeout on every search.
>
> For working playback, self-host `hifi-api` with your own Tidal token and add
> it under ⚙️ → Custom Endpoints.

## License

MIT License - see LICENSE file
