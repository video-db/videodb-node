import { CaptureClient } from '../src/capture';
import { BinaryManager } from '../src/capture/binaryManager';
import fixtures from './activity-fixtures.json';

for (const method of ['getAudioActivity', 'getMicHolders'] as const) {
  test.each(fixtures[method])(
    `${method} preserves the native response: %j`,
    async reply => {
      const start = jest
        .spyOn(BinaryManager.prototype, 'start')
        .mockResolvedValue();
      const send = jest
        .spyOn(BinaryManager.prototype, 'sendCommand')
        .mockResolvedValue(reply);
      try {
        const client = new CaptureClient();
        expect(await client[method]()).toBe(reply);
        expect(start).toHaveBeenCalledWith({}, false);
        expect(send).toHaveBeenCalledWith(method);
        expect(client.initialized).toBe(false);
        expect(client.isCapturing).toBe(false);
      } finally {
        jest.restoreAllMocks();
      }
    }
  );
}

test('real process supports concurrent pre-init queries, later init, and shutdown', async () => {
  const manager = new BinaryManager();
  const internals = manager as unknown as {
    installer: { isInstalled(): boolean };
    getBinaryCommand(): { command: string; args: string[] };
  };
  jest.spyOn(internals.installer, 'isInstalled').mockReturnValue(true);
  jest.spyOn(internals, 'getBinaryCommand').mockReturnValue({
    command: process.execPath,
    args: [
      '-e',
      `
      let initialized = false;
      require('readline').createInterface({input: process.stdin}).on('line', line => {
        const c = JSON.parse(line.split('|')[1]);
        let result = {initialized};
        if (c.command === 'init') {
          if (initialized || c.params.clientName !== 'test') process.exit(1);
          initialized = true;
          result = {capabilities: {instantStart: true}};
        }
        console.log('videodb_recorder|' + JSON.stringify({type:'response', commandId:c.commandId, status:'success', result}));
        if (c.command === 'shutdown') process.exit(0);
      });
    `,
    ],
  });
  try {
    await Promise.all([manager.start({}, false), manager.start({}, false)]);
    expect(await manager.sendCommand('getAudioActivity')).toEqual({
      initialized: false,
    });
    expect(await manager.sendCommand('getMicHolders')).toEqual({
      initialized: false,
    });
    await Promise.all([
      manager.start({ clientName: 'test' }),
      manager.start({ clientName: 'test' }),
    ]);
    expect(manager.capabilities).toEqual({ instantStart: true });
    expect(await manager.sendCommand('getMicHolders')).toEqual({
      initialized: true,
    });
  } finally {
    await manager.stop();
    // Shutdown must also wait for a process-only startup still in flight.
    const exited = jest.fn();
    manager.on('shutdown', exited);
    await Promise.all([manager.start({}, false), manager.stop()]);
    expect(exited).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  }
});
