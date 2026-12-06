# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [v0.3.0] - 2026-12-06

### Added

- pi (Ollama) is now supported: pi runs through `ollama launch pi` with the Ollama model set in its agent settings (requires pi 0.99.0 or later).

### Changed

- OpenCode (Ollama) now requires opencode v2 (`@opencode/cli`).
- The model for OpenCode (Ollama) and pi (Ollama) is now chosen from the model list of the Ollama configured under "API connection" instead of typed in, and that Ollama is the one they connect to.
- The Server screen labels OpenCode (Ollama) and pi (Ollama) as `ollama / opencode` and `ollama / pi` instead of just `ollama`, so the two can be told apart.
- OpenCode (Ollama) and pi (Ollama) are listed only when opencode or pi itself is installed, not just Ollama, and the app never lets Ollama install them automatically.
- Starting OpenCode (Ollama) or pi (Ollama) now checks that the selected model is available in Ollama, and shows why it cannot start otherwise.
- macOS 13 or later is now required.

### Fixed

- If the app's window content crashed, the app could keep using CPU writing errors endlessly and fail to quit. It now stays responsive and quits normally.

## [v0.2.0] - 2026-07-14

### Added

- API-based translation engines in addition to agent CLIs: Ollama, an OpenAI-compatible API, and an Anthropic-compatible API.

### Changed

- The translation server status now appears in the title bar (next to the version) and in detail on the Logs screen, instead of on the Server screen.
- The translation hint is now a single shared setting for all engines, selectable at the top of the Server screen and saved immediately.
- Refined the translation quality and applied consistent prompts across all engines, with dedicated handling for translation-specialized models (Hy-MT2).

### Removed

- Removed the "Re-detect" button from the Server screen.
