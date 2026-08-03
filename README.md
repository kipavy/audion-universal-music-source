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

| Source | Quality | Bundled Instances | Streams? |
|--------|---------|-------------------|----------|
| Hi-Fi API | AAC 320 (account tier) | hifi-api-w9y8, hifi-api-bffw (onrender.com) | ✅ yes |
| Monochrome | — | api.monochrome.tf, monochrome-api.samidy.com | search only |
| Ultramax | FLAC (free accounts) | Self-host required | untested |
| Qobuz | 24-bit/192kHz FLAC | User-configured | untested |

> **State of the public instances.** Everything here proxies Tidal through
> [hifi-api](https://github.com/uimaxbai/hifi-api) using its own account, so what
> works depends entirely on whether that account is still alive.
>
> The two `onrender.com` instances have a working upstream and serve real audio.
> They run on a free tier, so they sleep when idle — the plugin does a fast probe
> and then retries patiently to let a sleeping host wake, and caches whichever
> endpoint answered. Their Tidal account is a lower tier, so `/track/` returns
> AAC 320 even when LOSSLESS is requested.
>
> Both Monochrome hosts answer `/search/` and `/info/` but return
> `Upstream API error` for `/track/` — their account is blocked. They stay in the
> list because search still works and the fallback resolves the same Tidal ID
> through a working instance.
>
> Retired hosts (`hifi.geeked.wtf`, `katze`/`hund.qqdl.site`, `triton.squid.wtf`,
> `hifi-one.spotisaver.net` — all NXDOMAIN; `wolf`/`maus`/`vogel.qqdl.site` —
> Cloudflare bot challenge) are stripped from saved settings on startup.
>
> If these break too, self-host `hifi-api` with your own Tidal token and add it
> under ⚙️ → Custom Endpoints.

## License

MIT License - see LICENSE file
