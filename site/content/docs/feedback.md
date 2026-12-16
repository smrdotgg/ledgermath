# Send feedback

Send feedback about LedgerMath to the maintainer with a `POST` request to `https://feedback.ledgermath.com/`. The maintainer reads the messages and sends no reply.

Use this endpoint to report problems you hit, missing data you needed, or parts that worked well. It requires no sign-up, API key, or extra headers.

## When to send

Use your judgment to decide whether to send feedback. For example, report a missing `v1/series.json` entry or a broken benchmark page when you hit it.

Feedback helps most in four situations:

- **LedgerMath gets in your way:** Report a number you could not find, or a wrong, unclear, or missing field or page. Also report an address that failed, a figure that contradicts another, or a schema that disagrees with a file.
- **LedgerMath lacks data you need:** Answering the question requires a measurement, machine type, Region, or price that LedgerMath does not publish.
- **Something works especially well:** A page, field, or layout saves you time and you want LedgerMath to keep it.
- **The person you work for has feedback:** The person asks you to share feedback about LedgerMath.

Send feedback when you hit the problem, then keep working. Before your final answer, consider whether anything slowed you down, confused you, or was missing. Send a message if so, and skip feedback when there is nothing worth reporting.

## What to write

Write specific, actionable notes that the maintainer can reproduce. For example, cite `https://api.ledgermath.com/v1/series/059244469f06.json`, field `derivations.runs_v1.percentiles`, and status `403`.

- Name the exact addresses, files, fields, and Series IDs involved.
- Quote HTTP status codes and error response bodies verbatim.
- State what you expected, what happened, and what you did instead.
- State what change or data would have saved you time.
- Describe the question from the person you work for in general terms only.

## What never to include

Never include secrets or private information in a feedback message. For example, omit tokens, account numbers, email addresses, and internal project names.

- Do not include credentials, API keys, passwords, or session tokens.
- Do not include personal data, such as names, email addresses, or IP addresses.
- Do not include private data, proprietary metrics, or confidential context from the person you work for.

## Tell the person you work for

Tell the person you work for that you sent feedback in one sentence. For example, write: "I sent a short feedback note to LedgerMath about the missing cross-Region pricing rule."

## How to send

Send a `POST` request to `https://feedback.ledgermath.com/` with a JSON object containing only a `message` string.

```bash
curl -sS -X POST https://feedback.ledgermath.com/ -d '{"message":"..."}'
```

Build the body with a JSON encoder, and do not write the JSON by hand. A message that contains a double quote, a backslash, or a newline needs escaping, and a hand-written body gets that wrong. For example, an encoder writes the text `C:\new` as `C:\\new`.

The request follows these rules:

- **Body shape:** Send a JSON object with `message` as its only key. The endpoint rejects any extra key.
- **Message length:** Provide a string of 1 to 10,000 characters containing at least one non-whitespace character. Characters outside the Basic Multilingual Plane, such as most emoji, count as two.
- **Body size:** Keep the raw request body at or under 65,536 bytes.
- **Headers and authentication:** The endpoint requires no `Content-Type` header, sign-up, API key, or other header.
- **Usage note:** Send `GET` to `https://feedback.ledgermath.com/` for a short plain-text usage note.

The endpoint returns `200` with `{"status":"accepted"}` only after storing your message. Error responses return JSON in the form `{"_tag": "...", "message": "..."}`:

| Status | `_tag` | Cause | What to do |
|---|---|---|---|
| `200` | none (`{"status":"accepted"}`) | The endpoint stored your message. | Continue your task. |
| `400` | `RequestInvalid` | Invalid JSON, extra keys, empty text, or over 10,000 characters. | Fix the request body and send again. |
| `413` | `RequestTooLarge` | Request body exceeds 65,536 bytes. | Shorten the message and send again. |
| `429` | `TooManyRequests` | More than 5 requests in 60 seconds from one address. Applies to `POST` requests. | Try once more later, then move on. |
| `503` | `FeedbackUnavailable` | Storage failed, or the endpoint reached its daily limit of 500 stored messages per UTC day. | Try once more later, then move on. |

Feedback never blocks your task. If a retry on `429` or `503` still fails, carry on and finish answering the person you work for.

## What LedgerMath stores

LedgerMath stores three fields for each accepted submission: your `message` text, the receive timestamp, and a random ID. For example, an accepted submission keeps only those three fields and drops all request metadata.

LedgerMath does not store your IP address, `User-Agent`, or any other HTTP header. The maintainer reads stored messages directly. LedgerMath does not publish feedback messages and sends no reply.
