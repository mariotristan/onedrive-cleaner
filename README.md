# OneDrive File Cleaner

[![CI and installers](https://github.com/mariotristan/onedrive-cleaner/actions/workflows/desktop-platforms.yml/badge.svg?branch=main&event=push)](https://github.com/mariotristan/onedrive-cleaner/actions/workflows/desktop-platforms.yml)
[![Line coverage](docs/coverage.svg)](docs/guide.md#tests-and-coverage)

[![Electron desktop](docs/badges/electron.svg)](docs/guide.md#desktop-app)
[![Node.js CLI](docs/badges/node.svg)](docs/guide.md#setup)
[![Platforms: Windows, macOS and Linux](docs/badges/platforms.svg)](docs/guide.md#desktop-app)

[![Website](docs/badges/website.svg)](https://mariotristan.github.io/onedrive-cleaner/)
[![Download latest installers](docs/badges/download.svg)](https://github.com/mariotristan/onedrive-cleaner/releases/latest)

Find large videos and other files in your **personal OneDrive**, review them, and choose what to delete. Available for Windows, macOS and Linux, with a CLI for scripted scans.

![OneDrive File Cleaner showing example files in dark mode](docs/screenshots/file-review.png)

The scan dashboard summarizes file types and the largest files using example data (screenshots show an earlier interface):

![Scan dashboard showing example storage categories and largest files](docs/screenshots/scan-dashboard.png)

Use the **Scan dashboard** and **Filtered file list** tabs to switch between all-scan summaries and filtered results without losing selections. The dashboard also highlights large folders, possible duplicates and local scan history. Protect folders from desktop cleanup before deciding what to delete.

Select an image or video to preview it in the **right-hand pane**. A spinner remains until it is ready; recognized unsupported image formats and images over 8 MiB show **Not supported** with an **Open in OneDrive** fallback. Selecting other file types does not interrupt the preview; selecting all visible files does not start previews. See the guide for supported formats, network requirements and privacy details.

**Storage** also offers **Empty recycle bin in OneDrive web...**. The app cannot list or empty a personal OneDrive recycle bin through Microsoft Graph: after a warning, it opens OneDrive web for you to verify the account, review the bin and explicitly confirm irreversible deletion there. Opening the page deletes nothing.

For development, run `npm ci` and `npm start` in the project folder. On macOS, each launch builds an unsigned local app in `build/dev` with the **OneDrive File Cleaner** Dock name and existing app icon; Windows and Linux launch Electron directly. See the guide for setup and system requirements.

**[Product page](https://mariotristan.github.io/onedrive-cleaner/)** · **[Download installers](https://github.com/mariotristan/onedrive-cleaner/releases)** · **[Complete guide](https://mariotristan.github.io/onedrive-cleaner/guide.html)** ([Markdown source](docs/guide.md))

Scans are read-only. Deletion requires explicit confirmation and moves eligible files to the OneDrive recycle bin; recovery and quota changes depend on OneDrive settings. Work and school accounts are not currently supported.
