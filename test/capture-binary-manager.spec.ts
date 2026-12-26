import { EventEmitter } from 'node:events';
import {
  BinaryManager,
  CaptureCommandError,
} from '../src/capture/binaryManager';
import { PROTOCOL_PREFIX } from '../src/capture/types';

function fixture() {
  const manager = new BinaryManager();
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdin: { destroyed: false, write: jest.fn() },
    kill: jest.fn(),
  });
  const internals = manager as unknown as {
    process: typeof child;
    handleMessage: (msg: object) => void;
    pendingCommands: Map<string, unknown>;
  };
  internals.process = child;
  function respond(result: object = {}) {
    const command = JSON.parse(
      child.stdin.write.mock.calls.at(-1)[0].slice(PROTOCOL_PREFIX.length)
    );
    internals.handleMessage({
      type: 'response',
      commandId: command.commandId,
      status: 'success',
      result,
    });
  }
  return { manager, child, internals, respond };
}
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());
test('command timeout removes pending request and completion clears timeout', async () => {
  const { manager, internals, respond } = fixture();
  const first = manager.sendCommand('ping', {}, 10);
  const rejected = expect(first).rejects.toThrow('timed out');
  jest.advanceTimersByTime(10);
  await rejected;
  expect(internals.pendingCommands.size).toBe(0);
  const next = manager.sendCommand('ping');
  respond();
  await next;
  expect(jest.getTimerCount()).toBe(0);
});
test('shutdown grants native finalization budget and waits for actual exit', async () => {
  const { manager, child, respond } = fixture();
  let done = false;
  const stopping = manager.stop().then(() => {
    done = true;
  });
  jest.advanceTimersByTime(6000);
  expect(child.kill).not.toHaveBeenCalled();
  respond();
  await Promise.resolve();
  expect(done).toBe(false);
  child.exitCode = 0;
  child.emit('exit', 0);
  await Promise.resolve();
  expect(done).toBe(false);
  child.emit('close', 0);
  await stopping;
  expect(done).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});
test('write failure clears request timeout', async () => {
  const { manager, child, internals } = fixture();
  child.stdin.write.mockImplementation((_data, callback) =>
    callback(new Error('pipe closed'))
  );
  await expect(manager.sendCommand('ping')).rejects.toThrow('Failed to send');
  expect(internals.pendingCommands.size).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['INSTANCE_ALREADY_RUNNING', 'INSTANCE_LOCK_UNAVAILABLE'])(
  'rejects initialization with native %s',
  async code => {
    const { manager, internals } = fixture();
    const error = jest.fn();
    manager.on('error', error);
    const starting = manager.sendCommand('init');
    const rejection = expect(starting).rejects.toMatchObject({
      name: 'CaptureCommandError',
      code,
    });
    internals.handleMessage({
      type: 'event',
      event: 'error',
      payload: { code, message: 'Recorder unavailable' },
    });
    await rejection;
    expect(error).toHaveBeenCalledWith({
      code,
      message: 'Recorder unavailable',
    });
    expect(internals.pendingCommands.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  }
);

test('a command error keeps the raw result as JSON in its message', () => {
  const result = {
    code: 'BUSY',
    message: 'Busy',
    details: { retryable: true },
  };
  const error = new CaptureCommandError(result);
  expect(JSON.parse(error.message)).toEqual(result);
  expect(error).toMatchObject({
    code: 'BUSY',
    reason: 'Busy',
    retryable: true,
  });
  expect(new CaptureCommandError(undefined).message).toBe(
    'Recorder command failed'
  );
});

test('overlapping start and stop replies are matched by ID, including retry details', async () => {
  const { manager, child, internals } = fixture();
  const start = manager.sendCommand('startRecording');
  const stop = manager.sendCommand('stopRecording');
  const [first, second] = child.stdin.write.mock.calls.map(([wire]) =>
    JSON.parse(wire.slice(PROTOCOL_PREFIX.length))
  );
  const rejected = expect(start).rejects.toMatchObject({
    code: 'NETWORK_ERROR',
    retryable: true,
    details: { retryable: true },
  });
  internals.handleMessage({
    type: 'response',
    commandId: second.commandId,
    status: 'success',
    result: { status: 'stopped' },
  });
  internals.handleMessage({
    type: 'response',
    commandId: first.commandId,
    status: 'error',
    result: { code: 'NETWORK_ERROR', details: { retryable: true } },
  });
  expect(await stop).toEqual({ status: 'stopped' });
  await rejected;
  expect(internals.pendingCommands.size).toBe(0);
});

test('a command queued behind a start is timed from when the start settles', async () => {
  const { manager, child, internals } = fixture();
  const flush = async () => {
    for (let n = 0; n < 5; n++) await Promise.resolve();
  };
  const start = manager.sendCommand('startRecording', {}, 310_000);
  let startError: string | undefined;
  const startSettled = start.catch(e => {
    startError = e.message;
  });
  let stopError: string | undefined;
  void manager
    .sendCommand('stopRecording', {}, 155_000, startSettled)
    .catch(e => {
      stopError = e.message;
    });
  expect(child.stdin.write).toHaveBeenCalledTimes(2);
  jest.advanceTimersByTime(300_000);
  await flush();
  expect(stopError).toBeUndefined();
  jest.advanceTimersByTime(10_000);
  await flush();
  expect(startError).toContain('timed out');
  jest.advanceTimersByTime(154_000);
  await flush();
  expect(stopError).toBeUndefined();
  jest.advanceTimersByTime(1_000);
  await flush();
  expect(stopError).toBe("Recorder command 'stopRecording' timed out");
  expect(internals.pendingCommands.size).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('storage startup failure preserves RECORDING_STATE_ERROR', async () => {
  const { manager, internals } = fixture();
  manager.on('error', () => {});
  const init = manager.sendCommand('init');
  const rejected = expect(init).rejects.toMatchObject({
    code: 'RECORDING_STATE_ERROR',
  });
  internals.handleMessage({
    type: 'event',
    event: 'error',
    payload: { code: 'RECORDING_STATE_ERROR', message: 'Storage unavailable' },
  });
  await rejected;
});
