const $ = (id) => document.getElementById(id);
let videos = [];
let selected = new Set();
let connected = false;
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
let preferenceTouched = false;
let preferenceBusy = false;
let preferenceCleared = false;
let preferenceLoading = true;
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

function updateControls() {
  $("signin-button").textContent = connected ? "Switch account" : "Connect account";
  $("signin-button").disabled = busy || preferenceBusy || preferenceLoading;
  $("client-id").disabled = busy || preferenceBusy || preferenceLoading;
  $("remember-id").disabled = busy || preferenceBusy || preferenceLoading;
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
  for (const file of videos) {
    const extension = extensionOf(file);
    const extensionData = extensions.get(extension) || { bytes: 0n, count: 0 };
    extensionData.bytes += BigInt(file.bytes);
    extensionData.count += 1;
    extensions.set(extension, extensionData);
    const group = groups[categoryIndex[categoryOf(file, extension)]];
    group.bytes += BigInt(file.bytes);
    group.count += 1;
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
  return cell;
}

function render() {
  const visible = visibleVideos();
  const chosen = selectedRows();
  renderDashboard();
  $("video-count").textContent = scanned ? String(videos.length) : "—";
  $("video-size").textContent = scanned ? formatSize(totalBytes(videos)) : "—";
  $("selected-count").textContent = `${chosen.length} files`;
  $("selected-size").textContent = formatSize(totalBytes(chosen));
  $("potential-space").textContent = `Potential space to recover: ${formatSize(totalBytes(chosen))}`;
  $("visible-count").textContent = scanning ? "Scan in progress" : scanned ? `${visible.length} of ${videos.length} shown` : "No scan yet";
  $("select-visible").checked = visible.length > 0 && visible.every((video) => selected.has(video.id));
  $("select-visible").indeterminate = visible.some((video) => selected.has(video.id)) && !$("select-visible").checked;
  const visibleIds = new Set(visible.map((file) => file.id));
  const hiddenCount = chosen.filter((file) => !visibleIds.has(file.id)).length;
  $("hidden-selection").textContent = hiddenCount ? `${hiddenCount} selected file(s) hidden by filters. They are still included in deletion.` : "";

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
    $("quota-label").textContent = "Connect to view quota";
    $("quota-meter").hidden = true;
    $("deletion-report").hidden = true;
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
$("save-scan").addEventListener("click", () => operation(async () => {
  if (await window.cleaner.saveScan()) setStatus("Scan saved. The file contains private file names and IDs.");
}));
$("load-scan").addEventListener("click", () => operation(async () => {
  const result = await window.cleaner.loadScan();
  if (!result) return;
  installResults(result.files);
  $("deletion-report").hidden = true;
  setStatus(`Saved scan from ${new Date(result.createdAt).toLocaleString()} opened. Files are rechecked before deletion.`);
}));
$("save-report").addEventListener("click", () => operation(async () => {
  if (await window.cleaner.saveReport()) setStatus("Deletion report saved. It contains private file names.");
}));
$("clear-selection").addEventListener("click", () => {
  selected.clear();
  filtersChanged();
});
$("select-visible").addEventListener("change", () => {
  for (const video of visibleVideos()) {
    if ($("select-visible").checked) selected.add(video.id);
    else selected.delete(video.id);
  }
  $("confirmation").value = "";
  render();
});
$("confirmation").addEventListener("input", updateControls);
$("delete-button").addEventListener("click", () => operation(async () => {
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
