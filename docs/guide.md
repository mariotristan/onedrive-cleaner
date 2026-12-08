---
layout: guide
title: Complete guide
---

# OneDrive File Cleaner guide

A desktop app for Windows, macOS and Linux, and a Node.js CLI for personal OneDrive accounts. Find files across your drive and review them before deleting. Scans are read-only; deletion always requires selection and explicit confirmation.

## Tests and coverage

Run `npm ci` and `npm run test:coverage` with Node.js 24 to run the unit suite and enforce at least 90% aggregate line coverage. The report covers the CLI/Graph client, desktop renderer and services, Google Photos OAuth/API client, local stores, preview streaming, scan storage and power guard, certificate setup, release publisher and coverage badge generator. Electron startup and preload wiring, icon generation, and packaging/smoke scripts are outside this unit coverage scope. Tests mock provider requests and do not access real OneDrive or Google Photos accounts. Pull requests run the coverage gate, desktop startup and synthetic image and video preview checks on Windows, macOS and Linux.

The percentage badge is generated from the aggregate line coverage report. After changing tests or covered code, run `npm run coverage:badge` with Node.js 24 and commit `docs/coverage.svg` if it changed; the Linux PR check rejects an outdated badge. The adjacent workflow badge shows the default branch's checks status.

## Product page

The product page is `docs/index.html`. The guide is rendered from this Markdown file by GitHub Pages. In repository **Settings > Pages**, choose **Deploy from a branch**, then select `main` and `/docs`. GitHub Pages sites are public; review their contents before enabling publication.

## Desktop screenshots

These examples show an earlier interface; the usage guidance below reflects the latest version.

Review and filter files before confirming a deletion (example data shown):

![Desktop file review in dark mode with example files and two selected](screenshots/file-review.png)

The scan dashboard summarizes storage by file type and highlights the largest files (example data shown):

![Desktop scan dashboard with example storage categories and largest files](screenshots/scan-dashboard.png)

The app also includes client ID setup guidance:

![Desktop account setup guidance in light mode](screenshots/setup-help.png)

## Setup

These steps are for a **personal** Microsoft account (such as Outlook.com or Hotmail), not a work or school OneDrive. You will need access to a Microsoft Entra tenant where you can register applications. See [Microsoft's app registration guide](https://learn.microsoft.com/en-us/graph/auth-register-app-v2) for tenant prerequisites and screenshots.

1. **For source or CLI use, install Node.js.** Download and install an LTS release from [nodejs.org](https://nodejs.org/en/download). The desktop app launched from source requires Node.js 22.12 or newer and npm; the CLI requires Node.js 18 or newer. The installed Windows app does not require Node.js. Open a new PowerShell window on Windows, or Terminal on macOS/Linux, and check:

   ```text
   node --version
   ```

2. **For source or CLI use, get this project.** Clone the repository if you have Git and access to it:

   ```text
   git clone https://github.com/mariotristan/onedrive-cleaner.git
   cd onedrive-cleaner
   ```

   Alternatively, download the ZIP from the repository's **Code** menu, extract it, and open a terminal in the extracted folder.

3. **Register an app.** Open [Microsoft Entra app registrations](https://go.microsoft.com/fwlink/?linkid=2083908) and sign in with an account that can register apps in your tenant. Choose **New registration**, enter a name such as `OneDrive Cleaner`, and select **Personal Microsoft accounts only** under **Supported account types**. Leave **Redirect URI** blank and select **Register**. The registration account can differ from the personal OneDrive account you sign in with later.

4. **Copy the client ID.** On the new app's **Overview** page, copy **Application (client) ID** (not Object ID). Enter it in the desktop app or replace `YOUR-CLIENT-ID` with this value in the CLI commands below.

5. **Enable device sign-in.** In **App registrations**, select your app and open **Authentication**. Under **Advanced settings**, set **Allow public client flows** (mobile and desktop flows) to **Yes**, then select **Save**. No client secret or redirect URI is needed for this tool. See [Microsoft's public client setup instructions](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-configuration#enable-public-client-flow).

6. **Add permissions.** In your app, open **API permissions** > **Add a permission** > **Microsoft Graph** > **Delegated permissions**. Search for and select **Files.Read**, then select **Add permissions**. For the desktop app or CLI deletion with `--clean`, repeat this step for **Files.ReadWrite**. CLI read-only scans request `Files.Read`; the desktop app and CLI cleaning request `Files.ReadWrite` so that selected files can be deleted later. You will be asked to consent during sign-in.

If sign-in fails with **AADSTS70002** and says the client must be marked as mobile, check that the client ID belongs to this registration, enable and save **Allow public client flows** as in step 5, and try again. Also verify the registration's supported account types include personal Microsoft accounts, as in step 3.

## Desktop app

On a push or merge to `main` or `master`, the **Unit coverage 90% and desktop checks** workflow first runs all Windows, macOS and Linux checks on that commit. Only if every check succeeds does it build installers and create a `build-<commit SHA>` tag and release containing packages for all three platforms. These are build identifiers, not application version numbers. Manual runs also require all checks to pass before building artifacts, but do not publish a release. Platform-specific Actions artifacts are retained for 30 days. Download the appropriate package from **Releases** or extract its artifact from a successful run under **Actions**.

The Windows x64 `.exe` installs for the current user. For macOS, choose the `.dmg` for Apple Silicon (`arm64`) or Intel (`x64`), open it, and drag the app to Applications. Linux x64 users can install the `.deb` on Debian/Ubuntu or mark the `.AppImage` executable and run it; AppImage may require FUSE. These builds are **unsigned**, and macOS builds are not notarized. Windows SmartScreen and macOS Gatekeeper may block or warn about them; only run packages from a source you trust.

To build packages locally, run the relevant command on its target platform:

```text
npm ci
npm run dist:win     # Windows x64
npm run dist:mac     # macOS Intel and Apple Silicon
npm run dist:linux   # Linux x64 DEB and AppImage
```

Packages are written to `dist`. Linux builds require the usual Electron packaging tools and libraries. To launch the desktop app from source on Windows, macOS or Linux, open a terminal in the project folder:

```text
npm ci
npm start
```

Installing dependencies downloads the Electron runtime. On macOS, `npm start` builds an unsigned local development app in `build/dev` from the current source, with the **OneDrive File Cleaner** native Dock name and existing app icon; it rebuilds on each launch without changing the installed Electron runtime or system Dock settings. Intel builds are in `build/dev/mac` and Apple Silicon builds in `build/dev/mac-arm64`. Windows and Linux launch Electron directly. Linux requires a graphical desktop session and Electron's system libraries.

Enter your application client ID and select **Connect account**. Select **Copy code**, then **Open sign-in page** to open the verification address returned with that code and paste it there. The code is also selectable. Do not reuse a browser tab opened for a different code or manually substitute a different Microsoft device sign-in page. Follow the sign-in instructions, then select **Scan OneDrive**. To replace a code while sign-in is pending, select **Get a new code**; after an expired code, select **Connect account** again. Use only the most recently displayed code, and don't share it.

Cloud setup opens as a full-screen, step-by-step wizard. Its progress row marks the current step and shows which provider is required or optional. Connect OneDrive in step 1 before continuing; Google Photos in step 2 is optional and can be skipped to use OneDrive only. Use **Back** to revisit the OneDrive step. Completed setup collapses into the **Cloud connections** summary, which you can reopen from the left pane to change either provider's settings. Provider-specific client ID instructions remain collapsed until requested.

Optionally select **Remember app ID on this device** before connecting. After a successful sign-in, the app saves the ID in plain text as `client-id.txt` in the app's local user-data folder and fills it in next time. Uncheck the option to remove it; the app reports any storage errors. Changing the ID replaces the saved value after the next successful sign-in. Sign-in codes and tokens are never saved by this option.

For client ID setup inside the app, open **Cloud connections** and expand the provider's setup steps in the relevant wizard step.

The desktop app follows Windows 11 Fluent conventions and the system light or dark theme. The left pane holds the full-screen cloud setup wizard, scan summary and filters; a command bar holds **Scan OneDrive**, search and ordering; and the file grid shows each file's name, folder, type, and size with a bar relative to the largest file. The bottom action bar separates **Copy selected media to Google Photos** from **Delete selected files from OneDrive**. Copying leaves the originals unchanged; deletion moves files to the OneDrive recycle bin and requires typing `DELETE` before reviewing the deletion. It has a custom cloud-and-check icon and scans all file types. **Show** defaults to videos and also offers photos, documents, other files, or all files. Search by name or path, filter by extension or minimum size, and order by largest, smallest, name or extension. Select a file with its checkbox or by clicking its row. The header checkbox selects only visible results. Selections persist when filters change, with a warning showing how many selected files are hidden. Use **Review all selected files** before deleting, or **Clear selection** to start over. Changing filters or ordering clears the typed confirmation, not the selection. A new scan clears the selection. Folders, packages and shortcuts cannot be selected for desktop deletion.

The storage panel shows used and total quota as reported by Microsoft Graph; personal Microsoft storage can include other services. Selected file size is only a potential space-recovery estimate, not a guarantee of an immediate quota reduction. Recycle-bin retention, storage accounting and other Microsoft services can affect the actual result.

Set **Minimum size (MiB)** precisely with the numeric field or use the slider, which ranges from zero to the largest file in the current scan. The numeric field also allows a threshold above that maximum.

Use **Quick filter** for the largest 50 matching files, possible duplicates, files modified over a year ago, photos, documents, or videos. Categories use common file extensions (and video metadata) and may not cover every format; items without a modification date are excluded from the old-files filter. Quick filters combine with the search field; choosing a quick filter resets the file-type, extension and minimum-size filters. Select **Open** on a row to inspect the current file in OneDrive in your browser before deciding whether to delete it.

The results area has separate **Scan dashboard** and **Filtered file list** tabs. The file list is active initially and after a scan or opening a saved scan. Switch tabs with Left/Right Arrow, Home or End when a tab has focus. Switching tabs preserves filters, selections and the media preview. The dashboard becomes available after a scan and shows the size and count of videos, photos, documents and other files, plus the three largest files. Categories are mutually exclusive: video metadata takes precedence, then photo and document extensions. The dashboard covers all scanned files, not just the current filter, and updates when files are deleted. Category sizes describe file sizes, not guaranteed quota recovery. Selecting a dashboard chart category or **Review possible duplicates** applies the filter and switches to the file-list tab; nothing is selected automatically.

The dashboard also ranks the five largest folders by the total size of scanned files inside each, including descendants. Nested folders overlap, so do not add their totals. **Possible duplicates** groups files with the same size and OneDrive-provided SHA-1 hash; files without a valid SHA-1 are omitted. Hash matches are not byte-verified and may not be identical. Expand a group to review its paths or use **Review possible duplicates** to filter the file list. Nothing is selected automatically.

The desktop app records up to 50 successful scans per account in local scan history, with date, file count, total scanned file size and available quota used. It shows the change in scanned size since the previous scan; reopening a saved scan does not create an entry. History contains no file names or credentials and can be removed with **Clear scan history**. Storage errors appear in the dashboard.

Use **Protected folders** to protect a folder from the latest scan. The desktop app stores folder IDs and paths locally, separately for each drive, and checks current folder ancestry before deletion and again after confirmation; files inside protected folders are skipped. If ancestry cannot be verified, deletion stops. Protection applies only to this desktop app on this device, not the CLI or other apps. Avoid moving folders during deletion: Microsoft Graph cannot make an ancestry check and deletion atomic. Reopened scans retain protection but require a new scan to add folders. Local protection files contain folder paths and are not encrypted by the app.

Selecting an individual image or video opens its preview in a pane to the right of the file list; the most recently selected media file is shown. A spinner remains until the image loads and decodes or video metadata loads; it respects reduced-motion settings. Selecting other file types does not interrupt it, and selecting all visible files does not start previews. Deselecting the previewed file or clearing the selection closes it; **Close preview** leaves the selection unchanged. Use **Open** to inspect any file in OneDrive. Image previews support JPEG, PNG, GIF, WebP, AVIF and BMP files up to 8 MiB; recognized unsupported image formats (HEIC, HEIF, TIFF and RAW) and larger images show a local **Not supported** placeholder with an option to open the file in OneDrive. Network, authentication and download failures remain explicit errors, not unsupported-format placeholders. Previews use network data and may not work with every format, codec or OneDrive download host. The short-lived download URL stays in the main process and is not saved; closing the preview, starting a scan or deletion, or switching accounts stops the stream.

While scanning, live counters show items encountered, videos found, folders completed and folders queued. The total is not known in advance, so progress remains indeterminate; results appear when the scan completes.

Expand **Detailed dashboard** to see a storage distribution chart and the five file extensions using the most space, with counts and sizes. Files without an extension are grouped as `(none)`. The chart uses scanned file sizes, not the account's total quota; zero-byte scans have no distribution to plot.

Select a storage distribution segment or its category label to show that category's files; select it again or choose **All files** in **Show** to clear the category filter. The **Show** filter offers the same choices, including zero-byte categories, and combines with the other filters. Selecting a chart category clears the search and other restrictive filters so all matching files are shown. Existing file selections remain selected, including any hidden by the filter, and the deletion confirmation is cleared. Dashboard totals continue to cover the full scan.

**Save scan** writes a JSON snapshot to a location you choose; **Open scan** reopens it after signing in to the same OneDrive, without rescanning. Snapshots contain private file names, paths, IDs and metadata but no credentials or tokens; protect and delete them as you would other sensitive files. They are not encrypted by the app. The app limits saved scans to 128 MiB. Results may be stale: before deletion, the app checks each file's ID, name, size, parent and version against OneDrive. Files with missing metadata, missing files, or changed files are skipped, and each deletion uses a version precondition. A scan is required again after a verification or deletion failure.

While a desktop scan is running, the app requests that the computer stay awake; the display may still turn off. This does not change system power settings, prevent manual sleep, or keep the computer awake once the scan ends. The status shows the current stage and live item and folder counts; because the total isn't known in advance, the scan indicator is indeterminate. Select **Abort scan** to stop an ongoing scan; partial results are discarded. To sign in again, select **Switch account**; choose the desired Microsoft account in the browser. Starting a new sign-in clears the previous scan and selection.

To delete, type `DELETE` and select **Review OneDrive deletion**. After checking selected files, a final confirmation dialog shows the eligible count and size and how many were skipped; cancel it to leave files untouched. Confirming moves eligible files to the OneDrive recycle bin. Retention and recovery depend on OneDrive settings; files may eventually be permanently deleted. Deletion progress is shown per file. If a deletion fails, the app stops and requires another scan because the failed file's state may be uncertain. The deletion report separates deleted, failed and skipped files; **Save report** writes it as JSON. Reports contain private paths and are not encrypted by the app.

To empty that recycle bin, use **Empty recycle bin in OneDrive web...** in **Storage**. This app signs into personal Microsoft accounts; Microsoft Graph does not document an operation to list and empty their entire OneDrive recycle bin. The app therefore opens OneDrive web only after a warning and your confirmation; opening it deletes nothing. Check that the browser is signed into the same account, review the recycle bin, then select **Empty recycle bin** and confirm on OneDrive. **Emptying is irreversible and affects all items in the bin, including those deleted outside this app.** The app cannot report the bin's item count, total size, or completion; it does not request additional permissions or perform permanent deletion. Scan again to refresh storage afterward. Microsoft's [drive item deletion API](https://learn.microsoft.com/en-us/graph/api/driveitem-delete?view=graph-rest-1.0) moves files to the bin; its [permanent deletion API](https://learn.microsoft.com/en-us/graph/api/driveitem-permanentdelete?view=graph-rest-1.0) bypasses the bin for a known item and is not an empty-bin operation. The [container recycle-bin API](https://learn.microsoft.com/en-us/graph/api/filestoragecontainer-delete-recyclebinitem?view=graph-rest-1.0) applies to SharePoint Embedded containers, not this app's personal OneDrive.

The app requests write permission at sign-in but does not modify files during a scan. Tokens remain in memory. It detects videos using OneDrive metadata and common filename extensions; unrecognized videos may be missed, and a matching extension does not guarantee a file is a video. Shortcuts and their targets are not scanned.

If scanning reports a network failure, note the operation and diagnostic code shown, check connectivity, DNS, proxy, firewall and certificate settings, and retry. The desktop app uses Electron's embedded Node runtime and trusts system certificates in addition to its default certificates, without disabling TLS verification. Its network configuration can still differ from the CLI's installed Node runtime. An HTTP 403 instead indicates a response from Microsoft Graph: check the app's delegated permissions and consent. Avoid sharing device codes, tokens, file names, or URLs when seeking help.

## Google Photos migration

The desktop app can copy selected OneDrive photos and videos to either your Google Photos library or a new album created by this app. Google Photos has albums, not folders, so OneDrive folder structure is not preserved. Documents and other unsupported formats, empty files, and media over the API limit are listed as skipped. Supported photos are limited to 200 MB each and videos to 20 GB each; Google documents a 10,000-request-per-project daily quota. Uploads are stored at original quality, and files over 25 MB count toward Google Account storage. [Supported upload formats and limits](https://developers.google.com/photos/library/guides/upload-media), [API quotas](https://developers.google.com/photos/overview/api-limits-quotas).

To connect, create or select a Google Cloud project, enable the [Google Photos Library API](https://console.cloud.google.com/apis/library/photoslibrary.googleapis.com), configure the OAuth consent screen, and create an OAuth client ID of type **Desktop app**. Add your Google account as a test user while the OAuth app is in testing, then open **Cloud connections**, continue to step 2, enter the client ID and its matching client secret, and select **Connect Google Photos**. The client secret is required to connect; the button stays disabled until it contains non-whitespace text. Google Photos setup is optional. The app uses Google's desktop OAuth flow with a local loopback callback and PKCE. The client secret is sent only to Google and remains in memory while connected; it is never saved. It requests only [`photoslibrary.appendonly`](https://developers.google.com/photos/overview/authorization). The client ID can optionally be saved on this device; access and refresh tokens remain in memory. Google's OAuth verification is required before distributing the app publicly. See Google's [desktop-app OAuth guidance](https://developers.google.com/identity/protocols/oauth2/native-app) and [Photos API updates](https://developers.google.com/photos/support/updates).

For local development, set `GOOGLE_PHOTOS_CLIENT_ID` in the environment before launching to prefill the client ID field. This variable is only a convenience: it is not saved by the app, and it does not authorize an account, start a transfer, or upload anything. Do not put a client secret or OAuth tokens in the environment or source files, and do not commit credentials. In PowerShell, run `$env:GOOGLE_PHOTOS_CLIENT_ID = "YOUR_DESKTOP_CLIENT_ID"` followed by `npm start`. On macOS or Linux, run `GOOGLE_PHOTOS_CLIENT_ID="YOUR_DESKTOP_CLIENT_ID" npm start`.

Choose the library or enter a new album name, select **Review copy**, check the eligible and skipped files, then select **Start copy**. Files are revalidated against the latest OneDrive scan and uploaded one at a time with per-file progress. A provider-confirmed creation is reported as accepted and includes its Google Photos item ID; the app cannot compare the uploaded bytes against the original. It never deletes or changes OneDrive originals. Copies create new items and do not overwrite existing items, but append-only access cannot inspect your existing library or albums, so duplicates already in Google Photos cannot be detected. A failure during media-item creation may have an uncertain outcome and is not offered for automatic retry, avoiding a possible duplicate. Other failed items can be retried from the report.

If Google Photos returns HTTP 429, the app marks the file retryable and tells you to wait at least 30 seconds before selecting **Retry failed files**.

### Provider feasibility comparison and MVP selection

Reviewed 2026-12-02 against provider documentation. These APIs can be called directly from a cross-platform desktop app; none requires routing file contents through a new service. Quotas and service limits can change, so check the linked provider documentation and project/account settings before large transfers.

| Provider and official API | Personal-account access and setup | Transfer limits, destination structure, and fit |
| --- | --- | --- |
| [Google Photos Library API](https://developers.google.com/photos/library/guides/upload-media) | Google OAuth 2.0 with a Cloud project and consent screen. The app requests only `photoslibrary.appendonly`; public distribution requires Google's OAuth verification. | Designed for photos and videos, not arbitrary files: photos up to 200 MB and videos up to 20 GB. Uploads add new items to the user's library and may be added to albums created by the app; existing library items and albums cannot be read with this scope. It has a 10,000-request-per-project-per-day Library API quota and does not preserve OneDrive folders. Cross-platform direct HTTPS uploads are supported. **Selected for this user-requested media-only MVP**, with those limits stated in the UI and report. |
| [Google Drive API](https://developers.google.com/workspace/drive/api/guides/about-sdk) | Supports a user's personal **My Drive** with OAuth 2.0. `drive.file` is the narrowest recommended write scope for files the user opens, creates, or shares with the app; a Picker flow is needed to let the user choose an existing target. Broader Drive scopes increase review and verification burden. | Supports general file types, real folder resources, and resumable uploads (recommended for larger or interruption-prone transfers). API quotas are enforced per project and account. This is the strongest candidate for a future **generic file-and-folder** destination; it is not interchangeable with the requested Google Photos library. |
| [Apple iCloud](https://developer.apple.com/documentation/fileprovider) | Apple's documented File Provider and [document picker](https://developer.apple.com/documentation/uikit/providing-access-to-directories) APIs expose user-selected files and provider extensions through Apple operating systems. [CloudKit](https://developer.apple.com/icloud/cloudkit/) stores data in app-specific containers; it is not a general iCloud Drive API. | These are OS-integrated access models, not a cross-platform cloud upload API for this Windows/macOS/Linux Electron app. A native Apple-only integration or local file handoff would be needed, so this is not a fit for the current client. |
| [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html) | Requires an AWS account, bucket, region, and a policy granting write access. AWS supports IAM roles, federation, and temporary credentials; long-lived access keys should not be embedded in the app. | A single API upload supports objects up to 5 GB; multipart upload supports objects up to 50 TB and can retry individual parts. Buckets contain flat object keys: slash-delimited prefixes only look like folders. The REST API/SDKs are cross-platform, but account, IAM, billing, and bucket setup are a high burden for personal users. |
| [Azure Blob Storage](https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob) | Requires an Azure subscription, storage account, and container. Microsoft Entra ID with Azure RBAC or a scoped SAS can authorize uploads; permissions and account setup are more involved than a consumer-drive OAuth flow. | Supports direct REST/SDK uploads, including large block-blob transfers. `Put Blob` replaces content at an existing name unless the client uses a conditional create; conflict handling must therefore be explicit. Blob names are flat unless the account uses hierarchical namespace. The API is cross-platform, but storage-account setup and cloud-specific permissions make it a specialist destination. |

For this release, Google Photos is the selected provider because the requested first transfer is media-only, the official append-only scope limits access to new uploads, and the API is usable directly from all supported desktop platforms. This is not a claim that Google Photos is a general file-storage destination. If broader file and folder migration becomes the priority, Google Drive is the recommended next candidate because it has native file/folder resources and resumable uploads; its separate OAuth scopes, Picker-based target selection, quota management, and verification requirements need their own implementation and review.

## CLI usage

In the project folder, run the read-only video scan. Replace `YOUR-CLIENT-ID` with the ID from step 4:

**Windows (PowerShell):**

```powershell
node .\onedrive-sizes.js --client-id YOUR-CLIENT-ID --videos
```

**macOS or Linux (Terminal):**

```sh
node ./onedrive-sizes.js --client-id YOUR-CLIENT-ID --videos
```

The terminal shows a sign-in link and a short code. Open the link, enter the code, sign in with the personal Microsoft account whose OneDrive you want to scan, and approve the requested permissions. You may be asked to sign in again. Follow only the prompt you initiated and never share the code. See [Microsoft's device sign-in explanation](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code).

Scan progress is written to standard error as periodic lines with items, videos, completed folders, and queued folders. The total is not known in advance. Redirected output contains ordinary lines rather than terminal control characters. During cleanup, the CLI reports the current item and the number successfully deleted.

The script searches all accessible folders in your personal drive, prints the largest 30 matching videos, their total size in bytes, and writes all matches to `onedrive-sizes.csv`. Use `--top N` to change the number displayed (including `0`) and `--output FILE` to choose another CSV path. It recognizes videos using OneDrive's video metadata, a `video/` MIME type, or common video filename extensions. Files without these indicators can be missed; a matching extension does not guarantee a file is actually a video. Review the results before deletion. Shortcuts and their targets are not scanned or deleted.

Omit `--videos` to retain the general scan of all files, folders, packages and shortcuts.

Use `--sort size` (the default) for largest first, or `--sort type` to group files by their final filename extension, ignoring case. Files without an extension (including names such as `.gitignore`) follow the extension groups; folders, packages and shortcuts follow in separate groups. Items within each group are largest first. For example, append `--sort type --top 50` to either scan or cleaner command.

After the results appear in an interactive terminal, enter `size` or `type` at the prompt to change the order without signing in or scanning again. Each change rewrites the CSV in the selected order and redisplays the first `--top` items. Press Enter to finish. In non-interactive read-only runs, there is no prompt; the CSV uses the order chosen with `--sort`.

To select items to remove, add `--clean` in an interactive terminal:

**Windows (PowerShell):**

```powershell
node .\onedrive-sizes.js --client-id YOUR-CLIENT-ID --videos --clean
```

**macOS or Linux (Terminal):**

```sh
node ./onedrive-sizes.js --client-id YOUR-CLIENT-ID --videos --clean
```

After scanning and exporting the CSV, optionally change the sort order as described above, then enter `delete` at the prompt. The cleaner lists all matching videos in the current order, regardless of `--top`. Enter one or more item numbers separated by commas, or `all` to select every matching video. Review the names and total size, then type `DELETE` exactly to confirm; press Enter to cancel. **Deletion moves files to the OneDrive recycle bin**, where retention and recovery depend on OneDrive settings; they may eventually be permanently deleted. A failure stops further deletions and reports how many succeeded; the failed item's state may be uncertain. The CSV describes the drive before deletion.

In general `--clean` mode without `--videos`, folders, packages and shortcuts can also be selected. Deleting a folder or package deletes its contents; selecting both a parent and its descendant is rejected. The `all` selection is available only in video mode.

Folder sizes include their contents, so do not sum folder and child sizes to calculate total space. Shortcuts are listed but their contents are not followed; selecting one deletes the shortcut rather than its target. The report can contain private file names and links, so store and share it carefully. The default report is ignored by Git; custom output paths are not automatically ignored. Authentication tokens are kept in memory only.
