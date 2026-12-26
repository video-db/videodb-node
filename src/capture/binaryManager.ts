import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { randomUUID as uuidv4 } from 'node:crypto';
import {
  PROTOCOL_PREFIX,
  MAX_AUTO_RESTARTS,
  ERROR_BUFFER_SIZE,
  HEALTH_CHECK_INTERVAL,
  HEALTH_CHECK_TIMEOUT,
  type BinaryMessage,
  type RecorderCapabilities,
} from './types';
import { RecorderInstaller } from './installer';

/**
 * Native rejection with a stable code (for example TARGET_NOT_FOUND). `reason` is the plain
 * message. `message` holds the recorder's raw result as JSON, as before 0.4.3. From 0.5.0 it
 * holds the plain message too.
 */
export class CaptureCommandError extends Error {
  public readonly code: string;
  public readonly reason: string;
  public readonly details: Record<string, unknown>;
  public readonly retryable?: boolean;
  constructor(result: unknown) {
    const detail =
      result && typeof result === 'object'
        ? (result as Record<string, unknown>)
        : {};
    const reason =
      typeof detail.message === 'string'
        ? detail.message
        : 'Recorder command failed';
    super(result === undefined ? reason : JSON.stringify(result));
    this.name = 'CaptureCommandError';
    this.reason = reason;
    this.details =
      detail.details && typeof detail.details === 'object'
        ? { ...(detail.details as Record<string, unknown>) }
        : {};
    this.retryable =
      typeof this.details.retryable === 'boolean'
        ? this.details.retryable
        : typeof detail.retryable === 'boolean'
          ? detail.retryable
          : undefined;
    this.code = typeof detail.code === 'string' ? detail.code : 'UNKNOWN_ERROR';
  }
}

interface PendingCommand {
  timer?: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * BinaryManager handles communication with the native capture binary
 * Manages the child process lifecycle, health checks, and auto-restart
 */
export class BinaryManager extends EventEmitter {
  private process: ChildProcess | null = null;
  private pendingCommands: Map<string, PendingCommand> = new Map();
  private isDev: boolean;
  private restartOnError: boolean;
  private remainingRestarts: number = MAX_AUTO_RESTARTS;
  private errorBuffer: string[] = [];
  private unexpectedShutdown: boolean = false;
  private healthCheckInterval: NodeJS.Timeout | null = null;
  private lastHealthCheck: number | null = null;
  private installer: RecorderInstaller;
  private stopping = false;
  private startupError: CaptureCommandError | null = null;
  public capabilities: Partial<RecorderCapabilities> = {};
  private initialized = false;
  private initializeOnRestart = true;
  private startup?: Promise<void>;
  private initConfig: Record<string, unknown> = {};

  constructor(options: { dev?: boolean; restartOnError?: boolean } = {}) {
    super();
    this.isDev = options.dev || false;
    this.restartOnError = options.restartOnError !== false;
    this.installer = new RecorderInstaller();
  }

  /**
   * Get the binary path and arguments
   */
  private getBinaryCommand(): { command: string; args: string[] } {
    if (this.isDev) {
      // In dev mode, use a mock binary (Node.js script)
      return {
        command: 'node',
        args: [path.join(__dirname, '..', '..', 'mock', 'binary.js')],
      };
    }

    const binaryPath = this.installer.getBinaryPath();
    return {
      command: binaryPath,
      args: [],
    };
  }

  /**
   * Append an error to the circular buffer
   */
  private appendError(error: string): void {
    this.errorBuffer.push(error);
    if (this.errorBuffer.length > ERROR_BUFFER_SIZE) {
      this.errorBuffer.shift();
    }
  }

  /**
   * Flush all pending commands with an error
   */
  private flushPendingCommands(error: Error): void {
    this.pendingCommands.forEach(promise => {
      clearTimeout(promise.timer);
      promise.reject(error);
    });
    this.pendingCommands.clear();
  }

  /**
   * Handle a message from the binary
   */
  private handleMessage(msg: BinaryMessage): void {
    if (msg.type === 'response') {
      const response = msg;
      const { commandId, status, result } = response;
      const promise = this.pendingCommands.get(commandId);
      if (promise) {
        clearTimeout(promise.timer);
        if (status === 'success') {
          promise.resolve(result);
        } else {
          promise.reject(new CaptureCommandError(result));
        }
        this.pendingCommands.delete(commandId);
      }
    } else if (msg.type === 'event') {
      const event = msg;
      if (
        event.event === 'error' &&
        [
          'INSTANCE_ALREADY_RUNNING',
          'INSTANCE_LOCK_UNAVAILABLE',
          'RECORDING_STATE_ERROR',
        ].includes(String(event.payload?.code))
      ) {
        this.startupError = new CaptureCommandError(event.payload);
        this.stopHealthCheck();
        this.flushPendingCommands(this.startupError);
      }
      this.emit(event.event, event.payload);
    }
  }

  /**
   * Start health checks
   */
  private startHealthCheck(): void {
    this.stopHealthCheck();

    this.healthCheckInterval = setInterval(() => {
      void (async () => {
        try {
          const start = Date.now();
          await this.sendCommand('ping');
          this.lastHealthCheck = Date.now();

          const duration = this.lastHealthCheck - start;
          if (duration > 5000) {
            console.warn(`VideoDB Capture: Health check slow (${duration}ms)`);
          }
        } catch {
          console.error('VideoDB Capture: Health check failed');

          if (
            this.lastHealthCheck &&
            Date.now() - this.lastHealthCheck > HEALTH_CHECK_TIMEOUT
          ) {
            console.error(
              'VideoDB Capture: Binary appears hung, restarting...'
            );
            this.emit('error', {
              type: 'health_check_timeout',
              message: 'Binary not responding to health checks',
            });

            if (this.process) {
              this.process.kill();
            }
          }
        }
      })();
    }, HEALTH_CHECK_INTERVAL);
  }

  /**
   * Stop health checks
   */
  private stopHealthCheck(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  /**
   * Start the binary process
   */
  public start(
    config: Record<string, unknown> = {},
    initialize = true
  ): Promise<void> {
    const startup = (this.startup ?? Promise.resolve()).then(() =>
      this.startInternal(config, initialize)
    );
    const settled: Promise<void> = startup
      .catch(() => {})
      .finally(() => {
        if (this.startup === settled) this.startup = undefined;
      });
    this.startup = settled;
    return startup;
  }

  private async initialize(config: Record<string, unknown>): Promise<void> {
    if (this.initialized) return;
    this.initConfig = config;
    this.initializeOnRestart = true;
    const result = await this.sendCommand<{
      capabilities?: Partial<RecorderCapabilities>;
    }>('init', config);
    this.capabilities = result?.capabilities ?? {};
    this.initialized = true;
  }

  private async startInternal(
    config: Record<string, unknown>,
    initialize: boolean
  ): Promise<void> {
    if (this.process && this.process.exitCode === null) {
      if (this.startupError) throw this.startupError;
      if (initialize) await this.initialize(config);
      return;
    }

    this.stopping = false;
    this.startupError = null;
    this.initConfig = config;
    this.initializeOnRestart = initialize;
    this.initialized = false;
    this.capabilities = {};

    // Ensure binary is installed
    if (!this.isDev && !this.installer.isInstalled()) {
      console.log('VideoDB Capture: Installing binary...');
      await this.installer.install();
    }

    try {
      const { command, args } = this.getBinaryCommand();

      this.process = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      // Handle stdin errors (e.g. EPIPE when binary exits unexpectedly)
      this.process.stdin!.on('error', (err: Error) => {
        console.error(`VideoDB Capture: stdin write error: ${err.message}`);
      });

      // Handle stderr (logs and errors)
      const stderrRl = readline.createInterface({
        input: this.process.stderr!,
        terminal: false,
      });

      stderrRl.on('line', (line: string) => {
        this.appendError(line);
        console.error(`[Capture Binary]: ${line}`);
      });

      // Handle stdout (protocol messages)
      const stdoutRl = readline.createInterface({
        input: this.process.stdout!,
        terminal: false,
      });

      stdoutRl.on('line', (line: string) => {
        if (line.startsWith(PROTOCOL_PREFIX)) {
          try {
            const jsonStr = line.substring(PROTOCOL_PREFIX.length);
            const msg = JSON.parse(jsonStr) as BinaryMessage;
            this.handleMessage(msg);
          } catch (e) {
            console.error('Failed to parse protocol message:', line, e);
          }
        } else {
          // Non-protocol output (debug logs from binary)
          console.log(`[Capture Binary Debug]: ${line}`);
        }
      });

      // Handle process errors
      this.process.on('error', (error: Error) => {
        console.error(`VideoDB Capture: Process error: ${error.message}`);
        this.flushPendingCommands(new Error(`Process error: ${error.message}`));
        this.emit('error', {
          type: 'process',
          message:
            'The capture binary process failed to start or exited improperly.',
        });
      });

      // Drain stdout before handling exit so final native errors reach the host.
      this.process.on('close', (code: number | null, signal: string | null) => {
        console.log(
          `VideoDB Capture: Process exited with code ${code}, signal ${signal}`
        );

        this.stopHealthCheck();
        this.flushPendingCommands(
          this.startupError ?? new Error(`Process exited: ${code}`)
        );
        this.emit('shutdown', { code: code ?? 0, signal: signal ?? '' });

        stderrRl.close();
        stdoutRl.close();
        this.process = null;
        this.initialized = false;

        // Auto-restart logic
        if (
          !this.stopping &&
          !this.startupError &&
          code !== 0 &&
          signal !== 'SIGINT'
        ) {
          this.unexpectedShutdown = true;

          if (this.restartOnError && this.remainingRestarts > 0) {
            this.remainingRestarts--;
            console.warn(
              `VideoDB Capture: Auto-restarting (${this.remainingRestarts} restarts remaining)`
            );
            console.warn(
              `Last errors:\n${this.errorBuffer.slice(-10).join('\n')}`
            );

            setTimeout(() => {
              if (!this.stopping)
                void this.start(
                  this.initConfig,
                  this.initializeOnRestart
                ).catch(() => {
                  this.emit('error', {
                    type: 'restart',
                    message: 'Recorder restart failed',
                  });
                });
            }, 1000);
          } else if (this.remainingRestarts === 0) {
            console.error(
              'VideoDB Capture: Max restart attempts reached. Manual intervention required'
            );
            this.emit('error', {
              type: 'max_restarts',
              message: 'Binary crashed too many times. Please check logs.',
            });
          }
        }
      });

      if (this.unexpectedShutdown) {
        console.log('VideoDB Capture: Recovered from unexpected shutdown');
        this.unexpectedShutdown = false;
      }

      // Start health checks
      this.startHealthCheck();

      if (initialize) await this.initialize(config);
    } catch (error) {
      console.error('VideoDB Capture: Failed to initialize:', error);
      throw error;
    }
  }

  /**
   * Send a command to the binary. With `timeoutAfter`, the command is written at once but
   * its timeout starts only when that promise settles (the recorder queues it behind it).
   */
  public async sendCommand<T = unknown>(
    command: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 30_000,
    timeoutAfter?: Promise<unknown>
  ): Promise<T> {
    if (!this.process || !this.process.stdin || this.process.stdin.destroyed) {
      throw new Error('SDK not initialized or binary process is not running.');
    }

    const commandId = uuidv4();
    const payload =
      PROTOCOL_PREFIX + JSON.stringify({ command, commandId, params }) + '\n';

    return new Promise((resolve, reject) => {
      const pending: PendingCommand = {
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      const arm = () => {
        if (this.pendingCommands.get(commandId) !== pending) return;
        pending.timer = setTimeout(() => {
          this.pendingCommands.delete(commandId);
          reject(new Error(`Recorder command '${command}' timed out`));
        }, timeoutMs);
      };
      this.pendingCommands.set(commandId, pending);
      if (timeoutAfter) void timeoutAfter.then(arm, arm);
      else arm();
      this.process!.stdin!.write(payload, err => {
        if (err && this.pendingCommands.get(commandId) === pending) {
          clearTimeout(pending.timer);
          pending.reject(
            new Error(`Failed to send command '${command}': ${err.message}`)
          );
          this.pendingCommands.delete(commandId);
        }
      });
    });
  }

  /**
   * Gracefully stop the binary
   */
  public async stop(): Promise<void> {
    if (this.startup) await this.startup;
    this.stopping = true;
    if (!this.process) {
      return;
    }

    this.stopHealthCheck();
    const currentProc = this.process;
    // Wait for stdio to drain and lifecycle state to clear before resolving shutdown.
    let onExit: () => void = () => {};
    const exited = new Promise<void>(resolve => {
      onExit = resolve;
      currentProc.once('close', onExit);
    });
    const killTimer = setTimeout(() => {
      if (currentProc.exitCode === null && currentProc.signalCode === null)
        currentProc.kill('SIGKILL');
    }, 160_000);
    try {
      await this.sendCommand('shutdown', {}, 155_000);
      await exited;
    } catch (error) {
      if (currentProc.exitCode === null && currentProc.signalCode === null)
        currentProc.kill('SIGKILL');
      await exited;
      throw error;
    } finally {
      clearTimeout(killTimer);
      currentProc.off('close', onExit);
    }
  }

  /**
   * Immediately kill the binary process
   */
  public kill(): void {
    this.stopping = true;
    this.stopHealthCheck();
    if (this.process) {
      this.process.kill();
    }
  }

  /**
   * Check if the binary is running
   */
  public isRunning(): boolean {
    return this.process !== null && this.process.exitCode === null;
  }
}
