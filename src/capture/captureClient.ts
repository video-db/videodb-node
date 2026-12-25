import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { BinaryManager, CaptureCommandError } from './binaryManager';
import type {
  AudioActivity,
  MicHolders,
  AvailableWindows,
  RecordingNotices,
  StartRecordingOptions,
  ManagedRecording,
  ManagedProcessingComplete,
  ManagedTokenRequest,
  ManagedRecordingFailure,
  RecordingStopResult,
  RecordingReadyResult,
  RecorderCapabilities,
  SwitchWindowOptions,
  SetWindowEnabledOptions,
  WindowEnabledResult,
  StartLocalRecordingOptions,
  LocalRecordingStarted,
  LocalRecordingResult,
  LocalRecordingFailure,
  CaptureClientEvents,
  RecordingIdentity,
  LocalRecording,
  ProcessingComplete,
  RecordingFailure,
  RecorderTokenProvider,
  RelayRecordingOptions,
  RelayRecordingResult,
  WaitForProcessingOptions,
  CaptureShutdownOptions,
} from './types';
import {
  PermissionType,
  PermissionStatus,
  type PermissionTypeValue,
  type PermissionStatusValue,
  type StartCaptureSessionClientConfig,
  type CaptureClientOptions,
  type TrackSelector,
  type CaptureSessionStarted,
} from './types';
import { Channels, groupChannels, type ChannelClient } from './channel';
import { deprecate } from '@/utils';

/** The recorder answers a permission request once the user does, or after 30 seconds. */
const PERMISSION_TIMEOUT = 120_000;
/** How long a default shutdown waits for the app to answer recording-token-needed. */
const TOKEN_GRACE = 10_000;

class DeliveryRetryingError extends Error {}
class DeliveryTimeoutError extends Error {}

/**
 * CaptureClient provides client-side recording capabilities using the native binary
 *
 * @example
 * ```typescript
 * import { CaptureClient } from 'videodb/capture';
 *
 * const client = new CaptureClient({ sessionToken: token });
 *
 * // Request permissions
 * await client.requestPermission('microphone');
 * await client.requestPermission('screen_capture');
 *
 * // List available channels
 * const channels = await client.listChannels();
 *
 * // Start capture session (sessionId from backend CaptureSession)
 * await client.startSession({
 *   sessionId: 'ss-xxx', // Required: from CaptureSession.id
 *   channels: [
 *     { channelId: 'mic:default', type: 'audio', store: true },
 *     { channelId: 'display:1', type: 'video', store: true },
 *   ],
 * });
 *
 * // Stop capture
 * await client.stopSession();
 *
 * // Cleanup
 * await client.shutdown();
 * ```
 */
export class CaptureClient extends EventEmitter implements ChannelClient {
  private sessionToken?: string;
  private clientName?: string;
  private apiUrl: string;
  private binaryManager: BinaryManager;
  private isInitialized: boolean = false;
  private currentSessionId: string | null = null;
  // The recorder tears capture down even when it rejects a stop, so a new start is allowed.
  private stopRejected = false;

  private initialization?: Promise<void>;
  private tokenProvider?: RecorderTokenProvider;
  // Bumped on each recorder token error; requests made before it are dropped.
  private tokenErrors = new Map<string, number>();
  private maxTokenRefreshAttempts: number;
  private tokenHashes = new Map<string, Set<string>>();
  private tokenTasks = new Map<string, Promise<void>>();
  private recordingSessions = new Map<string, string>();
  private processing = new EventEmitter();
  private outcomes = new Map<
    string,
    ProcessingComplete | ManagedProcessingComplete | Error
  >();
  private pendingSessions = new Set<string>();
  private pendingRecordings = new Set<string>();
  private shuttingDown = false;
  private closing: Promise<unknown> = Promise.resolve();
  private suspending = false;
  private lifecycleGeneration = 0;
  private captureOperations: Promise<unknown> = Promise.resolve();
  private managedRecordingId: string | null = null;
  private managedStartedAt = 0;
  // Automatic refreshes since the last listing or measured progress.
  private refreshAttempts = new Map<string, number>();
  private managedTokenRequests = new Map<string, { submitted: boolean }>();
  private retryingRecordings = new Set<string>();
  // When to stop waiting for a token the app has to supply itself.
  private tokenDeadlines = new Map<string, number>();
  private listingOperations: Promise<unknown> = Promise.resolve();
  private listingEvents = new Map<
    string,
    Array<{ recordingId: string; apply: () => void }>
  >();
  private startingEvents?: {
    owner: string;
    events: Array<{ recordingId: string; apply: () => void }>;
  };
  private managedOwners = new Map<string, string>();
  private localRecordingId: string | null = null;
  private localOutcomes = new Map<string, LocalRecordingResult | Error>();

  private startingCapture?: {
    mode: 'managed' | 'session';
    sent: Promise<boolean>;
    signal: (sent: boolean) => void;
  };
  private stoppingCapture?: Promise<unknown>;

  private serializeCapture<T>(
    operation: () => Promise<T>,
    mode?: 'managed' | 'session'
  ): Promise<T> {
    const result = this.captureOperations.then(async () => {
      if (!mode) return operation();
      let signal!: (sent: boolean) => void;
      const sent = new Promise<boolean>(resolve => {
        signal = resolve;
      });
      const starting = { mode, sent, signal };
      this.startingCapture = starting;
      try {
        return await operation();
      } finally {
        signal(false); // Unblock stop if validation/init failed before a command was sent.
        if (this.startingCapture === starting) this.startingCapture = undefined;
      }
    });
    this.captureOperations = result.catch(() => {});
    return result;
  }

  private sendStartCommand<T>(params: Record<string, unknown>): Promise<T> {
    const response = this.binaryManager.sendCommand<T>(
      'startRecording',
      params,
      310_000
    );
    this.startingCapture?.signal(true); // The command is written before stop is allowed through.
    return response;
  }

  /**
   * `operation` receives the pending start's settlement when the stop overlaps a start. The
   * recorder runs that stop only after the start finishes, so its timeout starts from there.
   */
  private async stopCapture<T>(
    mode: 'managed' | 'session',
    operation: (startSettled?: Promise<unknown>) => Promise<T>
  ): Promise<T> {
    // Let a start called in the same JS turn enter its serialized operation.
    await Promise.resolve();
    if (this.stoppingCapture) return this.stoppingCapture as Promise<T>;
    const starting = this.startingCapture;
    if (!starting || starting.mode !== mode)
      return this.serializeCapture(() => operation());
    const startSettled = this.captureOperations;
    const stop = (async () => {
      if (!(await starting.sent)) {
        await startSettled;
        return operation();
      }
      const result = await operation(startSettled);
      await startSettled;
      // A late start reply must not restore a recording already stopped.
      if (mode === 'managed') this.managedRecordingId = null;
      else this.currentSessionId = null;
      return result;
    })();
    this.stoppingCapture = stop;
    this.captureOperations = Promise.allSettled([startSettled, stop]);
    try {
      return await stop;
    } finally {
      if (this.stoppingCapture === stop) this.stoppingCapture = undefined;
    }
  }

  public on<K extends keyof CaptureClientEvents>(
    event: K,
    listener: (payload: CaptureClientEvents[K]) => void
  ): this;
  // Preserve EventEmitter compatibility for application-defined events.
  public on(
    event: string | symbol,
    listener: Parameters<EventEmitter['on']>[1]
  ): this;
  public on(
    event: string | symbol,
    listener: Parameters<EventEmitter['on']>[1]
  ): this {
    return super.on(event, listener);
  }

  constructor(options: CaptureClientOptions = {}) {
    super();
    this.sessionToken = options.sessionToken;
    this.clientName = options.clientName;
    this.tokenProvider = options.getRecorderToken;
    this.maxTokenRefreshAttempts = options.maxTokenRefreshAttempts ?? 3;
    if (
      !Number.isInteger(this.maxTokenRefreshAttempts) ||
      this.maxTokenRefreshAttempts < 1
    ) {
      throw new Error('maxTokenRefreshAttempts must be a positive integer');
    }
    this.processing.setMaxListeners(0);
    this.apiUrl = options.apiUrl || 'https://api.videodb.io';
    this.binaryManager = new BinaryManager({
      dev: options.dev,
      restartOnError: options.restartOnError,
    });

    this.binaryManager.on(
      'recording-token-error',
      (event: RecordingIdentity & { owner?: string }) => {
        const stopRefresh = () => {
          this.tokenErrors.set(
            event.recordingId,
            this.tokenEpoch(event.recordingId) + 1
          );
          const error = new CaptureCommandError({
            code: 'TOKEN_REFRESH_FAILED',
            message:
              'Recorder rejected authorization; list recordings or relay with a fresh token',
          });
          this.outcomes.set(`recording:${event.recordingId}`, error);
          if (event.sessionId)
            this.outcomes.set(`session:${event.sessionId}`, error);
          this.processing.emit('change');
        };
        if (event.owner) this.withManagedOwner(event, stopRefresh);
        else stopRefresh();
        this.emit('recording-token-error', event);
      }
    );

    for (const name of ['recording-failed', 'processing-failed']) {
      this.binaryManager.on(name, (payload: ManagedRecordingFailure) => {
        this.managedFailure(payload);
        this.emit(name, payload);
      });
    }
    for (const name of [
      'recording-notice',
      'recording-live',
      'meeting-detected',
      'meeting-ended',
      'windows-available',
      'window-suspended',
      'window-resumed',
      'window-closed',
      'window-switched',
      'local-recording-started',
    ]) {
      this.binaryManager.on(name, payload => this.emit(name, payload));
    }

    this.binaryManager.on(
      'recording-ready',
      (event: CaptureClientEvents['recording-ready']) => {
        this.withManagedOwner(event, () => {
          if (this.managedRecordingId === event.recordingId)
            this.managedRecordingId = null;
        });
        this.emit('recording-ready', event);
      }
    );
    this.binaryManager.on(
      'processing-progress',
      (event: CaptureClientEvents['processing-progress']) => {
        this.withManagedOwner(event, () => {
          // A measured ETA means sending/server processing has begun with valid authorization.
          // Relay acceptance and an initial progress event with no ETA do not prove that.
          if (event.etaSeconds !== null && Number.isFinite(event.etaSeconds)) {
            this.refreshAttempts.delete(event.recordingId);
            this.retryingRecordings.delete(event.recordingId);
          }
        });
        this.emit('processing-progress', event);
      }
    );

    for (const name of [
      'local-recording-ready',
      'recording-token-needed',
      'local-recording-failed',
      'recording-relay-failed',
      'processing-complete',
    ] as const) {
      this.binaryManager.on(
        name,
        (
          payload:
            | RecordingIdentity
            | LocalRecordingResult
            | LocalRecordingFailure
        ) => {
          if ('owner' in payload) {
            this.handleManagedEvent(
              name,
              payload as unknown as ManagedTokenRequest &
                ManagedProcessingComplete
            );
            return;
          }
          // Standalone events have no server session. Never add them to relay/processing state.
          if (!('sessionId' in payload)) {
            if (name === 'local-recording-ready') {
              this.localOutcomes.set(
                payload.recordingId,
                payload as LocalRecordingResult
              );
            } else if (name === 'local-recording-failed') {
              this.localOutcomes.set(
                payload.recordingId,
                new Error('Local finalization failed; output retained')
              );
            }
            this.processing.emit('local-change');
            this.emit(name, payload);
            return;
          }
          if (
            !this.sessionToken &&
            !this.tokenProvider &&
            !this.pendingRecordings.has(payload.recordingId)
          ) {
            this.emit(name, payload);
            return; // A tokenless local client does not adopt unrelated server relay jobs.
          }
          this.recordingSessions.set(payload.recordingId, payload.sessionId);
          if (name === 'processing-complete') {
            this.setOutcome(payload, payload as ProcessingComplete);
            this.tokenHashes.delete(payload.recordingId);
            this.refreshAttempts.delete(payload.recordingId);
          } else if (
            name === 'local-recording-failed' ||
            name === 'recording-relay-failed'
          ) {
            if ('retrying' in payload && payload.retrying === true) {
              this.retryingRecordings.add(payload.recordingId);
              this.processing.emit('change');
            } else {
              this.setOutcome(
                payload,
                new Error(`${name}: recording retained for recovery`)
              );
            }
          } else {
            this.pendingRecordings.add(payload.recordingId);
          }
          if (name === 'recording-token-needed' && !this.tokenProvider)
            this.awaitAppToken(payload.recordingId);
          this.emit(name, payload);
          if (name === 'recording-token-needed' && this.tokenProvider) {
            // Serialize requests: an authorization rejection may arrive before relay acceptance.
            const previous =
              this.tokenTasks.get(payload.recordingId) ?? Promise.resolve();
            const generation = this.lifecycleGeneration;
            const epoch = this.tokenEpoch(payload.recordingId);
            const task = previous.then(() =>
              this.supplyRecorderToken(payload, generation, epoch)
            );
            this.tokenTasks.set(payload.recordingId, task);
            void task.finally(() => {
              if (this.tokenTasks.get(payload.recordingId) === task)
                this.tokenTasks.delete(payload.recordingId);
            });
          }
        }
      );
    }
    this.binaryManager.on('recording-started', payload => {
      this.emit('recording-started', payload);
      this.emit('recording:started', payload);
    });
    this.binaryManager.on(
      'recording-complete',
      (payload: { sessionId: string }) => {
        if (payload.sessionId === this.currentSessionId)
          this.currentSessionId = null;
        this.emit('recording-complete', payload);
        this.emit('recording:stopped', payload);
      }
    );

    // Forward events from BinaryManager
    this.binaryManager.on(
      'error',
      (payload: { code?: string; type?: string; message?: string }) => {
        // An 'error' event with no listener throws and takes the host app down.
        if (this.listenerCount('error') > 0)
          this.emit('error', { type: 'recorder', ...payload });
        else
          console.error(
            'VideoDB Capture:',
            payload?.code ?? payload?.type ?? '',
            payload?.message ?? ''
          );
      }
    );

    this.binaryManager.on('shutdown', payload => {
      this.lifecycleGeneration++;
      this.isInitialized = false;
      this.localRecordingId = null;
      this.managedRecordingId = null;
      this.currentSessionId = null;
      this.processing.emit('exit');
      this.emit('shutdown', payload);
    });

    this.binaryManager.on('recording:started', payload => {
      this.emit('recording:started', payload);
    });

    this.binaryManager.on('recording:stopped', payload => {
      this.currentSessionId = null;
      this.emit('recording:stopped', payload);
    });

    this.binaryManager.on('recording:error', payload => {
      this.emit('recording:error', payload);
    });

    this.binaryManager.on('transcript', payload => {
      this.emit('transcript', payload);
    });

    this.binaryManager.on('upload:progress', payload => {
      this.emit('upload:progress', payload);
    });

    this.binaryManager.on('upload:complete', payload => {
      this.emit('upload:complete', payload);
    });
  }

  /**
   * Initialize the capture client (starts the binary)
   */
  private async ensureInitialized(): Promise<void> {
    if (this.suspending) throw new Error('CaptureClient is suspending');
    if (this.isInitialized) {
      return;
    }

    if (!this.initialization) {
      this.initialization = this.binaryManager
        .start({
          ...(this.sessionToken ? { sessionToken: this.sessionToken } : {}),
          apiUrl: this.apiUrl,
          ...(this.clientName !== undefined
            ? { clientName: this.clientName }
            : {}),
        })
        .then(() => {
          this.isInitialized = true;
        })
        .finally(() => {
          this.initialization = undefined;
        });
    }
    await this.initialization;
  }

  private setOutcome(
    identity: RecordingIdentity,
    outcome: ProcessingComplete | ManagedProcessingComplete | Error
  ): void {
    this.outcomes.set(`recording:${identity.recordingId}`, outcome);
    this.outcomes.set(`session:${identity.sessionId}`, outcome);
    if (!(outcome instanceof Error)) {
      this.pendingRecordings.delete(identity.recordingId);
      this.pendingSessions.delete(identity.sessionId);
    }
    this.processing.emit('change');
  }

  private awaitAppToken(recordingId: string): void {
    if (!this.tokenDeadlines.has(recordingId))
      this.tokenDeadlines.set(recordingId, Date.now() + TOKEN_GRACE);
    this.processing.emit('change');
  }

  private assertIdle(): void {
    if (this.isCapturing && !this.stopRejected)
      throw new CaptureCommandError({
        code: 'BUSY',
        message: 'A recording is already active',
      });
  }

  private tokenEpoch(recordingId: string): number {
    return this.tokenErrors.get(recordingId) ?? 0;
  }

  /** A restart or a later recorder token error supersedes this request. */
  private tokenRequestStale(
    recordingId: string,
    generation: number,
    epoch: number
  ): boolean {
    return (
      generation !== this.lifecycleGeneration ||
      this.tokenEpoch(recordingId) !== epoch
    );
  }

  private async supplyRecorderToken(
    identity: RecordingIdentity,
    generation: number,
    epoch: number
  ): Promise<void> {
    try {
      if (this.tokenRequestStale(identity.recordingId, generation, epoch))
        return;
      const hashes =
        this.tokenHashes.get(identity.recordingId) ?? new Set<string>();
      const attempts = this.refreshAttempts.get(identity.recordingId) ?? 0;
      if (attempts >= this.maxTokenRefreshAttempts)
        throw new Error('Refresh limit');
      const token = await this.tokenProvider!({
        ...identity,
        forceRefresh: true,
      });
      if (this.tokenRequestStale(identity.recordingId, generation, epoch))
        return;
      if (token === null) {
        this.pendingRecordings.delete(identity.recordingId);
        this.processing.emit('change');
        return; // Host did not authorize this retained recording.
      }
      if (!token?.trim()) throw new Error('Empty token');
      const hash = createHash('sha256').update(token).digest('hex');
      if (hashes.has(hash)) throw new Error('Cached token');
      this.refreshAttempts.set(identity.recordingId, attempts + 1);
      hashes.add(hash);
      this.tokenHashes.set(identity.recordingId, hashes);
      await this.relayRecording({
        recordingId: identity.recordingId,
        uploadToken: token,
      });
    } catch (failure) {
      if (
        failure instanceof CaptureCommandError &&
        (failure.retryable === true || failure.code === 'RECORDING_BUSY')
      )
        return;
      if (this.tokenRequestStale(identity.recordingId, generation, epoch))
        return;
      // Do not propagate provider/HTTP exceptions, which may contain credentials.
      const error =
        'Could not obtain or submit a fresh recorder token; bypass token caches and retry explicitly';
      this.setOutcome(identity, new Error(error));
      this.emit('recording-token-error', {
        ...identity,
        error,
      } satisfies RecordingFailure);
    }
  }

  private withManagedOwner(
    event: { recordingId: string; owner?: string },
    apply: () => void
  ): void {
    if (
      event.owner &&
      this.managedOwners.get(event.recordingId) === event.owner
    )
      apply();
    else if (event.owner) {
      const buffered = { recordingId: event.recordingId, apply };
      this.listingEvents.get(event.owner)?.push(buffered);
      if (this.startingEvents?.owner === event.owner)
        this.startingEvents.events.push(buffered);
    }
  }

  private managedFailure(event: ManagedRecordingFailure): void {
    this.withManagedOwner(event, () => {
      if (
        event.errorCode === 'CAPTURE_INTERRUPTED' &&
        this.managedRecordingId === event.recordingId
      )
        this.managedRecordingId = null;
      if (event.retrying === true) {
        this.retryingRecordings.add(event.recordingId);
      } else {
        this.retryingRecordings.delete(event.recordingId);
        this.outcomes.set(
          `recording:${event.recordingId}`,
          new CaptureCommandError({
            code: event.errorCode,
            message:
              'Recording could not complete; inspect recording status before retrying',
          })
        );
      }
      this.processing.emit('change');
    });
  }

  private handleManagedEvent(
    name: string,
    event: ManagedTokenRequest & ManagedProcessingComplete
  ): void {
    // Only explicitly started, listed or relayed jobs belong to this client.
    this.withManagedOwner(event, () => {
      if (name === 'processing-complete') {
        this.retryingRecordings.delete(event.recordingId);
        this.refreshAttempts.delete(event.recordingId);
        this.outcomes.set(`recording:${event.recordingId}`, event);
        this.pendingRecordings.delete(event.recordingId);
        this.tokenHashes.delete(event.recordingId);
        this.processing.emit('change');
      } else if (name === 'recording-token-needed' && this.tokenProvider) {
        // Startup recovery and listing can request the same token concurrently.
        // Coalesce until submission; a rejection after submission must still refresh.
        const current = this.managedTokenRequests.get(event.recordingId);
        if (current && !current.submitted) return;
        const request = { submitted: false };
        this.managedTokenRequests.set(event.recordingId, request);
        const generation = this.lifecycleGeneration;
        const epoch = this.tokenEpoch(event.recordingId);
        const previous =
          this.tokenTasks.get(event.recordingId) ?? Promise.resolve();
        const task = previous.then(() =>
          this.supplyManagedToken(event, generation, epoch, request)
        );
        this.tokenTasks.set(event.recordingId, task);
        void task.finally(() => {
          if (this.tokenTasks.get(event.recordingId) === task)
            this.tokenTasks.delete(event.recordingId);
        });
      } else if (name === 'recording-token-needed') {
        this.awaitAppToken(event.recordingId);
      }
    });
    this.emit(name, event);
  }

  private async supplyManagedToken(
    event: ManagedTokenRequest,
    generation: number,
    epoch: number,
    request: { submitted: boolean }
  ): Promise<void> {
    try {
      if (this.tokenRequestStale(event.recordingId, generation, epoch)) return;
      const outcome = this.outcomes.get(`recording:${event.recordingId}`);
      if (outcome && !(outcome instanceof Error)) return;
      const hashes =
        this.tokenHashes.get(event.recordingId) ?? new Set<string>();
      const attempts = this.refreshAttempts.get(event.recordingId) ?? 0;
      if (attempts >= this.maxTokenRefreshAttempts)
        throw new Error('Refresh limit');
      const token = await this.tokenProvider!({ ...event, forceRefresh: true });
      if (this.tokenRequestStale(event.recordingId, generation, epoch)) return;
      if (token === null) {
        this.pendingRecordings.delete(event.recordingId);
        this.processing.emit('change');
        return;
      }
      if (!token?.trim()) throw new Error('Empty token');
      const hash = createHash('sha256').update(token).digest('hex');
      if (hashes.has(hash)) throw new Error('Cached token');
      this.refreshAttempts.set(event.recordingId, attempts + 1);
      hashes.add(hash);
      this.tokenHashes.set(event.recordingId, hashes);
      request.submitted = true;
      await this.relayRecording({
        recordingId: event.recordingId,
        owner: event.owner,
        uploadToken: token,
      });
    } catch (failure) {
      if (
        failure instanceof CaptureCommandError &&
        (failure.retryable === true || failure.code === 'RECORDING_BUSY')
      )
        return;
      if (this.tokenRequestStale(event.recordingId, generation, epoch)) return;
      this.managedFailure({ ...event, errorCode: 'TOKEN_REFRESH_FAILED' });
      this.emit('recording-token-error', {
        recordingId: event.recordingId,
        owner: event.owner,
        error: 'Could not obtain or submit a fresh recorder token',
      });
    } finally {
      if (this.managedTokenRequests.get(event.recordingId) === request)
        this.managedTokenRequests.delete(event.recordingId);
    }
  }

  public async getCapabilities(): Promise<RecorderCapabilities> {
    await this.ensureInitialized();
    const capabilities = this.binaryManager.capabilities ?? {};
    return {
      managedDeferredRecording: capabilities.managedDeferredRecording === true,
      ...(capabilities.resolutions === undefined
        ? {}
        : { resolutions: [...capabilities.resolutions] }),
      ...(capabilities.recordingNotices === undefined
        ? {}
        : { recordingNotices: capabilities.recordingNotices }),
      ...(capabilities.instantStart === undefined
        ? {}
        : { instantStart: capabilities.instantStart }),
    };
  }

  /** Authorized deferred capture without RTStreams. Stop queues automatic delivery. */
  public startRecording(
    options: StartRecordingOptions
  ): Promise<LocalRecordingStarted> {
    return this.serializeCapture(async () => {
      if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
      if (options.live !== undefined && options.live !== false)
        throw new Error(
          'startRecording supports live: false only; use startSession for live capture'
        );
      this.assertIdle();
      if (!['darwin', 'win32', 'linux'].includes(process.platform))
        throw new Error(
          'Managed deferred capture is supported on macOS, Windows and Linux'
        );
      if (
        !options.owner?.trim() ||
        !options.collectionId?.trim() ||
        !options.uploadToken?.trim()
      )
        throw new Error('owner, collectionId and uploadToken are required');
      if (
        !Array.isArray(options.channels) ||
        options.channels.length === 0 ||
        options.channels.filter(c => c.type === 'video').length > 1 ||
        options.channels.some(c =>
          c.type === 'video'
            ? !/^(screen|display:[0-9]+|window:[^:]+)$/.test(c.channelId)
            : c.type !== 'audio' ||
              !['mic:default', 'system_audio:default'].includes(c.channelId)
        )
      )
        throw new Error(
          'Select a display/window, default audio sources, or both'
        );
      if (!(await this.getCapabilities()).managedDeferredRecording)
        throw new Error(
          'The installed recorder does not support managed deferred recording'
        );
      const buffered: Array<{ recordingId: string; apply: () => void }> = [];
      this.startingEvents = { owner: options.owner, events: buffered };
      try {
        const started = await this.sendStartCommand<LocalRecordingStarted>({
          mode: 'deferred',
          ...(options.live === undefined ? {} : { live: options.live }),
          ...(options.resolution === undefined
            ? {}
            : { resolution: options.resolution }),
          owner: options.owner,
          collectionId: options.collectionId,
          uploadToken: options.uploadToken,
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.recordingId === undefined
            ? {}
            : { recordingId: options.recordingId }),
          channels: options.channels.map(c => ({
            channel_id: c.channelId,
            type: c.type,
          })),
        });
        this.currentSessionId = null;
        this.stopRejected = false;
        this.managedRecordingId = started.recordingId;
        this.managedStartedAt = performance.now();
        this.managedOwners.set(started.recordingId, options.owner);
        this.pendingRecordings.add(started.recordingId);
        this.outcomes.delete(`recording:${started.recordingId}`);
        for (const event of buffered)
          if (event.recordingId === started.recordingId) event.apply();
        return started;
      } finally {
        this.startingEvents = undefined;
      }
    }, 'managed');
  }

  /** A stop queued behind a pending start is timed from when that start settles. */
  private sendStop<T>(
    params: Record<string, unknown>,
    timeoutMs: number,
    startSettled?: Promise<unknown>
  ): Promise<T> {
    return startSettled
      ? this.binaryManager.sendCommand<T>(
          'stopRecording',
          params,
          timeoutMs,
          startSettled
        )
      : this.binaryManager.sendCommand<T>('stopRecording', params, timeoutMs);
  }

  /**
   * Resolves on readiness; use waitForProcessing for the video result. A stop that ends capture
   * before any media was recorded resolves `{ status: 'cancelled' }`: nothing is delivered.
   * During a pending start the timeout counts from when the start settles.
   */
  public stopRecording(
    options: { uploadToken?: string; timeoutMs?: number } = {}
  ): Promise<RecordingStopResult> {
    return this.stopCapture('managed', async startSettled => {
      if (!this.managedRecordingId && !startSettled)
        throw new Error('No managed recording is active');
      const timeoutMs =
        options.timeoutMs ??
        (startSettled
          ? 155_000
          : Math.max(
              155_000,
              Math.ceil((performance.now() - this.managedStartedAt) / 4) +
                30_000
            ));
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        throw new Error('timeoutMs must be positive');
      try {
        const reply = await this.sendStop<
          | RecordingReadyResult
          | { status: 'stopped'; recordingId?: string; sessionId?: string }
        >(
          options.uploadToken === undefined
            ? {}
            : { uploadToken: options.uploadToken },
          timeoutMs,
          startSettled
        );
        if (reply.status !== 'stopped') {
          this.managedRecordingId = null;
          return reply;
        }
        // Nothing was recorded. A start that already replied supplied the real ID.
        if (startSettled) await startSettled;
        const recordingId = reply.recordingId ?? this.managedRecordingId;
        this.managedRecordingId = null;
        if (recordingId) this.pendingRecordings.delete(recordingId);
        this.processing.emit('change');
        return {
          status: 'cancelled',
          ...(recordingId ? { recordingId } : {}),
          ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        };
      } catch (error) {
        if (
          error instanceof CaptureCommandError &&
          error.code === 'FINALIZE_FAILED'
        )
          this.managedRecordingId = null;
        throw error;
      }
    });
  }

  /**
   * Owner-scoped history; listing adopts retained jobs and requests tokens to resume delivery,
   * including after `recording-token-error`. Each listing starts a fresh automatic refresh budget.
   */
  public listRecordings(options: {
    owner: string;
  }): Promise<ManagedRecording[]> {
    const operation = this.listingOperations.then(async () => {
      if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
      if (!options.owner?.trim()) throw new Error('owner is required');
      if (!(await this.getCapabilities()).managedDeferredRecording)
        throw new Error('Managed deferred recording is unsupported');
      const buffered: Array<{ recordingId: string; apply: () => void }> = [];
      this.listingEvents.set(options.owner, buffered);
      try {
        const { recordings } = await this.binaryManager.sendCommand<{
          recordings: ManagedRecording[];
        }>('listRecordings', { ...options });
        const adopted = new Set<string>();
        for (const job of recordings) {
          if (job.owner !== options.owner) continue;
          this.managedOwners.set(job.recordingId, job.owner);
          this.refreshAttempts.delete(job.recordingId);
          adopted.add(job.recordingId);
          if (job.stage === 'complete' && job.result) {
            this.outcomes.set(`recording:${job.recordingId}`, {
              recordingId: job.recordingId,
              owner: job.owner,
              result: job.result,
              ...(job.fileRetained === undefined
                ? {}
                : { fileRetained: job.fileRetained }),
            });
            this.pendingRecordings.delete(job.recordingId);
          } else if (
            (['ready', 'uploaded', 'processing'].includes(job.stage) ||
              job.busy === true) &&
            !this.outcomes.has(`recording:${job.recordingId}`)
          ) {
            this.pendingRecordings.add(job.recordingId);
          }
        }
        // Native replies and events can share one stdout chunk. Adopt before acting on events.
        for (const event of buffered)
          if (adopted.has(event.recordingId)) event.apply();
        this.processing.emit('change');
        return recordings;
      } finally {
        this.listingEvents.delete(options.owner);
      }
    });
    this.listingOperations = operation.catch(() => {});
    return operation;
  }

  /**
   * Lists durable jobs for this API environment; does not relay them. The recorder then asks
   * for tokens it needs; each listing starts a fresh automatic refresh budget.
   */
  public async listLocalRecordings(): Promise<LocalRecording[]> {
    await this.ensureInitialized();
    const result = await this.binaryManager.sendCommand<{
      recordings: LocalRecording[];
    }>('listLocalRecordings');
    for (const job of result.recordings) {
      this.recordingSessions.set(job.recordingId, job.sessionId);
      this.refreshAttempts.delete(job.recordingId);
    }
    return result.recordings;
  }

  /** Resolves on acceptance. Await waitForProcessing separately for ingestion. */
  public async relayRecording(
    options: RelayRecordingOptions
  ): Promise<RelayRecordingResult> {
    if (
      options.recordingId === this.localRecordingId ||
      this.localOutcomes.has(options.recordingId)
    )
      throw new Error(
        'Standalone files are local only; session relay is not supported'
      );
    if (!options.recordingId || !options.uploadToken?.trim())
      throw new Error('recordingId and fresh uploadToken are required');
    await this.ensureInitialized();
    const managedOwner = this.managedOwners.get(options.recordingId);
    if (managedOwner && options.owner !== managedOwner)
      throw new Error('Matching owner is required for managed relay');
    if (options.owner)
      this.managedOwners.set(options.recordingId, options.owner);
    this.pendingRecordings.add(options.recordingId);
    this.retryingRecordings.delete(options.recordingId);
    this.tokenDeadlines.delete(options.recordingId);
    this.outcomes.delete(`recording:${options.recordingId}`);
    const sessionId = this.recordingSessions.get(options.recordingId);
    if (sessionId) this.outcomes.delete(`session:${sessionId}`);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const result =
            await this.binaryManager.sendCommand<RelayRecordingResult>(
              'relayRecording',
              { ...options }
            );
          if (result.status === 'complete' && result.result) {
            const outcome = {
              ...result,
              ...(options.owner
                ? { owner: options.owner }
                : { sessionId: sessionId ?? '' }),
              result: result.result,
            };
            this.outcomes.set(`recording:${options.recordingId}`, outcome);
            this.pendingRecordings.delete(options.recordingId);
            if (sessionId) {
              this.outcomes.set(`session:${sessionId}`, outcome);
              this.pendingSessions.delete(sessionId);
            }
            this.processing.emit('change');
          }
          return result;
        } catch (error) {
          if (
            !(error instanceof CaptureCommandError) ||
            error.code !== 'RECORDING_BUSY' ||
            attempt >= 2
          )
            throw error;
          await new Promise(resolve =>
            setTimeout(resolve, 250 * (attempt + 1))
          );
        }
      }
    } catch (failure) {
      const error =
        failure instanceof CaptureCommandError
          ? failure
          : new Error(
              'Relay request rejected; recording retained for recovery'
            );
      if (
        error instanceof CaptureCommandError &&
        (error.retryable === true || error.code === 'RECORDING_BUSY')
      ) {
        this.retryingRecordings.add(options.recordingId);
      } else {
        this.outcomes.set(`recording:${options.recordingId}`, error);
        if (sessionId) this.outcomes.set(`session:${sessionId}`, error);
      }
      this.processing.emit('change');
      throw error;
    }
  }

  /** Handles completion events that arrive before or after this call. */
  public waitForProcessing(
    options: WaitForProcessingOptions
  ): Promise<ProcessingComplete | ManagedProcessingComplete> {
    return this.waitForProcessingResult(options);
  }

  private async waitForProcessingResult(
    options: WaitForProcessingOptions,
    releaseOnRetry = false,
    releaseWithoutToken = false
  ): Promise<ProcessingComplete | ManagedProcessingComplete> {
    if (
      options.recordingId &&
      (options.recordingId === this.localRecordingId ||
        this.localOutcomes.has(options.recordingId))
    )
      throw new Error(
        'Use stopLocalRecording to await standalone finalization'
      );
    if (!!options.recordingId === !!options.sessionId)
      throw new Error('Exactly one of recordingId or sessionId is required');
    const timeoutMs = options.timeoutMs ?? 900_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new Error('timeoutMs must be positive');
    const key = options.recordingId
      ? `recording:${options.recordingId}`
      : `session:${options.sessionId}`;
    if (!options.recordingId && !options.sessionId)
      throw new Error('recordingId or sessionId is required');
    await this.ensureInitialized();
    return new Promise((resolve, reject) => {
      let graceTimer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(graceTimer);
        this.processing.off('change', check);
        this.processing.off('exit', exited);
      };
      const check = () => {
        const outcome = this.outcomes.get(key);
        if (!outcome) {
          if (
            releaseOnRetry &&
            (options.recordingId
              ? this.retryingRecordings.has(options.recordingId) ||
                !this.pendingRecordings.has(options.recordingId)
              : [...this.recordingSessions].some(
                  ([id, session]) =>
                    session === options.sessionId &&
                    this.retryingRecordings.has(id)
                ))
          ) {
            cleanup();
            reject(new DeliveryRetryingError());
            return;
          }
          if (!releaseWithoutToken) return;
          const deadline = Math.min(
            ...[...this.tokenDeadlines]
              .filter(([id]) =>
                options.recordingId
                  ? id === options.recordingId
                  : this.recordingSessions.get(id) === options.sessionId
              )
              .map(([, at]) => at)
          );
          clearTimeout(graceTimer);
          if (deadline <= Date.now()) {
            cleanup();
            reject(new Error('no recorder token was supplied'));
          } else if (deadline !== Infinity) {
            graceTimer = setTimeout(check, deadline - Date.now());
          }
          return;
        }
        cleanup();
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome);
      };
      const exited = () => {
        cleanup();
        reject(
          new Error(
            'Recorder exited before processing completed; recover retained jobs'
          )
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new DeliveryTimeoutError(
            'Processing timed out; recorder remains running and jobs can be recovered'
          )
        );
      }, timeoutMs);
      this.processing.on('change', check);
      this.processing.on('exit', exited);
      check();
    });
  }

  /** Active recording notices. Subscribe to recording-notice for subsequent changes. */
  public async getNotices(): Promise<RecordingNotices> {
    await this.ensureInitialized();
    return this.binaryManager.sendCommand<RecordingNotices>('getNotices');
  }

  /** Discover native window capabilities, including portal-specific Linux support. */
  public async getWindows(): Promise<AvailableWindows> {
    if (!['darwin', 'win32', 'linux'].includes(process.platform))
      return {
        supported: false,
        supportsSwitchWindow: false,
        supportsDeferredWindow: false,
        supportsPlaceholder: false,
        supportsSetWindowEnabled: false,
        supportsAddWindowMidRecording: false,
        windows: [],
      };
    await this.ensureInitialized();
    return this.binaryManager.sendCommand<AvailableWindows>('getWindows');
  }

  /** Replace the selected window without resetting the recording timeline. */
  public async switchWindow(
    options: SwitchWindowOptions
  ): Promise<{ channelId: string }> {
    return this.serializeCapture(async () => {
      if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
      if (!options.channelId?.startsWith('window:'))
        throw new Error('A discovered window channelId is required');
      await this.ensureInitialized();
      return this.binaryManager.sendCommand('switchWindow', { ...options });
    });
  }

  /** Off replaces private video with gray frames; unlike pause, it does not freeze the last picture. */
  public async setWindowEnabled(
    options: SetWindowEnabledOptions
  ): Promise<WindowEnabledResult> {
    return this.serializeCapture(async () => {
      if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
      if (typeof options.enabled !== 'boolean')
        throw new Error('enabled must be a boolean');
      await this.ensureInitialized();
      return this.binaryManager.sendCommand('setWindowEnabled', { ...options });
    });
  }

  /** Legacy tokenless capture; rejected by managed artifacts. Use startRecording instead. */
  public startLocalRecording(
    options: StartLocalRecordingOptions
  ): Promise<LocalRecordingStarted> {
    return this.serializeCapture(async () => {
      if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
      this.assertIdle();
      if (process.platform !== 'darwin')
        throw new Error('Standalone capture is supported on macOS only');
      const channels = options.channels;
      if (
        !Array.isArray(channels) ||
        channels.filter(ch => ch.type === 'video').length !== 1
      ) {
        throw new Error('Select exactly one display or window video channel');
      }
      if (
        channels.some(ch =>
          ch.type === 'video'
            ? !/^(screen|display:[0-9]+|window:[^:]+)$/.test(ch.channelId)
            : ch.type !== 'audio' ||
              !['mic:default', 'system_audio:default'].includes(ch.channelId)
        )
      ) {
        throw new Error(
          'Unsupported local capture channel; select a display/window and default audio sources'
        );
      }
      if ((await this.getCapabilities()).managedDeferredRecording)
        throw new Error(
          'Tokenless local capture is unavailable in this build; use startRecording with owner, collectionId and uploadToken'
        );
      const capabilities = await this.getWindows();
      if (!capabilities.supportsDeferredWindow)
        throw new CaptureCommandError({
          code: 'DEFERRED_TARGET_UNSUPPORTED',
          message:
            'Install the window-capable recorder artifact before starting standalone capture',
        });
      const started =
        await this.binaryManager.sendCommand<LocalRecordingStarted>(
          'startRecording',
          {
            mode: 'deferred',
            channels: channels.map(ch => ({
              channel_id: ch.channelId,
              type: ch.type,
            })),
          },
          310_000
        );
      this.currentSessionId = null;
      this.stopRejected = false;
      this.localRecordingId = started.recordingId;
      return started;
    });
  }

  /** Finalize the MP4 and return its paths, including when ready arrives before the command reply. */
  public stopLocalRecording(): Promise<LocalRecordingResult> {
    return this.serializeCapture(async () => {
      const id = this.localRecordingId;
      if (!id) throw new Error('No standalone recording is active');
      try {
        await this.binaryManager.sendCommand('stopRecording', {}, 155_000);
      } catch (error) {
        if (
          error instanceof CaptureCommandError &&
          error.code === 'FINALIZE_FAILED'
        )
          this.localRecordingId = null;
        throw error;
      }
      this.localRecordingId = null;
      return this.waitForLocalFinalization(id);
    });
  }

  private waitForLocalFinalization(id: string): Promise<LocalRecordingResult> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.processing.off('local-change', check);
        this.processing.off('exit', exited);
      };
      const check = () => {
        const result = this.localOutcomes.get(id);
        if (!result) return;
        cleanup();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const exited = () => {
        cleanup();
        reject(
          new Error('Recorder exited before local finalization completed')
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error('Local finalization timed out; inspect retained output')
        );
      }, 155_000);
      this.processing.on('local-change', check);
      this.processing.on('exit', exited);
      check();
    });
  }

  /** Read audio activity without initializing the recorder or starting capture. */
  public async getAudioActivity(): Promise<AudioActivity> {
    if (this.suspending) throw new Error('CaptureClient is suspending');
    await this.binaryManager.start({}, false);
    return this.binaryManager.sendCommand<AudioActivity>('getAudioActivity');
  }

  /** Read holders; the first call opts in to native collection and warms up. */
  public async getMicHolders(): Promise<MicHolders> {
    if (this.suspending) throw new Error('CaptureClient is suspending');
    await this.binaryManager.start({}, false);
    return this.binaryManager.sendCommand<MicHolders>('getMicHolders');
  }

  /**
   * Read current OS permission without opening the permission dialog. `undetermined` means the
   * user has not answered, or the OS does not say.
   */
  public async getPermissionStatus(
    kind: PermissionTypeValue
  ): Promise<PermissionStatusValue> {
    if (!Object.values(PermissionType).includes(kind))
      throw new Error('Invalid permission type');
    await this.ensureInitialized();
    const { status } = await this.binaryManager.sendCommand<{
      status: string;
    }>('getPermissionStatus', { permission: kind }, PERMISSION_TIMEOUT);
    // The recorder also says 'notDetermined' and 'unknown'.
    return status === PermissionStatus.granted ||
      status === PermissionStatus.denied ||
      status === PermissionStatus.restricted
      ? status
      : PermissionStatus.undetermined;
  }

  /**
   * Request a system permission
   * @param kind - The type of permission to request
   * @returns The permission status. `granted` does not prove the user has answered. From 0.5.0
   * it is `undetermined` until they do.
   */
  public async requestPermission(
    kind: PermissionTypeValue
  ): Promise<PermissionStatusValue> {
    await this.ensureInitialized();

    // Validate permission type
    const validPermissions = Object.values(PermissionType);
    if (!validPermissions.includes(kind)) {
      throw new Error(
        `Invalid permission type: ${kind}. Valid types: ${validPermissions.join(
          ', '
        )}`
      );
    }

    const result = await this.binaryManager.sendCommand<
      Record<string, unknown>
    >('requestPermission', { permission: kind }, PERMISSION_TIMEOUT);

    // The recorder replies { requested: true } whether the user allowed, refused
    // or has not answered, so read the real outcome from its status check.
    if (result.requested === true) {
      const status = await this.getPermissionStatus(kind);
      if (status !== PermissionStatus.undetermined) return status;
      deprecate(
        "requestPermission() returned 'granted' although access is not granted yet. " +
          "From videodb 0.5.0 it returns 'undetermined' here. " +
          'Call getPermissionStatus() to check.'
      );
      return PermissionStatus.granted;
    }

    const status =
      (result.status as PermissionStatusValue) ??
      (result.permission_status as PermissionStatusValue);

    if (!status) {
      console.warn(
        'VideoDB Capture: Unexpected requestPermission response:',
        result
      );
      return PermissionStatus.undetermined;
    }

    return status;
  }

  /**
   * List available capture channels grouped by type
   *
   * Returns a Channels object with mics, displays, and systemAudio properties.
   * Each property is a ChannelList with a `.default` property to get the first channel.
   *
   * @returns Channels object with grouped channels that support pause/resume
   *
   * @example
   * ```typescript
   * const channels = await client.listChannels();
   *
   * // Access default channels
   * const defaultMic = channels.mics.default;
   * const defaultDisplay = channels.displays.default;
   *
   * // Pause/resume individual channels
   * await channels.mics.default?.pause();
   * await channels.mics.default?.resume();
   *
   * // Iterate over all mics
   * for (const mic of channels.mics) {
   *   console.log(mic.name);
   * }
   * ```
   */
  public async listChannels(): Promise<Channels> {
    await this.ensureInitialized();

    const result = await this.binaryManager.sendCommand<{
      channels: Array<Record<string, unknown>>;
    }>('getChannels', {});

    const rawChannels = result.channels.map(channel => {
      const channelId = channel.channel_id as string;
      return {
        channelId,
        type: channel.type as 'audio' | 'video',
        name: (channel.name ?? channel.channel_name ?? 'Unknown') as string,
        isDefault: channel.is_default as boolean | undefined,
      };
    });

    return groupChannels(rawChannels, this);
  }

  /**
   * Start capture session
   * @param config - Capture session configuration (sessionId is required)
   */
  public startSession(
    config: StartCaptureSessionClientConfig
  ): Promise<CaptureSessionStarted> {
    return this.serializeCapture(
      () => this.startSessionInternal(config),
      'session'
    );
  }

  private async startSessionInternal(
    config: StartCaptureSessionClientConfig
  ): Promise<CaptureSessionStarted> {
    this.assertIdle();
    if (!this.sessionToken)
      throw new Error('sessionToken is required for session-backed capture');
    await this.ensureInitialized();

    // Validate configuration
    if (!config.sessionId) {
      throw new Error('sessionId is required');
    }

    if (!config.channels || !Array.isArray(config.channels)) {
      throw new Error('channels array is required');
    }

    if (config.channels.length === 0) {
      throw new Error('channels array cannot be empty');
    }

    if (this.shuttingDown) throw new Error('CaptureClient is shutting down');

    const channels = config.channels.map(channel => ({
      channel_id:
        (channel as { channel_id?: string }).channel_id ?? channel.channelId,
      type: channel.type,
      store: channel.store ?? true,
      is_primary: channel.isPrimary ?? false,
    }));

    if (channels.some(ch => !ch.channel_id)) {
      throw new Error('channels must include channelId for each channel');
    }

    if (config.channels.some(channel => channel.store == null))
      deprecate(
        'startSession() stores a channel that does not set store. ' +
          'From videodb 0.5.0 the default is false. ' +
          'Set store: true to keep the recording.'
      );

    this.currentSessionId = config.sessionId;
    this.stopRejected = false;
    // All pinned platforms support live + local, including audio-only.
    // No localRecording capability is emitted by these binaries.
    if (
      process.platform === 'win32' ||
      process.platform === 'linux' ||
      (process.platform === 'darwin' &&
        (config.channels.some(ch => ch.type === 'video') ||
          this.binaryManager.capabilities?.managedDeferredRecording === true))
    ) {
      this.pendingSessions.add(config.sessionId);
      this.outcomes.delete(`session:${config.sessionId}`);
    }

    const primaryVideo =
      channels.find(ch => ch.is_primary && ch.type === 'video') ||
      channels.find(ch => ch.type === 'video');

    let started: CaptureSessionStarted;
    try {
      started = await this.sendStartCommand<CaptureSessionStarted>({
        uploadToken: this.sessionToken,
        sessionId: config.sessionId,
        ...(config.resolution === undefined
          ? {}
          : { resolution: config.resolution }),
        channels,
        ...(primaryVideo
          ? { primary_video_channel_id: primaryVideo.channel_id }
          : {}),
      });
    } catch (error) {
      this.currentSessionId = null;
      this.pendingSessions.delete(config.sessionId);
      throw error;
    }
    // Recorders before 0.3.11 send no delivery and deliver every session.
    const delivery = started?.delivery ?? 'recorder';
    if (delivery !== 'recorder') {
      this.pendingSessions.delete(config.sessionId);
      this.outcomes.set(
        `session:${config.sessionId}`,
        new Error(
          `Nothing to wait for in session ${config.sessionId}: ` +
            (delivery === 'none'
              ? 'no channel has store: true, so no recording is kept'
              : 'the server keeps its recording, so export the session instead')
        )
      );
      this.processing.emit('change');
    }
    return started;
  }

  /**
   * Stop the current capture session
   */
  public stopSession(): Promise<void> {
    return this.stopCapture('session', startSettled =>
      this.stopSessionInternal(startSettled)
    );
  }

  private async stopSessionInternal(
    startSettled?: Promise<unknown>
  ): Promise<void> {
    if (this.managedRecordingId)
      throw new Error('Use stopRecording for managed capture');
    if (this.localRecordingId)
      throw new Error('Use stopLocalRecording for standalone capture');
    if (!this.isInitialized) {
      return;
    }

    if (!this.currentSessionId) {
      // No active session, but try to stop anyway
      await this.binaryManager.sendCommand(
        'stopRecording',
        { sessionId: 'current' },
        155_000
      );
      return;
    }

    try {
      await this.sendStop(
        { sessionId: this.currentSessionId },
        155_000,
        startSettled
      );
    } catch (error) {
      if (error instanceof CaptureCommandError) this.stopRejected = true;
      throw error;
    }

    this.currentSessionId = null;
  }

  /**
   * Pause specific tracks
   * @param tracks - Track names or channel IDs supplied at start (channel IDs require 0.3.6+)
   */
  public pauseTracks(tracks: TrackSelector[]): Promise<void> {
    return this.serializeCapture(() => this.pauseTracksInternal(tracks));
  }

  private async pauseTracksInternal(tracks: TrackSelector[]): Promise<void> {
    if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
    if (!this.isInitialized) {
      throw new Error('CaptureClient not initialized');
    }

    if (!tracks || !Array.isArray(tracks)) {
      throw new Error('tracks must be an array');
    }

    if (tracks.length === 0) {
      throw new Error('tracks array cannot be empty');
    }

    const validTracks = ['mic', 'system_audio', 'screen'];
    const invalidTracks = tracks.filter(
      t =>
        typeof t !== 'string' ||
        (!validTracks.includes(t) && !/^[^:\s]+:[^\s]+$/.test(t))
    );
    if (invalidTracks.length > 0) {
      throw new Error(
        `Invalid track(s): ${invalidTracks.join(
          ', '
        )}. Use track names (${validTracks.join(', ')}) or channel IDs supplied at start`
      );
    }

    await this.binaryManager.sendCommand('pauseTracks', { tracks });
  }

  /**
   * Resume specific tracks
   * @param tracks - Track names or channel IDs supplied at start (channel IDs require 0.3.6+)
   */
  public resumeTracks(tracks: TrackSelector[]): Promise<void> {
    return this.serializeCapture(() => this.resumeTracksInternal(tracks));
  }

  private async resumeTracksInternal(tracks: TrackSelector[]): Promise<void> {
    if (this.shuttingDown) throw new Error('CaptureClient is shutting down');
    if (!this.isInitialized) {
      throw new Error('CaptureClient not initialized');
    }

    if (!tracks || !Array.isArray(tracks)) {
      throw new Error('tracks must be an array');
    }

    if (tracks.length === 0) {
      throw new Error('tracks array cannot be empty');
    }

    const validTracks = ['mic', 'system_audio', 'screen'];
    const invalidTracks = tracks.filter(
      t =>
        typeof t !== 'string' ||
        (!validTracks.includes(t) && !/^[^:\s]+:[^\s]+$/.test(t))
    );
    if (invalidTracks.length > 0) {
      throw new Error(
        `Invalid track(s): ${invalidTracks.join(
          ', '
        )}. Use track names (${validTracks.join(', ')}) or channel IDs supplied at start`
      );
    }

    await this.binaryManager.sendCommand('resumeTracks', { tracks });
  }

  /**
   * Stop capture, wait for delivery, then stop the recorder. If delivery fails or times out, the
   * default issues a DeprecationWarning and still stops the recorder. See
   * {@link CaptureShutdownOptions.waitForProcessing}.
   */
  public async shutdown(options: CaptureShutdownOptions = {}): Promise<void> {
    const { waitForProcessing, timeoutMs } = options;
    const lenient = waitForProcessing === undefined;
    if (this.shuttingDown && !lenient)
      throw new Error('Shutdown already in progress');
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    )
      throw new Error('timeoutMs must be positive');
    this.shuttingDown = true;
    const closing = this.closing.then(() =>
      this.close(waitForProcessing !== false, timeoutMs, lenient)
    );
    this.closing = closing.catch(() => {});
    const [failure] = await closing;
    if (!failure) return;
    console.warn(
      'VideoDB Capture: Recorder stopped before delivery was confirmed:',
      failure instanceof CaptureCommandError ? failure.reason : failure.message
    );
    deprecate(
      'shutdown() stopped the recorder before delivery was confirmed. ' +
        'From videodb 0.5.0 it rejects here and leaves the recorder running. ' +
        'Pass waitForProcessing: true for that now, or false to not wait.'
    );
  }

  /** Returns the failures a lenient shutdown carried on after. */
  private async close(
    wait: boolean,
    timeoutMs: number | undefined,
    lenient: boolean
  ): Promise<Error[]> {
    const failures: Error[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (error) {
        if (error instanceof DeliveryRetryingError) return;
        if (!lenient) throw error;
        failures.push(error as Error);
      }
    };
    // One recording that fails must not cost the others their delivery.
    const deliver = async (target: WaitForProcessingOptions) => {
      if (
        failures.length &&
        (!this.isInitialized ||
          failures.some(e => e instanceof DeliveryTimeoutError))
      )
        return;
      await attempt(() =>
        this.waitForProcessingResult({ ...target, timeoutMs }, true, lenient)
      );
    };
    this.shuttingDown = true;
    try {
      const starting = this.startingCapture;
      // A live start can take minutes, so stop it instead of waiting for it.
      if (
        starting &&
        (await starting.sent) &&
        starting === this.startingCapture &&
        !this.stoppingCapture
      )
        await attempt(async () => {
          try {
            await (starting.mode === 'managed'
              ? this.stopRecording()
              : this.stopSession());
          } catch (error) {
            await this.captureOperations;
            // Otherwise the start failed by itself and left nothing to stop.
            if (this.isCapturing) throw error;
          }
        });
      await this.captureOperations;
      await this.listingOperations;
      if (this.initialization) await attempt(() => this.initialization!);
      if (!this.isInitialized) {
        await attempt(() => this.binaryManager.stop());
        return failures;
      }
      if (this.localRecordingId) await attempt(() => this.stopLocalRecording());
      if (this.managedRecordingId) await attempt(() => this.stopRecording());
      if (wait) {
        if (this.currentSessionId && !this.stopRejected)
          await attempt(() => this.stopSession());
        for (const sessionId of this.pendingSessions)
          await deliver({ sessionId });
        // Retained delayed jobs resume on the next owner-scoped listing.
        for (const recordingId of this.pendingRecordings)
          await deliver({ recordingId });
      }
      this.suspending = true;
      this.lifecycleGeneration++;
      await attempt(() => this.binaryManager.stop());
      this.isInitialized = false;
      this.currentSessionId = null;
      this.pendingSessions.clear();
      this.pendingRecordings.clear();
      return failures;
    } finally {
      this.shuttingDown = false;
      this.suspending = false;
    }
  }

  /**
   * Check if the capture client is initialized
   */
  public get initialized(): boolean {
    return this.isInitialized;
  }

  /**
   * Check if a capture is currently active
   */
  public get isCapturing(): boolean {
    return (
      this.currentSessionId !== null ||
      this.localRecordingId !== null ||
      this.managedRecordingId !== null
    );
  }
}
