# Suggest changes to website text

Page editing previews wording in your browser and submits change requests to the team. Publishing the wording requires a separate change to the website. Visitors continue to see the published version.

## Start editing

A member must turn on [page text editing](website-setup.md#control-reporting-and-editing) for the website. Use a desktop browser with a mouse or trackpad to start a new edit. Open the bug menu, choose **Edit page text** and connect if prompted. Choose **Resume page edits** to continue a saved draft.

| Mode | What you see | How to use it |
| --- | --- | --- |
| **Edit** | The page with your proposed text | Click text and type. Press Enter or click away to keep the change. Escape cancels the current edit. |
| **Preview** | The page with your proposals and normal interactions | Follow links and test how the new copy fits. Controls can perform real actions. |
| **Original** | The published page without your proposals | Compare the live version with your draft. Switch back to Edit to resume. |

In **Edit**, hold Ctrl while clicking a link or control to use it. On a Mac use Command. For example, open an FAQ accordion, release the key, then click the answer to edit it.

To propose a new browser title, open **Changes → Page title and description**. Edit the title or an existing meta description. A page without a description has no description field to edit.

## Review the changes

1. Open **Changes**. Compare the old and new text for each numbered edit. Check the page heading and location, especially if the same wording appears twice.
2. Review warnings before sending. **Not found on this page** means the editor could not match the original text. **The page changed this text** means the website replaced it. **Formatting simplified** means the preview could not preserve the original markup.
3. If a screenshot is missing or stale, return to the page and use **Retry** when available. Inspect the result. A request can contain text without screenshots.
4. Select **Send changes** to review all pages. Add notes or [files](reporting.md#file-requirements) to the relevant page. Check the text, screenshots and URLs. Confirm with **Send changes**.
5. In **Changes sent**, open the reference for each page. The inbox links related pages that you can access.

A request contains the edits and their page context. It can include source attributes, original and new markup, and before/after images. The service keeps up to four capture pairs per page. Older changes can remain in the list without an image. Title and description changes have no box on the screenshot.

## Recover an interrupted send

A two-page send creates two reports. If the second response is lost, the first page can already say **Sent**. The editor locks the draft to preserve the request IDs.

- Choose **Retry** to send the remaining pages with the same IDs. Reconnect as the same person if prompted.
- Choose **Stop sending** to unlock the remaining pages for changes. It leaves saved reports in place and assigns new IDs to the remaining pages. Check the inbox first to avoid duplicates after a lost response.

## Manage saved edits

The editor groups pages by origin and path. It ignores the query string, fragment and trailing slash for grouping. Two product URLs that differ only by query can share a draft. Check the full recorded address in the review.

The browser can hold unsent edits on 20 pages, up to 500 per page. The serialized text draft has a 1 MiB limit. If the editor warns that it cannot save changes, keep the page open until you send or copy them. Browser storage is local to the site and browser profile.

Sent wording can still appear after a reload. Use **Original** to verify what actually shipped. If the site's `data-version` changes, the editor can clear sent edits whose original text is gone. Unsent edits remain. **Clear page**, **Clear all** and confirmed widget sign-out remove local work within their scope. They leave submitted reports intact.

## Review as a team member

Open the content report in the [inbox](team-guide.md). Select a numbered change and switch between **After** and **Before**. Check the text comparison, location and original and new markup where available. Review linked pages before implementing shared wording. After publishing, verify the live site in **Original** and update each report separately.
