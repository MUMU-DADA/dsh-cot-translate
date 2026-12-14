# dsh-cot-translate

[简体中文](README.md) | **English** | [繁體中文](README.zh-Hant.md) | [日本語](README.ja.md)

A display-only plugin for **DeepSeek Harness (DSH)** that translates model **reasoning (chain-of-thought)** in real time right next to the original text. It prioritizes a **local translation model** (`llama.cpp` `llama-server`, or optional Ollama) and falls back to free Google Translate if local inference is unavailable.

> **Compatible with**: DSH `0.2.0-rc.2` / `0.2.1-rc.2` / `0.3.0-rc.2` + Cordis `4.0.4`–`4.2.0` (bundled with DSH Desktop)

---

## Why Use This Plugin?

Models frequently think in English even when you chat in another language. This plugin does one thing well: **it makes the model's thought process effortless to read without touching your conversation data**.

- **Side-by-side bilingual view**: Expand any `Think` block to see the original text on the left and the translation on the right, aligned paragraph by paragraph. Hover over any row to highlight both sides together.
- **Display-only & zero context pollution**: Translations only exist on screen. They are never written back to session logs and never fed into the model context.
- **Code & technical tokens stay intact**: Fenced code blocks, inline code, file paths, commands, URLs, and function calls (`fn()`) are preserved verbatim and never mangled by the translator.
- **33+ target languages**: Powered by **Tencent Hy-MT3**, supporting Simplified/Traditional Chinese, English, Japanese, Korean, French, German, Spanish, Portuguese, Russian, Arabic, Hindi, Thai, Vietnamese, Indonesian, and more.
- **9 UI languages**: The plugin interface (Settings page and bilingual panel) supports **简体中文, English, 繁體中文, 日本語, 한국어, Français, Deutsch, Español, and Русский**, switching live with DSH's language setting.
- **Privacy-safe fallback**: Only local inference runs by default. If the local model is unavailable, the original text is shown; nothing is sent to a third party unless you explicitly enable **Allow online translation (Google)** in Settings.

---

## How It Looks

When you expand a `Think` row in a conversation, you get a two-column view:

| Source | Translation |
|---|---|
| I should check the repo layout first. | 我应该先看看仓库结构。 |
| Run `npm test` before touching the host routes. | 修改服务端路由前先运行 `npm test`。 |

- **Hover sync & quick toolbar**: Moving your cursor over any paragraph highlights both sides simultaneously. A lightweight toolbar lets you switch between **Dual / Translation / Source** views, copy the full translation in one click, and see which engine or local cache served the translation.
- **Zero-waste auto-skip**: Technical-only paragraphs and paragraphs already in your target language are skipped automatically (0 requests, never waking the local model).
- **Responsive layout**: Automatically stacks vertically when the panel width is narrower than `520px`.
- **Clean collapse**: Collapsing the `Think` row restores the standard DSH view and aborts any in-flight translation requests immediately.

---

## Quick Start

### 1. Install the Plugin

```bash
# Install into the DSH desktop profile (use --profile web for web mode)
dsh plugin --profile desktop add <path-to-this-repo>

# Restart DSH Desktop completely after installation (HMR does not watch node_modules)
```

Release package: download `dsh-cot-translate-0.3.0.tgz` from [GitHub Releases](https://github.com/MUMU-DADA/dsh-cot-translate/releases), then run `dsh plugin --profile desktop add <path-to-downloaded-tgz>` (or `--profile web`). The package includes compiled code, but no model weights or `llama.cpp` binaries — use the one-click setup card in Settings to download them locally with live progress bars. For a source checkout, first run `npm ci` in the repository root (builds automatically), then install using the command above.

To uninstall:

```bash
dsh plugin --profile desktop remove dsh-cot-translate
# Restart DSH Desktop completely; delete ~/.dsh/cot-translate/ to remove downloaded models & cache
```

### 2. Set Up Local Model Acceleration (One-Click in Settings)

Local inference runs headlessly via `llama.cpp`'s `llama-server` — **no installer, no system tray app, no registry/PATH edits, and no manual server startup**.

1. **Recommended — One-click setup**: Open **Settings → Chain-of-thought translation** and click **One-click setup**. The plugin automatically detects your platform and GPU (macOS Metal, Windows/Linux Vulkan GPU with automatic CPU fallback) and downloads `llama-server` plus the default **Hy-MT3 1.8B Q4_K_M** model (~1.26 GB) into `~/.dsh/cot-translate/` (never touching `node_modules` or external directories), showing live progress bars, transfer speed, and a Cancel button.
2. **Adaptive GPU & automatic CPU fallback**: Launches `llama-server` with `-ngl auto` (automatic VRAM fitting across Metal / Vulkan / CUDA / ROCm), smoothly falls back to `-ngl 99` on older binaries, and auto-downgrades to `-ngl 0` (CPU) if GPU initialization or VRAM allocation fails. The detected accelerator is displayed right on the engine card.
3. **Optional manual setup**: Existing `llama-server` binaries on `$PATH`, `~/.local/bin`, `/opt/homebrew/bin`, or `~/tools/llama.cpp/` are auto-detected and never overwritten. Models live in `~/.dsh/cot-translate/models/` (redirectable via `COTX_HOME`; set `HF_ENDPOINT` for Hugging Face mirrors).

You **do not** need to start `llama-server` manually. It launches on demand (`--no-webui`, port `28457` by default) and automatically unloads after 5 minutes idle to free 100% of VRAM and RAM. If no local runtime is installed, the original text is shown; the free Google fallback is used only after you explicitly enable **Allow online translation (Google)** in Settings.

---

## Settings (`Settings → Chain-of-thought translation`)

All settings are saved to `~/.dsh/cot-translate/settings.json` and take effect immediately without restarting DSH:

| Setting | Description |
|---|---|
| **Enable translation** | Master toggle. Turn off to show original reasoning text only. |
| **Translation timing** | **Semi-auto** (translates only when you expand a thought block) or **Auto** (translates in the background as soon as thinking finishes, even while collapsed). |
| **Target language** | Choose from 33+ languages supported by Hy-MT3. Defaults to your DSH client language on first run. |
| **Local translation model** | Switch between the default **Hy-MT3 1.8B Q4_K_M** fallback (~1.5 GB VRAM, fastest), **1.8B Q8_0** (~2.3 GB VRAM), or **7B Q4_K_M** (~5 GB VRAM, highest quality). Download, cancel, update, or delete optional models right from the UI with live progress bars and transfer speed. |
| **Translate with conversation model** | Use the API model selected in your current chat session instead of local VRAM (incurs API token costs; local model remains as fallback). |
| **Allow online translation (Google)** | **Off by default.** When off, translation stays local and the original text is shown if the local model fails. When on, the reasoning text is sent to Google's free endpoint only if the local model is unavailable. **Privacy-sensitive; review before enabling.** |
| **Translation cache** | Caches translations on disk (`~/.dsh/cot-translate/cache/`, up to 50 MB, storing **translations only** and never source text). Instant 0 ms hits across restarts; one-click clear. |
| **Auto-unload when idle** | Automatically stops the local `llama-server` after 5 minutes idle (configurable `1 / 3 / 5 / 10 / 30 min` or resident) to release all VRAM/RAM; also stops immediately on disable, API switch, exit, or clicking **Release memory**. |
| **Local service port** | Loopback port for `llama-server` (default `28457` to avoid common port conflicts). Shows live port status (free / used by our service / busy). |
| **Local model speed test** | Runs a standard sample through your active translation chain and reports average latency per segment. |

---

## UI Localization (i18n)

The plugin UI automatically follows DSH's interface language (`Settings → General → Language`):

- Built-in complete dictionaries: **简体中文 (`zh`)**, **English (`en`)**, **繁體中文 (`zh-Hant`)**, **日本語 (`ja`)**, **한국어 (`ko`)**, **Français (`fr`)**, **Deutsch (`de`)**, **Español (`es`)**, **Русский (`ru`)**.
- To check translation coverage or contribute a new language, edit `src/client/locales/<locale>.json` and run:
  ```powershell
  npm run i18n:status
  ```
  See [docs/I18N.md](docs/I18N.md) for details.

---

## Development

```powershell
npm install
npm run build        # Builds lib/index.js (host ESM) and lib/client.js (browser bundle)
npm run typecheck    # TypeScript type checking
npm test             # Runs unit, jsdom, i18n, and end-to-end HTTP tests
npm run i18n:status  # Checks locale dictionary completeness
npm run slots chat   # Inspects available DSH client UI slots
```

### Project Documentation

| Document | Purpose |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture overview, host/client data flow, caching, and privacy boundaries |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Architectural Decision Records (ADR-001 to ADR-029) |
| [docs/I18N.md](docs/I18N.md) | Localization guide for contributors |
| [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) | Licenses and attributions for third-party models and runtimes |

---

## License & Third-Party Notices

This plugin is licensed under the **[MIT License](LICENSE)** (`© 2026 dsh-cot-translate contributors`).

Third-party components used at runtime are governed by their respective licenses (see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)):

| Component | Copyright | License |
|---|---|---|
| **Hy-MT3 Translation Models** | © Tencent Hunyuan | **Apache-2.0** |
| **llama.cpp (`llama-server`)** | © ggml-org contributors | **MIT** |
