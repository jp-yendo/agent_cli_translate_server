# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [v0.3.0] - 2026-12-06

### Added

- You can now translate with pi through Ollama (pi 0.99.0 or later), shown as "ollama / pi". Install pi yourself beforehand, and pick its model from the models in the Ollama set under "API connection".

### Changed

- OpenCode (Ollama):
  - Now requires OpenCode 2.
  - You pick the model from a list of the models in your Ollama instead of typing its name. It uses the Ollama set under "API connection".
  - If that model is not in Ollama, the server does not start and tells you why.
  - It appears only when OpenCode is installed, and the app never installs it for you. Install it yourself beforehand.
  - It is now shown as "ollama / opencode".
  - Translation pauses less: when the usage limit is reached, a new conversation starts without restarting the agent. The setting is now called "Maximum session uses".
  - Translations no longer appear in your OpenCode history.

### Fixed

- On Windows, installed agent CLIs could be missing from the list when the app was opened from the Start menu or a shortcut.
- With Claude Code, a translation could fail right after reaching the usage limit.
- An agent could keep running in the background after you stopped the server right after starting it, or when it took too long to start.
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
