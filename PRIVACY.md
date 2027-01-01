# Privacy policy

_Last updated: 1 January 2027_

Keep Importer is a browser extension that copies notes you choose from your
computer into your own Google Keep account. This page explains, in full, what
it does with your data. The short version: **nothing leaves your browser except
the notes you import, and those go only to Google Keep.**

## What the extension handles

| Data | Where it comes from | What happens to it |
| --- | --- | --- |
| The files you pick (export archives, folders, note files) | Your computer, when you choose or drop them | Read inside the extension's panel, in your browser's memory. Never uploaded, never stored. |
| The notes found in those files (titles, text, checklists, labels, images) | The files above | Typed and pasted into the Google Keep page that is open in your browser, exactly as if you had done it by hand. From there Google Keep saves them to your account under [Google's own privacy policy](https://policies.google.com/privacy). |
| The e-mail address of the Google account open in Keep | Read from the Keep page | Shown in the panel so you can see where notes will go, and used to name the local record below. Not sent anywhere. |
| A record of what has been imported | Created by the extension | A list of short fingerprints (not the notes themselves), kept in the extension's local storage in your browser, so that a second import does not create duplicates. |
| Your settings (which options are switched on) | The panel | Kept in the extension's local storage in your browser. |

## What the extension does not do

- It has **no server**. There is nothing to send data to.
- It makes **no network requests** of its own. It contains no analytics, no
  tracking, no advertising and no remote code.
- It does **not read your existing Google Keep notes**, with one narrow
  exception: if the Keep page is reloaded or closed in the middle of an import,
  the extension looks at the titles and opening words of the newest notes in
  the list to work out which of the notes it had just created were saved, so
  that none is lost or duplicated. That comparison happens in the page and is
  not stored.
- It does **not sell or share** anything, because it does not collect anything.

## Permissions, and why each is needed

| Permission | Why |
| --- | --- |
| Access to `https://keep.google.com/*` | To create the notes in the Google Keep page. The extension can touch no other site. |
| `scripting` | To place the script that operates the Keep page into that page, only when you open the importer. |
| `sidePanel` | To show the importer next to Google Keep. |
| `storage` | To remember your settings and which notes were already imported. |

## Removing your data

Everything the extension stores lives in your browser. Removing the extension
deletes it. Notes that were imported are ordinary Google Keep notes and stay in
your account until you delete them there.

## Open source

The complete source code is in this repository, so every statement above can
be checked.

## Changes and contact

Changes to this policy are made in this file and recorded in the repository's
history. For questions, open an issue in this repository.
