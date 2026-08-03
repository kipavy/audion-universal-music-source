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

| Source | Quality | Public Instances |
|--------|---------|------------------|
| Monochrome | 24-bit/192kHz FLAC | api.monochrome.tf, monochrome-api.samidy.com |
| Hi-Fi API | FLAC, FLAC_HIRES | triton.squid.wtf, hifi.geeked.wtf, qqdl.site instances |
| Ultramax | FLAC (free accounts) | Self-host required |
| Qobuz | 24-bit/192kHz FLAC | User-configured |

## License

MIT License - see LICENSE file
