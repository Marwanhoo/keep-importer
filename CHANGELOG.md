# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Each speed now comes with a short explanation in the panel: how long it
  waits between notes, when to choose it, and how long the chosen notes will
  take at that speed.

## [0.1.0] - 2027-01-01

First release.

### Added

- Import into Google Keep from a Google Takeout export: the `.zip` as
  downloaded, the extracted folder, or individual `.json` files.
- Import from plain text, HTML, Markdown, CSV / TSV and JSON files (including
  Simplenote exports), and from pictures: each PNG, JPEG, GIF or WebP file
  becomes a note of its own.
- Google Takeout's `.html` note pages are read when the `.json` files are
  missing.
- Notes keep their title, text, checklists with ticked items, labels, colour,
  pinned and archived state, images, and bold / italic / underline / headings.
- Right-to-left and mixed-direction text.
- Oldest-first import, so notes end up in their original order.
- Side panel with a summary of what was found, options, a one-note test,
  live progress, pause / resume / stop, and a downloadable report.
- A note counts as imported only once Google Keep has saved it. If the Keep
  tab is reloaded, closed or goes offline mid-import, nothing is lost and
  nothing is duplicated when the import continues.
- Re-running an import skips what is already in the account.
- English and Arabic interface, light and dark themes.
- No dependencies, no build step, no network access.
