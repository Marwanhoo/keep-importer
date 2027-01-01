# Keep Importer

**Import your notes into Google Keep** — from a Google Takeout export, plain
text, HTML, Markdown, CSV, JSON, or a folder of pictures.

Google Keep lets you export your notes but gives you no way to import them.
Moving to a new Google account, or into Keep from another app, means
re-creating every note by hand. Keep Importer does that work for you: it reads
your export and creates the notes in Google Keep, with their labels, colours,
checklists, images and formatting.

It is a Manifest V3 browser extension with no dependencies, no build step and
no server. Your notes go from your computer straight into your own Google Keep
and nowhere else.

<p align="center">
  <img src="docs/panel-notes.png" alt="The importer showing the notes found in an export" width="270">
  <img src="docs/panel-progress.png" alt="An import in progress" width="270">
  <img src="docs/panel-done.png" alt="A finished import" width="270">
</p>

## Contents

- [What is imported](#what-is-imported)
- [Where notes can come from](#where-notes-can-come-from)
- [Install](#install)
- [Import your notes](#import-your-notes)
- [Options](#options)
- [How it works](#how-it-works)
- [Nothing lost, nothing doubled](#nothing-lost-nothing-doubled)
- [Limits](#limits)
- [Questions and problems](#questions-and-problems)
- [Development](#development)
- [Privacy](#privacy)
- [Author](#author)
- [Licence](#licence)

## What is imported

| | Imported | Notes |
| --- | :---: | --- |
| Title and text | ✅ | Line breaks, blank lines, tabs and spacing are kept exactly |
| Right-to-left and mixed-direction text | ✅ | Arabic, Hebrew and others, paragraph by paragraph |
| Bold, italic, underline, headings | ✅ | |
| Checklists | ✅ | Including which items are ticked |
| Labels | ✅ | Missing labels are created |
| Colours | ✅ | All eleven Keep colours |
| Pinned and archived notes | ✅ | Pinned stay pinned, archived stay archived |
| Images | ✅ | PNG, JPEG, GIF and WebP up to 10 MB, in their original order |
| Order of the notes | ✅ | Notes are created oldest first, so the newest ends up on top |
| Notes in the bin | ➖ | Left out unless you switch them on |
| Creation and edit dates | ➖ | Keep dates a note when it is created. Optionally each note can end with its original date |
| Reminders, collaborators | ❌ | Not part of an export, or not something to repeat on your behalf |
| Voice recordings | ❌ | Keep's web app cannot attach them |

## Where notes can come from

| Source | What to choose |
| --- | --- |
| **Google Keep** (via [Google Takeout](https://takeout.google.com/)) | The `.zip` exactly as downloaded (several parts are fine), the extracted `Keep` folder, or individual files. The `.json` files are read; where they are missing, the `.html` pages are read instead |
| **Plain text** | `.txt` files — one note per file, titled after the file |
| **HTML** — saved web pages, notes exported by other apps | `.html` / `.htm` files — one note per file. Headings, bold, italic and underline are kept; lists, tables and links become readable text; pictures in the page are attached |
| **Markdown** — Obsidian, Bear, Joplin, Notion exports, plain `.md` files | Files or a whole folder. Front-matter `tags` become labels, a file of `- [ ]` tasks becomes a checklist, embedded images are attached |
| **CSV / TSV** | One note per row. Columns are recognised by name: `title`, `text` (or `content`, `body`), `labels` (or `tags`), `color`, `pinned`, `archived`, `created` |
| **JSON** | A list of notes using the same names as the CSV columns, plus `items` for checklists. [Simplenote](https://simplenote.com/) exports work as they are |
| **Pictures** | `.png`, `.jpg`, `.gif`, `.webp` — each picture that no note already uses becomes a note of its own, titled after the file |
| **Anything else that is text** | A file of another type that you pick directly (a `.log`, a `.yaml`, a JSON file that is not a list of notes…) becomes a text note |

Different formats can be mixed in one go. Anything that is not imported is
listed, with the reason.

## Install

### From the Chrome Web Store

_Coming soon._

### From source

1. Download this repository (**Code → Download ZIP**, then unzip) or clone it:
   `git clone https://github.com/Marwanhoo/keep-importer.git`
2. Open `chrome://extensions` in Chrome, Edge, Brave or another Chromium-based
   browser (version 116 or newer).
3. Switch on **Developer mode** (top right).
4. Choose **Load unpacked** and select the `extension` folder.
5. Pin the extension to the toolbar if you like.

## Import your notes

### 1. Get your export

For Google Keep: open [Google Takeout](https://takeout.google.com/), choose
**Deselect all**, tick **Keep**, and create the export as a **.zip**. Download
it when it is ready. You do not need to unzip it.

### 2. Open Google Keep

Open [keep.google.com](https://keep.google.com/) and sign in to the account
that should receive the notes.

### 3. Open the importer

Click the Keep Importer icon in the toolbar. A panel opens beside Google Keep
and shows which account the notes will go to.

### 4. Choose your notes

Drop the export onto the panel, or use **Choose files** / **Choose folder**.
The panel shows what it found: how many notes, labels, images, checklists.

### 5. Import

Press **Test with 1 note** first if you want to see a single note arrive, then
**Import**. You can pause, resume or stop at any time.

Keep the panel and the Google Keep tab open while it runs. You can work in
other tabs or other apps meanwhile; the import keeps going in the background,
only slower. With the Keep tab visible, expect roughly one to two seconds per
note, plus a few seconds for each image — a couple of thousand notes take
about an hour.

When it has finished, the panel says how many notes were imported and lists
anything that needs your attention. A report can be downloaded.

## Options

| Option | Default | What it does |
| --- | :---: | --- |
| Labels | on | Create missing labels and add them to the notes |
| Colours | on | Keep each note's background colour |
| Pinned notes | on | Keep pinned notes pinned |
| Images | on | Attach the images of each note |
| Text formatting | on | Keep bold, italic, underline and headings |
| Archived notes | on | Import archived notes and keep them archived |
| Notes in trash | off | Also import notes that were in the bin |
| Skip already imported | on | Leave out notes that were imported into this account before |
| Add original date | off | End each note with the date it was created |
| Speed | Normal | The pause between notes: Careful (about 1.6 s), Normal (0.7 s) or Fast (0.25 s). Every speed checks each note in the same way, and the panel shows how long each one will take |
| Only notes with these labels | all | Import a part of your notes |

## How it works

Google Keep has no public API for personal accounts. The only way to add a
note is the Keep web app itself, so the extension operates that page the way a
person would: it opens a new note, puts in the title and text, adds labels,
colour and images, and closes the note so that Keep saves it.

```
 ┌────────────────────────┐     one note at a time     ┌──────────────────────────┐
 │ Side panel             │ ─────────────────────────▶ │ Google Keep tab          │
 │  reads your files      │                            │  page driver creates the │
 │  plans the import      │ ◀───────────────────────── │  note and checks that    │
 │  shows progress        │     result, what is saved  │  Keep has it right       │
 └────────────────────────┘                            └──────────────────────────┘
```

A few things make this dependable rather than fragile:

- **Text is pasted, not typed.** Keep's editor handles a paste itself, so line
  breaks, tabs, right-to-left paragraphs and formatting arrive intact — and a
  long note takes no longer than a short one.
- **Every step is checked.** After the text goes in, the extension reads it
  back from Keep and compares it with the original. A note that did not arrive
  intact is discarded and tried again instead of being saved wrong.
- **It does not depend on Keep's language.** Buttons are found by their role
  and position, not by their English names.
- **It keeps going in the background.** Browsers slow hidden tabs down, after
  five minutes to one timer tick a minute, which would stall Keep's saving.
  During an import the extension keeps the Keep tab awake, and keeps its own
  time outside the tab.
- **It is the only part that knows Keep's page.** Everything about Keep lives
  in [one file](extension/content/driver.js). When Google changes Keep, that is
  the file to update.

Reading the export needs no library either: ZIP archives are read with the
browser's own decompression, one entry at a time, so a multi-gigabyte export
does not have to fit in memory.

## Nothing lost, nothing doubled

Google Keep uploads a note a few seconds _after_ it is closed. Close or reload
the Keep tab in that window and the note is gone, even though it was on your
screen. An importer that simply counts the notes it created would report
success and lose them.

Keep Importer treats a note as imported only once Google Keep shows that
everything is saved. If the Keep tab is reloaded, closed, or the connection
drops in the middle of an import:

- the import pauses and tells you what happened;
- when it continues, it checks which of the latest notes actually reached
  Google Keep and creates only the missing ones again.

And because it remembers what has been saved for each Google account, running
the same import twice does not create duplicates — it carries on where it
stopped.

## Limits

- **Desktop, Chromium-based browsers** (Chrome, Edge, Brave, Vivaldi…),
  version 116 or newer.
- **Google Keep's own limits apply**: 19,999 characters per note (a longer note
  from another source is split into numbered parts), 999 characters per title,
  50 labels per note, images up to 10 MB.
- **Speed** is set by Keep's web app, not by your computer.
- **If Google changes Keep's page**, some steps may stop working until the
  extension is updated. It notices, stops, and does not save broken notes.

## Questions and problems

**The panel says Google Keep isn't ready.**
Wait for the Keep page to finish loading, or reload it. If it stays that way,
Keep's page has probably changed: use **Copy diagnostics** and
[open an issue](../../issues).

**Some notes were imported "with notes".**
Open **Details** in the panel. Typical reasons: an attachment type Keep does
not accept (a voice recording), an image missing from the export, or a label
that could not be added.

**The import stopped and asks for my attention.**
The panel says why — usually the connection dropped or the Keep tab was
closed. Fix that and press **Resume**.

**Can I use my computer while it runs?**
Yes. Use other tabs and apps freely; just leave the panel and the Keep tab
open.

**Is it safe to run the import again?**
Yes. Notes that are already in the account are skipped.

**I imported into the wrong account.**
The panel always shows the account before you start. Imported notes are
ordinary Keep notes; select and delete them in Keep.

**Does it work with a Google Workspace account?**
Yes, as long as Google Keep is enabled for the account.

## Development

There is nothing to install and nothing to build.

```sh
npm test          # the whole test suite: Node's built-in runner, no dependencies
npm run package   # dist/keep-importer-<version>.zip for the Chrome Web Store
```

The code that does not need a browser — reading ZIP files, parsing every
format, planning an import, running it, recovering after an interruption —
lives in [`extension/core`](extension/core) and is covered by the tests. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the layout, how to add a source format,
and what to do when Google Keep changes.

## Privacy

The extension has no server, makes no network requests of its own, and
contains no analytics. It can access one site only: `keep.google.com`. See
[PRIVACY.md](PRIVACY.md) for the details.

## Author

Designed and built by [Marwanhoo](https://github.com/Marwanhoo). Questions,
ideas and bug reports are welcome in the [issues](../../issues).

## Licence

[MIT](LICENSE) © Marwanhoo

---

Google Keep and Google Takeout are trademarks of Google LLC. This project is
not affiliated with, sponsored by or endorsed by Google.
