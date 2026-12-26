/**
 * 0.4.0: server messages in errors, error details, search warnings and filter,
 * V2 shot text, SearchResponse chaining, poll retries and timeouts, uploads.
 * Server-paced polling (retry_after / max_wait) and JobTimeoutError.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { connect } from '@/index';
import { Video } from '@/core/video';
import { Collection } from '@/core/collection';
import { SearchResponse } from '@/core/search/responses';
import { GenerationJob } from '@/core/job';
import { Understanding } from '@/core/understanding';
import { HeyGenConfig } from '@/types/generation';
import { PollSchedule } from '@/utils/poll';
import {
  Clip,
  EditorTextAsset,
  EditorTimeline,
  Lut,
  Track,
} from '@/core/editor';
import { RTStream } from '@/core/rtstream';
import { WebSocketConnection } from '@/core/websocket';
import { WebSocketServer } from 'ws';
import {
  AuthenticationError,
  InvalidRequestError,
  JobTimeoutError,
  RequestTimeoutError,
  VdbBaseError,
  VideodbError,
} from '@/utils/error';
import type { HttpClient } from '@/utils/httpClient';
import { getUploadUrl, uploadBytes } from '@/utils/upload';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { ...actual, create: jest.fn() };
});

/** Fake axios instance: `request` and `get` replay the queued results in order. */
const fakeAxios = (queue: Array<() => unknown>) => {
  const next = () => {
    const step = queue.shift();
    if (!step) throw new Error('unexpected request');
    return Promise.resolve().then(step);
  };
  const instance = { request: jest.fn(next), get: jest.fn(next) };
  (axios.create as jest.Mock).mockReturnValue(instance);
  return instance;
};

const httpError = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    status,
    request: {},
    response: { status, statusText: 'Bad Request', data, headers: {} },
  });

const ok = (data: unknown) => () => ({ data: { success: true, data } });

describe('errors carry the server message and details', () => {
  it('4xx: server message, status, code and data; class and cause as before', async () => {
    const body = {
      message: 'You have reached the budget',
      error_code: 'llm_dollar_budget_reached',
    };
    fakeAxios([
      () => {
        throw httpError(402, body);
      },
    ]);
    const err = await connect('sk-test')
      .getCollection()
      .catch(e => e);
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect(err).not.toBeInstanceOf(VideodbError);
    expect(err).toBeInstanceOf(VdbBaseError);
    expect(err.name).toBe('InvalidRequestError');
    expect(err.message).toBe('Error 402: You have reached the budget');
    expect(err.cause).toEqual({ cause: 'You have reached the budget' });
    expect(err.status).toBe(402);
    expect(err.code).toBe('llm_dollar_budget_reached');
    expect(err.data).toEqual(body);
  });

  it('401: server message, status and data; class and cause as before', async () => {
    fakeAxios([
      () => {
        throw httpError(401, { message: 'Invalid API key' });
      },
    ]);
    const err = await connect('sk-bad')
      .getCollection()
      .catch(e => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(err).not.toBeInstanceOf(VideodbError);
    expect(err.name).toBe('Error');
    expect(err.message).toBe('Authentication Error: Invalid API key');
    expect(err.cause).toBe('Invalid API Key');
    expect(err.status).toBe(401);
    expect(err.data).toEqual({ message: 'Invalid API key' });
  });

  it('missing key: the hint is in the message and the cause', () => {
    const saved = process.env.VIDEO_DB_API_KEY;
    delete process.env.VIDEO_DB_API_KEY;
    try {
      const err = (() => {
        try {
          connect();
        } catch (e) {
          return e as AuthenticationError;
        }
      })();
      expect(err?.message).toMatch(
        /^Authentication Error: No API key provided.*VIDEO_DB_API_KEY/
      );
      expect(String(err?.cause)).toMatch(/VIDEO_DB_API_KEY/);
    } finally {
      process.env.VIDEO_DB_API_KEY = saved;
    }
  });

  it('success:false: same message; adds status, code and data', async () => {
    fakeAxios([
      () => ({
        data: { success: false, message: 'Video not found', error_code: 400 },
      }),
    ]);
    const err = await connect('sk-test')
      .getCollection()
      .catch(e => e);
    expect(err.message).toBe('VideoDB Error: Video not found');
    expect(err.name).toBe('Error');
    expect(err.code).toBe('400');
    expect(err.status).toBe(400);
  });

  it('success:false: a string HTTP-like error_code also sets status', async () => {
    fakeAxios([
      () => ({ data: { success: false, message: 'x', error_code: '403' } }),
    ]);
    const err = await connect('sk-test')
      .getCollection()
      .catch(e => e);
    expect(err.status).toBe(403);
    expect(err.code).toBe('403');
  });

  it('success:false: a non-numeric error_code leaves status unset', async () => {
    fakeAxios([
      () => ({
        data: {
          success: false,
          message: 'x',
          error_code: 'llm_dollar_budget_reached',
        },
      }),
    ]);
    const err = await connect('sk-test')
      .getCollection()
      .catch(e => e);
    expect(err.status).toBeUndefined();
    expect(err.code).toBe('llm_dollar_budget_reached');
  });

  it('adds no keys to errors without details', () => {
    expect(Object.keys(new VideodbError('x'))).toEqual([]);
    expect(Object.keys(new AuthenticationError())).toEqual([]);
  });
});

describe('polling', () => {
  const processing = () => ({
    data: { status: 'processing', data: { output_url: 'https://out/1' } },
  });

  it('retries a transient 5xx mid-poll instead of failing the job', async () => {
    const http = fakeAxios([
      processing,
      () => {
        throw httpError(502, {});
      },
      ok({ id: 'c-1', name: 'n' }),
    ]);
    const res = await connect('sk-test').vhttp.get(['x'], undefined, {
      pollInterval: 1,
    });
    expect(res.data).toEqual({ id: 'c-1', name: 'n' });
    expect(http.get).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx mid-poll', async () => {
    fakeAxios([
      processing,
      () => {
        throw httpError(404, { message: 'gone' });
      },
    ]);
    const err = await connect('sk-test')
      .vhttp.get(['x'], undefined, { pollInterval: 1 })
      .catch(e => e);
    expect(err.message).toBe('Error 404: gone');
    expect(err.cause).toEqual({ cause: 'gone' });
  });

  it('timeout: throws RequestTimeoutError with the output URL', async () => {
    const still = () => ({ data: { status: 'processing' } });
    fakeAxios([processing, still, still]);
    const err = await connect('sk-test')
      .vhttp.get(['x'], undefined, { maxPollTime: 1, pollInterval: 5 })
      .catch(e => e);
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect(err.message).toBe(
      'Request Timeout Error: Polling timed out after 0s. The job may still finish; its result will be at https://out/1'
    );
    expect(err.data).toEqual({ outputUrl: 'https://out/1' });
  });
});

describe('server-paced polling', () => {
  /** Fake clock: each sleep advances performance.now by its delay and resolves at once. */
  let delays: number[];
  beforeEach(() => {
    delays = [];
    let now = 1_000_000;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number
    ) => {
      delays.push(ms);
      now += ms;
      fn();
      return 0;
    }) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  const still = (data: Record<string, unknown>) => () => ({
    data: { status: 'processing', data },
  });

  it('waits the retry_after hint between polls instead of the flat 5s', async () => {
    fakeAxios([
      still({ output_url: 'https://out/1' }),
      still({ retry_after: 2 }),
      () => ({
        data: { status: 'processing' },
        headers: { 'retry-after': '7' },
      }),
      ok({ id: 'c-1' }),
    ]);
    const res = await connect('sk-test').vhttp.get(['x']);
    expect(res.data).toEqual({ id: 'c-1' });
    expect(delays).toEqual([2000, 7000]);
  });

  it('keeps a caller deadline even when the server advertises a longer max_wait', async () => {
    const poll = still({ retry_after: 4, max_wait: 3600 });
    fakeAxios([still({ output_url: 'https://out/1' }), poll, poll, poll, poll]);
    const err = await connect('sk-test')
      .vhttp.get(['x'], undefined, { maxPollTime: 10_000 })
      .catch(e => e);
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect(delays).toEqual([4000, 4000, 2000]);
  });

  it('GenerationJob.wait throws JobTimeoutError carrying the job handle', async () => {
    const data = { outputUrl: 'https://out/j-1', retryAfter: 3 };
    const http = {
      get: () => Promise.resolve({ success: true, status: 'processing', data }),
    } as unknown as HttpClient;
    const err = await new GenerationJob(http, { jobId: 'j-1' })
      .wait(5)
      .catch(e => e);
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect(err).toBeInstanceOf(RequestTimeoutError);
    expect(err.name).toBe('JobTimeoutError');
    expect(err.jobId).toBe('j-1');
    expect(err.outputUrl).toBe('https://out/j-1');
    expect(err.response).toBe(data);
    expect(err.data).toEqual({ jobId: 'j-1', outputUrl: 'https://out/j-1' });
    expect(err.message).toContain(
      'Generation job j-1 did not complete within 5s'
    );
    expect(delays).toEqual([3000, 2000]);
  });

  it('treats partial and cancelled understanding runs as finished', async () => {
    for (const status of ['partial', 'cancelled']) {
      const http = {
        get: () => Promise.resolve({ data: { status } }),
      } as unknown as HttpClient;
      const u = new Understanding(http, 'm-1', { id: 'u-1' });
      await expect(u.waitUntilComplete()).resolves.toBe(u);
      expect(u.isComplete).toBe(true);
      expect(u.isSuccessful).toBe(false);
    }
    expect(delays).toEqual([]);
  });

  it('an understanding timeout carries its id and a URL to resume from', async () => {
    const http = {
      baseURL: 'https://api.test/',
      get: () => Promise.resolve({ data: { status: 'processing' } }),
    } as unknown as HttpClient;
    const err = await new Understanding(http, 'm-1', { id: 'u-1' })
      .waitUntilComplete(25)
      .catch(e => e);
    expect(err).toBeInstanceOf(JobTimeoutError);
    expect(err.jobId).toBe('u-1');
    expect(err.outputUrl).toBe('https://api.test/video/m-1/understand/u-1');
    expect(delays).toEqual([10000, 10000, 5000]);
  });
});

/** Records request bodies for the search tests. */
const recorder = (response: unknown) => {
  const bodies: unknown[] = [];
  const client = {
    post: (_path: string[], body: unknown) => {
      bodies.push(body);
      return Promise.resolve({ data: response });
    },
  } as unknown as HttpClient;
  return { bodies, client };
};

describe('Search V2', () => {
  const fallback =
    'No Search V2 indexes were found for this content, so search() used the available legacy indexes.';

  it('exposes server warnings without printing them', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = new SearchResponse({} as HttpClient, {
      responseType: 'shots',
      results: [],
      warnings: [{ message: fallback }],
    });
    expect(res.warnings).toEqual([{ message: fallback }]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('forwards filter on Video and Collection search()', async () => {
    const filter = [{ field: 'speaker', op: 'eq', value: 'A' }];
    const v = recorder({ responseType: 'shots', results: [] });
    await new Video(v.client, {
      id: 'm-1',
      collectionId: 'c-1',
    } as never).search('q', { filter } as never);
    expect(v.bodies[0]).toEqual({ query: 'q', filter });

    const c = recorder({ responseType: 'shots', results: [] });
    await new Collection(c.client, { id: 'c-1' } as never).search('q', {
      filter,
    } as never);
    expect(c.bodies[0]).toEqual({ query: 'q', filter });
  });

  it('fills shot.text from metadata.embeddedText for V2 hits', () => {
    const res = new SearchResponse({} as HttpClient, {
      responseType: 'shots',
      results: [
        {
          videoId: 'm-1',
          docs: [
            {
              start: 1,
              end: 2,
              text: null,
              metadata: { embeddedText: 'attention' },
            },
          ],
        },
      ],
    });
    expect(res.shots[0].text).toBe('attention');
  });
});

describe('uploads', () => {
  it('names a missing local file', async () => {
    const { client } = recorder({});
    const err = await new Collection(client, { id: 'c-1' } as never)
      .uploadFile({ filePath: '/nope/missing.mp4' })
      .catch(e => e);
    expect(err.message).toBe(
      'VideoDB Error: File not found: /nope/missing.mp4'
    );
  });
});

describe('upload methods', () => {
  type Call = {
    method: string;
    path: string;
    query: URLSearchParams;
    headers: IncomingHttpHeaders;
    body: Buffer;
    json: () => Record<string, unknown>;
  };
  type Reply = { status?: number; data?: unknown };

  let server: Server;
  let origin: string;
  let dir: string;
  let calls: Call[];
  /** What the server answers, by `METHOD /path`; anything else is an empty success. */
  let replies: Record<string, (call: Call) => Reply>;

  const conn = () => connect({ apiKey: 'sk-test', baseUrl: origin });
  const file = (name: string, content: string | Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const sent = (route: string) =>
    calls.filter(c => `${c.method} ${c.path}` === route);
  const routes = () => calls.map(c => `${c.method} ${c.path}`);

  const INSTRUCTIONS = 'GET /collection/default/upload_url';
  const REGISTER = 'POST /collection/default/upload';
  const putReply = (id = 'local-1') => ({
    data: {
      method: 'PUT',
      upload_url: `${origin}/s3/${id}?sig=1`,
      upload_id: id,
      headers: { 'x-amz-meta-some_key': 'v' },
    },
  });
  const legacyReply = () => ({ data: { upload_url: `${origin}/gcs/f` } });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url!, origin);
        const body = Buffer.concat(chunks);
        const call: Call = {
          method: req.method!,
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body,
          json: () => JSON.parse(body.toString()),
        };
        calls.push(call);
        const reply = replies[`${call.method} ${call.path}`]?.(call) ?? {};
        res.statusCode = reply.status ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: res.statusCode < 400,
            data: reply.data ?? {},
          })
        );
      });
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'videodb-upload-'));
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });

  beforeEach(() => {
    calls = [];
    replies = { [REGISTER]: () => ({ data: { id: 'm-1' } }) };
    (axios.create as jest.Mock).mockImplementation(
      jest.requireActual('axios').create
    );
  });

  it('PUTs a local file and registers it by upload ID', async () => {
    replies[INSTRUCTIONS] = () => putReply();
    // Over 10 MB, the limit some HTTP layers put on a body.
    const content = Buffer.alloc(11 * 1024 * 1024, 'v');
    const video = await conn().uploadFile('default', {
      filePath: file('clip.one.mp4', content),
    });
    expect((video as Video).id).toBe('m-1');

    const [ask] = sent(INSTRUCTIONS);
    expect(ask.headers['x-upload-methods']).toBe('PUT, POST, MULTIPART');
    expect(ask.query.get('name')).toBe('clip.one');
    expect(ask.query.get('size')).toBe(String(content.length));

    const [put] = sent('PUT /s3/local-1');
    expect(put.body.equals(content)).toBe(true);
    expect(put.headers['content-length']).toBe(String(content.length));
    expect(put.headers['transfer-encoding']).toBeUndefined();
    expect(put.headers['content-type']).toBeUndefined();
    expect(put.headers['x-amz-meta-some_key']).toBe('v');
    expect(put.headers['x-access-token']).toBeUndefined();

    expect(sent(REGISTER)[0].json()).toEqual({
      upload_id: 'local-1',
      name: 'clip.one',
    });
  });

  it('falls back to a form POST when the server returns a bare link', async () => {
    replies[INSTRUCTIONS] = legacyReply;
    await conn().uploadFile('default', {
      filePath: file('old.mp4', 'old-bytes'),
      name: 'My clip',
    });
    const [post] = sent('POST /gcs/f');
    expect(post.headers['content-type']).toMatch(/^multipart\/form-data/);
    expect(post.body.toString()).toContain('name="file"; filename="My clip"');
    expect(post.body.toString()).toContain('old-bytes');
    expect(post.headers['x-access-token']).toBeUndefined();
    expect(sent(REGISTER)[0].json()).toEqual({
      url: `${origin}/gcs/f`,
      name: 'My clip',
    });
  });

  it('sends the given form fields before the file', async () => {
    replies[INSTRUCTIONS] = () => ({
      data: {
        method: 'POST',
        upload_url: `${origin}/gcs/f`,
        fields: { success_action_status: '201' },
      },
    });
    await conn().uploadFile('default', { filePath: file('f.mp4', 'bytes') });
    const form = sent('POST /gcs/f')[0].body.toString();
    expect(form).toContain('name="success_action_status"');
    expect(form.indexOf('201')).toBeLessThan(form.indexOf('name="file"'));
  });

  it('does not register a file that was refused', async () => {
    replies[INSTRUCTIONS] = () => putReply();
    replies['PUT /s3/local-1'] = () => ({ status: 403 });
    const err = await conn()
      .uploadFile('default', { filePath: file('no.mp4', 'x') })
      .catch(e => e);
    expect(err).toBeInstanceOf(VideodbError);
    expect(err.message).toContain('Upload failed');
    expect(sent(REGISTER)).toHaveLength(0);
  });

  it('refuses a method it does not know', async () => {
    replies[INSTRUCTIONS] = () => ({ data: { method: 'TUS' } });
    await expect(
      conn().uploadFile('default', { filePath: file('t.mp4', 'x') })
    ).rejects.toThrow('Unsupported upload method: TUS');
  });

  describe('MULTIPART', () => {
    const content = 'aaaabbbbccccddddee'; // 5 parts of 4 bytes, the last one short
    const soon = () => new Date(Date.now() + 3600_000).toISOString();
    const link = (n: number, version = 1, expires_at = soon()) => ({
      part_number: n,
      url: `${origin}/s3/part/${n}/v${version}`,
      expires_at,
    });
    const plan = (parts: unknown[]) => () => ({
      data: {
        method: 'MULTIPART',
        upload_id: 'local-9',
        part_size: 4,
        part_count: 5,
        parts,
      },
    });
    const freshLinks = (call: Call) => ({
      data: {
        parts: (call.json().part_numbers as number[]).map(n => link(n, 2)),
      },
    });
    const partBodies = () =>
      Object.fromEntries(
        calls
          .filter(c => c.path.startsWith('/s3/part/'))
          .map(c => [c.path.slice('/s3/part/'.length), c.body.toString()])
      );
    const uploadBig = () =>
      conn().uploadFile('default', { filePath: file('big.mp4', content) });

    it('sends every part, asks for missing links, completes, then registers', async () => {
      replies[INSTRUCTIONS] = plan([link(1), link(2)]);
      replies['POST /upload/local-9/parts'] = freshLinks;
      await uploadBig();
      expect(partBodies()).toEqual({
        '1/v1': 'aaaa',
        '2/v1': 'bbbb',
        '3/v2': 'cccc',
        '4/v2': 'dddd',
        '5/v2': 'ee',
      });
      // Missing links come in batches as big as the first one, each asked for once.
      const asked = sent('POST /upload/local-9/parts').map(
        c => c.json().part_numbers as number[]
      );
      expect(asked.map(a => a.length).sort()).toEqual([1, 2]);
      expect(asked.flat().sort()).toEqual([3, 4, 5]);
      expect(routes().slice(-2)).toEqual([
        'POST /upload/local-9/complete',
        REGISTER,
      ]);
      expect(sent(REGISTER)[0].json()).toEqual({
        upload_id: 'local-9',
        name: 'big',
      });
    });

    it('replaces expiring and refused links and retries a 5xx', async () => {
      const expired = new Date(Date.now() + 60_000).toISOString();
      replies[INSTRUCTIONS] = plan([
        link(1),
        link(2, 1, expired),
        link(3),
        link(4),
        link(5),
      ]);
      replies['POST /upload/local-9/parts'] = freshLinks;
      replies['PUT /s3/part/1/v1'] = () => ({ status: 403 });
      replies['PUT /s3/part/3/v1'] = () => ({
        status: sent('PUT /s3/part/3/v1').length === 1 ? 503 : 200,
      });
      await uploadBig();
      expect(sent('PUT /s3/part/1/v2')).toHaveLength(1);
      expect(sent('PUT /s3/part/2/v1')).toHaveLength(0);
      expect(sent('PUT /s3/part/2/v2')).toHaveLength(1);
      expect(sent('PUT /s3/part/3/v1')).toHaveLength(2);
      expect(sent(REGISTER)).toHaveLength(1);
    });

    it('cancels the upload when a part fails', async () => {
      replies[INSTRUCTIONS] = plan([1, 2, 3, 4, 5].map(n => link(n)));
      replies['PUT /s3/part/2/v1'] = () => ({ status: 400 });
      const err = await uploadBig().catch(e => e);
      expect(err).toBeInstanceOf(VideodbError);
      expect(routes().at(-1)).toBe('DELETE /upload/local-9');
      expect(sent('POST /upload/local-9/complete')).toHaveLength(0);
      expect(sent(REGISTER)).toHaveLength(0);
    });
  });

  const timelineWith = (text: string, lut?: Lut) => {
    const timeline = new EditorTimeline(conn());
    const track = new Track();
    track.addClip(
      0,
      new Clip({ asset: new EditorTextAsset({ text }), duration: 1, lut })
    );
    timeline.addTrack(track);
    return timeline;
  };
  const BIG = 'x'.repeat(110 * 1024);

  it('sends a timeline over 100 KB by upload ID, or by URL to an old server', async () => {
    replies['POST /editor'] = () => ({ data: { stream_url: 'https://s' } });
    replies[INSTRUCTIONS] = () => putReply();
    const timeline = timelineWith(BIG);
    await expect(timeline.generateStream()).resolves.toBe('https://s');
    expect(sent('PUT /s3/local-1')[0].json()).toEqual(
      JSON.parse(JSON.stringify(timeline.toJSON()))
    );

    replies[INSTRUCTIONS] = legacyReply;
    await timeline.generateStream();
    await timelineWith('small').generateStream();
    const bodies = sent('POST /editor').map(c => c.json());
    expect(bodies.slice(0, 2)).toEqual([
      { timeline_upload_id: 'local-1' },
      { timeline_url: `${origin}/gcs/f` },
    ]);
    expect(Object.keys(bodies[2])).toEqual(['timeline']);
    expect(sent(INSTRUCTIONS)).toHaveLength(2);
  });

  it('sends a LUT by upload ID and uploads it once', async () => {
    replies[INSTRUCTIONS] = () => putReply('local-lut');
    const path = file('grade.cube', 'LUT_3D_SIZE 2');
    const lut = new Lut({ src: path, intensity: 0.5 });
    const timeline = timelineWith('hi', lut);
    timeline.lut = lut;
    await timeline.generateStream();
    await timeline.generateStream();
    expect(sent('PUT /s3/local-lut').map(c => c.body.toString())).toEqual([
      'LUT_3D_SIZE 2',
    ]);
    const wire = { upload_id: 'local-lut', intensity: 0.5 };
    for (const call of sent('POST /editor')) {
      const { timeline: body } = call.json() as {
        timeline: { lut: unknown; tracks: any[] };
      };
      expect(body.lut).toEqual(wire);
      expect(body.tracks[0].clips[0].clip.lut).toEqual(wire);
    }
    expect(sent('POST /editor')).toHaveLength(2);
    expect(lut.src).toBe(path);

    replies[INSTRUCTIONS] = legacyReply;
    const old = new Lut({ src: path });
    await expect(old.upload(conn())).resolves.toBe(`${origin}/gcs/f`);
    expect(old.toJSON()).toEqual({ src: `${origin}/gcs/f`, intensity: 1 });
  });

  it('Lut.upload() returns a URL even when the server offers upload IDs', async () => {
    const warn = jest.spyOn(process, 'emitWarning').mockImplementation();
    replies[INSTRUCTIONS] = call =>
      call.headers['x-upload-methods'] ? putReply() : legacyReply();
    const lut = new Lut({ src: file('grade2.cube', 'LUT_3D_SIZE 2') });
    await expect(lut.upload(conn())).resolves.toBe(`${origin}/gcs/f`);
    expect(lut.toJSON()).toEqual({ src: `${origin}/gcs/f`, intensity: 1 });
    expect(sent('POST /gcs/f')[0].body.toString()).toContain('LUT_3D_SIZE 2');
    expect(sent('POST /gcs/f')[0].headers['x-access-token']).toBeUndefined();
    warn.mockRestore();
  });

  it('keeps the old upload helpers, each warning once', async () => {
    const warn = jest.spyOn(process, 'emitWarning').mockImplementation();
    replies[INSTRUCTIONS] = legacyReply;
    const { vhttp } = conn();
    const url = `${origin}/gcs/f`;
    for (let i = 0; i < 2; i++) {
      await expect(getUploadUrl(vhttp, 'default')).resolves.toBe(url);
      await expect(
        uploadBytes(vhttp, 'bytes', 'a.txt', undefined, 'default')
      ).resolves.toBe(url);
    }
    expect(sent('POST /gcs/f')[0].body.toString()).toContain('bytes');
    expect(sent(INSTRUCTIONS)[1].query.get('name')).toBe('a.txt');
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringMatching(/^getUploadUrl.*0\.5\.0/),
      expect.stringMatching(/^uploadBytes.*0\.5\.0/),
    ]);
    warn.mockRestore();
  });

  it('sends a prompt over 250 KB by upload ID, or by URL to an old server', async () => {
    replies[INSTRUCTIONS] = () => putReply('local-p');
    const coll = new Collection(conn().vhttp, { id: 'default' } as never);
    const prompt = 'é'.repeat(130 * 1024);
    await coll.generateText(prompt);
    expect(sent('PUT /s3/local-p')[0].body.toString()).toBe(prompt);
    replies[INSTRUCTIONS] = legacyReply;
    await coll.generateText(prompt);
    const rest = { model_name: 'basic', response_type: 'text' };
    expect(
      sent('POST /collection/default/generate/text').map(c => c.json())
    ).toEqual([
      { ...rest, prompt_upload_id: 'local-p' },
      { ...rest, prompt_url: `${origin}/gcs/f` },
    ]);
  });
});

describe('SearchResponse keeps the old search() chaining', () => {
  const shotsResponse = {
    responseType: 'shots',
    results: [
      { videoId: 'm-1', collectionId: 'c-1', docs: [{ start: 1, end: 2 }] },
    ],
  };

  it('compiles shot results like SearchResult', async () => {
    const { bodies, client } = recorder({ streamUrl: 'https://stream/1' });
    const res = new SearchResponse(client, shotsResponse);
    await expect(res.compile()).resolves.toBe('https://stream/1');
    expect(bodies[0]).toEqual([
      { video_id: 'm-1', collection_id: 'c-1', shots: [[1, 2]] },
    ]);
  });

  it('rejects compile/play/getEmbedCode on an aggregate response', async () => {
    const res = new SearchResponse({} as HttpClient, {
      responseType: 'aggregate',
      results: { count: 3 },
    });
    await expect(res.compile()).rejects.toThrow(
      /does not contain shot results/
    );
    await expect(res.play()).rejects.toThrow(/does not contain shot results/);
    await expect(res.getEmbedCode()).rejects.toThrow(
      /does not contain shot results/
    );
  });
});

describe('HeyGen config', () => {
  const sentConfig = async (options: object) => {
    const { bodies, client } = recorder({ id: 'm-1' });
    await new Collection(client, { id: 'c-1' } as never).generateVideo(
      'Hi',
      5,
      undefined,
      options
    );
    return (bodies[0] as { config: unknown }).config;
  };

  it('sends camelCase options under the keys the API expects', async () => {
    const config = { audioId: 'a-1', talkingStyle: 'expressive' as const };
    const wire = { audio_id: 'a-1', talking_style: 'expressive' };
    expect(
      await sentConfig({ model: 'heygen', config: new HeyGenConfig(config) })
    ).toEqual(wire);
    expect(await sentConfig({ model: 'heygen', config })).toEqual(wire);
  });

  it('passes API keys and unlisted options through unchanged', async () => {
    const config = { audio_id: 'a-1', newOption: 1, caption: true };
    expect(await sentConfig({ model: 'heygen', config })).toEqual(config);
  });

  it('maps a plain config whatever the casing of the model name', async () => {
    const config = { audioId: 'a-1' };
    expect(await sentConfig({ model: ' HeyGen ', config })).toEqual({
      audio_id: 'a-1',
    });
  });

  it('rejects both spellings of one option', () => {
    for (const options of [
      { audioId: 'a-1', audio_id: 'a-2' },
      { audio_id: 'a-2', audioId: 'a-1' },
    ]) {
      expect(() => new HeyGenConfig(options as never).toDict()).toThrow(
        /audioId or audio_id, not both/
      );
    }
  });

  it("leaves another model's config alone", async () => {
    const config = { audioId: 'a-1' };
    expect(await sentConfig({ model: 'seedance', config })).toEqual(config);
  });

  it('sends imageId as image_id, and only when set', async () => {
    const { bodies, client } = recorder({ id: 'm-1' });
    const coll = new Collection(client, { id: 'c-1' } as never);
    await coll.generateVideo('Hi', 5, undefined, {
      model: 'heygen',
      imageId: 'img-1',
    });
    await coll.generateVideo('a cat', 6);
    expect(bodies[0]).toMatchObject({ model: 'heygen', image_id: 'img-1' });
    expect(bodies[0]).not.toHaveProperty('image_url');
    expect(bodies[1]).not.toHaveProperty('image_id');
  });
});

describe('poll deadline', () => {
  afterEach(() => jest.restoreAllMocks());

  it('ignores system clock changes', () => {
    let wall = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => wall);
    const schedule = new PollSchedule({ maxPollTime: 60_000 });
    wall += 3_600_000;
    expect(schedule.expired).toBe(false);
  });
});

describe('Lut source', () => {
  it('leaves a URL alone and reports a local path', async () => {
    const url = new Lut({ src: 'https://x/grade.cube' });
    expect(url.isLocal()).toBe(false);
    await expect(url.upload({} as HttpClient)).resolves.toBe(
      'https://x/grade.cube'
    );
    expect(new Lut({ src: './grade.cube' }).isLocal()).toBe(true);
  });

  it('fails clearly when a local file is missing', async () => {
    const err = await new Lut({ src: './missing.cube' })
      .upload({} as HttpClient)
      .catch(e => e);
    expect(err.message).toContain('Failed to read LUT file');
  });
});

describe('rtstream direct alerts', () => {
  it('sends only the options given, in snake_case', async () => {
    const calls: [string[], unknown][] = [];
    const http = {
      post: (p: string[], body: unknown) => {
        calls.push([p, body]);
        return Promise.resolve({ data: { alertId: 'dal-1' } });
      },
      patch: (p: string[], body: unknown) => {
        calls.push([p, body]);
        return Promise.resolve({ data: {} });
      },
    } as unknown as HttpClient;
    const stream = new RTStream(http, { id: 'rts-1' } as never);
    const id = await stream.createAlert({
      eventId: 'e1',
      callbackUrl: 'https://example.com/cb',
      segmentation: { type: 'time', window: '10s' },
      sampling: { frameCount: 3 },
      threshold: 70,
      cooldownSeconds: 0,
    });
    await stream.createAlert({ eventId: 'e1', callbackUrl: 'https://x.io' });
    await stream.disableAlert('dal-1');
    expect(id).toBe('dal-1');
    expect(calls[0]).toEqual([
      ['rtstream', 'rts-1', 'alert'],
      {
        event_id: 'e1',
        callback_url: 'https://example.com/cb',
        segmentation: { type: 'time', window: '10s' },
        sampling: { frame_count: 3 },
        threshold: 70,
        cooldown_seconds: 0,
      },
    ]);
    expect(calls[1][1]).toEqual({
      event_id: 'e1',
      callback_url: 'https://x.io',
    });
    expect(calls[2]).toEqual([
      ['rtstream', 'rts-1', 'alert', 'dal-1', 'status'],
      { action: 'disable' },
    ]);
  });
});

describe('rtstream transcript language', () => {
  it('sends language_code only when a language is given', async () => {
    const bodies: unknown[] = [];
    const http = {
      post: (_p: string[], body: unknown) => {
        bodies.push(body);
        return Promise.resolve({ data: {} });
      },
    } as unknown as HttpClient;
    const stream = new RTStream(http, { id: 'rts-1' } as never);
    await stream.startTranscript(undefined, 'assemblyai', 'es');
    await stream.startTranscript();
    expect(bodies[0]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      language_code: 'es',
    });
    expect(bodies[1]).toEqual({ action: 'start', engine: 'assemblyai' });
  });

  it('sends keyterms only when the list is not empty', async () => {
    const bodies: unknown[] = [];
    const http = {
      post: (_p: string[], body: unknown) => {
        bodies.push(body);
        return Promise.resolve({ data: {} });
      },
    } as unknown as HttpClient;
    const stream = new RTStream(http, { id: 'rts-1' } as never);
    await stream.startTranscript(undefined, undefined, undefined, {
      modelName: 'pro',
      keyterms: ['Pedraz', 'AEMET'],
    });
    await stream.startTranscript(undefined, undefined, undefined, {
      modelName: 'pro',
      keyterms: [],
    });
    expect(bodies[0]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      model_name: 'pro',
      keyterms: ['Pedraz', 'AEMET'],
    });
    expect(bodies[1]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      model_name: 'pro',
    });
  });

  it('sends model and speaker options only when given', async () => {
    const bodies: unknown[] = [];
    const http = {
      post: (_p: string[], body: unknown) => {
        bodies.push(body);
        return Promise.resolve({ data: {} });
      },
    } as unknown as HttpClient;
    const stream = new RTStream(http, { id: 'rts-1' } as never);
    await stream.startTranscript('ws-1', undefined, undefined, {
      languageCode: 'es',
      modelName: 'pro',
      speakerLabels: true,
      maxSpeakers: 3,
    });
    await stream.startTranscript(undefined, undefined, undefined, {
      speakerLabels: false,
    });
    expect(bodies[0]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      ws_connection_id: 'ws-1',
      language_code: 'es',
      model_name: 'pro',
      speaker_labels: true,
      max_speakers: 3,
    });
    expect(bodies[1]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      speaker_labels: false,
    });
    await expect(
      stream.startTranscript(undefined, undefined, 'es', { languageCode: 'fr' })
    ).rejects.toThrow('Pass languageCode only');
    expect(bodies).toHaveLength(2);
    await stream.startTranscript(undefined, undefined, 'es', {
      languageCode: 'es',
    });
    expect(bodies[2]).toEqual({
      action: 'start',
      engine: 'assemblyai',
      language_code: 'es',
    });
  });
});

describe('websocket receive', () => {
  // Each wait used to add a 'close' listener that stayed until the socket
  // closed, so a long call hit MaxListenersExceededWarning.
  const serve = (messages: number) => {
    const wss = new WebSocketServer({ port: 0 });
    wss.on('connection', sock => {
      sock.send(JSON.stringify({ connection_id: 'conn-1' }));
      if (messages === 0) return;
      let n = 0;
      const timer = setInterval(() => {
        sock.send(JSON.stringify({ channel: 'transcript', n: ++n }));
        if (n === messages) clearInterval(timer);
      }, 2);
    });
    const { port } = wss.address() as { port: number };
    return { wss, url: `ws://127.0.0.1:${port}` };
  };
  const closeListeners = (ws: WebSocketConnection) =>
    (
      ws as unknown as { _connection: { listenerCount(e: string): number } }
    )._connection.listenerCount('close');

  it.each(['receive', 'stream'] as const)(
    '%s keeps one close listener over many messages',
    async method => {
      const { wss, url } = serve(30);
      const ws = await new WebSocketConnection(url).connect();
      const warn = jest.spyOn(process, 'emitWarning');
      try {
        let got = 0;
        const iter =
          method === 'receive'
            ? ws.receive()
            : ws.stream({ channel: 'transcript' });
        for await (const _ of iter) if (++got === 30) break;
        expect(got).toBe(30);
        expect(closeListeners(ws)).toBe(1);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        await ws.close();
        await new Promise(resolve => wss.close(resolve));
      }
    }
  );

  it('ends when the socket closes', async () => {
    const { wss, url } = serve(0);
    const ws = await new WebSocketConnection(url).connect();
    const done = (async () => {
      for await (const _ of ws.receive());
      return 'ended';
    })();
    for (const client of wss.clients) client.close();
    await expect(done).resolves.toBe('ended');
    await new Promise(resolve => wss.close(resolve));
  });
});
