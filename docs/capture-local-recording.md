# Local recording, tokens, and recovery

Node SDK 0.4.3 uses capture binary 0.3.10 on macOS, Windows and Linux for the live + local recording lifecycle through `videodb/capture`. For deferred recording without RTStreams, use the [migration guide](capture-offline.md).

- `listLocalRecordings(): Promise<LocalRecording[]>` returns durable jobs for the configured API environment, including their `recordingId`, `sessionId`, `stage`, duration, partial status, and result. It does not itself relay jobs. Initialization can emit token requests for retained jobs, invoking a configured provider.
- `relayRecording({ recordingId, uploadToken })` resolves with `{ recordingId, status: 'accepted' }`. Acceptance is not upload or ingestion completion.
- `waitForProcessing({ recordingId, timeoutMs })` (or `{ sessionId, timeoutMs }`) waits for `processing-complete`. It also handles completion that arrived before the call. Final failures, process exit, and timeout reject. Failures with `retrying: true` keep the wait open. The default timeout is 15 minutes. A session target is useful immediately after stop, before finalization supplies a recording ID.
- `shutdown()` stops active capture, waits for tracked local processing, then shuts down the process. On terminal processing failure/timeout it rejects and leaves the recorder running. Delayed retries remain available for recovery instead of blocking shutdown. `shutdown({ waitForProcessing: false })` explicitly suspends pending work for later recovery. Do not treat `stopSession()` or `recording-complete` as ingestion completion.

The client forwards `recording-notice`, `processing-progress`, `local-recording-ready`, `recording-token-needed`, `processing-complete`, `local-recording-failed`, and `recording-relay-failed`. It emits `recording-token-error` when automatic token acquisition/submission fails. Native `recording-started` and `recording-complete` also retain the SDK's `recording:started` / `recording:stopped` aliases.

## Partial recordings

Recorder 0.3.9 preserves full audio through stop when a video format change affects decoding. Such recordings have `partial: true` and `partialReason: "video_format_changed"`, with video held at the last good picture; this no longer means the recording failed. `video_dropout` and `writer_failed` are additional partial reasons in the final build. Preserve unknown reason strings. Partial media is distinct from delivery failure; wait for `processing-complete` to confirm ingestion. Legacy audio-only failures use the existing `recording-relay-failed` and `processing-failed` events with `RECONCILIATION_REQUIRED` or `DELIVERY_INTERRUPTED`.

## Microphone-only permissions

With recorder 0.3.8, a microphone-only flow does not need to request Screen Recording on macOS or obtain a saved screen-share grant on Linux. macOS system audio still needs Screen Recording. Without that permission, macOS microphone-only capture has no echo cancellation. Windows behavior is unchanged.

## Application identity

Pass `clientName: "call-md"` when constructing Call.md's `CaptureClient`. The SDK forwards it to recorder initialization, including after restart. Omit it to use the recorder default identity. Recorder 0.3.7 sends this name only on VideoDB API requests, never storage uploads.

## Fresh tokens

Supply `getRecorderToken` to handle native token requests automatically. Every invocation receives `{ recordingId, sessionId, forceRefresh: true }`. Issue a new token for the session's owning user; bypass any cached session token. `conn.generateClientToken(expiresIn, userId)` now supports that user identity without changing the existing one-argument signature.

The provider may return `null` for retained sessions the current user does not own. Never authorize a recording solely because it exists on disk: validate session ownership on the backend. The SDK does not persist tokens, rejects a repeated token for the same recording, and limits automatic submissions to three per recording (`maxTokenRefreshAttempts`). Provider exceptions are replaced by a credential-free error. After a failed automatic attempt, fix authorization and explicitly call `relayRecording` with a fresh token. A provider should have its own HTTP timeout.

Choose automatic relay through the provider or manual relay in a `recording-token-needed` listener. Do not do both for the same event.

## Minimal Node example (trusted backend/dev harness)

This example holds an API key and therefore belongs in a trusted Node process. A desktop app should replace token generation with an authenticated request to its backend, which verifies session ownership, bypasses caches, and issues a same-user token. Persist the session-to-user mapping in your backend for recovery after an app restart.

```js
const { connect } = require('videodb');
const { CaptureClient } = require('videodb/capture');

const apiUrl = 'https://api.dev.videodb.io';
const conn = connect({ apiKey: process.env.VIDEO_DB_API_KEY, baseUrl: apiUrl });
const userId = 'your-authenticated-user-id';
const collection = await conn.getCollection();
const session = await collection.createCaptureSession({ endUserId: userId });
const ownedSessions = new Set([session.id]); // Restore authorized IDs from your backend.

const client = new CaptureClient({
  apiUrl, // dev:true selects a mock binary, not the development API.
  sessionToken: await conn.generateClientToken(3600, userId),
  getRecorderToken: async ({ sessionId, forceRefresh }) => {
    if (!ownedSessions.has(sessionId)) return null;
    // forceRefresh is always true. Make a new request; never return a cached token.
    return conn.generateClientToken(3600, userId);
  },
});
client.on('error', event => console.error(event.type));
client.on('recording-token-error', event => console.error(event.error));
client.on('processing-complete', event => console.log(event.result.videoId));

const channels = await client.listChannels();
const display = channels.displays.default;
if (!display) throw new Error('No display available');
await client.startSession({
  sessionId: session.id,
  channels: [{ channelId: display.id, type: 'video', store: false, isPrimary: true }],
});
await new Promise(resolve => setTimeout(resolve, 5000));
await client.stopSession();
await client.waitForProcessing({ sessionId: session.id, timeoutMs: 900_000 });
await client.shutdown();
```

Run the body inside an async function in CommonJS. Recording requires the platform capture permissions. The example uses explicit `baseUrl` / `apiUrl` and never enables mock mode.

## Explicit recovery after restart

For manual recovery, create a client **without** a token provider. Restore the authorized session IDs from your backend first. `listLocalRecordings()` does not filter by user, so only resume jobs that backend authorization permits.

```js
const recovery = new CaptureClient({
  apiUrl,
  sessionToken: await conn.generateClientToken(3600, userId),
});
recovery.on('error', event => console.error(event.type));
// Also supply fresh tokens if authorization expires during the resumed upload.
recovery.on('recording-token-needed', event => {
  if (!ownedSessions.has(event.sessionId)) return;
  // This listener handles both startup recovery and subsequent expiry requests.
  void conn.generateClientToken(3600, userId)
    .then(uploadToken => recovery.relayRecording({
      recordingId: event.recordingId, uploadToken,
    }))
    .catch(() => console.error('Recovery token/relay failed; recording retained'));
});
const jobs = await recovery.listLocalRecordings();
for (const job of jobs) {
  if (!ownedSessions.has(job.sessionId)) continue;
  if (['recording', 'finalizing', 'failed', 'complete'].includes(job.stage)) continue;
  // Startup token-needed events above initiate relay; do not submit a duplicate here.
  await recovery.waitForProcessing({ recordingId: job.recordingId });
}
await recovery.shutdown({ waitForProcessing: false });
```

Alternatively, omit the listener and explicitly fetch a fresh token and call `relayRecording` for one selected finalized job; then await `waitForProcessing`. To handle expiry in that manual flow, install the listener before relay. Do not retry incomplete/failed media blindly. Successful ingestion keeps the completion journal but removes owned media; `fileRetained` reports whether cleanup succeeded.

## Verification

`npm test -- --runInBand` runs deterministic tests for token refresh, repeated-token rejection, retry limits, event ordering, recovery, shutdown waits, and command timeouts.

For an opt-in live macOS test, set `VIDEO_DB_API_KEY` to a development API key and run `npm run test:capture:dev`. This captures five seconds of screen, microphone, and system audio and uploads that new recording to `https://api.dev.videodb.io`. It explicitly suspends after finalization, restarts, discovers only its own job, submits a one-second token after expiry, and requires a second token request followed by ingestion completion. A sanitized report is written to the OS temporary directory. Permissions must already be granted. It never relays another user's retained jobs.

For managed deferred recording without RTStreams, see the [migration guide](capture-offline.md). Its owner-scoped history and events differ from the legacy live-session flow above.

## Python correspondence

Python `release-0-5-5` prepares the same capture 0.3.6 lifecycle. Its arguments use
snake_case and timeout seconds; native response and event payload keys remain
camelCase. Python keeps boolean `request_permission()` and async event envelopes;
Node keeps permission status strings and EventEmitter listeners. Use
`getPermissionStatus()` / `get_permission_status()` for precise permission state.
Set channel `store` explicitly when sharing configuration: existing Python Channel
objects default to false. Neither SDK release nor the 0.3.6 Python wheels have
been published as part of this preparation.

## Read-only activity queries (T78)

```ts
const activity = await client.getAudioActivity();
const holders = await client.getMicHolders();
```

Both commands take no parameters and are read-only. They can run before `init`:
the SDK starts the process if needed without sending `init`. The binary always
returns a successful snapshot, including when no recording or detector exists;
ordinary process/transport errors can still propagate. Requires a binary with the
the audio activity and mic holder commands, which capture binary 0.3.9 and later provide.

`getAudioActivity` returns `{recording, mic, systemAudio}`. Each recorded track has
`quietSignalSeconds`, `quietSoundSeconds`, and `paused`. Active durations are
numbers; paused tracks have both durations `null` and `paused: true`. An
unrecorded track is `null`; when not recording, both tracks are `null` and
`recording` is false.

`getMicHolders` returns `{observedAt, available, mic: {apps}, camera: {inUse, apps},
limits}`. `observedAt` is an ISO timestamp or `null`, and `camera.inUse` is a
boolean or `null`. Before init or without a detector, `available` is false,
`observedAt` and `camera.inUse` are null, and app arrays are empty.

The binary does no extra holder collection until `getMicHolders` is first called
in that process. That call opts in and returns `available: false` with
`limits: ["warming_up"]`; a subsequent detector poll fills the snapshot (about
2 seconds, up to 30 seconds during macOS backoff). The SDK does not poll or wait
for availability. `limits` is a string array: known values are `warming_up`,
`mic_unavailable`, `camera_unavailable`, `camera_device_wide`, and
`slow_observation`. Unknown values pass through unchanged. Python preserves
native response keys and returns dictionaries (`null` becomes `None`).
