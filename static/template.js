export function buildSchema(pages, title) {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title,
    type: "object",
    additionalProperties: false,
    properties: Object.assign({}, ...pages.map(page => page.properties)),
  };
}

export function normalizeValues(properties, data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Expected an object with field IDs as keys.");
  }
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(properties, key)) throw new Error("Unknown field: " + key);
    const field = properties[key];
    if (typeof value !== field.type) throw new Error(field.title + " requires a " + field.type + ".");
    if (field.pattern && !new RegExp(field.pattern).test(value)) {
      throw new Error(field.title + " needs a single line.");
    }
  }
  return Object.fromEntries(Object.entries(properties).map(([key, field]) => {
    const value = Object.hasOwn(data, key) ? data[key] : field.type === "boolean" ? false : "";
    return [key, typeof value === "string" ? value.replace(/\r\n?/g, "\n") : value];
  }));
}

export function downloadFile(filename, data, mime) {
  const url = URL.createObjectURL(new Blob([data], {type: mime}));
  const link = Object.assign(document.createElement("a"), {download: filename, href: url});
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function templateRuntime() {
  const settings = JSON.parse(document.getElementById("template-settings").textContent);
  const papers = Array.from(document.querySelectorAll(".template-paper"));
  const fields = Object.entries(settings.properties).map(([key, field]) => ({
    key,
    field,
    control: document.getElementById(key),
  }));
  const readValues = () => Object.fromEntries(fields.map(({key, field, control}) => [
    key, field.type === "boolean" ? control.checked : control.value,
  ]));
  function applyValues(data) {
    const values = normalizeValues(settings.properties, data);
    for (const {key, field, control} of fields) {
      if (field.type === "boolean") control.checked = values[key];
      else control.value = values[key];
    }
  }
  applyValues(settings.values);
  window.FormTemplate = Object.freeze({readValues, applyValues});
  const frame = document.querySelector(".template-pages");
  function fitPages(width) {
    for (const paper of papers) {
      const original = Number(paper.dataset.width) * 4 / 3;
      paper.style.zoom = String(Math.min(1, Math.max(1, width) / original));
    }
  }
  new ResizeObserver(([entry]) => fitPages(entry.contentRect.width)).observe(frame);

  if (settings.preview) {
    for (const {key, field, control} of fields) {
      control.addEventListener("input", () => {
        window.parent.postMessage({
          template: settings.preview, key,
          value: field.type === "boolean" ? control.checked : control.value,
        }, "*");
      });
    }
    return;
  }
  const picker = document.getElementById("template-picker");
  const status = document.getElementById("template-status");
  document.getElementById("template-import").addEventListener("click", () => picker.click());
  picker.addEventListener("change", async () => {
    const [file] = picker.files;
    if (!file) return;
    try {
      applyValues(JSON.parse(await file.text()));
      status.textContent = "Values imported.";
      status.classList.remove("template-error");
    } catch (error) {
      status.textContent = "Could not import values. " + error.message;
      status.classList.add("template-error");
    } finally {
      picker.value = "";
    }
  });
  document.getElementById("template-export").addEventListener("click", () => {
    downloadFile(settings.filename + ".values.json", JSON.stringify(readValues(), null, 2) + "\n", "application/json");
  });
}

const templateStyles = "html{color-scheme:light;background:#edf2ee}body{margin:0}" +
  ".template-toolbar{box-sizing:border-box;display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:10px 16px;background:#fff;border-bottom:1px solid #dce4dd;color:#20352a;font:14px system-ui,sans-serif}" +
  ".template-toolbar strong{margin-right:auto;overflow-wrap:anywhere}.template-toolbar button{font:inherit;background:#f5f8f4;border:1px solid #ccd9ce;border-radius:6px;padding:6px 10px;cursor:pointer}" +
  ".template-error{color:#9a352b}.template-pages{box-sizing:border-box;width:100%;padding:16px;display:grid;justify-items:center;gap:16px}" +
  ".template-paper{box-sizing:border-box;position:relative;background:#fff;color:#111;overflow:hidden;box-shadow:0 1px 8px #243a3033;font:10pt Arial,sans-serif}" +
  ".template-paper *, .template-paper *::before, .template-paper *::after{box-sizing:border-box}" +
  ".template-paper input[type=text],.template-paper textarea{box-sizing:border-box;width:100%;max-width:100%;min-width:0;font:inherit;color:inherit;border:0;background:transparent;padding:1pt 3pt}" +
  ".template-paper textarea{display:block;resize:none}" +
  ".template-paper input[type=checkbox]{margin:0;vertical-align:middle;accent-color:#255e4b}" +
  ".template-paper input:focus-visible,.template-paper textarea:focus-visible{outline:1pt solid #3b9476;outline-offset:-1px}" +
  "@media print{html,body{background:#fff}.template-toolbar{display:none}.template-pages{display:block;padding:0}.template-paper{box-shadow:none;zoom:1!important;break-after:page}.template-paper:last-child{break-after:auto}}";

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function buildTemplate(pages, title, filename, preview = null, values = {}) {
  const {properties} = buildSchema(pages, title);
  const settings = JSON.stringify({properties, filename, preview, values}).replaceAll("<", "\\u003c");
  const namedPages = pages.map(({number, width, height}) =>
    "@page sheet" + number + "{size:" + width + "pt " + height + "pt;margin:0}").join("");
  const scopedStyles = pages.map(page => page.css || "").join("\n");
  const sheets = pages.map(({number, width, height, html}) =>
    '<section class="template-paper" aria-label="Page ' + number + '" data-page="' + number + '" data-width="' + width +
    '" style="width:' + width + 'pt;height:' + height + 'pt;page:sheet' + number + '">' + html + "</section>"
  ).join("\n");
  const heading = escapeHtml(title);
  const toolbar = preview ? "" :
    '<header class="template-toolbar"><strong>' + heading + '</strong>' +
    '<button type="button" id="template-import">Import JSON values</button>' +
    '<button type="button" id="template-export">Download JSON values</button>' +
    '<input id="template-picker" type="file" accept=".json,application/json" hidden>' +
    '<span id="template-status" role="status"></span></header>';
  return '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'">' +
    '<title>' + heading + '</title><style>' + templateStyles + namedPages + scopedStyles + '</style></head>' +
    '<body>' + toolbar +
    '<main class="template-pages">' + sheets + '</main>' +
    '<script id="template-settings" type="application/json">' + settings + '</script>' +
    '<script>' + normalizeValues.toString() + "\n" + downloadFile.toString() + "\n(" +
    templateRuntime.toString() + ")();</script></body></html>";
}
