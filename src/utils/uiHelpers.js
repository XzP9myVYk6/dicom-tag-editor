/**
 * Shared browser UI utilities (clipboard, blob download, DICOM file naming, internal drag MIME).
 */

/** dataTransfer type marking a drag of an already-open file (tab/list row), not an OS file drop. */
export const INTERNAL_FILE_DRAG_MIME = 'application/x-dcm-file-id';

/**
 * Copy plain text to the system clipboard with a textarea fallback for non-secure contexts.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  try {
    await navigator.clipboard.writeText(str);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }
}

/**
 * Trigger a browser file download from bytes or string content.
 * @param {Uint8Array | ArrayBuffer | string} data
 * @param {string} mimeType
 * @param {string} fileName
 * @param {Document} [documentObj] document that hosts the temporary link (defaults to the global one)
 */
export function downloadBlobBytes(data, mimeType, fileName, documentObj = globalThis.document) {
  const url = URL.createObjectURL(new Blob([/** @type {BlobPart} */ (data)], { type: mimeType }));
  const link = documentObj.createElement('a');
  link.href = url;
  link.download = fileName;
  documentObj.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/**
 * Strip path prefix and DICOM extensions (.dcm, .dicom, .dcm.gz, .dicom.gz, .gz).
 * @param {string} fileName
 * @returns {string}
 */
export function stripDicomBaseName(fileName) {
  const base = String(fileName || 'dicom').split(/[\\/]/).at(-1) || 'dicom';
  return base.replace(/\.(dcm|dicom)(\.gz)?$/i, '').replace(/\.gz$/i, '') || 'dicom';
}
