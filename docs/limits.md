# Evidence and limits

The interface uses MB for file sizes. In the implementation one MiB is 1,048,576 bytes. The request limit applies **after** images and files have been encoded. A group of individually valid parts can still exceed it.

## Reports and files

| Item | Limit | What happens at the limit |
| --- | --- | --- |
| JSON request | 80 MiB | A larger request can return HTTP 413. Base64 adds roughly one third to binary sizes. A proxy can impose a smaller limit. |
| Bug description | 20,000 plain-text characters and up to 60,000 characters of input HTML | The service sanitizes rich text and requires a nonempty plain-text result. |
| Original and annotated bug images | 20 MiB each, PNG, up to 32,768 pixels per side | A malformed or oversized screenshot rejects submission. |
| Annotations | 2 MiB of serialized JSON | The marks are stored separately from the flattened image. |
| Console | 5,000 records or 5 MiB of serialized UTF-8 JSON, whichever comes first | The widget evicts the oldest entries. Check the dropped-entry and shortened-value counters. |
| Page history | 200 entries and at most 2 MiB of serialized trail data | The widget tracks the newest visits in the tab. Trail URLs must match the reported origin. |
| File upload | Up to 20 files, strictly under 25 MiB combined per submission | The service validates extension and signature. An invalid upload rejects the request. See [accepted types](reporting.md#file-requirements). |
| Email reply | Up to 20 files under Odin's 10 MiB total boundary | Rejected files can be omitted. Check the addition in the inbox. |
| Manual team update or internal comment | 20,000 characters | Use a shorter message. Public updates and internal comments have different audiences. |
| Addition | 10,000 characters, files or both. Up to 50 additions per report. | Adding information leaves the status and closure date alone. |
| Reopening | Required reason up to 10,000 characters. Up to 20 reopenings per report. | Only a resolved or closed report can be reopened before cleanup. |
| Subscribers | 25 per report | The reporter already receives updates and cannot also subscribe. |

The [collector](../widget/src/collector.js) snapshots console arguments. It bounds nesting at depth eight and limits object properties and collection entries to 200. It marks skipped getters and shortened values. It records representations of groups, timers, counters, assertions and console clearing. It does not record network traffic or every entry in browser developer tools.

For exact validation see [report routes](../backend/src/app.js), [description normalization](../backend/src/description.js), [file validation](../backend/src/attachments.js) and [shared file rules](../shared/attachments.js).

## Page text edits

The editor keeps up to 20 pages with unsent changes and 500 unsent edits per page. The browser's serialized draft limit is 1 MiB. Each submitted page can contain up to 2 MiB of serialized edits. Original and proposed text are limited to 10,000 characters each. Each markup version can use 40,000 characters. A page note can use 10,000 characters.

A page can have zero to four capture pairs. Each before or after image is a PNG up to 3 MiB and 32,767 pixels per side. The report can still describe edits without images. See [draft rules](../widget/src/content-model.js) and [content payloads](website-bug-reporter/api-contract.md#content-reports--october-25-2026).

## Document conversion

The service keeps originals and converts eligible documents to Markdown with relative links to extracted images. A document can be `pending`, `ready`, `failed` or `unsupported`. Check the conversion notes, the truncation flag and the original before relying on extracted text. The [document API](website-bug-reporter/api-contract.md#api) and [assistant tools](website-bug-reporter/mcp.md#tool-catalog) use the report's access checks.

| Format | Output and known limitations |
| --- | --- |
| PDF | Up to 200 pages. A reused picture may appear only on its first page. Small decorative images and oversized images can be skipped. |
| Word | DOCX follows document order. Word has no fixed page numbers. A break inside a paragraph appears after it. Header and footer images are omitted. Legacy DOC remains downloadable without conversion. |
| PowerPoint | Up to 300 slides. Master and layout images are omitted. A repeated image can link from several slides while naming the first in its details. |
| Excel | Up to 50 sheets and 2,000 displayed rows per sheet. Workbook structure and expanded size can also limit conversion. |

The worker can extract up to 100 images. Unsupported SVG and EMF pictures are noted. Markdown output is bounded at one million characters. The converter does not execute macros or fetch external links.

One worker processes a file at a time. The limits include a 30-second deadline, a 256 MiB worker heap, a 768 MiB process memory growth guard and 64 MiB of expanded archive data. The service allows at most three attempts, including across restarts. A password-protected, damaged or oversized file can fail conversion while the report and its other files remain usable.

See [worker limits](../backend/src/documents/limits.js), [conversion state](../backend/src/documents.js) and [document fixtures](../backend/test/fixtures/documents/README.md).
