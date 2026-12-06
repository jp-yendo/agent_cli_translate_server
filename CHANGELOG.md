# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- pi (Ollama) and OpenCode (Ollama) restart their agent process less often: reaching the usage limit now starts a fresh conversation in the same process. For them, the setting is now labeled "Maximum session uses".
- OpenCode (Ollama) no longer saves translation sessions to your OpenCode history.

### Fixed

- An agent process could be left running when the server was stopped right after starting, or when an agent took too long to start (for example under heavy load) and hit the time limit.
- With Claude Code, a translation could fail right after the agent process was replaced on reaching its usage limit.

## [v0.3.0] - 2026-12-06

### Added

- You can now translate with pi through Ollama (pi 0.99.0 or later).

### Changed

- OpenCode (Ollama) now requires OpenCode 2.
- For OpenCode (Ollama) and pi (Ollama), you now pick the model from the models available in your Ollama instead of typing its name. They use the Ollama set under "API connection".
- OpenCode (Ollama) and pi (Ollama) are now labeled "ollama / opencode" and "ollama / pi" so you can tell them apart.
- OpenCode (Ollama) and pi (Ollama) appear only when OpenCode or pi is installed, and the app no longer installs them for you. Install them yourself beforehand.
- If the selected model is not available in Ollama, the server does not start and tells you why.
- macOS 13 or later is now required.

### Fixed

- On Windows, installed agent CLIs could be missing from the list when the app was opened from the Start menu or a shortcut.
- After the app's window crashed, the app could keep using CPU and fail to quit.

## [v0.2.0] - 2026-07-14

### Added

- API-based translation engines in addition to agent CLIs: Ollama, an OpenAI-compatible API, and an Anthropic-compatible API.

### Changed

- The translation server status now appears in the title bar (next to the version) and in detail on the Logs screen, instead of on the Server screen.
- The translation hint is now a single shared setting for all engines, selectable at the top of the Server screen and saved immediately.
- Refined the translation quality and applied consistent prompts across all engines, with dedicated handling for translation-specialized models (Hy-MT2).

### Removed

- Removed the "Re-detect" button from the Server screen.
