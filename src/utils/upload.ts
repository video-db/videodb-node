import { ApiPath } from '@/constants';
import type { UploadConfig } from '@/types/collection';
import type {
  GetUploadUrl,
  MediaResponse,
  UploadInstructions,
  UploadPart,
} from '@/types/response';
import { deprecate, sleep } from '@/utils';
import { VdbBaseError, VideodbError } from '@/utils/error';
import { Video } from '@/core/video';
import { Audio } from '@/core/audio';
import { Image } from '@/core/image';
import type { AudioBase, ImageBase, VideoBase } from '@/interfaces/core';
import axios, { type AxiosError } from 'axios';
import FormData from 'form-data';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { parse } from 'node:path';
import type { Readable } from 'node:stream';
import { HttpClient } from './httpClient';

const { upload_url, collection, upload, parts, complete } = ApiPath;

/** Upload methods this SDK can follow, sent when asking for upload instructions. */
const UPLOAD_METHODS = 'PUT, POST, MULTIPART';
// How this SDK sends parts. The server decides part size, part count and links.
const PARALLEL_PARTS = 4;
const PART_RETRIES = 5;
const PART_TIMEOUT = 300 * 1000;
const LINK_REFRESH_MARGIN = 2 * 60 * 1000;
const DEFAULT_LINK_LIFE = 10 * 60 * 1000;

/** How a request refers to an uploaded file: an upload ID, else the form-POST URL. */
export type UploadRef = { upload_id: string } | { url: string };

/** Reads `length` bytes from `start`; shorter at the end of the file. */
type ReadRange = (start: number, length: number) => Promise<Buffer>;

/** Ask VideoDB where and how to send a file of `size` bytes. */
const getUploadInstructions = async (
  http: HttpClient,
  collectionId: string,
  name: string,
  size: number
): Promise<UploadInstructions> => {
  // Unconverted: `headers` and `fields` keys must be sent exactly as given.
  const res = await http.get<unknown>(
    [collection, collectionId, upload_url],
    { params: { name, size }, headers: { 'X-Upload-Methods': UPLOAD_METHODS } },
    { convert: false }
  );
  return res.data as UploadInstructions;
};

/** Expiry in epoch ms. A time without a zone is UTC; an unreadable one is 10 minutes away. */
const parseExpiry = (value?: string): number => {
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(value ?? '');
  const parsed = Date.parse(hasZone ? value! : `${value}Z`);
  return Number.isNaN(parsed) ? Date.now() + DEFAULT_LINK_LIFE : parsed;
};

/** Part links from the server, refreshed in batches when missing, expiring or refused. */
class PartLinks {
  #http: HttpClient;
  #uploadId: string;
  #count: number;
  #batch = 1;
  #links = new Map<number, { url: string; expiresAt: number }>();
  /** Lookups run one at a time, so parallel parts share one refresh. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    http: HttpClient,
    uploadId: string,
    count: number,
    first: UploadPart[] = []
  ) {
    this.#http = http;
    this.#uploadId = uploadId;
    this.#count = count;
    this.#add(first);
  }

  /** The link for a part; `refused` is a link S3 just rejected. */
  get(number: number, refused?: string): Promise<string> {
    const lookup = this.#queue.then(() => this.#lookup(number, refused));
    this.#queue = lookup.catch(() => undefined);
    return lookup;
  }

  async #lookup(number: number, refused?: string): Promise<string> {
    const link = this.#links.get(number);
    if (
      link &&
      link.url !== refused &&
      link.expiresAt - LINK_REFRESH_MARGIN > Date.now()
    )
      return link.url;

    const wanted = [number];
    for (
      let n = number + 1;
      n <= this.#count && wanted.length < this.#batch;
      n++
    )
      if (!this.#links.has(n)) wanted.push(n);
    const res = await this.#http.post<unknown, object>(
      [upload, this.#uploadId, parts],
      { part_numbers: wanted },
      undefined,
      { convert: false }
    );
    this.#add((res.data as UploadInstructions).parts);
    const fresh = this.#links.get(number);
    if (!fresh) throw new VideodbError(`No upload link for part ${number}`);
    return fresh.url;
  }

  #add(batch: UploadPart[] = []) {
    this.#batch = Math.max(this.#batch, batch.length);
    for (const part of batch)
      this.#links.set(part.part_number, {
        url: part.url,
        expiresAt: parseExpiry(part.expires_at),
      });
  }
}

/**
 * PUT to a signed link. Uses plain axios, so the API key never leaves VideoDB.
 * Redirects are off because following them buffers the whole body in memory.
 */
const put = (
  url: string,
  body: Buffer | Readable,
  size: number,
  headers: Record<string, string> = {},
  timeout = 0
) =>
  axios.put(url, body, {
    // `false` stops axios adding its own Content-Type.
    headers: { 'Content-Type': false, ...headers, 'Content-Length': size },
    maxRedirects: 0,
    timeout,
  });

/** PUT one part, retrying network errors, 429 and 5xx, with a fresh link when one is refused. */
const putPart = async (
  links: PartLinks,
  number: number,
  body: Buffer
): Promise<void> => {
  let refused: string | undefined;
  let lastError = '';
  for (let attempt = 0; attempt < PART_RETRIES; attempt++) {
    const url = await links.get(number, refused);
    refused = undefined;
    try {
      await put(url, body, body.length, {}, PART_TIMEOUT);
      return;
    } catch (err) {
      const status = (err as AxiosError).response?.status;
      if (status && status !== 403 && status !== 429 && status < 500) throw err;
      lastError = String(status ?? (err as Error).message);
      if (status === 403) refused = url;
    }
    if (!refused && attempt < PART_RETRIES - 1)
      await sleep(Math.min(2 ** attempt, 30) * 1000);
  }
  throw new VideodbError(
    `Part ${number} failed after ${PART_RETRIES} attempts: ${lastError}`
  );
};

/** Send every part as the server planned, then complete; cancel the upload on failure. */
const sendMultipart = async (
  http: HttpClient,
  instructions: UploadInstructions,
  read: ReadRange
): Promise<void> => {
  const uploadId = instructions.upload_id!;
  const partSize = instructions.part_size!;
  const count = instructions.part_count!;
  try {
    const links = new PartLinks(http, uploadId, count, instructions.parts);
    let next = 1;
    const worker = async () => {
      while (next <= count) {
        const number = next++;
        try {
          const body = await read((number - 1) * partSize, partSize);
          await putPart(links, number, body);
        } catch (err) {
          next = count + 1; // stop the other workers after their current part
          throw err;
        }
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: PARALLEL_PARTS }, worker)
    );
    for (const result of results)
      if (result.status === 'rejected') throw result.reason;
    await http.post([upload, uploadId, complete]);
  } catch (err) {
    await http.delete([upload, uploadId]).catch(() => undefined);
    throw err;
  }
};

/** Send the file exactly as the instructions say. `open` gives the whole content. */
const send = async (
  http: HttpClient,
  instructions: UploadInstructions,
  file: {
    name: string;
    size: number;
    contentType: string;
    open: () => Buffer | Readable;
    read: ReadRange;
  }
): Promise<UploadRef> => {
  const method = (instructions.method || 'POST').toUpperCase();
  const url = instructions.upload_url ?? '';
  if (method === 'MULTIPART') {
    await sendMultipart(http, instructions, file.read);
  } else if (method === 'PUT') {
    await put(url, file.open(), file.size, instructions.headers);
  } else if (method === 'POST') {
    const form = new FormData();
    for (const [key, value] of Object.entries(instructions.fields ?? {}))
      form.append(key, value);
    form.append('file', file.open(), {
      filename: file.name,
      contentType: file.contentType,
      knownLength: file.size,
    });
    await axios.post(url, form, {
      headers: form.getHeaders(),
      maxRedirects: 0,
    });
  } else {
    throw new VideodbError(`Unsupported upload method: ${method}`);
  }
  // A signed link only writes, so refer to the file by upload ID when there is one.
  return instructions.upload_id
    ? { upload_id: instructions.upload_id }
    : { url };
};

/** Keeps SDK errors as they are and names what failed for the rest. */
const uploadError = (message: string, err: unknown) =>
  err instanceof VdbBaseError
    ? err
    : new VideodbError(
        `${message}: ${(err as Error)?.message ?? String(err)}`,
        err
      );

/**
 * Upload in-memory content as the server instructs and return how to refer to it.
 * Mirrors `videodb._upload.upload_content`.
 *
 * @param http - The HttpClient instance
 * @param content - The content to upload (string or Buffer)
 * @param name - Name of the object
 * @param contentType - MIME type, used for a form POST
 * @param collectionId - Collection to upload to
 */
export const uploadContent = async (
  http: HttpClient,
  content: string | Buffer,
  name: string,
  contentType: string,
  collectionId: string
): Promise<UploadRef> => {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const instructions = await getUploadInstructions(
    http,
    collectionId,
    name,
    body.length
  );
  try {
    return await send(http, instructions, {
      name,
      size: body.length,
      contentType,
      open: () => body,
      read: (start, length) =>
        Promise.resolve(body.subarray(start, start + length)),
    });
  } catch (err) {
    throw uploadError('Error while uploading content', err);
  }
};

/**
 * Upload in-memory content with a form POST and return its URL.
 * Mirrors `videodb._upload.upload_bytes`.
 */
export const uploadForUrl = async (
  http: HttpClient,
  content: string | Buffer,
  name: string,
  contentType: string,
  collectionId: string
): Promise<string> => {
  // Without upload methods in the request, the server returns a bare form-POST link.
  const res = await http.get<GetUploadUrl>(
    [collection, collectionId, upload_url],
    { params: { name } }
  );
  const url = res.data.uploadUrl;
  try {
    const form = new FormData();
    form.append('file', content, { filename: name, contentType });
    await axios.post(url, form, {
      headers: form.getHeaders(),
      maxRedirects: 0,
    });
  } catch (err) {
    throw uploadError('Error while uploading content', err);
  }
  return url;
};

/** @deprecated Use `Collection.uploadFile()`. Removed in 0.5.0. */
export const getUploadUrl = async (
  http: HttpClient,
  collectionId: string
): Promise<string> => {
  deprecate('getUploadUrl() is deprecated and is removed in videodb 0.5.0.');
  const res = await http.get<GetUploadUrl>([
    collection,
    collectionId,
    upload_url,
  ]);
  return res.data.uploadUrl;
};

/** @deprecated Use `Collection.uploadFile()`. Removed in 0.5.0. */
export const uploadBytes = async (
  http: HttpClient,
  content: string | Buffer,
  name: string,
  contentType: string = 'application/octet-stream',
  collectionId?: string
): Promise<string> => {
  deprecate('uploadBytes() is deprecated and is removed in videodb 0.5.0.');
  return uploadForUrl(http, content, name, contentType, collectionId ?? '');
};

/** Upload a local file as the server instructs and return how to refer to it. */
const uploadLocalFile = async (
  http: HttpClient,
  filePath: string,
  name: string,
  collectionId: string
): Promise<UploadRef> => {
  try {
    const { size } = await stat(filePath);
    const instructions = await getUploadInstructions(
      http,
      collectionId,
      name,
      size
    );
    return await send(http, instructions, {
      name,
      size,
      contentType: 'application/octet-stream',
      open: () => createReadStream(filePath),
      read: async (start, length) => {
        const chunks: Buffer[] = [];
        const end = start + length - 1;
        for await (const chunk of createReadStream(filePath, { start, end }))
          chunks.push(chunk as Buffer);
        return Buffer.concat(chunks);
      },
    });
  } catch (err) {
    throw uploadError('Upload failed', err);
  }
};

/**
 * @param filePath - absolute path to a file
 * @param url - a url to a pre-uploaded file
 * @param callbackUrl - A url that will be called once upload is finished
 * @param name - Name of the file
 * @param description - Description of the file
 * @returns Video, Audio, or Image object depending on media type. Returns undefined if callbackUrl is provided.
 */
export const uploadToServer = async (
  http: HttpClient,
  collectionId: string,
  data: UploadConfig
): Promise<Video | Audio | Image | undefined> => {
  let source: UploadRef;
  let name = data.name;
  if ('filePath' in data) {
    if (!existsSync(data.filePath)) {
      throw new VideodbError(`File not found: ${data.filePath}`);
    }
    name = name || parse(data.filePath).name;
    source = await uploadLocalFile(http, data.filePath, name, collectionId);
  } else {
    source = { url: data.url };
  }

  const finalData = {
    ...source,
    name: name || undefined,
    description: data.description,
    callback_url: data.callbackUrl,
    media_type: data.mediaType,
  };

  // Async upload with callback - return immediately
  if (finalData.callback_url) {
    await http.post<Record<string, never>, typeof finalData>(
      [collection, collectionId, upload],
      finalData
    );
    return undefined;
  }

  // Sync upload - wait for completion and return the media object
  const res = await http.post<MediaResponse, typeof finalData>(
    [collection, collectionId, upload],
    finalData
  );

  const mediaId = res.data.id;

  if (mediaId.startsWith('img-')) {
    return new Image(http, res.data as ImageBase);
  } else if (mediaId.startsWith('a-')) {
    return new Audio(http, res.data as AudioBase);
  }
  return new Video(http, res.data as VideoBase);
};
