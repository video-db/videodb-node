import { EventEmitter } from 'node:events';
import { CaptureClient } from '../src/capture/captureClient';
import {
  BinaryManager,
  CaptureCommandError,
} from '../src/capture/binaryManager';
import { connect } from '../src';

jest.mock('../src/capture/binaryManager', () => ({
  CaptureCommandError: jest.requireActual('../src/capture/binaryManager')
    .CaptureCommandError,
  BinaryManager: jest.fn().mockImplementation(() => {
    const manager = new (require('node:events').EventEmitter)();
    manager.start = jest.fn().mockResolvedValue(undefined);
    manager.stop = jest.fn().mockResolvedValue(undefined);
    manager.sendCommand = jest.fn(async (command: string, params: object) => {
      if (command === 'listLocalRecordings') return { recordings: [] };
      return { ...params, status: 'accepted' };
    });
    return manager;
  }),
}));
const identity = { recordingId: 'recording-1', sessionId: 'session-1' };
const complete = {
  ...identity,
  result: { videoId: 'video-1' },
  fileRetained: false,
};
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(
  provider?: (request: unknown) => Promise<string | null>,
  maxTokenRefreshAttempts?: number
) {
  const client = new CaptureClient({
    sessionToken: 'initial',
    apiUrl: 'https://api.dev.videodb.io',
    getRecorderToken: provider,
    maxTokenRefreshAttempts,
  });
  const manager = (BinaryManager as unknown as jest.Mock).mock.results.at(-1)
    .value as EventEmitter & {
    start: jest.Mock;
    stop: jest.Mock;
    sendCommand: jest.Mock;
  };
  return { client, manager };
}
beforeEach(() => jest.clearAllMocks());

test('refreshes on every native auth request, never reuses initial token', async () => {
  const provider = jest
    .fn()
    .mockResolvedValueOnce('fresh-1')
    .mockResolvedValueOnce('fresh-2');
  const { client, manager } = setup(provider);
  manager.emit('recording-token-needed', identity);
  await tick();
  manager.emit('recording-token-needed', identity); // native relay rejected authorization
  await tick();
  expect(provider).toHaveBeenCalledTimes(2);
  expect(provider).toHaveBeenLastCalledWith({
    ...identity,
    forceRefresh: true,
  });
  expect(
    manager.sendCommand.mock.calls
      .filter(([cmd]) => cmd === 'relayRecording')
      .map(([, p]) => p.uploadToken)
  ).toEqual(['fresh-1', 'fresh-2']);
  expect(manager.start).toHaveBeenCalledWith({
    sessionToken: 'initial',
    apiUrl: 'https://api.dev.videodb.io',
  });
  manager.emit('processing-complete', complete);
  await client.shutdown();
});

test('cached token is rejected without an automatic retry loop', async () => {
  const { client, manager } = setup(
    jest.fn().mockResolvedValue('cached-secret')
  );
  const errors: unknown[] = [];
  client.on('recording-token-error', e => errors.push(e));
  manager.emit('recording-token-needed', identity);
  await tick();
  manager.emit('recording-token-needed', identity);
  await tick();
  expect(manager.sendCommand).toHaveBeenCalledTimes(1);
  expect(errors).toHaveLength(1);
  expect(JSON.stringify(errors)).not.toContain('cached-secret');
  await expect(
    client.waitForProcessing({ recordingId: identity.recordingId })
  ).rejects.toThrow('fresh recorder token');
});

test('bounds repeated fresh-but-rejected tokens and redacts provider exceptions', async () => {
  const provider = jest
    .fn()
    .mockResolvedValueOnce('a')
    .mockResolvedValueOnce('b');
  const { client, manager } = setup(provider, 2);
  for (let i = 0; i < 3; i++) {
    manager.emit('recording-token-needed', identity);
    await tick();
  }
  expect(provider).toHaveBeenCalledTimes(2);
  await expect(
    client.waitForProcessing({ sessionId: identity.sessionId })
  ).rejects.toThrow('fresh recorder token');
  const other = setup(async () => {
    throw new Error('Authorization: secret');
  });
  const errors = jest.fn();
  other.client.on('recording-token-error', errors);
  other.manager.emit('recording-token-needed', identity);
  await tick();
  expect(JSON.stringify(errors.mock.calls)).not.toContain('Authorization');
  expect(other.manager.sendCommand).not.toHaveBeenCalled();
});

test('serializes auth requests arriving before relay acceptance', async () => {
  let release!: () => void;
  const provider = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string>(r => {
          release = () => r('first');
        })
    )
    .mockResolvedValueOnce('second');
  const { manager } = setup(provider);
  manager.emit('recording-token-needed', identity);
  manager.emit('recording-token-needed', identity);
  await tick();
  expect(provider).toHaveBeenCalledTimes(1);
  release();
  await tick();
  expect(provider).toHaveBeenCalledTimes(2);
  expect(manager.sendCommand).toHaveBeenCalledTimes(2);
});

test('does not relay without a provider or when host declines unrelated recovery', async () => {
  const manual = setup();
  manual.manager.emit('recording-token-needed', identity);
  await tick();
  expect(manual.manager.sendCommand).not.toHaveBeenCalled();
  const ignored = setup(async () => null);
  ignored.manager.emit('recording-token-needed', identity);
  await tick();
  await ignored.client.listLocalRecordings();
  await ignored.client.shutdown();
  expect(ignored.manager.sendCommand).toHaveBeenCalledTimes(1);
});

test('discovers and explicitly resumes retained jobs; acceptance is not completion', async () => {
  const { client, manager } = setup();
  manager.sendCommand.mockImplementation(async command =>
    command === 'listLocalRecordings'
      ? { recordings: [{ ...identity, stage: 'processing' }] }
      : { recordingId: identity.recordingId, status: 'accepted' }
  );
  expect(await client.listLocalRecordings()).toEqual([
    { ...identity, stage: 'processing' },
  ]);
  await client.relayRecording({
    recordingId: identity.recordingId,
    uploadToken: 'fresh',
  });
  let done = false;
  const waiting = client
    .waitForProcessing({ recordingId: identity.recordingId })
    .then(r => {
      done = true;
      return r;
    });
  await tick();
  expect(done).toBe(false);
  manager.emit('processing-complete', complete);
  expect(await waiting).toEqual(complete);
  expect(
    await client.waitForProcessing({ sessionId: identity.sessionId })
  ).toEqual(complete);
});

test.each(['darwin', 'win32', 'linux'])(
  'shutdown on %s waits through asynchronous finalization after stop acknowledgement',
  async targetPlatform => {
    const { client, manager } = setup(async () => 'fresh');
    // Exercise each supported platform on any CI host.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: targetPlatform });
    try {
      await client.startSession({
        sessionId: identity.sessionId,
        channels: [{ channelId: 'display:1', type: 'video', store: false }],
      });
      await client.stopSession();
      const stopping = client.shutdown();
      await tick();
      expect(manager.stop).not.toHaveBeenCalled();
      manager.emit('local-recording-ready', identity);
      manager.emit('recording-token-needed', identity);
      await tick();
      expect(manager.stop).not.toHaveBeenCalled();
      manager.emit('processing-complete', complete);
      await stopping;
      expect(manager.stop).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  }
);

test('timeout/failure keeps recorder alive; explicit suspension permits shutdown', async () => {
  const { client, manager } = setup();
  await client.relayRecording({
    recordingId: identity.recordingId,
    uploadToken: 'fresh',
  });
  await expect(
    client.shutdown({ waitForProcessing: true, timeoutMs: 5 })
  ).rejects.toThrow('timed out');
  expect(manager.stop).not.toHaveBeenCalled();
  manager.emit('recording-relay-failed', { ...identity, error: 'failed' });
  await expect(
    client.waitForProcessing({ recordingId: identity.recordingId })
  ).rejects.toThrow('retained');
  await client.shutdown({ waitForProcessing: false });
  expect(manager.stop).toHaveBeenCalledTimes(1);
});

test('manual recovery clears stale failures; exit rejects waiters', async () => {
  const { client, manager } = setup();
  manager.emit('local-recording-failed', { ...identity, error: 'failed' });
  await client.relayRecording({
    recordingId: identity.recordingId,
    uploadToken: 'fresh',
  });
  const wait = client.waitForProcessing({ sessionId: identity.sessionId });
  await tick();
  manager.emit('shutdown', { code: 1 });
  await expect(wait).rejects.toThrow('exited');
});

test('backend token issuance supports same-user identity without changing legacy signature', async () => {
  const conn = connect({
    apiKey: 'test',
    baseUrl: 'https://api.dev.videodb.io',
  });
  const http = (conn as unknown as { vhttp: { post: jest.Mock } }).vhttp;
  const post = jest
    .spyOn(http, 'post')
    .mockResolvedValue({ data: { token: 'fresh' } });
  expect(await conn.generateClientToken(120, 'owner')).toBe('fresh');
  expect(post.mock.calls[0][1]).toEqual({ expires_in: 120, user_id: 'owner' });
  await conn.generateClientToken(120);
  expect(post.mock.calls[1][1]).toEqual({ expires_in: 120 });
});

test('a token provider resolving after explicit suspension cannot restart the recorder', async () => {
  let release!: (value: string) => void;
  const { client, manager } = setup(
    () =>
      new Promise(resolve => {
        release = resolve;
      })
  );
  await client.listLocalRecordings();
  manager.emit('recording-token-needed', identity);
  await tick();
  await client.shutdown({ waitForProcessing: false });
  release('too-late');
  await tick();
  expect(manager.start).toHaveBeenCalledTimes(1);
  expect(manager.sendCommand.mock.calls.map(([command]) => command)).toEqual([
    'listLocalRecordings',
  ]);
});

test('completion before relay acknowledgement is retained for a later waiter', async () => {
  const { client, manager } = setup();
  manager.sendCommand.mockImplementation(async () => {
    manager.emit('processing-complete', complete);
    return { recordingId: identity.recordingId, status: 'accepted' };
  });
  await client.relayRecording({
    recordingId: identity.recordingId,
    uploadToken: 'fresh',
  });
  expect(
    await client.waitForProcessing({ recordingId: identity.recordingId })
  ).toEqual(complete);
  await client.shutdown();
});

test('Unsupported platforms keep legacy shutdown without waiting for local events', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'freebsd' });
  try {
    const { client, manager } = setup();
    await client.startSession({
      sessionId: identity.sessionId,
      channels: [{ channelId: 'display:1', type: 'video' }],
    });
    await client.shutdown();
    expect(manager.stop).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('concurrent public operations share binary initialization', async () => {
  const { client, manager } = setup();
  await Promise.all([
    client.listLocalRecordings(),
    client.listLocalRecordings(),
  ]);
  expect(manager.start).toHaveBeenCalledTimes(1);
});

test('retrying live relay failure preserves waiter until completion', async () => {
  const { client, manager } = setup();
  await client.relayRecording({
    recordingId: identity.recordingId,
    uploadToken: 'fresh',
  });
  let finished = false;
  const waiting = client
    .waitForProcessing({ recordingId: identity.recordingId, timeoutMs: 1000 })
    .then(value => {
      finished = true;
      return value;
    });
  manager.emit('recording-relay-failed', {
    ...identity,
    error: 'temporary',
    retryable: true,
    retrying: true,
  });
  await tick();
  expect(finished).toBe(false);
  manager.emit('processing-complete', complete);
  expect(await waiting).toEqual(complete);
  await client.shutdown();
});

test('declining an unrelated retained job releases shutdown already waiting on the provider', async () => {
  let decline!: (token: null) => void;
  const { client, manager } = setup(
    () =>
      new Promise(resolve => {
        decline = resolve;
      })
  );
  await client.listLocalRecordings();
  manager.emit('recording-token-needed', identity);
  await tick();
  const shutdown = client.shutdown({ timeoutMs: 1000 });
  await tick();
  expect(manager.stop).not.toHaveBeenCalled();
  decline(null);
  await shutdown;
  expect(manager.stop).toHaveBeenCalledTimes(1);
  expect(manager.sendCommand).not.toHaveBeenCalledWith(
    'relayRecording',
    expect.anything()
  );
});

test('forwards 0.3.5 meeting signals through the public client', () => {
  const { client, manager } = setup();
  const detected = jest.fn();
  const ended = jest.fn();
  client.on('meeting-detected', detected);
  client.on('meeting-ended', ended);
  const start = {
    event: 'meeting_detected',
    timestamp: 't1',
    camera: false,
    microphone: true,
    app: 'org.zoom.Zoom',
  };
  const stop = { event: 'meeting_ended', timestamp: 't2', lastActiveAt: 't1' };
  manager.emit('meeting-detected', start);
  manager.emit('meeting-ended', stop);
  expect(detected).toHaveBeenCalledWith(start);
  expect(ended).toHaveBeenCalledWith(stop);
});

test('instant start preserves connecting state and forwards later live readiness', () => {
  const { client, manager } = setup();
  const started = jest.fn();
  const live = jest.fn();
  const notice = jest.fn();
  client.on('recording-started', started);
  client.on('recording-live', live);
  client.on('recording-notice', notice);
  const starting = { ...identity, live: 'connecting' };
  manager.emit('recording-started', starting);
  expect(started).toHaveBeenCalledWith(starting);
  expect(live).not.toHaveBeenCalled();
  const attached = { ...identity, streams: [{ channel_id: 'display:1' }] };
  manager.emit('recording-live', attached);
  expect(live).toHaveBeenCalledWith(attached);
  const unavailable = {
    ...identity,
    code: 'LIVE_UNAVAILABLE',
    severity: 'warning',
    active: true,
  };
  manager.emit('recording-notice', unavailable);
  expect(notice).toHaveBeenCalledWith(unavailable);
});

test('a native error with no listener does not throw into the host', () => {
  const { client, manager } = setup();
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(() =>
      manager.emit('error', { code: 'INSTANCE_ALREADY_RUNNING' })
    ).not.toThrow();
    const heard = jest.fn();
    client.on('error', heard);
    manager.emit('error', { code: 'INSTANCE_ALREADY_RUNNING' });
    // `type` was always a string in 0.4.2.
    expect(heard).toHaveBeenCalledWith({
      type: 'recorder',
      code: 'INSTANCE_ALREADY_RUNNING',
    });
  } finally {
    log.mockRestore();
  }
});

test.each(['call-md', undefined])(
  'preserves optional client identity %s across reinitialization',
  async clientName => {
    const client = new CaptureClient({ clientName });
    const manager = (BinaryManager as unknown as jest.Mock).mock.results.at(
      -1
    ).value;
    await client.listLocalRecordings();
    await client.shutdown({ waitForProcessing: false });
    await client.listLocalRecordings();
    expect(manager.start).toHaveBeenCalledTimes(2);
    for (const [config] of manager.start.mock.calls) {
      if (clientName === undefined)
        expect(config).not.toHaveProperty('clientName');
      else expect(config.clientName).toBe('call-md');
    }
    await client.shutdown({ waitForProcessing: false });
  }
);

test('requestPermission reports refusals but not open dialogs', async () => {
  const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
  // The recorder answers every request with { requested: true }, even a refusal or an open dialog.
  for (const [native, status, expected] of [
    ['denied', 'denied', 'denied'],
    ['granted', 'granted', 'granted'],
    ['notDetermined', 'undetermined', 'granted'],
    ['unknown', 'undetermined', 'granted'],
  ]) {
    const { client, manager } = setup();
    manager.sendCommand.mockImplementation(async (command: string) =>
      command === 'requestPermission' ? { requested: true } : { status: native }
    );
    await expect(client.requestPermission('microphone')).resolves.toBe(
      expected
    );
    await expect(client.getPermissionStatus('microphone')).resolves.toBe(
      status
    );
    // The recorder waits up to 30 seconds for the user before it replies.
    for (const [, , timeout] of manager.sendCommand.mock.calls)
      expect(timeout).toBeGreaterThan(60_000);
  }
  expect(warn.mock.calls).toEqual([
    [expect.stringContaining('0.5.0'), 'DeprecationWarning'],
  ]);
  warn.mockRestore();
});

describe('shutdown without waitForProcessing', () => {
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
    log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    log.mockRestore();
    jest.useRealTimers();
  });
  const good = { recordingId: 'recording-2', sessionId: 'session-2' };

  test('warns once and stops the recorder after a failed delivery', async () => {
    const { client, manager } = setup();
    await client.relayRecording({
      recordingId: identity.recordingId,
      uploadToken: 'fresh',
    });
    manager.emit('local-recording-ready', good);
    manager.emit('recording-relay-failed', { ...identity, error: 'failed' });
    await expect(client.shutdown({ waitForProcessing: true })).rejects.toThrow(
      'retained'
    );
    expect(manager.stop).not.toHaveBeenCalled();

    const closing = Promise.all([client.shutdown(), client.shutdown()]);
    await expect(client.shutdown({ waitForProcessing: false })).rejects.toThrow(
      'in progress'
    );
    await tick();
    // The failure of one recording does not end the wait for the other.
    expect(manager.stop).not.toHaveBeenCalled();
    manager.emit('processing-complete', { ...complete, ...good });
    await closing;
    expect(manager.stop).toHaveBeenCalled();
    expect(client.initialized).toBe(false);
    expect(warn.mock.calls).toEqual([
      [expect.stringContaining('0.5.0'), 'DeprecationWarning'],
    ]);
  });

  test('never rejects: timeout, rejected stop or failed recorder shutdown', async () => {
    // A timeout alone does not ask for an error.
    const { client, manager } = setup();
    manager.emit('local-recording-ready', identity);
    await client.listLocalRecordings();
    await client.shutdown({ timeoutMs: 5 });
    expect(manager.stop).toHaveBeenCalledTimes(1);

    const other = setup();
    await other.client.startSession({
      sessionId: identity.sessionId,
      channels: [{ channelId: 'display:1', type: 'video' }],
    });
    other.manager.emit('processing-complete', complete);
    other.manager.sendCommand.mockRejectedValue(
      new CaptureCommandError({ code: 'INVALID_STATE' })
    );
    other.manager.stop.mockRejectedValue(new Error('gone'));
    await other.client.shutdown();
    expect(other.manager.stop).toHaveBeenCalledTimes(1);
    expect(other.client.initialized).toBe(false);
  });

  test('does not wait for a token nobody supplies', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const { client, manager } = setup();
    await client.listLocalRecordings();
    const closing = client.shutdown();
    manager.emit('recording-token-needed', identity);
    await tick();
    jest.advanceTimersByTime(9_999);
    await tick();
    expect(manager.stop).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await closing;
    expect(manager.stop).toHaveBeenCalledTimes(1);

    // An app that relays the token itself still gets the full wait.
    const relayed = setup();
    relayed.manager.emit('recording-token-needed', identity);
    await relayed.client.relayRecording({
      recordingId: identity.recordingId,
      uploadToken: 'fresh',
    });
    const waiting = relayed.client.shutdown();
    await tick();
    jest.advanceTimersByTime(60_000);
    await tick();
    expect(relayed.manager.stop).not.toHaveBeenCalled();
    relayed.manager.emit('processing-complete', complete);
    await waiting;
  });
});
