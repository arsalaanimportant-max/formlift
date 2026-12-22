# Formlift

Formlift turns a static form into a reusable, editable HTML template. It accepts PDFs, Word documents, JPEG, PNG, and WebP images. Word files are converted to PDF using LibreOffice. PDFs are split into individual pages, and raster images become single-page inputs.

Gemini sees up to five pages concurrently and returns table-based HTML with controls and a title. Each page request can retry and use a configured fallback model. Formlift sanitizes the HTML, crops logos from their source pages, assigns unique field IDs, and scopes styles to each page. The studio streams pages as they finish and assembles them in document order for download. Review the reconstructed layout and blank fields against the source in the preview.

## Run on Windows

Use Python 3.11 or later. From this directory in PowerShell:

```powershell
python -m venv .runtime
.\.runtime\Scripts\python.exe -m pip install -r requirements.txt
```

Set `GEMINI_API_KEY` in the local `.env` next to `app.py`. If the file is missing, copy `.env.example` to `.env` first. Get your key from [Google AI Studio](https://aistudio.google.com/api-keys).

You can also set the key for the current PowerShell 7 session with `$env:GEMINI_API_KEY = Read-Host "Gemini API key" -MaskInput`. A key set in the server's environment takes precedence over the same setting in `.env`.

Start Formlift with `.\.runtime\Scripts\python.exe app.py` and open http://127.0.0.1:5000. Restart Formlift after changing the key.

`GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`. The model must support both PDF input and structured output.

Set `GEMINI_FALLBACK_MODEL` to change the default fallback, `gemini-3.6-flash`. Set it to an empty string to disable the fallback. The default page limit is 50 and can be adjusted with `MAX_FORM_PAGES`.

For Word import, install LibreOffice and point `SOFFICE_PATH` at its executable if `soffice` is missing from PATH. PDF and image import work independently of LibreOffice.

## Generate and fill a template

1. Choose a source file up to 64 MB and click **Generate template**. The original page content, including existing data, is sent to the Gemini API.
2. Check the reconstructed pages against the source. In particular, review which text Gemini kept, the placement of input slots, and the bounds of cropped artwork before sharing a template.
3. Download the **HTML template**, **PDF**, **JSON schema**, or **JSON values**. The HTML opens offline in a modern browser and starts blank. The PDF and values JSON include the values currently in the preview. PDF export uses a local installation of Chrome, Edge, or Playwright Chromium.
4. Edit the JSON and use **Import JSON values** in the preview or downloaded HTML. You can also type into the HTML and download the populated values. Import replaces all values. Omitted fields reset to blank strings or unchecked boxes.

If some pages fail, choose **Retry remaining pages** to keep completed pages and resend the outstanding ones.

## JSON field mapping

Every slot has its own HTML `id` and `name`, which match a key in the JSON Schema and values file. The page prefix keeps repeated fields on different pages independent. Text and multiline values are strings. Checkbox values are booleans.

```json
{
  "p001_customer_name": "Example Company",
  "p001_notes": "First line\nSecond line",
  "p002_approved": true
}
```

Code running in the downloaded HTML can use `window.FormTemplate.applyValues(values)` and `window.FormTemplate.readValues()`. The exported schema uses JSON Schema Draft 2020-12.
