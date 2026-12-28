# Search notes

What people look for around this library, and what the site does about it.

## What people type

Measured on 28.12.2026 in Google Trends: average interest over 12 months, worldwide. Numbers compare only inside one group, they are not counts of searches. 0.0 means less than Google shows, not that nobody searches.

| Group | Phrase | Interest | Related searches |
|---|---|---|---|
| 1 | react native zoom | 29.6 | For scale |
| 1 | react native icloud | 2.4 |  |
| 1 | react native actioncable | 0.0 | For scale |

"react native icloud" is a small but clear request: people want to know how to reach iCloud at all. "Cloud sync" is our word, so it stays in the name and out of the first words of titles.

## Where each phrase is answered

| Phrase | Page |
|---|---|
| react native icloud, expo icloud | Introduction, Guide: save app data (`docs/guides/save-data-to-icloud-and-google-drive.md`) |
| react native google drive | Google Drive, the same guide |
| cloudkit react native | CloudKit |
| react-native-cloud-storage and others | Comparison (a section of `README.md`) |

## Rules the build checks

`website/plugins/seo.js` stops the build when a page has no title or description of its own, a title over 65 characters, a description outside 110 to 160, no line in `website/static/llms.txt`, or when that file links to a page that does not exist. `yarn check:docs` checks the code samples of the guides against `src/`.

A new guide: a file in `docs/guides`, an entry in `PAGES` of `website/scripts/sync-docs.mjs`, a line in `website/static/llms.txt` and a link in the footer (`website/docusaurus.config.*`). It starts with the answer, has an "Updated" line with the date, and may end with a "Questions" section, which becomes structured data.

Facts about other libraries change. When the comparison is edited, check maintenance and versions again and move the date under the table.
