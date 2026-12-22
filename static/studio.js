import {buildSchema, buildTemplate, downloadFile, normalizeValues} from "./template.js";

const byId = id => document.getElementById(id);
const form = byId("upload-form");
const keyConfigured = form.dataset.keyConfigured === "true";
const drop = byId("drop");
const picker = byId("source-file");
const modelInput = byId("model");
const activeModel = byId("active-model");
const start = byId("start");
const status = byId("status");
const preview = byId("preview");
const pages = new Map();
const failures = new Map();
const workingPages = new Set();
let file;
let total = 0;
let activePage = null;
let busy = false;
let values = {};
let previewToken = 0;

function syncModelLabel() {
  activeModel.textContent = modelInput.options[modelInput.selectedIndex].text;
}

modelInput.addEventListener("change", syncModelLabel);
syncModelLabel();

function orderedPages() {
  return [...pages.values()].sort((first, second) => first.number - second.number);
}

function filename() {
  return file.name.replace(/\.(pdf|docx?|jpe?g|png|webp)$/i, "") || "template";
}

function templateTitle() {
  return orderedPages().find(page => page.title)?.title || filename();
}

function schema() {
  return buildSchema(orderedPages(), templateTitle() + " template values");
}

function showStatus(message = "", error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function syncControls() {
  const ready = total > 0 && pages.size === total;
  start.disabled = !keyConfigured || busy || !file || ready;
  drop.disabled = busy;
  modelInput.disabled = busy;
  start.firstChild.textContent = busy ? "Transcribing… " :
    ready ? "Template ready " :
    total ? "Retry remaining pages " : "Generate template ";
  byId("export").hidden = busy || !ready;
}

function showPage(number) {
  const page = pages.get(number);
  if (!page) return;
  activePage = number;
  const pageValues = Object.fromEntries(
    Object.keys(page.properties).filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]),
  );
  preview.srcdoc = buildTemplate([page], templateTitle(), filename(), String(++previewToken), pageValues);
  preview.hidden = false;
  byId("empty").hidden = true;
  const label = byId("preview-page");
  label.hidden = false;
  label.textContent = "Page " + number + " of " + total;
  renderPageList();
}

function renderPageList() {
  byId("pages").hidden = !total;
  byId("page-total").textContent = pages.size + " / " + total + " ready";
  const list = byId("page-list");
  if (list.children.length !== total) {
    list.replaceChildren(...Array.from({length: total}, (_, index) => {
      const number = index + 1;
      const entry = document.createElement("li");
      const button = Object.assign(document.createElement("button"), {type: "button", className: "page-link"});
      button.append("Page " + number, document.createElement("span"));
      button.addEventListener("click", () => showPage(number));
      entry.append(button);
      return entry;
    }));
  }
  Array.from(list.children).forEach((entry, index) => {
    const number = index + 1;
    const button = entry.firstElementChild;
    button.disabled = !pages.has(number);
    button.setAttribute("aria-current", String(activePage === number));
    button.lastElementChild.textContent = pages.has(number) ? "Ready" :
      failures.has(number) ? "Needs retry" : workingPages.has(number) ? "Processing" : "Pending";
    button.title = failures.get(number) || "";
  });
}

function selectFile(candidate) {
  if (!candidate || busy) return;
  if (!/\.(pdf|docx?|jpe?g|png|webp)$/i.test(candidate.name)) {
    showStatus("Choose a PDF, Word document, JPEG, PNG, or WebP.", true);
    return;
  }
  if (candidate.size > 64 * 1024 ** 2) {
    showStatus("Choose a file that is 64 MB or smaller.", true);
    return;
  }
  file = candidate;
  pages.clear();
  failures.clear();
  workingPages.clear();
  total = 0;
  activePage = null;
  values = {};
  previewToken++;
  preview.hidden = true;
  preview.removeAttribute("srcdoc");
  byId("preview-page").hidden = true;
  byId("empty").hidden = false;
  byId("empty-title").textContent = "Ready to transcribe";
  byId("empty-detail").textContent = "Generate the template to preview its editable fields.";
  byId("file-name").textContent = file.name;
  byId("file-detail").textContent = (file.size / 1024 ** 2).toFixed(2) + " MB · Click to replace";
  byId("import-status").hidden = true;
  byId("pdf-status").hidden = true;
  showStatus();
  renderPageList();
  syncControls();
}

drop.addEventListener("click", () => picker.click());
picker.addEventListener("change", () => {
  selectFile(picker.files[0]);
  picker.value = "";
});
drop.addEventListener("dragover", event => {
  event.preventDefault();
  if (!busy) drop.classList.add("dragging");
});
drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
drop.addEventListener("drop", event => {
  event.preventDefault();
  drop.classList.remove("dragging");
  selectFile(event.dataTransfer.files[0]);
});

function handleEvent(event) {
  switch (event.kind) {
    case "start":
      total = event.total;
      for (const page of event.pages) failures.delete(page);
      break;
    case "working":
      workingPages.add(event.number);
      break;
    case "page":
      pages.set(event.page.number, event.page);
      workingPages.delete(event.page.number);
      if (activePage === null || activePage === event.page.number) showPage(event.page.number);
      break;
    case "failed":
      workingPages.delete(event.number);
      failures.set(event.number, event.message);
      break;
  }
  if (workingPages.size) {
    const active = [...workingPages].sort((first, second) => first - second);
    showStatus("Transcribing " + (active.length === 1 ? "page " : "pages ") +
      active.join(", ") + " · " + pages.size + " of " + total + " ready");
  }
  renderPageList();
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!keyConfigured || busy || !file) return;
  const data = new FormData();
  data.append("file", file);
  data.append("model", modelInput.value);
  if (total) {
    const remaining = Array.from({length: total}, (_, index) => index + 1).filter(number => !pages.has(number));
    if (!remaining.length) return;
    data.append("pages", remaining.join(","));
  }
  busy = true;
  syncControls();
  showStatus("Preparing form…");
  if (!pages.size) {
    byId("empty-title").textContent = "Building your template";
    byId("empty-detail").textContent = "The first finished page will appear here.";
  }
  try {
    const response = await fetch("/api/transcribe", {
      method: "POST",
      headers: {"X-Template-Request": "transcribe"},
      body: data,
    });
    if (!response.ok) throw new Error((await response.json()).error);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let finished = false;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, {stream: true});
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        const update = JSON.parse(line);
        if (update.kind === "done") finished = true;
        else handleEvent(update);
      }
    }
    if (!finished) throw new Error("The connection closed before transcription finished.");
    if (pages.size === total) {
      const count = Object.keys(schema().properties).length;
      showStatus(total + (total === 1 ? " page" : " pages") + " ready · " + count + (count === 1 ? " field" : " fields"));
    } else {
      const [page, detail] = [...failures.entries()].at(-1) || [];
      showStatus(pages.size + " of " + total + " pages ready. " +
        (detail ? "Page " + page + " failed. " + detail : "Retry the remaining pages."), true);
    }
  } catch (error) {
    showStatus(error.message || "Transcription could not finish.", true);
  } finally {
    busy = false;
    workingPages.clear();
    if (!pages.size) {
      byId("empty-title").textContent = "Waiting for the first page";
      byId("empty-detail").textContent = "Check the transcription status to continue.";
    }
    renderPageList();
    syncControls();
  }
});

window.addEventListener("message", event => {
  if (event.source !== preview.contentWindow || event.data?.template !== String(previewToken)) return;
  const {key, value} = event.data;
  const field = pages.get(activePage)?.properties[key];
  if (field && Object.hasOwn(pages.get(activePage).properties, key) && typeof value === field.type) values[key] = value;
});

function downloadJson(suffix, data) {
  downloadFile(filename() + suffix + ".json", JSON.stringify(data, null, 2) + "\n", "application/json");
}

byId("download-html").addEventListener("click", () => {
  const name = filename();
  downloadFile(name + ".template.html", buildTemplate(orderedPages(), templateTitle(), name), "text/html");
});

const pdfButton = byId("download-pdf");
pdfButton.addEventListener("click", async () => {
  const source = file;
  const name = filename();
  const message = byId("pdf-status");
  message.hidden = true;
  pdfButton.disabled = true;
  pdfButton.firstChild.textContent = "Preparing PDF… ";
  try {
    const response = await fetch("/api/export/pdf", {
      method: "POST",
      headers: {"Content-Type": "text/html; charset=utf-8", "X-Template-Request": "export-pdf"},
      body: buildTemplate(orderedPages(), templateTitle(), name, null, values),
    });
    if (!response.ok) {
      const details = await response.json().catch(() => ({}));
      throw new Error(details.error || "The PDF could not be downloaded.");
    }
    const pdf = await response.blob();
    if (file === source) downloadFile(name + ".pdf", pdf, "application/pdf");
  } catch (error) {
    if (file === source) {
      message.textContent = error.message || "The PDF could not be downloaded.";
      message.hidden = false;
    }
  } finally {
    pdfButton.disabled = false;
    pdfButton.firstChild.textContent = "Download PDF ";
  }
});

byId("download-schema").addEventListener("click", () => downloadJson(".schema", schema()));
byId("download-values").addEventListener("click", () => {
  downloadJson(".values", normalizeValues(schema().properties, values));
});

const valueFile = byId("value-file");
byId("import-values").addEventListener("click", () => valueFile.click());
valueFile.addEventListener("change", async () => {
  const [selected] = valueFile.files;
  if (!selected) return;
  const source = file;
  const message = byId("import-status");
  try {
    const data = JSON.parse(await selected.text());
    if (file !== source) return;
    values = normalizeValues(schema().properties, data);
    showPage(activePage);
    message.textContent = "Values imported.";
    message.classList.remove("error");
  } catch (error) {
    if (file !== source) return;
    message.textContent = error.message;
    message.classList.add("error");
  } finally {
    valueFile.value = "";
    if (file === source) message.hidden = false;
  }
});
