# Report a bug and follow the fix

Use the website widget when the team needs to see the page and the steps that led there. Use **New bug** in the inbox when you already have files or want to describe a problem without recording the browser. To suggest new wording, see [page edits](page-edits.md).

## Connect to a website

1. Open the affected page. Select the bug icon, usually at the lower right. Drag it away from controls if needed.
2. If a menu appears, choose **Report a bug**. Select **Connect and enable**. If already connected, choose **Enable reporting**.
3. Allow the sign-in popup. Members choose **Sign in with Odin**. Collaborators paste the emailed **One-time key** and choose **Continue with key**.
4. Check the project and choose **Connect website**. Return to the site. The green dot indicates active reporting in this tab.
5. Reproduce the problem. To collect startup errors, reload the tab **after** enabling reporting, then repeat the steps.

The tab collects application console calls and page errors while reporting is on. Each reload starts a fresh console log. A separate list of recent pages survives reloads on the same origin. It does not follow you to another subdomain.

## Capture the problem

Open the bug menu and choose **Report a bug**. The available choices depend on the browser.

| Choice | How to use it | Check before sending |
| --- | --- | --- |
| Browser tab on desktop Chrome or Edge | In the sharing dialog choose the tab that contains the problem. Share it. | Windows and entire screens are rejected. The widget cannot tell if you chose the wrong tab. The saved URL and console still describe the original page. |
| **Capture this page** on a phone, tablet or browser without tab capture | Leave the problem in view. Let the widget create an image from the page. | Video, embedded frames, fonts and images may be missing. Inspect the result. |
| **Use a screenshot** when offered | Take a device screenshot first. Pick it from the device. | Check for notifications, unrelated tabs or other personal information. |

If the capture would expose private information, cancel it. An annotation cannot conceal the original image. Use [an inbox report](#file-a-bug-from-the-inbox) with a safe attachment instead.

## Mark the screenshot and send

1. Select the screenshot to expand it. Choose **Arrow**, **Highlight**, **Pen** or **Text**. Drag to mark the problem. Select a mark to move or resize it. Click text to edit it.
2. Use **Undo** or **Redo** to correct a mark. Choose **Back to report**.
3. In **What went wrong?**, describe the starting state, the action, the expected result and what happened. Include the frequency if it varies.
4. Add any [supporting files](#file-requirements). Select **Review report**. Inspect the screenshot, console evidence, page history, page details and file names.
5. Select **Send report** once. Look for **Report received** and save the reference. Use **Open your reports** to check the result.

For example, “I added two items to the cart and changed the first quantity to three. I expected the subtotal to update. The count changed but the subtotal stayed at $18 until I reloaded. This happened twice.”

**If the send fails**, keep the page open. Use **Retry send** or **Reconnect and send** with the same account. A retry of that draft can recover the saved reference without duplicating the report. If you closed the editor, choose **Resume draft**. Reloading, leaving the page, replacing the capture or discarding the draft can lose it.

When finished, open **Reporting session → End reporting** to stop collection and clear the buffer. To remove the remembered connection, choose **Sign out**. Send any outstanding page edits first. See [session behavior](data-handling.md#access-and-sessions).

## File a bug from the inbox

1. Open the reporting service. Sign in and select the project.
2. Choose **New bug**. Describe the problem. Include the page address if it is relevant and safe to share.
3. Select **Add files** if needed. Choose **Create bug**.
4. Open the new report and check its description and files.

This path collects no automatic screenshot, page address, console log or page history. The receipt and follow-up process are the same.

## Follow up

Open the link in your receipt or find the report in **My reports**, **Project reports** or **Report inbox**. Use **Search** and **Apply filters** to narrow the list. Check the project if a report seems missing.

- **Add information** attaches a comment, files or both. Choose **Add to report**. It leaves the status and any deletion deadline unchanged.
- **Reply by email** if the message offers replies. Use the address that received the message. The service adds accepted replies to the public discussion. Check the report for omitted files.
- **Reopen report** if the problem still happens after resolution or closure. Explain which steps still fail. Attach new evidence and confirm. This cancels the closure deadline if cleanup has not started.
- **Read only** can mean you have permission to see the project but do not participate in that report. Ask a member to add you as a subscriber if you need to respond.

The reporter and subscribers receive future team updates. Public comments are visible to everyone with report access. A report supports 50 additions and 20 reopenings. If you reach a limit, file a new report and include the old reference.

## File requirements

Each submission accepts up to 20 files totaling **less than 25 MiB**. The interface labels this limit 25 MB. Email replies have a separate 10 MiB total limit. Use the inbox for larger replies within the upload limit.

- Documents include PDF, Word (`.doc` and `.docx`), Excel (`.xlsx`) and PowerPoint (`.pptx`).
- Images include PNG, JPEG, GIF, WebP, BMP, TIFF, AVIF, HEIC and HEIF.
- The file contents must match the extension. Export old Excel or PowerPoint files and macro-enabled files to an accepted format. Changing the extension alone fails validation.

The team can download an original even when text extraction fails. Legacy `.doc` files have no converted text. For more help see [troubleshooting](operations.md#troubleshooting).
