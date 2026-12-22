import json
import os
import re
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, Response, render_template, request
from playwright.sync_api import Error as BrowserError, sync_playwright

from gemini_client import Gemini, TranscriptionError
from vision_pipeline import assemble_page, normalize_source, page_payload, request_reconstruction


load_dotenv(Path(__file__).with_name(".env"))
app = Flask(__name__)
app.config.update(MAX_CONTENT_LENGTH=65 * 1024**2)
MAX_FILE_BYTES = 64 * 1024**2
MAX_PAGES = int(os.getenv("MAX_FORM_PAGES", "50"))
DEFAULT_MODEL = "gemini-3.5-flash-lite"
DEFAULT_FALLBACK_MODEL = "gemini-3.6-flash"
RETIRED_MODEL = re.compile(r"^gemini-3\.1(?:-|$)", re.IGNORECASE)
MODEL = os.getenv("GEMINI_MODEL", DEFAULT_MODEL).strip()
FALLBACK_MODEL = os.getenv("GEMINI_FALLBACK_MODEL", DEFAULT_FALLBACK_MODEL).strip()
if not MODEL or RETIRED_MODEL.match(MODEL):
    MODEL = DEFAULT_MODEL
if RETIRED_MODEL.match(FALLBACK_MODEL):
    FALLBACK_MODEL = DEFAULT_FALLBACK_MODEL
MODELS = (
    (DEFAULT_MODEL, "Gemini 3.5 Flash-Lite · fast and low cost"),
    (DEFAULT_FALLBACK_MODEL, "Gemini 3.6 Flash · balanced"),
    ("gemini-3.8-flash", "Gemini 3.8 Flash · highest capability"),
)
MODEL_IDS = {model_id for model_id, _label in MODELS} | {MODEL}
KEY_SETUP_MESSAGE = "Set GEMINI_API_KEY in the local .env file or server environment, then restart Formlift."


def configured_key():
    return os.getenv("GEMINI_API_KEY", "").strip() or os.getenv("GOOGLE_API_KEY", "").strip()


@app.get("/")
def index():
    return render_template(
        "index.html", model=MODEL, models=MODELS,
        key_configured=bool(configured_key()), key_setup_message=KEY_SETUP_MESSAGE,
    )


@app.errorhandler(413)
def too_large(_error):
    if request.endpoint == "export_pdf":
        return {"error": "The generated template is too large to export as a PDF."}, 413
    return {"error": "Choose a source file that is 64 MB or smaller."}, 413


class PdfBrowserUnavailable(RuntimeError):
    pass


def launch_chromium(runtime):
    for channel in ("chrome", "msedge", None):
        try:
            return runtime.chromium.launch(channel=channel)
        except BrowserError:
            continue
    raise PdfBrowserUnavailable


@app.post("/api/export/pdf")
def export_pdf():
    if request.headers.get("X-Template-Request") != "export-pdf" or request.mimetype != "text/html":
        return {"error": "Export the PDF from the template workspace."}, 403
    html = request.get_data()
    if not html.strip():
        return {"error": "There is no template to export."}, 400

    try:
        with sync_playwright() as runtime:
            browser = launch_chromium(runtime)
            try:
                tab = browser.new_page(offline=True, java_script_enabled=False, service_workers="block")
                url = "https://formlift.invalid/export"
                tab.route("**/*", lambda route: route.abort())
                tab.route(url, lambda route: route.fulfill(
                    body=html,
                    content_type="text/html; charset=utf-8",
                    headers={"Content-Security-Policy":
                             "default-src 'none'; img-src data:; style-src 'unsafe-inline'; "
                             "base-uri 'none'; form-action 'none'"},
                ), times=1)
                tab.goto(url)
                tab.evaluate("""() => {
                    const { properties, values } = JSON.parse(
                        document.getElementById("template-settings").textContent
                    );
                    for (const [key, field] of Object.entries(properties)) {
                        const control = document.getElementById(key);
                        if (!control) continue;
                        const value = Object.hasOwn(values, key) ? values[key] : undefined;
                        if (field.type === "boolean") control.checked = value === true;
                        else control.value = typeof value === "string" ? value : "";
                    }
                }""")
                pdf = tab.pdf(prefer_css_page_size=True, print_background=True)
            finally:
                browser.close()
    except PdfBrowserUnavailable:
        return {"error": "Install Chrome, Edge, or Playwright Chromium to export PDFs."}, 503
    except BrowserError:
        app.logger.exception("Failed to render template PDF")
        return {"error": "The template could not be rendered as a PDF."}, 500

    return Response(pdf, mimetype="application/pdf", headers={
        "Content-Disposition": 'attachment; filename="template.pdf"',
        "Cache-Control": "no-store",
    })


@app.post("/api/transcribe")
def transcribe():
    if request.headers.get("X-Template-Request") != "transcribe":
        return {"error": "Send the source file from the transcription workspace."}, 403
    key = configured_key()
    if not key:
        return {"error": KEY_SETUP_MESSAGE}, 503
    model = (request.form.get("model") or MODEL).strip()
    if model not in MODEL_IDS:
        return {"error": "Choose a supported Gemini model."}, 400
    upload = request.files.get("file") or request.files.get("pdf")
    if not upload:
        return {"error": "Select a source document first."}, 400
    data = upload.stream.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        return too_large(None)
    try:
        document, original_image = normalize_source(data, upload.filename)
    except TranscriptionError as error:
        return {"error": str(error)}, 400
    total = len(document)
    if total > MAX_PAGES:
        document.close()
        return {"error": f"Choose a document with at most {MAX_PAGES} pages."}, 400
    try:
        selection = request.form.get("pages")
        pages = sorted({int(value) for value in selection.split(",")}) if selection else list(range(1, total + 1))
        if any(number < 1 or number > total for number in pages):
            raise ValueError
    except ValueError:
        document.close()
        return {"error": "The requested page numbers are invalid."}, 400

    client = Gemini(key, model)
    fallback = Gemini(key, FALLBACK_MODEL) if FALLBACK_MODEL and FALLBACK_MODEL != model else None

    def event(kind, **values):
        return json.dumps({"kind": kind, **values}, ensure_ascii=False) + "\n"

    def events():
        with document, ThreadPoolExecutor(max_workers=min(5, len(pages))) as executor:
            yield event("start", total=total, pages=pages)
            remaining = iter(pages)
            pending = {}
            stopped = False
            while not stopped or pending:
                while not stopped and len(pending) < 5:
                    number = next(remaining, None)
                    if number is None:
                        stopped = True
                        break
                    yield event("working", number=number)
                    try:
                        payload = page_payload(document, number, original_image)
                        bounds = document[number - 1].rect
                        future = executor.submit(
                            request_reconstruction, client, fallback, payload, number, total,
                            bounds.width, bounds.height,
                        )
                        pending[future] = number
                    except TranscriptionError as error:
                        yield event("failed", number=number, message=str(error))
                    except Exception:
                        app.logger.exception("Failed to prepare form page %s", number)
                        yield event("failed", number=number, message="This page could not be prepared.")
                if not pending:
                    break
                finished, _ = wait(pending, return_when=FIRST_COMPLETED)
                for future in sorted(finished, key=pending.get):
                    number = pending.pop(future)
                    try:
                        page = assemble_page(document[number - 1], number, future.result())
                    except TranscriptionError as error:
                        yield event("failed", number=number, message=str(error))
                        stopped = stopped or error.stop
                    except Exception:
                        app.logger.exception("Failed to assemble form page %s", number)
                        yield event("failed", number=number, message="This page could not be assembled.")
                    else:
                        yield event("page", page=page)
            yield event("done")

    response = Response(events(), mimetype="application/x-ndjson")
    response.call_on_close(lambda: document.close() if not document.is_closed else None)
    response.headers.update({"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
    return response


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("PORT", "5000")))
