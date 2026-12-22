import base64
import json
import re
import time
from email.utils import parsedate_to_datetime
from random import uniform

import requests


class TranscriptionError(Exception):
    def __init__(self, message, stop=False, can_fallback=False):
        super().__init__(message)
        self.stop = stop
        self.can_fallback = can_fallback


RETRYABLE_HTTP = {408, 429, 500, 502, 503, 504}
MAX_GEMINI_ATTEMPTS = 3
MAX_RETRY_WAIT = 30


def retry_delay(attempt, retry_after=""):
    backoff = 2**attempt + uniform(0, 1)
    retry_after = retry_after.strip()
    if retry_after:
        try:
            seconds = (
                int(retry_after) if retry_after.isascii() and retry_after.isdecimal()
                else parsedate_to_datetime(retry_after).timestamp() - time.time()
            )
            return max(backoff, seconds)
        except (TypeError, ValueError, OverflowError, OSError):
            pass
    return backoff


class Gemini:
    def __init__(self, api_key, model):
        self.key = api_key
        self.model = model
        self.url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"

    def response_error(self, response, phase, attempts, page_bytes):
        try:
            details = response.json().get("error")
        except (ValueError, AttributeError):
            details = None
        details = details if isinstance(details, dict) else {}
        status = details.get("status")
        code = f"HTTP {response.status_code}"
        if isinstance(status, str) and re.fullmatch(r"[A-Z_]{1,50}", status):
            code += f" ({status})"
        message = (
            f"Gemini {phase} request returned {code} after {attempts} "
            f"{'attempt' if attempts == 1 else 'attempts'}."
        )
        provider_message = details.get("message")
        if isinstance(provider_message, str) and provider_message.strip():
            safe_message = " ".join(provider_message.replace(self.key, "[redacted]").split())
            message += " " + (safe_message[:277] + "..." if len(safe_message) > 280 else safe_message)
        else:
            message += " The response did not include a Gemini error message."
        if response.status_code in RETRYABLE_HTTP:
            message += f" Model {self.model}. Page payload {page_bytes / 1024:.1f} KiB."
            request_id = response.headers.get("x-goog-request-id") or response.headers.get("x-request-id")
            if request_id and re.fullmatch(r"[a-zA-Z0-9._:-]{1,128}", request_id) and self.key not in request_id:
                message += f" Request ID {request_id}."
        return TranscriptionError(
            message,
            stop=response.status_code in {400, 401, 402, 403, 404, 429},
            can_fallback=response.status_code in RETRYABLE_HTTP | {404},
        )

    def request_page(self, data, instructions, task, schema, phase, mime_type):
        payload = {
            "systemInstruction": {"parts": [{"text": instructions}]},
            "contents": [{"parts": [
                {"inlineData": {"mimeType": mime_type, "data": base64.b64encode(data).decode("ascii")}},
                {"text": task},
            ]}],
            "generationConfig": {
                "responseMimeType": "application/json",
                "responseJsonSchema": schema,
                "maxOutputTokens": 24576,
            },
        }
        for attempt in range(MAX_GEMINI_ATTEMPTS):
            last_attempt = attempt == MAX_GEMINI_ATTEMPTS - 1
            try:
                response = requests.post(
                    self.url,
                    headers={"x-goog-api-key": self.key},
                    json=payload,
                    timeout=(10, 180),
                )
            except (requests.exceptions.InvalidHeader, UnicodeEncodeError):
                raise TranscriptionError(
                    "The key could not be sent in an HTTP header. Copy it as a single line of text.",
                    stop=True,
                ) from None
            except (requests.Timeout, requests.ConnectionError):
                if last_attempt:
                    raise TranscriptionError(
                        f"Gemini {phase} request timed out or lost its connection after {attempt + 1} attempts.",
                        can_fallback=True,
                    ) from None
                time.sleep(retry_delay(attempt))
                continue
            if response.ok:
                break
            if response.status_code in RETRYABLE_HTTP and not last_attempt:
                delay = retry_delay(attempt, response.headers.get("Retry-After", ""))
                if delay <= MAX_RETRY_WAIT:
                    time.sleep(delay)
                    continue
            raise self.response_error(response, phase, attempt + 1, len(data))
        try:
            candidate = response.json()["candidates"][0]
            if candidate.get("finishReason") not in {None, "STOP"}:
                reason = candidate["finishReason"]
                raise TranscriptionError(
                    f"Gemini did not finish the {phase} request ({reason}).",
                    can_fallback=reason == "MAX_TOKENS",
                )
            return json.loads("".join(
                part.get("text", "")
                for part in candidate["content"]["parts"]
                if not part.get("thought")
            ))
        except (KeyError, IndexError, TypeError, ValueError):
            raise TranscriptionError(
                f"Gemini returned no usable structured output for {phase}.", can_fallback=True
            ) from None
