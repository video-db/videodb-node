import { EventEmitter } from 'node:events';
import { CaptureClient } from '../src/capture/captureClient';
import {
  BinaryManager,
  CaptureCommandError,
} from '../src/capture/binaryManager';
import type { RecorderCapabilities, TrackSelector } from '../src/capture';

jest.mock('../src/capture/binaryManager', () => ({
  CaptureCommandError: jest.requireActual('../src/capture/binaryManager')
    .CaptureCommandError,
  BinaryManager: jest.fn().mockImplementation(() =>
    Object.assign(new EventEmitter(), {
      capabilities: {},
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      sendCommand: jest.fn().mockResolvedValue({}),
    })
  ),
}));

function setup(capabilities: Partial<RecorderCapabilities> = {}) {
  const client = new CaptureClient({ sessionToken: 'token' });
  const manager = (BinaryManager as unknown as jest.Mock).mock.results.at(-1)
    .value as EventEmitter & {
    capabilities: Partial<RecorderCapabilities>;
    sendCommand: jest.Mock;
  };
  manager.capabilities = capabilities;
  return { client, manager };
}
const config = {
  sessionId: 'session',
  channels: [{ channelId: 'display:1', type: 'video' as const }],
};
beforeEach(() => jest.clearAllMocks());

test('returns the native recording identity before live streams attach', async () => {
  const { client, manager } = setup({ instantStart: true });
  const reply = {
    sessionId: 'session',
    recordingId: 'recording',
    status: 'recording',
  };
  manager.sendCommand.mockResolvedValue(reply);
  const live = jest.fn();
  client.on('recording-live', live);
  expect(await client.startSession(config)).toEqual(reply);
  expect(live).not.toHaveBeenCalled();
  manager.emit('recording-live', { ...reply, streams: [] });
  expect(live).toHaveBeenCalledTimes(1);
});

test('older start replies remain usable without an invented recording ID', async () => {
  const { client, manager } = setup();
  manager.sendCommand.mockResolvedValue({
    sessionId: 'session',
    status: 'recording',
  });
  expect(await client.startSession(config)).toEqual({
    sessionId: 'session',
    status: 'recording',
  });
  expect(manager.sendCommand.mock.calls[0][1]).not.toHaveProperty('live');
});

test('native start rejection leaves the client able to retry', async () => {
  const { client, manager } = setup();
  const error = new CaptureCommandError({
    code: 'INSUFFICIENT_STORAGE',
    message: 'Full',
  });
  manager.sendCommand
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce({ sessionId: 'session', status: 'recording' });
  await expect(client.startSession(config)).rejects.toBe(error);
  await expect(client.startSession(config)).resolves.toHaveProperty(
    'sessionId',
    'session'
  );
});

test('a start while active rejects like the recorder, and works after a rejected stop', async () => {
  const { client, manager } = setup();
  manager.sendCommand.mockResolvedValue({ sessionId: 'session' });
  await client.startSession(config);
  const busy = await client.startSession(config).catch(e => e);
  expect(JSON.parse(busy.message).code).toBe('BUSY');
  manager.sendCommand.mockRejectedValueOnce(
    new CaptureCommandError({ code: 'INVALID_TOKEN' })
  );
  await expect(client.stopSession()).rejects.toThrow('INVALID_TOKEN');
  await expect(client.startSession(config)).resolves.toEqual({
    sessionId: 'session',
  });
});

test.each(['server', 'none', 'recorder', undefined] as const)(
  'with delivery %s, only a recorder delivery is waited for',
  async delivery => {
    const { client, manager } = setup({ managedDeferredRecording: true });
    const reply = { sessionId: 'session', status: 'recording', delivery };
    let reported!: (value: object) => void;
    manager.sendCommand.mockImplementation((command: string) =>
      command === 'startRecording'
        ? new Promise(resolve => (reported = resolve))
        : Promise.resolve({})
    );
    const starting = client.startSession(config);
    const settled = jest.fn();
    const waiting = client.waitForProcessing({ sessionId: 'session' });
    waiting.then(settled, settled);
    await new Promise(setImmediate);
    // The recorder's own limit for a start is 300 seconds.
    expect(manager.sendCommand.mock.calls[0][2]).toBeGreaterThan(300_000);
    manager.emit('recording-started', reply);
    reported(reply);
    expect((await starting).delivery).toBe(delivery);

    if (delivery === 'server' || delivery === 'none') {
      await expect(waiting).rejects.toThrow('Nothing to wait for');
      await expect(
        client.waitForProcessing({ sessionId: 'session' })
      ).rejects.toThrow('Nothing to wait for');
    } else {
      await new Promise(setImmediate);
      expect(settled).not.toHaveBeenCalled();
      manager.emit('processing-complete', {
        sessionId: 'session',
        recordingId: 'recording',
        result: { videoId: 'video' },
      });
      await waiting;
    }
    await client.shutdown({ waitForProcessing: true });
  }
);

test.each([
  ['stopSession', 'starts'],
  ['stopSession', 'is interrupted'],
  ['shutdown', 'starts'],
  ['shutdown', 'is interrupted'],
  ['shutdown', 'fails by itself'],
] as const)(
  '%s during a slow live start stops it (the start %s)',
  async (finish, outcome) => {
    const { client, manager } = setup({ managedDeferredRecording: true });
    let settle!: () => void;
    manager.sendCommand.mockImplementation((command: string) => {
      if (command === 'startRecording')
        return new Promise((resolve, reject) => {
          settle = () =>
            outcome === 'starts'
              ? resolve({ sessionId: 'session', delivery: 'none' })
              : reject(
                  new CaptureCommandError({ code: 'CAPTURE_INTERRUPTED' })
                );
        });
      settle();
      return outcome === 'fails by itself'
        ? Promise.reject(new CaptureCommandError({ code: 'INVALID_STATE' }))
        : Promise.resolve({ status: 'stopped' });
    });
    const starting = client.startSession(config).catch(() => {});
    await new Promise(setImmediate);
    if (finish === 'shutdown')
      await client.shutdown({ waitForProcessing: true });
    else await client.stopSession();
    await starting;
    expect(client.isCapturing).toBe(false);
    expect(manager.sendCommand.mock.calls.map(([name]) => name)).toEqual([
      'startRecording',
      'stopRecording',
    ]);
    await client.shutdown({ waitForProcessing: true });
  }
);

test('a channel without store is still stored, with one deprecation warning', async () => {
  jest.resetModules();
  const {
    CaptureClient: Fresh,
  }: typeof import('../src/capture/captureClient') = require('../src/capture/captureClient');
  const {
    Channel,
  }: typeof import('../src/capture') = require('../src/capture');
  const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
  const mic = new Channel({
    channelId: 'mic:default',
    type: 'audio',
    name: '',
  });
  const stored = async (channel: object) => {
    const client = new Fresh({ sessionToken: 'token' });
    const { BinaryManager: Manager } = require('../src/capture/binaryManager');
    const { sendCommand } = Manager.mock.results.at(-1).value;
    await client.startSession({
      sessionId: 'session',
      channels: [channel as (typeof config.channels)[0]],
    });
    return sendCommand.mock.calls[0][1].channels[0].store;
  };
  // toDict() always sets store, so only a plain channel can leave it out.
  expect(await stored(mic.toDict())).toBe(false);
  expect(await stored({ ...config.channels[0], store: true })).toBe(true);
  expect(warn).not.toHaveBeenCalled();
  expect(await stored(config.channels[0])).toBe(true);
  expect(await stored(config.channels[0])).toBe(true);
  expect(warn.mock.calls).toEqual([
    [expect.stringContaining('0.5.0'), 'DeprecationWarning'],
  ]);
  warn.mockRestore();
});

test('exposes advertised capabilities without guessing for older binaries or sharing mutable arrays', async () => {
  const { client, manager } = setup({
    managedDeferredRecording: true,
    resolutions: ['720p', '1080p'],
    recordingNotices: true,
    instantStart: true,
  });
  const actual = await client.getCapabilities();
  expect(actual).toEqual(manager.capabilities);
  actual.resolutions!.pop();
  expect(manager.capabilities.resolutions).toEqual(['720p', '1080p']);
  manager.capabilities = {
    managedDeferredRecording: true,
    instantStart: false,
  };
  expect(await client.getCapabilities()).toEqual({
    managedDeferredRecording: true,
    instantStart: false,
  });
  manager.capabilities = {};
  expect(await client.getCapabilities()).toEqual({
    managedDeferredRecording: false,
  });
});

test('pauses and resumes channel IDs unchanged alongside legacy names', async () => {
  const { client, manager } = setup();
  await client.getCapabilities();
  const tracks: TrackSelector[] = [
    'display:1',
    'mic:default',
    'system_audio:default',
    'window:token',
    'screen',
    'mic',
    'system_audio',
  ];
  await client.pauseTracks(tracks);
  await client.resumeTracks(tracks);
  expect(manager.sendCommand.mock.calls).toEqual([
    ['pauseTracks', { tracks }],
    ['resumeTracks', { tracks }],
  ]);
  const error = new CaptureCommandError({
    code: 'INVALID_TRACK',
    message: 'Channel was not selected',
  });
  manager.sendCommand.mockRejectedValueOnce(error);
  await expect(client.pauseTracks(['display:99'])).rejects.toBe(error);
});

test.each(
  [[''], ['display:'], ['bogus'], [null], []].map(tracks => ({ tracks }))
)(
  'rejects malformed track selectors %j before native commands',
  async ({ tracks }) => {
    const { client, manager } = setup();
    await client.getCapabilities();
    await expect(
      client.pauseTracks(tracks as unknown as TrackSelector[])
    ).rejects.toThrow();
    await expect(
      client.resumeTracks(tracks as unknown as TrackSelector[])
    ).rejects.toThrow();
    expect(manager.sendCommand).not.toHaveBeenCalled();
  }
);
