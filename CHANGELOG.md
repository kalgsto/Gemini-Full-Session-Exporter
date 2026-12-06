# Changelog

All notable changes to this project are documented in this file.

## [v1.4.0] - 2026-12-06

### Added
- 1-click `Clean` Privacy Scrub toggle and Settings popover (`custom redaction terms`, strip thinking panels, strip clock timestamps/URLs).
- Direct PDF export with dark-first `64ch` reading layout and Light (Print) grayscale/black-toner option.
- Click-and-drag (desktop), tap-and-hold (touchscreen), and keyboard arrow repositioning with viewport clamping and `localStorage` persistence.
- Custom WCAG 2.2 SC 1.4.13 tooltip engine across both the Shadow DOM toolbar and exported HTML archive.
- Responsive mobile/tablet layout (`390px` zero-overflow support, `44x44px` coarse-pointer touch targets, mobile prompt index drawer).

### Changed
- Tightened exported HTML and PDF prose reading measure to `64-65ch` with `1.68` line-height and wider paragraph spacing.
- Upgraded floating toolbar to Shadow DOM isolation with OKLCH color tokens and non-blocking inline status feedback.

### Fixed
- Prevented `will-change: transform` from trapping `position: fixed` tooltips off-screen.
- Guarded `localStorage` reads/writes against `SecurityError` on `file://` and restricted frames.
- Replaced `break-inside: avoid` on tall `.turn` cards in print mode so long responses paginate cleanly.