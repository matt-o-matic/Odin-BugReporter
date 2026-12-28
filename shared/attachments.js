// Mirrors the server's accepted types. The server verifies each file's signature.
export const ACCEPTED = '.pdf,.doc,.docx,.xlsx,.pptx,.png,.jpg,.jpeg,.jfif,.gif,.webp,.bmp,.tif,.tiff,.avif,.heic,.heif';
export const ATTACHMENT_LIMIT = 25 * 1024 * 1024;
// The limit as people read it, for messages and file totals.
export const LIMIT_TEXT = `${ATTACHMENT_LIMIT / 1048576} MB`;
export const ATTACHMENT_COUNT = 20;
export const fileSize = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;

// Returns an error message for a proposed selection, or null when it can be added.
export function attachmentProblem(current, files) {
  const allowed = ACCEPTED.split(',');
  const rejected = files.find(file => !allowed.includes('.' + file.name.split('.').pop().toLowerCase()));
  if (rejected) return `${rejected.name} is not a supported PDF, Word, Excel (.xlsx), PowerPoint (.pptx), or image file.`;
  if (current.length + files.length > ATTACHMENT_COUNT) return `Attach up to ${ATTACHMENT_COUNT} files.`;
  if ([...current, ...files].reduce((sum, file) => sum + file.size, 0) >= ATTACHMENT_LIMIT) return `Attachments must be smaller than ${LIMIT_TEXT} combined.`;
  return null;
}

export const readAttachment = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve({ name: file.name, type: file.type, size: file.size, data: String(reader.result).split(',')[1] || '' });
  reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
  reader.readAsDataURL(file);
});
