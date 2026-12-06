export type AttachmentCanaryPlan = {
  mode: 'canary';
  runId: string;
  attachmentIds: number[];
  maxFiles: number;
  maxBytes: number;
};

export type AttachmentCopyControl = { mode: 'disabled' | 'continuous' } | AttachmentCanaryPlan;

export const parseAttachmentCopyControl = (input: {
  archiveAttachmentCopyMode: string;
  archiveAttachmentCanaryRunId: string | null;
  archiveAttachmentCanaryIds: string | null;
  archiveAttachmentCanaryMaxFiles: number;
  archiveAttachmentCanaryMaxBytes: number;
}): AttachmentCopyControl => {
  const mode = input.archiveAttachmentCopyMode.trim().toLowerCase();
  if (mode === 'disabled' || mode === 'continuous') return { mode };
  if (mode !== 'canary') throw new Error('Invalid ARCHIVE_ATTACHMENT_COPY_MODE; attachment copying stays disabled.');
  const { archiveAttachmentCanaryRunId: runId, archiveAttachmentCanaryMaxFiles: maxFiles,
    archiveAttachmentCanaryMaxBytes: maxBytes } = input;
  if (!runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(runId)) {
    throw new Error('Canary requires an explicit, unique ARCHIVE_ATTACHMENT_CANARY_RUN_ID (1–80 safe characters).');
  }
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 5) {
    throw new Error('ARCHIVE_ATTACHMENT_CANARY_MAX_FILES must be an integer from 1 to 5.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 10 * 1024 * 1024) {
    throw new Error('ARCHIVE_ATTACHMENT_CANARY_MAX_BYTES must be an integer from 1 to 10485760.');
  }
  const tokens = input.archiveAttachmentCanaryIds?.split(',').map(value => value.trim()) ?? [];
  if (tokens.length < 1 || tokens.length > maxFiles || tokens.some(value => !/^[1-9]\d*$/.test(value))) {
    throw new Error('ARCHIVE_ATTACHMENT_CANARY_IDS must explicitly list 1 to MAX_FILES positive attachment IDs.');
  }
  const attachmentIds = tokens.map(Number);
  if (attachmentIds.some(id => !Number.isSafeInteger(id)) || new Set(attachmentIds).size !== attachmentIds.length) {
    throw new Error('Canary attachment IDs must be distinct safe integers.');
  }
  return { mode, runId, attachmentIds, maxFiles, maxBytes };
};

export type AttachmentCanaryResult = {
  runId: string;
  attempted: number;
  copied: number;
  failed: number;
  bytesRead: number;
  bytesUploaded: number;
  skipped: Array<{ attachmentId: number; reason: string }>;
  error: string | null;
};

export type AttachmentReadBudget = { maxBytes: number; bytesRead: number };

/**
 * Bound bytes delivered to this application, including failed/error responses.
 * BYOB reads never request more than the remaining allowance. Network/TLS
 * buffering and protocol overhead are not a billing or wire-traffic hard cap.
 * If the allowance is exhausted before EOF is proved, fail closed, even when
 * the file might have ended exactly at the limit. Never probe one extra byte.
 */
export const readAttachmentWithinBudget = async (
  response: Response,
  budget: AttachmentReadBudget,
  controller: AbortController,
): Promise<Buffer> => {
  const lengthHeader = response.headers.get('content-length');
  const declaredLength = lengthHeader === null ? null : Number(lengthHeader);
  if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 0
      || declaredLength > budget.maxBytes - budget.bytesRead)) {
    controller.abort();
    await response.body?.cancel().catch(() => {});
    throw new Error('Attachment response Content-Length exceeds the remaining canary byte budget or is invalid.');
  }
  if (!response.body) return Buffer.alloc(0);

  let reader: ReadableStreamBYOBReader;
  try {
    // A non-byte stream cannot honor bounded read views; do not fall back to
    // arrayBuffer() or a default reader that can return an oversized chunk.
    reader = response.body.getReader({ mode: 'byob' });
  } catch {
    controller.abort();
    await response.body.cancel().catch(() => {});
    throw new Error('Attachment response does not support bounded byte reads.');
  }
  const chunks: Buffer[] = [];
  let completed = false;
  try {
    for (;;) {
      const remaining = budget.maxBytes - budget.bytesRead;
      if (remaining <= 0) throw new Error('Canary byte budget exhausted before response EOF; download stopped.');
      const { value, done } = await reader.read(new Uint8Array(Math.min(64 * 1024, remaining)));
      if (value) {
        budget.bytesRead += value.byteLength;
        chunks.push(Buffer.from(value));
      }
      if (done) {
        completed = true;
        return Buffer.concat(chunks);
      }
    }
  } finally {
    if (!completed) {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
};
