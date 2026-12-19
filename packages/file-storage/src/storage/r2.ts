import type { FileMetadata } from '../types';
import { completionLimitKey } from './upload-state';

function buildCustomMetadata(metadata: FileMetadata): Record<string, string> {
  return {
    id: metadata.id,
    filename: metadata.filename,
    contentType: metadata.contentType,
    size: String(metadata.size),
    uploadedAt: metadata.uploadedAt,
    deleteToken: metadata.deleteToken,
    ...(metadata.apiKeyId ? { apiKeyId: metadata.apiKeyId } : {}),
  };
}

export async function uploadFile(
  bucket: R2Bucket,
  id: string,
  data: ArrayBuffer,
  metadata: FileMetadata,
  contentType: string,
): Promise<void> {
  await bucket.put(id, data, {
    httpMetadata: { contentType },
    customMetadata: buildCustomMetadata(metadata),
  });
}

export async function uploadFileStream(
  bucket: R2Bucket,
  id: string,
  data: ReadableStream<Uint8Array>,
  metadata: FileMetadata,
  contentType: string,
): Promise<void> {
  await bucket.put(id, data, {
    httpMetadata: { contentType },
    customMetadata: buildCustomMetadata(metadata),
  });
}

export async function getFileMetadata(
  bucket: R2Bucket,
  id: string,
): Promise<FileMetadata | null> {
  const obj = await bucket.head(id);
  if (!obj) return null;

  const custom = obj.customMetadata || {};
  return {
    id: custom.id || id,
    filename: custom.filename || 'unknown',
    contentType: custom.contentType || 'application/octet-stream',
    size: obj.size,
    uploadedAt: custom.uploadedAt || '',
    deleteToken: custom.deleteToken || '',
    apiKeyId: custom.apiKeyId,
  };
}

export async function getFile(
  bucket: R2Bucket,
  id: string,
): Promise<{
  body: ReadableStream;
  metadata: FileMetadata;
  contentType: string;
} | null> {
  const obj = await bucket.get(id);
  if (!obj) return null;

  const custom = obj.customMetadata || {};
  const metadata: FileMetadata = {
    id: custom.id || id,
    filename: custom.filename || 'unknown',
    contentType: custom.contentType || 'application/octet-stream',
    size: obj.size,
    uploadedAt: custom.uploadedAt || '',
    deleteToken: custom.deleteToken || '',
    apiKeyId: custom.apiKeyId,
  };

  return {
    body: obj.body,
    metadata,
    contentType: obj.httpMetadata?.contentType || metadata.contentType,
  };
}

export async function deleteFile(bucket: R2Bucket, id: string): Promise<void> {
  await bucket.delete(id);
  try {
    await bucket.delete(completionLimitKey(id));
  } catch (err) {
    console.error('Failed to delete multipart completion policy', id, err);
  }
}

export async function startMultipartUpload(
  bucket: R2Bucket,
  fileId: string,
  metadata: FileMetadata,
): Promise<R2MultipartUpload> {
  return bucket.createMultipartUpload(fileId, {
    httpMetadata: { contentType: metadata.contentType },
    customMetadata: buildCustomMetadata(metadata),
  });
}

export async function resumeMultipartUpload(
  bucket: R2Bucket,
  fileId: string,
  uploadId: string,
): Promise<R2MultipartUpload> {
  return bucket.resumeMultipartUpload(fileId, uploadId);
}

export async function uploadPart(
  upload: R2MultipartUpload,
  partNumber: number,
  data: ArrayBuffer | ReadableStream<Uint8Array>,
): Promise<R2UploadedPart> {
  return upload.uploadPart(partNumber, data);
}

export async function completeMultipartUpload(
  upload: R2MultipartUpload,
  parts: R2UploadedPart[],
): Promise<R2Object> {
  return upload.complete(parts);
}

export async function abortMultipartUpload(
  upload: R2MultipartUpload,
): Promise<void> {
  await upload.abort();
}
