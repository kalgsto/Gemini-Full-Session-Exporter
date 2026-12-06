# Gemini Full Session Exporter

A self-contained Tampermonkey / Violentmonkey userscript that exports full Google Gemini conversations (including Task-mode thinking steps, standard model thoughts, uploaded screenshots, generated images, Canvas chips, and attachment badges) as dark-first offline HTML, low-density PDF, or structured JSON.

## Features

- **Offline HTML Archive (Dark-First):** Self-contained single-file HTML with collapsible turn cards, prompt index sidebar, live keyword filter, embedded base64 images with keyboard-accessible lightbox, code copy buttons, and a `65ch` low-density reading measure.
- **Direct PDF Export (Dark or Grayscale-Safe Light):** Generates a clean, paginated `64ch` reading-measure PDF via the browser's native print engine. Defaults to dark mode for Discord and screen sharing, with a 1-click **Light (Print)** option tuned for black-toner grayscale printers.
- **1-Click Privacy Scrub (`Clean` Toggle):** Redacts email addresses, phone numbers, local user home paths, API tokens/JWTs, IPv4 addresses, and custom comma-separated terms, with optional stripping of Thinking panels and clock timestamps/URLs.
- **Draggable & Touch-Friendly Toolbar:** Click-and-drag on desktop, tap-and-hold (`320ms`) on mobile/touchscreens, or nudge with arrow keys on the grip handle. Position is clamped to the viewport and persisted in `localStorage`. Double-click the grip handle (or press `Home`) to reset.
- **WCAG 2.2 AA & Cross-Device Ready:** Isolated Shadow DOM toolbar, custom `role="tooltip"` engine (zero native `title` attributes), `:focus-visible` outlines, `44x44px` touch targets on coarse pointers, and responsive reflow down to `390px` mobile screens.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open the direct raw script link to install with automatic updates:
   - [Install Gemini Full Session Exporter (v1.4.0)](https://raw.githubusercontent.com/kalgsto/Gemini-Full-Session-Exporter/main/gemini-full-session-exporter.user.js)
3. Open any conversation on Google Gemini and use the floating toolbar (or the userscript manager menu).

## Keyboard Shortcuts (Exported HTML Archive)

| Key | Action |
| :--- | :--- |
| `/` | Focus turn search filter |
| `C` | Collapse or expand all turn cards |
| `T` | Collapse or expand all thinking panels |
| `Esc` | Dismiss active tooltip or image lightbox |

## License

MIT License. See [LICENSE](LICENSE).