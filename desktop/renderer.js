const $ = (id) => document.getElementById(id);
let videos = [];
let selected = new Set();
let connected = false;
let googlePhotosConnected = false;
let connectionWizardStep = 1;
let scanned = false;
let busy = false;
let scanning = false;
let scanCancelling = false;
let scanId = 0;
let signInOperation = null;
let requestingNewCode = false;
let deviceCodeTimer;
let deviceCodeVersion = 0;
let dashboardFiles = null;
let duplicateFiles = new Set();
let protection = { available: [], protected: [] };
let preferenceTouched = false;
let preferenceBusy = false;
let preferenceCleared = false;
let preferenceLoading = true;
let googlePreferenceTouched = false;
let googlePreferenceBusy = false;
let googlePreferenceCleared = false;
let googlePreferenceLoading = true;
let transferPreview = null;
let transferActive = false;
let minimumBytes = 0;
const photoExtensions = new Set([".jpg", ".jpeg", ".png", ".gif", ".heic", ".heif", ".webp", ".tif", ".tiff", ".bmp", ".raw"]);
const documentExtensions = new Set([".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".rtf", ".odt", ".ods", ".odp"]);
const categoryIndex = { videos: 0, photos: 1, documents: 2, other: 3 };

function clearDeviceCode() {
  clearTimeout(deviceCodeTimer);
  deviceCodeVersion += 1;
  $("device-code").textContent = "";
  $("copy-code").disabled = true;
  $("copy-feedback").textContent = "";
}

function formatSize(bytes) {
  let value = Number(bytes);
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit ? value.toFixed(2) : value} ${units[unit]}`;
}

function setStatus(message, error = false) {
  message = message.replace(/^(Scan failed: )?Error invoking remote method '[^']+': (?:Error|TypeError): /, "$1");
  $("status").textContent = message;
  $("status").parentElement.classList.toggle("error", error);
}

function selectedRows() {
  return videos.filter((video) => selected.has(video.id));
}

function totalBytes(rows) {
  return rows.reduce((sum, row) => sum + BigInt(row.bytes), 0n);
}

function renderConnectionWizard() {
  $("connection-step-onedrive").hidden = connectionWizardStep !== 1;
  $("connection-step-google").hidden = connectionWizardStep !== 2;
  const status = `${connected ? "OneDrive connected" : "OneDrive not connected"} · ${googlePhotosConnected ? "Google Photos connected" : "Google Photos optional"}`;
  if ($("connection-wizard-status").textContent !== status) $("connection-wizard-status").textContent = status;
}

function updateControls() {
  renderConnectionWizard();
  $("connection-skip").textContent = connected ? "Done" : "Skip setup";
  $("connection-skip-google").textContent = googlePhotosConnected ? "Done" : "Skip Google Photos";
  $("connection-next").disabled = busy;
  $("connection-back").disabled = busy;
  $("connection-skip").disabled = busy;
  $("connection-skip-google").disabled = busy;
  $("signin-button").textContent = connected ? "Switch account" : "Connect account";
  $("signin-button").disabled = busy || preferenceBusy || preferenceLoading;
  $("client-id").disabled = busy || preferenceBusy || preferenceLoading;
  $("remember-id").disabled = busy || preferenceBusy || preferenceLoading;
  $("google-client-id").disabled = busy || googlePreferenceBusy || googlePreferenceLoading;
  $("remember-google-id").disabled = busy || googlePreferenceBusy || googlePreferenceLoading;
  $("google-photos-button").textContent = googlePhotosConnected ? "Switch Google account" : "Connect Google Photos";
  $("google-photos-button").disabled = busy || googlePreferenceBusy || googlePreferenceLoading;
  $("photos-destination").disabled = busy || !googlePhotosConnected;
  $("photos-album-title").disabled = busy || !googlePhotosConnected || $("photos-destination").value !== "album";
  $("photos-album-field").hidden = $("photos-destination").value !== "album";
  $("copy-description").textContent = googlePhotosConnected
    ? "Creates new items. OneDrive originals stay unchanged."
    : "Connect Google Photos from Cloud connections to enable copying.";
  $("review-transfer").disabled = busy || !connected || !googlePhotosConnected || !scanned || !selected.size;
  $("start-transfer").disabled = busy || !transferPreview || !transferPreview.files.length;
  $("cancel-transfer").hidden = !transferActive;
  $("retry-transfer").disabled = busy || $("transfer-report-list").dataset.retryable !== "true";
  $("scan-button-label").textContent = scanCancelling ? "Stopping scan..." : scanning ? "Abort scan" : "Scan OneDrive";
  $("scan-button").disabled = scanning ? scanCancelling : busy || !connected;
  $("filter").disabled = busy || !scanned;
  for (const id of ["file-kind", "extension", "min-size", "sort", "quick-filter"]) $(id).disabled = busy || !scanned;
  $("min-size-slider").disabled = busy || !scanned || Number($("min-size-slider").max) === 0;
  for (const button of $("pie-legend").querySelectorAll(".legend-row")) {
    button.disabled = busy || !scanned;
    button.setAttribute("aria-pressed", String(button.dataset.category === $("file-kind").value));
  }
  for (const segment of $("storage-pie").querySelectorAll(".pie-segment")) {
    segment.classList.toggle("pie-active", segment.dataset.category === $("file-kind").value);
  }
  $("save-scan").disabled = busy || !scanned;
  $("show-duplicates").disabled = busy || !scanned || !duplicateFiles.size;
  $("clear-history").disabled = busy || !scanned;
  $("protect-folder").disabled = busy || !scanned || !protection.available.length;
  $("add-protection").disabled = busy || !scanned || !$("protect-folder").value;
  for (const button of $("protected-list").querySelectorAll("button")) button.disabled = busy || !scanned;
  $("load-scan").disabled = busy || !connected;
  $("save-report").disabled = busy;
  $("clear-selection").disabled = busy || !selected.size;
  $("confirmation").disabled = busy || !scanned || !selected.size;
  $("delete-button").disabled = busy || !scanned || !selected.size || $("confirmation").value !== "DELETE" || $("min-size").hasAttribute("aria-invalid");
  $("select-visible").disabled = busy || !scanned || !visibleVideos().length || $("min-size").hasAttribute("aria-invalid");
}

function visibleVideos() {
  const query = $("filter").value.trim().toLocaleLowerCase();
  const quick = $("quick-filter").value;
  const oldCutoff = new Date();
  oldCutoff.setFullYear(oldCutoff.getFullYear() - 1);
  const result = videos.filter((video) =>
    video.path.toLocaleLowerCase().includes(query) &&
    ($("file-kind").value === "all" || categoryOf(video) === $("file-kind").value) &&
    (!$("extension").value || extensionOf(video) === $("extension").value) &&
    video.bytes >= minimumBytes &&
    (quick !== "old" || (video.modifiedAt && Date.parse(video.modifiedAt) < oldCutoff.getTime())) &&
    (quick !== "duplicates" || duplicateFiles.has(video.id)) &&
    (quick !== "photos" || photoExtensions.has(extensionOf(video))) &&
    (quick !== "documents" || documentExtensions.has(extensionOf(video))) &&
    (quick !== "videos" || video.isVideo)
  ).sort((a, b) => {
    const order = $("sort").value;
    if (order === "smallest") return a.bytes - b.bytes || a.path.localeCompare(b.path);
    if (order === "name") return a.path.localeCompare(b.path);
    if (order === "type") return extensionOf(a).localeCompare(extensionOf(b)) || b.bytes - a.bytes;
    return b.bytes - a.bytes || a.path.localeCompare(b.path);
  });
  return quick === "largest" ? result.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, 50) : result;
}

function showStorage(quota) {
  const meter = $("quota-meter");
  if (!quota) {
    $("quota-label").textContent = "Storage quota unavailable";
    meter.hidden = true;
    return;
  }
  $("quota-label").textContent = `${formatSize(quota.used)} used of ${formatSize(quota.total)}`;
  meter.max = quota.total;
  meter.value = Math.min(quota.used, quota.total);
  meter.hidden = false;
}

function installResults(files) {
  videos = files;
  selected.clear();
  $("confirmation").value = "";
  const options = [new Option("All extensions", ""), ...[...new Set(videos.map(extensionOf))].sort().map((extension) => new Option(extension, extension))];
  $("extension").replaceChildren(...options);
  scanned = true;
  $("scan-dashboard").open = true;
}

function showProtection(value) {
  protection = value;
  const protectedIds = new Set(value.protected.map((folder) => folder.id));
  const choices = value.available.filter((folder) => !protectedIds.has(folder.id)).sort((a, b) => a.path.localeCompare(b.path));
  $("protect-folder").replaceChildren(new Option("Select a folder", ""), ...choices.map((folder) => new Option(folder.path, folder.id)));
  const rows = value.protected.map((folder) => {
    const row = element("div", "protected-row");
    row.append(element("span", "", value.available.find((entry) => entry.id === folder.id)?.path || folder.path));
    const remove = element("button", "button subtle", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove protection for ${folder.path}`);
    remove.addEventListener("click", () => operation(async () => {
      showProtection(await window.cleaner.setProtection(folder.id, false));
      setStatus("Folder protection removed.");
    }));
    row.append(remove);
    return row;
  });
  $("protected-list").replaceChildren(...rows);
}

function showHistory(value) {
  $("history-feedback").textContent = value.error || "";
  const entries = value.entries.map((entry, index) => {
    const previous = value.entries[index + 1];
    let change = "";
    if (previous) {
      const difference = BigInt(entry.totalBytes) - BigInt(previous.totalBytes);
      change = difference === 0n ? " · unchanged" : ` · ${difference > 0n ? "+" : "−"}${formatSize(difference > 0n ? difference : -difference)} since previous scan`;
    }
    return element("p", "caption", `${new Date(entry.createdAt).toLocaleString()} · ${entry.fileCount} files · ${formatSize(BigInt(entry.totalBytes))}${change}${entry.quotaUsed === null ? "" : ` · quota used ${formatSize(entry.quotaUsed)}`}`);
  });
  $("scan-history").replaceChildren(...(entries.length ? entries : [element("p", "caption", "No recorded scans.")]));
}

async function refreshHistory() {
  try { showHistory(await window.cleaner.history()); }
  catch (error) {
    $("scan-history").replaceChildren();
    $("history-feedback").textContent = `Could not load scan history: ${error.message}`;
  }
}

function showReport(report) {
  if (!report) return;
  $("deletion-report").hidden = false;
  $("deletion-report").open = true;
  $("report-summary").textContent = `Deletion report: ${report.deleted.length} deleted, ${report.failed.length} failed, ${report.skipped.length} skipped`;
  const list = document.createDocumentFragment();
  for (const [label, rows] of [["Deleted", report.deleted], ["Failed", report.failed], ["Skipped", report.skipped]]) {
    for (const row of rows) list.append(element("div", "", `${label}: ${row.path}${row.reason ? ` — ${row.reason}` : ""}`));
  }
  $("report-list").replaceChildren(list);
}

function extensionOf(file) {
  const name = file.path.split("/").pop();
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : "(none)";
}

function categoryOf(file, extension = extensionOf(file)) {
  return file.isVideo ? "videos" : photoExtensions.has(extension) ? "photos" :
    documentExtensions.has(extension) ? "documents" : "other";
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function chartRow(label, value, percentage) {
  const row = element("div", "chart-row");
  const heading = element("div", "chart-label");
  const name = element("span", "chart-name", label);
  name.title = label;
  heading.append(name, element("span", "chart-value", value));
  const track = element("span", "chart-track");
  track.setAttribute("aria-hidden", "true");
  const fill = element("span", "chart-fill");
  fill.style.width = `${percentage}%`;
  track.append(fill);
  row.append(heading, track);
  return row;
}

function renderDetailedDashboard(groups, extensions, total, percentage) {
  const ns = "http://www.w3.org/2000/svg";
  const classes = ["pie-video", "pie-photo", "pie-document", "pie-other"];
  const circle = () => {
    const node = document.createElementNS(ns, "circle");
    for (const [name, value] of Object.entries({ cx: "50", cy: "50", r: "40", fill: "none", "stroke-width": "14", pathLength: "100" })) {
      node.setAttribute(name, value);
    }
    return node;
  };
  const background = circle();
  background.setAttribute("stroke", "var(--stroke)");
  const segments = [background];
  let offset = 0;
  for (const [index, group] of groups.entries()) {
    if (!total || !group.bytes) continue;
    const share = Number(group.bytes * 100000000n / total) / 1000000;
    const segment = circle();
    segment.setAttribute("class", `${classes[index]} pie-segment`);
    segment.setAttribute("data-category", group.key);
    segment.setAttribute("stroke-dasharray", `${share} ${100 - share}`);
    segment.setAttribute("stroke-dashoffset", String(-offset));
    segment.addEventListener("click", () => selectChartCategory(group.key));
    segments.push(segment);
    offset += share;
  }
  $("storage-pie").replaceChildren(...segments);
  $("pie-empty").hidden = total !== 0n;
  $("pie-legend").replaceChildren(...groups.map((group, index) => {
    const row = element("button", "legend-row");
    row.type = "button";
    row.dataset.category = group.key;
    row.addEventListener("click", () => selectChartCategory(group.key));
    const marker = element("span", `legend-marker ${classes[index]}`);
    marker.setAttribute("aria-hidden", "true");
    const count = `${group.count} ${group.count === 1 ? "file" : "files"}`;
    row.append(marker, element("span", "legend-text", `${group.name}: ${formatSize(group.bytes)} · ${count} · ${percentage(group.bytes, total)}%`));
    return row;
  }));
  const top = [...extensions.entries()].sort(([nameA, a], [nameB, b]) =>
    a.bytes === b.bytes ? nameA.localeCompare(nameB) : a.bytes > b.bytes ? -1 : 1).slice(0, 5);
  $("extension-chart").replaceChildren(...(top.length ? top.map(([name, data]) => {
    const share = percentage(data.bytes, total);
    const count = `${data.count} ${data.count === 1 ? "file" : "files"}`;
    return chartRow(name, `${formatSize(data.bytes)} · ${count} · ${share}%`, share);
  }) : [element("p", "caption", "No files in this scan.")]));
}

function renderDashboard() {
  $("scan-dashboard").hidden = !scanned;
  if (!scanned) {
    dashboardFiles = null;
    $("category-chart").replaceChildren();
    $("largest-chart").replaceChildren();
    $("folder-chart").replaceChildren();
    $("duplicate-summary").replaceChildren();
    duplicateFiles = new Set();
    $("detailed-dashboard").open = false;
    $("storage-pie").replaceChildren();
    $("pie-legend").replaceChildren();
    $("extension-chart").replaceChildren();
    return;
  }
  if (dashboardFiles === videos) return;
  const groups = [
    { key: "videos", name: "Videos", bytes: 0n, count: 0 },
    { key: "photos", name: "Photos", bytes: 0n, count: 0 },
    { key: "documents", name: "Documents", bytes: 0n, count: 0 },
    { key: "other", name: "Other", bytes: 0n, count: 0 },
  ];
  const largest = [];
  const extensions = new Map();
  const folders = new Map();
  const hashes = new Map();
  for (const file of videos) {
    const extension = extensionOf(file);
    const extensionData = extensions.get(extension) || { bytes: 0n, count: 0 };
    extensionData.bytes += BigInt(file.bytes);
    extensionData.count += 1;
    extensions.set(extension, extensionData);
    const group = groups[categoryIndex[categoryOf(file, extension)]];
    group.bytes += BigInt(file.bytes);
    group.count += 1;
    if (typeof file.sha1 === "string" && /^[0-9a-f]{40}$/i.test(file.sha1)) {
      const key = `${file.bytes}:${file.sha1.toLowerCase()}`;
      const matches = hashes.get(key) || [];
      matches.push(file);
      hashes.set(key, matches);
    }
    const parts = file.path.split("/").slice(1, -1);
    let folderPath = "";
    for (const part of parts) {
      folderPath += `/${part}`;
      folders.set(folderPath, (folders.get(folderPath) || 0n) + BigInt(file.bytes));
    }
    largest.push(file);
    largest.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    if (largest.length > 3) largest.pop();
  }
  const total = totalBytes(videos);
  const percentage = (amount, maximum) => maximum ? Number(amount * 10000n / maximum) / 100 : 0;
  $("category-chart").replaceChildren(...groups.map((group) => {
    const share = percentage(group.bytes, total);
    return chartRow(group.name, `${formatSize(group.bytes)} · ${group.count} ${group.count === 1 ? "file" : "files"} · ${share}%`, share);
  }));
  const maximum = largest.length ? BigInt(largest[0].bytes) : 0n;
  $("largest-chart").replaceChildren(...(largest.length
    ? largest.map((file) => chartRow(file.path, formatSize(file.bytes), percentage(BigInt(file.bytes), maximum)))
    : [element("p", "caption", "No files in this scan.")]));
  const largestFolders = [...folders.entries()].sort(([a, x], [b, y]) => x === y ? a.localeCompare(b) : x > y ? -1 : 1).slice(0, 5);
  const largestFolderSize = largestFolders.length ? largestFolders[0][1] : 0n;
  $("folder-chart").replaceChildren(...(largestFolders.length
    ? largestFolders.map(([name, bytes]) => chartRow(name, formatSize(bytes), percentage(bytes, largestFolderSize)))
    : [element("p", "caption", "No scanned files in folders.")]));
  const duplicateGroups = [...hashes.values()].filter((group) => group.length > 1);
  duplicateFiles = new Set(duplicateGroups.flat().map((file) => file.id));
  const duplicateSummary = [element("p", "caption", `${duplicateGroups.length} matching group(s), ${duplicateFiles.size} files.`)];
  for (const [index, group] of duplicateGroups.entries()) {
    const details = element("details", "duplicate-group");
    details.append(element("summary", "", `Group ${index + 1} · ${group.length} files · ${formatSize(group[0].bytes)} each`));
    const list = element("ul", "");
    for (const file of group) list.append(element("li", "", file.path));
    details.append(list);
    duplicateSummary.push(details);
  }
  $("duplicate-summary").replaceChildren(...duplicateSummary);
  renderDetailedDashboard(groups, extensions, total, percentage);
  dashboardFiles = videos;
}

function fileIcon(isVideo) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  const shapes = isVideo
    ? [["rect", { x: "1.5", y: "3.5", width: "13", height: "9", rx: "1.5", fill: "none", stroke: "currentColor" }], ["path", { d: "M6.5 6v4l3.5-2z", fill: "currentColor" }]]
    : [["path", { d: "M4 1.5h5l3.5 3.5v9.5h-8.5z M9 1.5V5h3.5", fill: "none", stroke: "currentColor", "stroke-linejoin": "round" }]];
  for (const [tag, attributes] of shapes) {
    const shape = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  const icon = element("span", `file-icon${isVideo ? " video" : ""}`);
  icon.append(svg);
  return icon;
}

function nameCell(file) {
  const cell = element("td", "path");
  cell.title = file.path;
  const slash = file.path.lastIndexOf("/");
  const text = element("span", "file-text");
  text.append(element("span", "file-name", file.path.slice(slash + 1)), element("span", "file-folder", slash > 0 ? file.path.slice(0, slash) : "OneDrive root"));
  const wrapper = element("div", "file");
  wrapper.append(fileIcon(file.isVideo), text);
  cell.append(wrapper);
  return cell;
}

function typeCell(file) {
  const extension = extensionOf(file);
  return element("td", "type-column", extension === "(none)" ? "—" : extension.slice(1));
}

function sizeCell(file, largest) {
  const cell = element("td", "size-column", formatSize(file.bytes));
  cell.title = `${file.bytes} bytes`;
  const track = element("span", "size-track");
  const fill = element("span", "size-fill");
  fill.style.width = `${largest ? Math.max(2, (file.bytes / largest) * 100) : 0}%`;
  track.append(fill);
  cell.append(track);
  return cell;
}

function openCell(file) {
  const cell = element("td", "open-column");
  const button = element("button", "button subtle", "Open");
  button.type = "button";
  button.disabled = busy;
  button.setAttribute("aria-label", `Open ${file.path} in OneDrive`);
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    try { await window.cleaner.openFile(file.id); }
    catch (error) { setStatus(`Could not open file: ${error.message}`, true); }
  });
  cell.append(button);
  if (file.isVideo) {
    const previewButton = element("button", "button subtle", "Preview");
    previewButton.type = "button";
    previewButton.disabled = busy;
    previewButton.setAttribute("aria-label", `Preview ${file.path}`);
    previewButton.addEventListener("click", (event) => {
      event.stopPropagation();
      operation(async () => {
        resetPreview();
        const url = await window.cleaner.previewOpen(file.id);
        const player = document.createElement("video");
        player.controls = true;
        player.preload = "metadata";
        player.src = url;
        player.addEventListener("error", () => {
          if (player.isConnected) $("preview-feedback").textContent = "This video could not be played. Its format or codec may not be supported; open it in OneDrive instead.";
        });
        $("preview-title").textContent = `Preview: ${file.path}`;
        $("preview-player").replaceChildren(player);
        $("preview-feedback").textContent = "";
        $("preview-panel").hidden = false;
      });
    });
    cell.append(previewButton);
  }
  return cell;
}

function resetPreview() {
  $("preview-player").replaceChildren();
  $("preview-panel").hidden = true;
  $("preview-feedback").textContent = "";
}

$("preview-close").addEventListener("click", async () => {
  resetPreview();
  try { await window.cleaner.previewClose(); }
  catch (error) { setStatus(`Could not close preview: ${error.message}`, true); }
});

function render() {
  renderDashboard();
  const visible = visibleVideos();
  const chosen = selectedRows();
  $("video-count").textContent = scanned ? String(videos.length) : "—";
  $("video-size").textContent = scanned ? formatSize(totalBytes(videos)) : "—";
  $("selected-count").textContent = `${chosen.length} files`;
  $("selected-size").textContent = formatSize(totalBytes(chosen));
  $("potential-space").textContent = `Selected file size total: ${formatSize(totalBytes(chosen))}`;
  $("visible-count").textContent = scanning ? "Scan in progress" : scanned ? `${visible.length} of ${videos.length} shown` : "No scan yet";
  $("select-visible").checked = visible.length > 0 && visible.every((video) => selected.has(video.id));
  $("select-visible").indeterminate = visible.some((video) => selected.has(video.id)) && !$("select-visible").checked;
  const visibleIds = new Set(visible.map((file) => file.id));
  const hiddenCount = chosen.filter((file) => !visibleIds.has(file.id)).length;
  $("hidden-selection").textContent = hiddenCount ? `${hiddenCount} selected file(s) hidden by filters. They remain selected for any action.` : "";

  const list = $("video-list");
  list.replaceChildren();
  const fragment = document.createDocumentFragment();
  const largest = videos.reduce((max, file) => Math.max(max, file.bytes), 0);
  $("min-size-slider").max = String(largest);
  $("min-size-slider").value = String(Math.min(minimumBytes, largest));
  $("min-size-slider").setAttribute("aria-valuetext", formatSize(Math.min(minimumBytes, largest)));
  $("min-size-range").textContent = `0 B – ${formatSize(largest)}`;
  for (const video of visible) {
    const row = document.createElement("tr");
    row.classList.toggle("selected", selected.has(video.id));
    row.classList.toggle("is-video", Boolean(video.isVideo));
    const selectCell = document.createElement("td");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selected.has(video.id);
    checkbox.disabled = busy;
    checkbox.setAttribute("aria-label", `Select ${video.path}`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selected.add(video.id);
      else selected.delete(video.id);
      clearTransferReview();
      $("confirmation").value = "";
      render();
    });
    row.addEventListener("click", (event) => {
      if (event.target !== checkbox && !checkbox.disabled) checkbox.click();
    });
    selectCell.append(checkbox);
    row.append(selectCell, nameCell(video), typeCell(video), sizeCell(video, largest), openCell(video));
    fragment.append(row);
  }
  list.append(fragment);
  $("scan-live").hidden = !scanning;
  $("file-table").hidden = scanning;
  $("scan-live-title").textContent = scanCancelling ? "Stopping your scan" : "Scanning your OneDrive";
  $("scan-live-message").textContent = scanCancelling ? "Waiting for the scan to stop." : "Files will appear after the scan completes.";
  $("empty").hidden = scanning || visible.length > 0;
  $("empty").firstElementChild.textContent = scanned ? "No files match these filters" : "Your files will appear here";
  $("empty").lastElementChild.textContent = scanned ? "Try another search or scan again." : connected ? "Select Scan OneDrive to find files." : "Connect your account, then start a scan.";
  $("selection-review").hidden = !chosen.length;
  const review = document.createDocumentFragment();
  for (const video of chosen) {
    const item = document.createElement("div");
    item.textContent = `${video.path} — ${formatSize(video.bytes)}`;
    review.append(item);
  }
  $("selected-list").replaceChildren(review);
  updateControls();
}

function clearTransferReview() {
  transferPreview = null;
  $("transfer-review").hidden = true;
  $("transfer-review-files").replaceChildren();
  $("transfer-review-skipped").replaceChildren();
}

function showTransferPreview(preview) {
  transferPreview = preview;
  const destination = preview.destination.type === "album"
    ? `new album “${preview.destination.title}”`
    : "Google Photos library";
  $("transfer-review-summary").textContent =
    `${preview.files.length} file(s) ready for ${destination}; ${preview.skipped.length} will be skipped.`;
  $("transfer-review-files").replaceChildren(...preview.files.map((file) =>
    element("div", "", `${file.path} — ${formatSize(file.bytes)} (${file.mimeType})`)));
  $("transfer-review-skipped").replaceChildren(...preview.skipped.map((file) =>
    element("div", "transfer-skip", `Skipped: ${file.path} — ${file.reason}`)));
  $("transfer-review").hidden = false;
  updateControls();
}

function showTransferReport(report) {
  if (!report) return;
  $("transfer-report").hidden = false;
  $("transfer-report").open = true;
  $("transfer-report-summary").textContent =
    `Google Photos transfer: ${report.uploaded.length} uploaded, ${report.skipped.length} skipped, ${report.failed.length} failed`;
  const list = document.createDocumentFragment();
  for (const row of report.uploaded) {
    list.append(element("div", "transfer-success", `Uploaded: ${row.path} — accepted by Google Photos; not checksum-verified.`));
  }
  for (const row of report.failed) {
    list.append(element("div", "transfer-failure", `Failed: ${row.path} — ${row.reason}${row.retryable ? " (retryable)" : " (result uncertain; check Google Photos before retrying)"}`));
  }
  for (const row of report.skipped) {
    list.append(element("div", "transfer-skip", `Skipped: ${row.path} — ${row.reason}`));
  }
  $("transfer-report-list").replaceChildren(list);
  $("transfer-report-list").dataset.retryable = String(report.failed.some((row) => row.retryable));
  updateControls();
}

async function operation(work) {
  busy = true;
  updateControls();
  render();
  try {
    await work();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    busy = false;
    $("progress").hidden = true;
    $("progress-value").textContent = "";
    render();
  }
}

function startSignIn() {
  preferenceTouched = true;
  const clientId = $("client-id").value.trim();
  signInOperation = operation(async () => {
    connected = false;
    scanned = false;
    videos = [];
    selected.clear();
    resetPreview();
    showProtection({ available: [], protected: [] });
    $("scan-history").replaceChildren();
    $("history-feedback").textContent = "";
    $("quota-label").textContent = "Connect to view quota";
    $("quota-meter").hidden = true;
    $("deletion-report").hidden = true;
    $("transfer-report").hidden = true;
    clearTransferReview();
    $("confirmation").value = "";
    $("connection-state").textContent = "Not connected";
    $("connection-state").classList.remove("connected");
    render();
    $("device-panel").hidden = true;
    $("device-message").textContent = "";
    clearDeviceCode();
    setStatus("Starting secure device sign-in...");
    $("progress").removeAttribute("value");
    $("progress").setAttribute("aria-label", "Signing in");
    $("progress").hidden = false;
    try {
      await window.cleaner.signIn(clientId);
    } catch (error) {
      $("device-panel").hidden = true;
      $("device-message").textContent = "";
      clearDeviceCode();
      if (requestingNewCode) return;
      if (/sign-in code expired/i.test(error.message)) {
        throw new Error("Sign-in code expired. Select Connect account to get a new code.");
      }
      throw error;
    }
    connected = true;
    $("connection-state").textContent = "Connected";
    $("connection-state").classList.add("connected");
    $("device-panel").hidden = true;
    clearDeviceCode();
    setStatus("Connected. Select Scan OneDrive to find files.");
    if ($("remember-id").checked) {
      try {
        await window.cleaner.saveClientId(clientId);
        $("remember-feedback").textContent = "";
      } catch (error) {
        $("remember-feedback").textContent = `Could not save app ID: ${preferenceError(error)}`;
      }
    }
    try {
      const storage = await window.cleaner.storage();
      showStorage(storage.quota);
      if (!storage.quota) setStatus("Connected, but OneDrive did not provide storage quota. You can scan files.");
    } catch (error) {
      showStorage(null);
      setStatus(`Connected, but storage quota could not be loaded: ${error.message}`, true);
    }
  });
  return signInOperation;
}

$("signin-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!busy && !preferenceBusy && !preferenceLoading) startSignIn();
});

$("connection-next").addEventListener("click", () => {
  connectionWizardStep = 2;
  updateControls();
  $("connection-step-google").focus();
});
$("connection-back").addEventListener("click", () => {
  connectionWizardStep = 1;
  updateControls();
  $("connection-step-onedrive").focus();
});
function closeConnectionWizard() {
  const wizard = $("connection-wizard");
  wizard.open = false;
  wizard.querySelector("summary").focus();
}
$("connection-skip").addEventListener("click", closeConnectionWizard);
$("connection-skip-google").addEventListener("click", closeConnectionWizard);

$("client-id").addEventListener("input", () => { preferenceTouched = true; });
$("remember-id").addEventListener("change", async () => {
  preferenceTouched = true;
  $("remember-feedback").textContent = "";
  if ($("remember-id").checked) return;
  preferenceBusy = true;
  updateControls();
  try {
    await window.cleaner.clearClientId();
    preferenceCleared = true;
    $("remember-feedback").textContent = "";
  } catch (error) {
    $("remember-id").checked = true;
    $("remember-feedback").textContent = `Could not remove saved app ID: ${preferenceError(error)}`;
  } finally {
    preferenceBusy = false;
    updateControls();
  }
});

function preferenceError(error) {
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error|TypeError): /, "");
}

async function loadRememberedClientId() {
  try {
    const clientId = await window.cleaner.loadClientId();
    if (!preferenceTouched && !$("client-id").value && clientId) {
      $("client-id").value = clientId;
      $("remember-id").checked = true;
    }
  } catch (error) {
    if (!preferenceCleared) $("remember-feedback").textContent = `Could not load saved app ID: ${preferenceError(error)}`;
  } finally {
    preferenceLoading = false;
    updateControls();
  }
}

$("google-photos-button").addEventListener("click", () => {
  googlePreferenceTouched = true;
  const clientId = $("google-client-id").value.trim();
  operation(async () => {
    googlePhotosConnected = false;
    $("google-photos-status").textContent = "Complete authorization in your browser...";
    $("google-photos-feedback").textContent = "";
    $("transfer-report").hidden = true;
    clearTransferReview();
    await window.cleaner.connectGooglePhotos(clientId);
    googlePhotosConnected = true;
    $("google-photos-status").textContent = "Connected";
    if ($("remember-google-id").checked) {
      try {
        await window.cleaner.saveGoogleClientId(clientId);
      } catch (error) {
        $("google-photos-feedback").textContent = `Could not save client ID: ${preferenceError(error)}`;
      }
    }
    setStatus("Google Photos connected. Select OneDrive files and review the transfer before starting.");
  });
});

$("google-client-id").addEventListener("input", () => { googlePreferenceTouched = true; });
$("remember-google-id").addEventListener("change", async () => {
  googlePreferenceTouched = true;
  $("google-photos-feedback").textContent = "";
  if ($("remember-google-id").checked) return;
  googlePreferenceBusy = true;
  updateControls();
  try {
    await window.cleaner.clearGoogleClientId();
    googlePreferenceCleared = true;
  } catch (error) {
    $("remember-google-id").checked = true;
    $("google-photos-feedback").textContent = `Could not remove saved client ID: ${preferenceError(error)}`;
  } finally {
    googlePreferenceBusy = false;
    updateControls();
  }
});

async function loadRememberedGoogleClientId() {
  try {
    const environmentClientId = await window.cleaner.googleClientIdFromEnvironment();
    if (!googlePreferenceTouched && !$("google-client-id").value && environmentClientId) {
      $("google-client-id").value = environmentClientId;
      $("google-photos-feedback").textContent =
        "Loaded from GOOGLE_PHOTOS_CLIENT_ID. No sign-in or transfer starts automatically.";
      return;
    }
    const clientId = await window.cleaner.loadGoogleClientId();
    if (!googlePreferenceTouched && !$("google-client-id").value && clientId) {
      $("google-client-id").value = clientId;
      $("remember-google-id").checked = true;
    }
  } catch (error) {
    if (!googlePreferenceCleared) $("google-photos-feedback").textContent = `Could not load Google Photos client ID: ${preferenceError(error)}`;
  } finally {
    googlePreferenceLoading = false;
    updateControls();
  }
}

$("open-google-cloud-console").addEventListener("click", async () => {
  try { await window.cleaner.openGoogleCloudConsole(); }
  catch (error) { $("google-photos-feedback").textContent = `Could not open Google Cloud Console: ${error.message}`; }
});

$("photos-destination").addEventListener("change", () => {
  clearTransferReview();
  updateControls();
});
$("photos-album-title").addEventListener("input", clearTransferReview);
$("review-transfer").addEventListener("click", () => operation(async () => {
  const destination = $("photos-destination").value === "album"
    ? { type: "album", title: $("photos-album-title").value }
    : { type: "library" };
  const preview = await window.cleaner.previewTransfer([...selected], destination);
  showTransferPreview(preview);
  $("transfer-report").hidden = true;
  setStatus("Review the selected files and destination, then explicitly start the copy.");
}));
$("cancel-transfer-review").addEventListener("click", clearTransferReview);
$("start-transfer").addEventListener("click", () => {
  if (!transferPreview || busy) return;
  const preview = transferPreview;
  operation(async () => {
    transferActive = true;
    updateControls();
    clearTransferReview();
    $("progress").removeAttribute("value");
    $("progress").setAttribute("aria-label", "Transferring files to Google Photos");
    $("progress").hidden = false;
    setStatus("Starting copy. OneDrive originals will not be changed.");
    try {
      const report = await window.cleaner.transfer(preview.ids, preview.destination);
      showTransferReport(report);
      setStatus(`Transfer finished: ${report.uploaded.length} uploaded, ${report.skipped.length} skipped, ${report.failed.length} failed. OneDrive originals remain unchanged.`);
    } finally {
      transferActive = false;
    }
  });
});
$("cancel-transfer").addEventListener("click", async () => {
  if (!transferActive) return;
  try {
    await window.cleaner.cancelTransfer();
    setStatus("Stopping transfer after the current request...");
  } catch (error) { setStatus(`Could not stop the transfer: ${error.message}`, true); }
});
$("retry-transfer").addEventListener("click", () => operation(async () => {
  const report = await window.cleaner.retryTransfer();
  showTransferReport(report);
  setStatus(`Retry finished: ${report.uploaded.length} uploaded, ${report.skipped.length} skipped, ${report.failed.length} failed.`);
}));

$("new-code").addEventListener("click", async () => {
  if (requestingNewCode || !signInOperation) return;
  requestingNewCode = true;
  $("new-code").disabled = true;
  $("device-panel").hidden = true;
  $("device-message").textContent = "";
  clearDeviceCode();
  setStatus("Requesting a new sign-in code...");
  try {
    await window.cleaner.cancelSignIn();
    await signInOperation;
    requestingNewCode = false;
    startSignIn();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    requestingNewCode = false;
    $("new-code").disabled = false;
  }
});

$("open-signin").addEventListener("click", () => {
  window.cleaner.openSignIn().catch((error) => setStatus(error.message, true));
});

$("open-app-registrations").addEventListener("click", async () => {
  $("setup-feedback").textContent = "";
  try {
    await window.cleaner.openAppRegistrations();
  } catch (error) {
    $("setup-feedback").textContent = `Could not open app registrations: ${error.message}`;
  }
});

$("copy-code").addEventListener("click", async () => {
  const version = deviceCodeVersion;
  $("copy-code").disabled = true;
  try {
    await window.cleaner.copySignInCode();
    if (version === deviceCodeVersion) $("copy-feedback").textContent = "Code copied.";
  } catch (error) {
    if (version === deviceCodeVersion) $("copy-feedback").textContent = `Could not copy code: ${error.message}`;
  } finally {
    if (version === deviceCodeVersion) $("copy-code").disabled = false;
  }
});

$("scan-button").addEventListener("click", async () => {
  if (scanning) {
    if (scanCancelling) return;
    scanCancelling = true;
    render();
    setStatus("Stopping scan...");
    try {
      await window.cleaner.cancelScan();
    } catch (error) {
      if (scanning) {
        scanCancelling = false;
        render();
        setStatus(`Could not stop the scan: ${error.message}`, true);
      }
    }
    return;
  }
  if (busy || !connected) return;
  scanning = true;
  for (const id of ["scan-items", "scan-videos", "scan-folders", "scan-queued"]) $(id).textContent = "—";
  const currentScanId = ++scanId;
  await operation(async () => {
    scanned = false;
    videos = [];
    selected.clear();
    resetPreview();
    $("confirmation").value = "";
    $("deletion-report").hidden = true;
    render();
    $("progress").removeAttribute("value");
    $("progress").setAttribute("aria-label", "Scanning OneDrive");
    $("progress").hidden = false;
    setStatus("Starting scan...");
    try {
      const results = await window.cleaner.scan(currentScanId);
      if (scanCancelling) {
        setStatus("Scan cancelled. No results were kept.");
        return;
      }
      installResults(results);
      showProtection(await window.cleaner.protection());
      await refreshHistory();
      setStatus(`Scan complete. Found ${videos.length} files. Review the results before deleting.`);
    } catch (error) {
      if (scanCancelling && /Scan cancelled\./i.test(error.message)) {
        setStatus("Scan cancelled. No results were kept.");
      } else {
        throw new Error(`Scan failed: ${error.message}`);
      }
    } finally {
      scanning = false;
      scanCancelling = false;
    }
  });
});

function filtersChanged() {
  $("confirmation").value = "";
  render();
}

function resetMinimumSize() {
  minimumBytes = 0;
  $("min-size").value = "0";
  $("min-size").removeAttribute("aria-invalid");
  $("min-size-feedback").textContent = "";
}

function minimumSizeChanged() {
  const mib = $("min-size").valueAsNumber;
  const bytes = Math.ceil(mib * 1024 * 1024);
  if (!Number.isFinite(mib) || mib < 0 || !Number.isSafeInteger(bytes)) {
    $("min-size").setAttribute("aria-invalid", "true");
    $("min-size-feedback").textContent = "Enter a valid, non-negative size in MiB. The previous filter remains active.";
  } else {
    minimumBytes = bytes;
    $("min-size").removeAttribute("aria-invalid");
    $("min-size-feedback").textContent = "";
  }
  filtersChanged();
}

function applyStorageCategory() {
  if ($("file-kind").value !== "all") {
    $("filter").value = "";
    $("quick-filter").value = "all";
    $("extension").value = "";
    resetMinimumSize();
  }
  filtersChanged();
}

function selectChartCategory(category) {
  if (busy || !scanned) return;
  $("file-kind").value = $("file-kind").value === category ? "all" : category;
  applyStorageCategory();
}

$("filter").addEventListener("input", filtersChanged);
for (const id of ["file-kind", "extension", "sort"]) $(id).addEventListener("change", filtersChanged);
for (const event of ["input", "change"]) $("min-size").addEventListener(event, minimumSizeChanged);
function sizeSliderChanged() {
  minimumBytes = Number($("min-size-slider").value);
  $("min-size").value = String(minimumBytes / (1024 * 1024));
  $("min-size").removeAttribute("aria-invalid");
  $("min-size-feedback").textContent = "";
  filtersChanged();
}
$("min-size-slider").addEventListener("input", sizeSliderChanged);
$("min-size-slider").addEventListener("keydown", (event) => {
  const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
  if (!direction) return;
  event.preventDefault();
  const slider = $("min-size-slider");
  const maximum = Number(slider.max);
  const step = Math.max(1, Math.ceil(maximum / 100));
  slider.value = String(Math.max(0, Math.min(maximum, Number(slider.value) + direction * step)));
  sizeSliderChanged();
});
$("quick-filter").addEventListener("change", () => {
  if ($("quick-filter").value !== "all") {
    $("file-kind").value = "all";
    $("extension").value = "";
    resetMinimumSize();
    if ($("quick-filter").value === "largest") $("sort").value = "largest";
  }
  filtersChanged();
});
$("show-duplicates").addEventListener("click", () => {
  if (busy || !scanned) return;
  $("quick-filter").value = "duplicates";
  $("quick-filter").dispatchEvent(new Event("change"));
});
$("protect-folder").addEventListener("change", updateControls);
$("add-protection").addEventListener("click", () => operation(async () => {
  const folderId = $("protect-folder").value;
  if (!folderId) return;
  showProtection(await window.cleaner.setProtection(folderId, true));
  setStatus("Folder protected. Files inside it will be skipped during deletion.");
}));
$("clear-history").addEventListener("click", () => operation(async () => {
  const result = await window.cleaner.clearHistory();
  if (result) {
    showHistory(result);
    setStatus("Scan history cleared.");
  }
}));
$("save-scan").addEventListener("click", () => operation(async () => {
  if (await window.cleaner.saveScan()) setStatus("Scan saved. The file contains private file names and IDs.");
}));
$("load-scan").addEventListener("click", () => operation(async () => {
  const result = await window.cleaner.loadScan();
  if (!result) return;
  resetPreview();
  installResults(result.files);
  showProtection(await window.cleaner.protection());
  await refreshHistory();
  $("deletion-report").hidden = true;
  setStatus(`Saved scan from ${new Date(result.createdAt).toLocaleString()} opened. Files are rechecked before deletion.`);
}));
$("save-report").addEventListener("click", () => operation(async () => {
  if (await window.cleaner.saveReport()) setStatus("Deletion report saved. It contains private file names.");
}));
$("clear-selection").addEventListener("click", () => {
  selected.clear();
  clearTransferReview();
  filtersChanged();
});
$("select-visible").addEventListener("change", () => {
  for (const video of visibleVideos()) {
    if ($("select-visible").checked) selected.add(video.id);
    else selected.delete(video.id);
  }
  clearTransferReview();
  $("confirmation").value = "";
  render();
});
$("confirmation").addEventListener("input", updateControls);
$("delete-button").addEventListener("click", () => operation(async () => {
  resetPreview();
  const ids = [...selected];
  const phrase = $("confirmation").value;
  $("confirmation").value = "";
  $("progress").max = ids.length;
  $("progress").value = 0;
  $("progress").setAttribute("aria-label", "Moving selected files to the recycle bin");
  $("progress").hidden = false;
  setStatus("Waiting for final confirmation...");
  try {
    const result = await window.cleaner.delete(ids, phrase);
    showReport(result.report);
    if (result.invalidated) {
      scanned = false;
      videos = [];
      selected.clear();
      setStatus("Deletion stopped. Review the report and scan again before deleting more files.", true);
    } else {
      setStatus(result.cancelled ? "Cancelled. Nothing was deleted." : `Moved ${result.deleted} file(s) to the recycle bin. Review the deletion report for skipped files.`);
    }
    if (result.deleted) {
      try { showStorage((await window.cleaner.storage()).quota); }
      catch (error) {
        showStorage(null);
        setStatus(`${result.invalidated ? "Deletion stopped" : "Deletion completed"}, but storage quota could not be refreshed: ${error.message}. Review the report.`, true);
      }
    }
  } catch (error) {
    scanned = false;
    selected.clear();
    throw new Error(`${error.message} Scan again before deleting more files.`);
  }
}));

window.cleaner.onProgress(({ type, data }) => {
  if (type === "preview-error") {
    $("preview-feedback").textContent = data.message;
    return;
  }
  if (type === "signin") {
    clearDeviceCode();
    if (typeof data.userCode !== "string" || !data.userCode || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) {
      setStatus("The sign-in code is unavailable or expired. Request a new code.", true);
      return;
    }
    $("device-message").textContent = data.message;
    $("device-code").textContent = data.userCode;
    $("copy-code").disabled = false;
    $("device-panel").hidden = false;
    deviceCodeTimer = setTimeout(() => {
      clearDeviceCode();
      $("device-panel").hidden = true;
      $("device-message").textContent = "";
      setStatus("Sign-in code expired. Select Connect account to get a new code.", true);
    }, data.expiresAt - Date.now());
    setStatus("Waiting for you to finish signing in.");
  } else if (type === "storage") {
    if (data.scanId === undefined || (scanning && !scanCancelling && data.scanId === scanId)) showStorage(data.quota);
  } else if (type === "scan" && scanning && !scanCancelling && data.scanId === scanId) {
    if (data.phase === "storage") {
      setStatus("Checking OneDrive storage and preparing scan...");
    } else {
      setStatus(`Scanning files and folders: ${data.items} items, ${data.videos} videos found. ${data.completedFolders} folders completed; ${data.pendingFolders} queued.`);
      $("progress-value").textContent = `${data.items} items · ${data.completedFolders} folders`;
      $("scan-items").textContent = data.items.toLocaleString();
      $("scan-videos").textContent = data.videos.toLocaleString();
      $("scan-folders").textContent = data.completedFolders.toLocaleString();
      $("scan-queued").textContent = data.pendingFolders.toLocaleString();
    }
  } else if (type === "transfer") {
    $("progress").hidden = false;
    if (data.phase === "uploading") {
      $("progress").max = data.totalBytes;
      $("progress").value = data.bytesSent;
      const percent = Math.floor(data.bytesSent * 100 / data.totalBytes);
      $("progress-value").textContent = `File ${data.completed + 1} of ${data.total} · ${percent}%`;
      setStatus(`Transferring ${data.path} to Google Photos...`);
    } else {
      $("progress").max = data.total;
      $("progress").value = data.completed;
      $("progress-value").textContent = `${data.completed} / ${data.total}`;
      setStatus(`${data.phase === "checking" ? "Checking" : data.phase === "uploaded" ? "Uploaded" : "Failed"}: ${data.path}`);
    }
  } else if (type === "deletion") {
    $("progress").value = data.completed;
    $("progress-value").textContent = `${data.completed} / ${data.total}`;
    setStatus(`${data.phase === "checking" ? "Checking" : data.phase === "deleted" ? "Moved" : "Moving"}: ${data.path}`);
    if (data.phase === "deleted") {
      videos = videos.filter((video) => video.id !== data.id);
      selected.delete(data.id);
      render();
    }
  }
});

render();
loadRememberedClientId();
loadRememberedGoogleClientId();
