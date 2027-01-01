# Contributing

Thanks for wanting to help. This page explains how the project is put together
and what a good change looks like.

## Getting started

You need [Node.js](https://nodejs.org/) 20 or newer to run the tests, and a
Chromium-based browser (Chrome, Edge, Brave…) version 116 or newer to run the
extension. There is nothing to install and nothing to build.

```sh
git clone https://github.com/Marwanhoo/keep-importer.git
cd keep-importer
npm test            # runs the whole test suite with Node's built-in runner
```

To run the extension from source: open `chrome://extensions`, switch on
**Developer mode**, choose **Load unpacked** and select the `extension` folder.
After changing a file, press the reload arrow on the extension's card.

## Layout

```
extension/
  manifest.json        Manifest V3
  background.js        service worker: opens the panel, keeps time for hidden tabs
  panel/               the side panel (HTML, CSS, and the code that wires it up)
  core/                everything that does not need a browser - and is unit-tested
    zip.js             ZIP reader (no library; uses DecompressionStream)
    sources.js         folders / files / archives / drag-and-drop -> list of files
    collect.js         list of files -> notes, whatever the formats
    parsers/           one file per source format
    model.js           the note model shared by all of the above
    richtext.js        bold / italic / underline / headings, to and from HTML
    plan.js            notes + options -> jobs for Google Keep
    runner.js          runs the jobs: pause, retry, recover, keep score
    recover.js         after a reload: which notes made it into Keep?
  content/driver.js    the only file that knows what Google Keep's page looks like
  _locales/            interface text (English, Arabic)
tests/                 unit tests, one file per area
scripts/               packaging
```

Two rules keep the project easy to trust and to maintain:

1. **No dependencies and no build step.** What is in the repository is what
   runs in the browser. Please do not add packages or a bundler.
2. **Logic lives in `core/` and is tested there.** The panel and the page
   driver stay thin.

## Adding a source format

1. Add a parser in `extension/core/parsers/` that turns the file's content
   into notes with `makeNote()` from `core/model.js`.
2. Route the file extension to it in `extension/core/collect.js`.
3. Add tests with small, made-up fixtures in `tests/` - never real personal
   notes.
4. Mention the format in the README table.

## When Google Keep changes its page

Keep has no public API for personal accounts, so notes are created by
operating the Keep web app, and Google can change that app at any time. All
knowledge of Keep's page is in `extension/content/driver.js`:

- the `KEEP` table at the top lists every element the driver looks for;
- each step verifies its result against the page and throws a `DriverError`
  with a stable `code` when it cannot.

If an import stops with "Google Keep's page did not respond as expected", the
**Copy diagnostics** button in the panel collects a content-free description of
Keep's note box. That description is what is needed to update the driver -
please attach it to the issue.

The driver must keep working in any interface language: locate things by
structure, role and stable attributes, never by English text alone.

## Changes

- Keep changes focused; explain the why in the commit message.
- Run `npm test` before opening a pull request, and add tests for new logic.
- Interface text goes in **both** `_locales/en` and `_locales/ar` (a test
  checks that they match).
- Anything that creates notes must be tried against the real Google Keep, in a
  test account, including a reload in the middle of an import.

## Reporting a problem

Please include the browser and its version, the interface language of Google
Keep, what you imported (format and rough size - not the notes themselves),
what happened, and the copied diagnostics if the import stopped.
