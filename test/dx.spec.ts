/**
 * 0.4.0: server messages in errors, error details, search warnings and filter,
 * V2 shot text, SearchResponse chaining, poll retries and timeouts, uploads.
 * Server-paced polling (retry_after / max_wait) and JobTimeoutError.
 */
import axios from 'axios';
import { connect } from '@/index';
import { Video } from '@/core/video';
import { Collection } from '@/core/collection';
import { SearchResponse } from '@/core/search/responses';
import { GenerationJob } from '@/core/job';
import { Understanding } from '@/core/understanding';
import { HeyGenConfig } from '@/types/generation';
import { PollSchedule } from '@/utils/poll';
import { Lut } from '@/core/editor';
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
