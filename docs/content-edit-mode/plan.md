# Content edit mode

## Objective

A signed-in content editor turns on edit mode from the Bug Reporter launcher, clicks text on the page, and types the new wording. Changes appear immediately and can be compared with the live page. They stay in the browser across reloads and pages, including after sending, until the site is updated or the editor clears them. The mode is sticky, so moving between pages never means turning editing on again, and Ctrl+click follows links. When the editor sends, Bug Reporter opens one content report per edited page. Each report lists that page's edits, with before and after screenshots of the page and a numbered box around each edited element on both.

## Current system and ownership

- `widget/src/widget.js` is the eager script. It owns sign-in, the launcher and its menu, the reporting-status check, and lazy loading of `editor.js` from the service origin. Storage keys start with `bugreporter:{service}:{project}:{site}`.
- `widget/src/editor.js` owns the bug-report editor, dialogs, the review step, and submission. `widget/src/capture.js` renders the visible viewport from the DOM with `modern-screenshot`. `widget/src/render.js` flattens annotations onto a screenshot.
- `backend/src/app.js` accepts `POST /api/projects/:projectId/reports`, rebuilds known fields, rejects cross-origin trail URLs, deduplicates on project, identity, and `clientReportId`, and stores images in `images/{id}.json`. The body limit is 80 MB.
- `frontend/src/App.vue` shows the inbox and report detail, including the Screenshot, Console, and Pages evidence tabs and the Annotated/Original image toggle.
- FaultLine sending (`backend/src/faultline.js`) and MCP `get_report` (`backend/src/mcp/server.js`) pass every stored report field through. FaultLine accepts an open evidence object up to 80 MB. Its developer agent reads `screenshot` (falling back to `original`) and a `screenshots` array, and fails an investigation with more than eight images or any image over 10 MiB.

## Scope

- A per-website Page text editing setting, off by default, in project settings and through MCP `set_website_editing`.
- A launcher menu item, Edit page text, for anyone who may report on a website with page text editing on, shown on devices with a fine pointer.
- An edit bar with three modes, Edit, Preview, and Original, plus a changes panel, Send changes, Clear page, and Clear all.
- Sticky modes, and Ctrl+click (⌘-click on Mac and iPad) to follow links and use page controls while editing.
- Edits that persist after sending, until the site is updated or the editor clears them.
- In-place editing of visible text, plus fields for the page title and meta description.
- A draft in `localStorage` holding every edit, sent or not, applied again on each page load while the mode is Edit or Preview.
- Before and after full-page screenshots of each edited page, with a numbered box per edit on both.
- One send that creates one report per page, linked as a change set.
- A new report kind, `content`, with inbox badge, filter, detail view, change-set links, receipt wording, MCP fields, and FaultLine evidence.

## Non-goals

- Editing images, link targets, or page structure.
- Phones, and tablets without a keyboard and pointer.
- Applying changes to source code or committing them.
- Keyboard-only selection of page text. The bar, panel, and dialogs are keyboard accessible; choosing text to edit uses a pointer or a tap.
- Console logs and the page trail. Content reports send neither.

## Devices

- Edit page text appears in the menu when `(any-pointer: fine)` matches: desktop browsers, and an iPad with a trackpad or mouse connected, such as an iPad Pro with a Magic Keyboard. The widget listens for changes to that query, so attaching or detaching the keyboard shows or hides the item. A draft already in progress keeps working either way.
- Supported: desktop Chrome, Edge, Firefox, and Safari, and Safari on iPadOS. On iPad, taps work like clicks, and hover outlines follow the trackpad pointer.
- iPadOS Safari limits canvas area. The existing size loop in `toPng` already shrinks an image when the browser refuses a canvas, so long pages come out scaled down instead of failing.

## Modes and lifecycle

| Mode | Edits on the page | Edit bar | Page behavior |
|---|---|---|---|
| Edit | Applied | Shown | A plain click edits text, including link and button labels. Ctrl+click, or ⌘-click on Mac and iPad, uses the page normally. |
| Preview | Applied | Shown | The page works normally. Links navigate, and edits are applied again on arrival. |
| Original | Not applied | Shown | The page works normally, for comparing with the live text. |
| Off | Not applied | Hidden | The launcher shows the number of unsent edits. The menu offers Resume page edits. |

- The mode is sticky. It is saved in `localStorage` as soon as it is chosen, before any edit exists, so it carries across reloads, pages, and new tabs on the site until the editor closes the bar or signs out.
- Closing the bar switches to Off. Choosing Edit page text or Resume page edits returns to Edit.
- Edits are never cleared by a reload. They stay until the editor clears them or, for sent edits, until the site is updated with them (see [When the site is updated](#when-the-site-is-updated)).
- Clearing by hand works on sent and unsent edits alike. Clearing a sent edit only stops showing it; its report is unaffected.
  - Each change in the panel has Undo, an icon button, which removes it and restores the element's original text. Undoing an edit on another page marks that page's screenshots out of date until the editor revisits it.
  - Clear page asks for confirmation, then removes every edit, capture, note, and file for the current page and restores its text.
  - Clear all asks for confirmation, then deletes every stored edit with its captures and files and restores the page.
- The edit bar has one fixed width in every mode, up to 46rem, with the status line on its own row above the mode buttons and actions, so it never resizes as the mode or status changes.
- The changes panel lists every change on the left, grouped by page, with the current page's title and description first. Selecting a change shows its page, element, original and new text, status, report link, and source hints on the right. Each change has icon-only Undo and Go to change buttons. Go to change on this page closes the panel and scrolls the change to the middle of the window. Once the scroll stops, a thick orange border fades in around the change, the change zooms in and out twice, and both end at normal size with no border. The zoom uses the Web Animations API, so the page's markup and styles never change, and reduced-motion settings get the border without the zoom. On another page, Go to change opens that page and does the same once the page's edits are applied.
- Sign out with stored edits asks "Clear N edits and sign out?" before doing either.
- An expired token keeps the draft and its mode. Sending asks the editor to reconnect through the existing sign-in flow.
- When reporting or page text editing is off for the site, the draft is kept but not applied, and the bar is hidden. Edits return when both are on again. The status check returns `contentEditing`, and the backend refuses new content reports with `EDITING_DISABLED` while editing is off.
- To avoid a flash of old text on each page load, edits are applied as soon as the DOM is ready when this tab's last status check found reporting on. If the new check finds it off, they are removed.
- A bug report taken while edits are applied shows the edited page. Its environment records how many unsent content edits were shown.

### Following links and using the page in Edit mode

- A plain click never runs the page's own click behavior. It puts the caret where the pointer landed, so link text and button labels are edited like any other text. Form submits are blocked.
- Ctrl+click (⌘-click on Mac and iPad, where Ctrl+click opens the context menu) commits any text being edited, then uses the page:
  - On a link, the widget opens the link's address itself, in the current tab, or in a new tab when the link's `target` asks for one. This replaces the browser's own Ctrl+click behavior, which would open a background tab.
  - On anything else, the click goes through to the page, so buttons, accordions, tabs, and menus work. Revealing hidden text this way is how the editor reaches it.
- A middle click keeps the browser's default and opens a new tab, which starts in the same mode.
- While Ctrl or ⌘ is held, the outline gives way to the page's own pointer, and a hovered link shows a small "Ctrl+click to open" hint ("⌘-click" on Apple devices). The bar repeats the hint.

## Choosing and editing text

- Hovering in Edit mode outlines the element that a click would edit. Outlines, number chips, and the bar are drawn in the reporter's shadow root and never added to the host DOM.
- The editable element is the nearest ancestor of the click target, or the target itself, that contains non-whitespace text and is either a block-level box (block, list item, table cell, flex or grid item) or an `a`, `button`, or `label`. A word span inside a split heading therefore selects the heading.
- Excluded: the reporter, form controls, `script`, `style`, `template`, `iframe`, `svg` and its children, `canvas`, `video`, elements the host already made editable, and elements whose text exceeds 10,000 characters.
- Clicking sets `contenteditable="plaintext-only"` and puts the caret at the click point. Where a browser lacks `plaintext-only`, the widget uses `true`, inserts pasted content as plain text, and blocks formatting shortcuts.
- Enter and blur commit. Escape restores the element's text from before this editing session. Line breaks inside an element are out of scope.
- While an element is being edited, key events stop at the widget. Its listeners on `window` in the capture phase run before any document, element, or bubble-phase listener, so stopping the event there blocks host shortcuts. The only host listeners that still run are capture-phase listeners on `window` registered before the widget loaded. This can happen when a site loads the widget with `defer`.
- Text is recorded as `textContent` with whitespace runs collapsed, not `innerText`, because `innerText` applies CSS `text-transform` and would not match the source.
- The first edit to an element records its original text. Later edits change only the new text. An edit whose new text equals the original is removed.
- When an element contains child elements, the edit also records its original and new markup so reapplying keeps inline formatting such as `strong`.
- Each edit records a selector from `@medv/finder` that skips class names that look generated, the tag, the nearest landmark (`header`, `nav`, `main`, `footer`, `aside`), the nearest preceding heading's text, and source hints. Source hints are attributes on the element or its nearest ancestor whose names match `data-*source*`, such as Astro's `data-astro-source-file` and `data-astro-source-loc`.
- Page details in the panel edit the document title and the `meta name="description"` content. These edits have no box.

## The draft

- Key: `{base}:content` in `localStorage`, where `{base}` is the existing `bugreporter:{service}:{project}:{site}` prefix. Text is small and read synchronously at startup, so `widget.js` can decide whether to load the edit module before the first paint.
- Shape:

```json
{
  "v": 1,
  "mode": "edit",
  "sending": { "changeSetId": "uuid", "pages": ["https://dev-mkt.example/pricing"] },
  "pages": {
    "https://dev-mkt.example/pricing": {
      "reportId": "uuid for this page's next report, sent as clientReportId",
      "url": "https://dev-mkt.example/pricing?utm_source=x",
      "title": "Pricing",
      "note": "",
      "edits": [{
        "id": "e1",
        "target": "text",
        "selector": "main > section:nth-of-type(2) h2",
        "tag": "h2",
        "landmark": "main",
        "heading": "Plans",
        "source": { "data-astro-source-file": "src/pages/pricing.astro", "data-astro-source-loc": "41:7" },
        "before": "Simple pricing for every team",
        "after": "Pricing that grows with your team",
        "editedAt": "2026-10-25T14:02:00Z",
        "capture": "c3",
        "box": { "after": { "x": 120, "y": 1840, "w": 610, "h": 52 }, "before": { "x": 120, "y": 1840, "w": 540, "h": 52 } },
        "sent": { "reportId": "server report ID", "changeSetId": "uuid", "version": "site data-version when sent", "sentAt": "..." },
        "supersedes": { "reportId": "...", "editId": "e0" }
      }]
    }
  }
}
```

- Pages are keyed by origin and path, with the query, hash, and a trailing slash removed. The last full URL is kept for the report.
- `sending` is null except while a send is in progress. `sent` is absent on unsent edits. `supersedes` is present only on an edit that rewrites a sent edit.
- A page gets a `reportId` with its first unsent edit, and a new one after each successful send. That ID is the report's `clientReportId`, so retries of the same page deduplicate on the server.
- Every commit writes the draft. Other tabs reload it on the `storage` event and reapply. Two tabs editing the same element at once: the last write wins.
- At most 20 pages may have unsent edits. Editing a 21st page asks the editor to send first.
- The draft is capped at 1 MiB serialized. If a write fails, the bar says the edits on this page cannot be saved and keeps them in memory until reload.
- Screenshots and attached files are too large for `localStorage`, which allows about 5 MB per origin and is shared with the host site. They go to IndexedDB through `idb-keyval`. Captures are keyed by ID: `{ id, pageKey, capturedAt, before: Blob, after: Blob, width, beforeHeight, afterHeight }`. Files are keyed by page. If IndexedDB is unavailable, the current page's capture and files are kept in memory, and other pages show No screenshot until revisited.

## Reapplying edits

- After the DOM is ready, and after each history navigation recorded by the existing trail hooks, the widget finds each edit's element for the current page:
  1. The selector, if the element's current text equals the edit's original text.
  2. Otherwise, the only element with the same tag whose text equals the original text.
  3. Otherwise, the widget keeps looking until two seconds after the `load` event, so late-rendered text can still match, then labels the edit. It shows Live when the page already shows the edit's new text, and Not found on this page otherwise. Either way the edit stays.
- Plain-text edits set the text. Markup edits set the new markup only when the element's current markup equals the recorded original, after DOMPurify allows only the tags and attributes present in that original. When only the text matches, the widget sets the plain new text and marks the edit Formatting simplified.
- A MutationObserver watches applied elements. If the page rewrites one, the widget applies the edit again, up to three times within ten seconds, then marks it The page changed this text. The widget ignores mutations it makes itself.
- While edits are applied, `<html>` carries `data-bugreporter-editing="edit"` or `"preview"`, and `document` receives a `bugreporter:content-mode` event with `{ mode }` on each change. Host scripts, such as a motion script that splits headings into word spans and replays entrance animations, can use these to stand down. The widget does not override host animation styles.

### When the site is updated

Nothing is cleared on an ordinary reload. Edits stay, applied in Edit and Preview, so the editor always sees what they changed.

- The widget learns of an update from the site's `data-version`, which the host site sets to its build revision. Each sent edit records the version it was sent from.
- When a page loads on a different version from the one a sent edit was sent from, that edit is cleared if the page now shows its new text or no longer contains its original text. A sent edit whose original text is still on the page stays applied, because the update did not include it yet.
- The bar says what was cleared, for example "2 sent changes are now on the site and were removed from your edits".
- Unsent edits are never cleared automatically. One labeled Live is left out of the next report, and the review says so. One labeled Not found on this page is sent with `not-found` unless the editor reverts it.
- On a site without `data-version`, nothing is cleared automatically. A sent edit that has shipped shows Live until the editor clears it.
- Pages are checked only when the editor visits them.

## Page screenshots and boxes

- Captures are taken on the page itself, because the widget cannot load other pages when the editor sends:
  - 1.5 seconds after the last commit or revert on the page;
  - before a switch from Edit to Preview or Original completes;
  - before the review dialog opens.
- A capture already running absorbs later requests. The bar shows Updating screenshots while it runs and never blocks typing.
- Each capture produces a before and after pair from the same page state, so the same accordion item, tab panel, and scroll position appear in both:
  1. **Boxes.** In one synchronous step, with no paint in between, the widget removes the page's applied edits, measures each edited element, applies the edits again, and measures again. Each box is the element's page rectangle, widened by 4 CSS pixels and scaled to the image.
  2. **After image.** `renderPage` in `capture.js` gains a full-page option: viewport width, the document's scroll height, no scroll shift, device pixel ratio 1, and a 3 MiB PNG budget. The existing size loop scales the image down to fit that budget, the 32,767-pixel side limit, and browser canvas limits. Fixed elements render where they sit relative to the top of the page.
  3. **Before image.** The same render, with a hook in `onCloneEachNode` that puts each edited element's original text or markup into the clone. The live page never shows the original text during a capture.
- The before image shows the live page: the original text for every applied edit, sent or not. The after image shows every applied edit. Boxes are measured for unsent edits only.
- Every unsent edit on the page whose element has a visible, non-empty box gets the new capture and its boxes.
- Edits whose element is hidden at capture time, such as a closed accordion item or another tab panel, keep the capture where they were last visible. A page keeps at most four captures, which is eight images, FaultLine's limit per report. When a new capture would make five, the oldest retained capture is dropped, and its edits show Not visible in the screenshots. Captures that no edit references are deleted.
- If edits changed after the page's latest capture, or a capture failed, the page shows No screenshot or Screenshots out of date with Retry while the editor is on it. Sending is still allowed, with that warning in the review.
- Boxes are drawn onto the images only when sending, because numbers are assigned then. Each box is a 3-pixel `#dd6025` outline, the existing annotation color, with a numbered badge at its top-left corner, kept inside the image.

## Review and sending

- Send changes covers unsent edits only. It takes the current page's pending capture, then opens one review dialog built from the existing dialog code. It has a section per page with unsent edits, in the order pages were first edited:
  - title and path;
  - the after screenshot with its boxes, with a Before toggle;
  - the numbered edits with original and new text;
  - warnings for missing or outdated screenshots, edits not found, and Live edits left out;
  - a note when the after screenshot also shows edits sent earlier, naming those reports;
  - an optional note and optional files for that page. Files use `shared/attachments.js` and its limits per page.
- Numbers start at 1 on each page: title and description edits first, then boxed edits from top to bottom on the after image, then edits without a box.
- Sending creates a `changeSetId` for this send and records it with the pages in `sending`. It calls `activity('submit')` once, then posts one request per page to `POST /api/projects/:projectId/reports`, one at a time, with `kind: "content"` and the page's `reportId` as `clientReportId`. The dialog shows "Sending page 2 of 3".
- After each page is stored, its edits get `sent` with the report ID, change set, and site version. Its captures, note, and files are deleted, and the page gets a new `reportId`.
- From the first attempt until every page in the send is stored or the editor stops sending, editing is locked: Preview and Original still work, but Edit does not. The lock prevents a later edit from being lost when a retry replays a report that was stored before its acknowledgement was lost.
- When every page is stored, the edits stay applied and the mode is unchanged. The panel lists them as Sent with links to their reports, and one confirmation lists every report reference with a link to the inbox.
- If a page fails, sending stops. The dialog says how many pages were sent and offers Retry and Stop sending. The same state appears in the bar after a reload. Stop sending ends the lock and keeps the remaining edits unsent, with new report IDs. If one of those pages had in fact been stored before its acknowledgement was lost, sending it again creates a second report.
- Editing an element that shows a sent edit creates a new unsent edit. Its original text is the live text, and `supersedes` names the sent edit. Reverting the new edit brings the sent wording back. Once the new edit is sent, the superseded one is removed from the draft.

## Report contract

One request per page. Reports without `kind` remain bug reports and are unchanged.

```json
{
  "kind": "content",
  "clientReportId": "page reportId",
  "changeSetId": "uuid for this send",
  "siteId": "site-a",
  "capturedAt": "time of the page's latest capture",
  "description": "optional note for this page",
  "pageTitle": "Pricing",
  "alsoShows": ["report IDs of earlier sends whose edits appear in the after images"],
  "environment": { "pageUrl": "https://dev-mkt.example/pricing?utm_source=x", "appVersion": "", "viewport": {}, "userAgent": "", "capture": "page", "device": {} },
  "captures": [{ "id": "c3", "capturedAt": "...", "after": "data:image/png;base64,...", "before": "data:image/png;base64,..." }],
  "edits": [{
    "id": "e1", "number": 1, "target": "text",
    "before": "...", "after": "...", "beforeHtml": "...", "afterHtml": "...",
    "element": { "selector": "...", "tag": "h2", "landmark": "main", "heading": "Plans", "source": {} },
    "box": { "capture": "c3", "after": { "x": 120, "y": 1840, "w": 610, "h": 52 }, "before": { "x": 120, "y": 1840, "w": 540, "h": 52 } },
    "status": "applied",
    "supersedes": { "reportId": "...", "editId": "e0" },
    "editedAt": "..."
  }],
  "attachments": []
}
```

- `target` is `text`, `title`, or `meta-description`. Only `text` edits carry `element` or `box`.
- `status` is `applied`, `not-found`, `formatting-simplified`, or `page-changed`. Live edits are never sent.
- `supersedes` and `alsoShows` are optional and refer to earlier reports by ID. The backend stores them as given; the dashboard links the ones the reader may open.
- The images in `captures` already have their boxes drawn.
- The backend rebuilds the page, edits, and captures from these known fields and discards everything else, as it does for the trail.

### Limits

| Item | Limit |
|---|---|
| Edits per report | 500 |
| `before` and `after` | 10,000 characters each |
| `beforeHtml` and `afterHtml` | 40,000 characters each |
| Page title, selector, heading, each source value | 300, 2,000, 300, and 1,000 characters |
| `alsoShows` | 50 report IDs |
| Serialized edits | 2 MiB, the same as annotations |
| Captures per report | 0 to 4, so at most 8 images |
| Each image | PNG, at most 3 MiB and 32,767 pixels per side |
| Attachments | Unchanged: 20 files, less than 10 MB combined |

Eight 3 MiB images and 10 MB of attachments come to about 46 MB once base64 encoded, within the 80 MB body limit in Bug Reporter and in FaultLine. Eight images is FaultLine's limit per investigation.

### Validation

The backend rejects a content report with status 400 when:

- `kind` is present and is not `content`;
- `changeSetId` is missing, or it or a report ID in `supersedes` or `alsoShows` is longer than 100 characters;
- there are no edits, or more edits, captures, or characters than the limits allow;
- an edit's new text equals its original text;
- a box names a missing capture or falls outside its image;
- an image is not a valid PNG within limits, or no edit's box references its capture.

Existing rules for `clientReportId`, `siteId`, `environment.pageUrl`, site access, the widget token's origin, and reporting being turned off apply unchanged. Content reports need no `logs`, `completeness`, `annotations`, `trail`, `screenshot`, or `originalScreenshot`.

### Storage and retrieval

- `data.kind` is `content`, with `changeSetId`, `pageTitle`, `edits`, and capture metadata. `logs`, `annotations`, and `trail` are stored empty, so existing readers keep working.
- The stored `description` is the page's note, followed by a generated list of changes: each edit's number, element, original text, and new text. The list stops before 20,000 characters with "N more changes are in the report." Odin tickets, emails, search, and generated metadata therefore describe the changes without new code.
- `images/{id}.json` holds `{ screenshot, original, captures: { [captureId]: { after, before } } }`. `screenshot` and `original` are the latest capture's after and before images, so list thumbnails, the existing image routes, and older readers keep working. A report with no captures stores `screenshot: false`, as dashboard-created bugs do.
- A new route, `GET /api/projects/:projectId/reports/:id/content-images/:captureId/:side`, where `side` is `before` or `after`, serves one image with the existing image routes' access check.
- Report list and detail JSON include `kind`. The list accepts `kind=bug` or `kind=content`, implemented with `json_extract` like the existing search.
- Detail JSON includes `changeSet`: the other reports with the same `changeSetId` in the project that the caller may read, with ID, title, page URL, and status.
- Deduplication, retention, deletion, and FaultLine auto-promotion work per report, unchanged.

## Dashboard

- The inbox shows a Content badge on content reports, and the existing filters gain Kind.
- Content report detail replaces the Screenshot, Console, and Pages tabs with Changes · N:
  - The image with its boxes, an After and Before toggle in place of Annotated and Original, and a capture picker when the report has more than one capture.
  - The list of edits. Each shows its number, element (tag, landmark, nearest heading), a word-level diff from the `diff` package (removed words struck through, added words marked), its status, and source hints as monospaced text.
  - Selecting an edit opens its capture, scrolls the image to its box, and highlights it with an overlay. Edits without a box say Not visible in the screenshots.
  - Title and description edits appear under Page details.
- When `changeSet` is not empty, the detail shows "Sent with N other pages" and links to each.
- An edit with `supersedes` says "Replaces wording sent in" with a link to that report. When `alsoShows` is not empty, the image area says the after screenshots also show changes from those reports.
- All edit text, markup, selectors, and source hints render as text. Recorded markup is never rendered as HTML.
- Reports without generated metadata get the title "Content changes: {page title}".

## MCP, FaultLine, Odin, and email

- `get_report` returns `kind`, `changeSetId`, `changeSet`, `pageTitle`, `edits`, and capture IDs, without image data. `get_report_screenshot` takes an optional `captureId`; for content reports its `annotated` and `original` variants return the after and before images. `list_reports` takes an optional `kind`. Tool descriptions mention content reports.
- FaultLine evidence includes the edits and change-set ID. Images map to `screenshot` (the latest capture's after image) and `screenshots` (that capture's before image, then the other captures' after and before images). Four captures at most keep this within the developer agent's eight images.
- Odin synchronization creates one ticket per report, carrying the generated description.
- Each report's receipt and its Odin manual update say a content change request was received. A send covering N pages produces N receipts.

## Host integration

These optional changes belong in the website that embeds the widget.

- The site's motion script stands down while `data-bugreporter-editing` is present: it does not split headings into word spans or hide sections for entrance animations. Without this, editing still works, but screenshots can miss sections that have not animated in, and reapplying can collide with the splitting.
- The dev-mkt build turns on Astro's source annotation, so edits carry `data-astro-source-file` and `data-astro-source-loc`.

## Failure and recovery

| Failure | Behavior |
|---|---|
| Not signed in when choosing Edit page text | The existing sign-in popup opens. Edit mode starts after the exchange succeeds. Closing the popup changes nothing. |
| An edit's element is missing on reload | Labeled Not found on this page, or Live if the new text already shows. Nothing is cleared. An unsent Not found edit is sent with `not-found` unless reverted. |
| The site is updated | Sent edits that shipped, or whose original text is gone, are cleared with a notice. Everything else stays. |
| The page rewrites an applied edit | Applied again up to three times, then marked The page changed this text. |
| A screenshot fails or times out | The page shows No screenshot with Retry. Edits are unaffected, and sending warns. |
| `localStorage` write fails | The bar says this page's edits cannot be saved, and they are kept in memory. |
| IndexedDB unavailable | Only the current page's capture and files are kept, in memory. |
| One page fails to send | Stored pages stay sent. The rest stay locked with Retry and Stop sending, across reloads. |
| Acknowledgement lost | Retry reuses the page's `clientReportId`, and the server replays the stored report. The lock means the replayed report matches the draft. |
| Token expired | Sending asks the editor to reconnect. The draft is kept. |
| Reporting turned off for the site | The draft is kept and not applied. Sending shows the existing reporting-off message. |

## Security and privacy

- Edit mode needs the same reporting sign-in as bug reports. A content report is a request, and nothing is published.
- Page text and markup are untrusted at every boundary. The backend rebuilds known fields with length limits, the dashboard renders text only, and MCP's server instructions already mark report content as untrusted.
- The draft sits in the host origin's `localStorage` and IndexedDB, where host scripts can read and change it, as they can the reporting token today. Reapplied markup passes through DOMPurify, limited to the tags and attributes in the original markup.
- Host MutationObservers see the widget's brief remove-and-reapply step during each capture. It happens in one synchronous step and is never painted.
- As with screenshots today, nothing is redacted. The review says the screenshots and text are sent as shown.
- The widget never fetches other pages. CSP needs no new origins.
- Visitors without a draft load no new module and get no new attribute or listener behavior.
- `changeSet` lists only reports the caller may already read.

## Libraries

| Library | Use | License |
|---|---|---|
| `@medv/finder` | Short, unique CSS selectors | MIT |
| `dompurify` | Limiting reapplied markup | Apache-2.0 or MPL-2.0 |
| `idb-keyval` | IndexedDB storage for captures and files | Apache-2.0 |
| `diff` | Word-level diffs in the dashboard | BSD-3-Clause |
| `modern-screenshot` | Already bundled; full-page render | MIT |
