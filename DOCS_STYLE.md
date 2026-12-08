# Documentation Style Guide

Public documentation for LedgerMath uses **Plain Technical English**. Write clear, direct prose for systems engineers and AI agents alike. Simplify sentence structure, never the underlying engineering.

## 1. Base standard

Follow the [Google Developer Documentation Style Guide](https://developers.google.com/style):

- **Active voice:** "The runner writes a Run file" instead of "A Run file is written by the runner."
- **Present tense:** "The API serves static JSON" instead of "The API will serve static JSON."
- **Second person:** Address the reader as "you."
- **American English:** Use "license", "summarize", "behavior", and "color" (not "licence", "summarise", "behaviour", or "colour").

## 2. Short sentences, no semicolons

- **Target at most 25 words per sentence.** Vale warns above 25 words and errors above 30 words.
- **Never join independent clauses with semicolons (`;`) in prose.** Split them into short sentences or a bullet list.
- Avoid stacked parentheticals and nested clauses. One idea per sentence.

## 3. Plain modern syntax

Avoid archaic, compressed, or overly literary phrasing:

| Avoid | Write instead |
| --- | --- |
| `but for` | `except for` |
| `is in no Series` / `in no figure` | `does not belong to any Series` / `excluded from every figure` |
| `not to be filled` | `do not fill` |
| `Met in:` | `Found in:` or `Where it appears:` |
| ``the table of contents' `url` `` | ``the `url` field in the table of contents`` |
| ``a Series' `percentiles` `` | ``the `percentiles` field of a Series`` |
| `what it holds` / `as it was` | `its contents` / `originally` |

## 4. Lead with a summary and example

Open every page, section, and glossary entry with a **one-sentence summary** and a **concrete example** (a field name, command, path, or value) before explaining edge cases, exceptions, or nullability rules.

## 5. Keep real engineering terms

Keep exact technical vocabulary: `p50`, `p95`, `p99`, `p99.9`, `O_DIRECT`, `fdatasync`, `SHA-256`, `monotonic clock`, `io_uring`, `NVMe`, `SigV4`, `histogram`, `throughput`, `CloudFront`, `EBS`, `EC2`, `IMDS`, `Graviton`, `Sysbench`, `JSONL`, `LedgerMath`, `NapkinMath`.

We intentionally do **not** run Flesch-Kincaid or syllable-count readability linters, because multi-syllable engineering terms are accurate and belong in technical docs.

## 6. Scope and verbatim quotes

- **In scope:** `site/content/docs/`, `README.md`, JSON Schemas (`schemas/**/*.schema.json`), and human-readable prose published in Data API JSON (`v1/*.json`, generated from `scripts/lib/api.ts`, `methods/series.ts`, and `methods/*/v*/`).
- **Out of scope:** Historical records (`docs/adr/`, `docs/dev-log.md`), immutable historical price cuts and frozen versioned price rule sets (`scripts/lib/price-rules.ts`), and the blog's posts (`site/content/blog/`, such as `site/content/blog/what-is-ledgermath.md`), each of which says who wrote it (`site/src/blog/posts.ts`); a post written by a person is preserved verbatim as they wrote it.
- **Verbatim API quotes:** Put exact quotes of published API text (such as `definitions.*` strings or AWS Price List descriptions) inside Markdown blockquotes (`> ...`). Vale skips blockquotes so immutable quotes are never altered.

## 7. Required checks

Every pull request touching `site/content/docs/`, `README.md`, `schemas/`, or Data API prose must pass Vale with **zero errors**:

```bash
vale site/content/docs/ README.md
bun scripts/lint-api-prose.ts
```

CI runs both checks in `.github/workflows/check.yml` using the vendored rules in `.vale/styles/` and configuration in `.vale.ini`.
