# Deferred recording migration

SDK `0.4.3` selects capture binary `0.3.10` for macOS 13+, Windows x64 and Linux x64. This is a breaking change from `0.3.3-window.1`.

`startLocalRecording()` is rejected by the new artifact. Tokenless local-only recording and local file paths are no longer its supported contract. Use `startRecording({owner, collectionId, uploadToken, channels})`; it authorizes a deferred server session before capture, without creating RTStreams. Connectivity is required at start. Stop automatically queues delivery.

On your trusted backend, `connect({apiKey, baseUrl}).generateRecorderToken({collectionId, userId, expiresIn})` returns `{token, collectionId}`. Pass the resolved collection ID and token to the app. Keep API keys on the backend. Always mint a fresh token when the SDK provider requests `forceRefresh:true`.

```js
const {CaptureClient} = require('videodb/capture');
const client = new CaptureClient({
  apiUrl: 'https://api.dev.videodb.io',
  getRecorderToken: async ({owner, collectionId}) =>
    (await yourAuthenticatedBackend.getFreshRecorderToken({owner, collectionId})).token,
});
client.on('error', event => console.error(event.type));
client.on('recording-failed', event => showFailure(event.errorCode));
client.on('processing-failed', event => {
  if (event.retrying) showDeliveryDelayed(event.recordingId);
  else showFailure(event.errorCode);
});
client.on('recording-token-error', () => showAuthenticationRequired());
if (!(await client.getCapabilities()).managedDeferredRecording) throw new Error('Update recorder');
const retained = await client.listRecordings({owner}); // Resumes retained delivery via the token provider.
showRetainedRecordings(retained);
const {windows} = await client.getWindows();
const selected = await showYourWindowPicker(windows);
const authorization = await yourAuthenticatedBackend.getFreshRecorderToken({owner, collectionId});
const {recordingId} = await client.startRecording({
  owner, collectionId: authorization.collectionId, uploadToken: authorization.token,
  channels: [
    {channelId: selected.channelId, type: 'video'},
    {channelId: 'system_audio:default', type: 'audio'},
  ],
});
// Later, when the user stops:
await client.stopRecording(); // Readiness, not upload completion.
const {result} = await client.waitForProcessing({recordingId});
showVideo(result.videoId);
await client.shutdown();
```

Picker/backend/UI functions in the example are supplied by the host application. Window discovery returns metadata directly, without thumbnails; refresh tokens after a recorder restart. `switchWindow`, `setWindowEnabled`, pause/resume and window events retain their existing interfaces. Off produces gray video; pause freezes the last picture. `window:none` begins with gray video until selection.

After restart, call `listRecordings({owner})` once initialized. It adopts owner-scoped ready/uploaded/processing jobs and the binary requests fresh authorization (at most once a minute per retained recording). With `getRecorderToken`, delivery resumes automatically. Without a provider, handle `recording-token-needed` and call `relayRecording({recordingId, owner, uploadToken})`. Await `waitForProcessing({recordingId})` for the video result. Listing never restarts capture. For an `authorizing` receipt after a lost start reply, pass its `recordingId` to `startRecording` with the same owner/collection and fresh authorization. Never restart capture automatically. Inspect `errorCode`, `stage` and `retryable` before retrying failed/uncertain jobs. `discardRecording` has been removed: the native command was withdrawn. Remove discard controls from host applications.

Managed events are `recording-started`, `recording-ready`, `recording-failed`, `recording-token-needed`, `processing-progress`, `processing-complete`, and `processing-failed`. Managed results contain recording identity and video results, not local paths. They differ from legacy live-session events: discriminate using `owner` or `sessionId`. `listLocalRecordings()` remains the legacy live-session API.

Shutdown defaults to stopping active capture and waiting for delivery. Jobs reporting `retrying:true` are retained for the next owner-scoped listing so a long retry does not block shutdown; shutdown does not claim those jobs completed. `shutdown({waitForProcessing:false})` finalizes capture and suspends waiting for explicit recovery. Timeouts reject without claiming successful delivery.

`processing-progress` carries `{recordingId, owner, percent, etaSeconds}`. Percent is an estimate from 0–99; ETA is `number | null`. Neither 99% nor an expired ETA means success: wait for `processing-complete`. The SDK forwards native values without inventing stages, file details, or completion. `listRecordings()` may include `progress: {percent, etaSeconds}` while the current process is delivering a recording; it can be absent after restart until delivery resumes.

`recording-ready` and each recording-list entry include `partial: boolean` and `partialReason: string | null`. A recovered or interrupted recording can still be delivered successfully with `partial: true`; show that distinction in the UI. `recording-ready` has no progress snapshot. Completion payloads keep their existing shape; use readiness/history for partial status.

```js
client.on('processing-progress', ({recordingId, percent, etaSeconds}) => {
  updateProcessingIndicator(recordingId, percent, etaSeconds); // Host UI function.
});
client.on('recording-ready', ({recordingId, partial, partialReason}) => {
  if (partial) showPartialRecordingNotice(recordingId, partialReason);
});
```

The SDK acceptance test uses **dev** with explicit `baseUrl` and `apiUrl`; `dev: true` selects a mock binary, not the dev API. Production SDK verification is a separate release gate.

The reproduced microphone-stop deadlock is fixed in this artifact. Microphone plus system-audio capture is covered by the opt-in acceptance test.

**Release limitations:** USB/Bluetooth device switching and sleep/wake remain separate validation gates. The macOS binaries are ad-hoc signed, not notarized. Physical Intel and oldest-supported macOS capture remain unverified; x64 checks use Rosetta. Windows x64 selects `0.3.9`, an unsigned build supporting managed deferred recording, window capture and live + local including audio-only. Window capture requires Windows 10 build 19041 or newer. The recorder team reports Windows Server 2022 / NVIDIA T4 validation and a clean Windows 11 CPU-only check without the Visual C++ runtime installed; Intel/AMD laptop capture and real microphone/AEC remain unverified. Updating this SDK does not update an app's installed dependency automatically.

The opt-in dev acceptance test is `npm run test:capture:managed` with a backend-only `VIDEO_DB_API_KEY`. Pass `-- --with-mic` to include the microphone, or `-- --screen-only` to verify video without selected audio. Screen-only recording has a native silent audio track for ingestion. It uses explicit `baseUrl`/`apiUrl`, captures five seconds of selected audio, checks stop/finalization against a 30-second limit, checks progress events and partial fields, tests an expired token, restart recovery, fresh authorization, ingestion, repeated relay and payload privacy. The older `test:capture:offline` belongs to the previous tokenless artifact and is not an acceptance test for this release.

`processing-failed` and legacy `recording-relay-failed` carry `retrying?: boolean`. When true, delivery continues and `waitForProcessing()` stays open until completion, final failure, or its timeout. `retryable` alone does not mean a worker is still running. During retry waits ETA is unknown (`null`). Managed delivery can retry for up to 24 hours; choose the processing timeout for your application.

Managed token refresh limits apply to consecutive attempts without delivery progress. Measured sending/server progress resets the count, allowing later token expirations during long deliveries. Relay acceptance alone does not reset it, and returning a previously supplied token is rejected.

`stopRecording({timeoutMs})` permits a custom finalization budget. A stop sent while a start is still pending is sent at once; its budget starts when the start settles, and if the stop cancels the start before capture begins it returns `{status: 'cancelled'}` with nothing to deliver. Its default is at least 155 seconds, increasing to one quarter of elapsed capture time plus 30 seconds for long recordings. A timeout leaves finalization running. A later `recording-ready` event clears capture state, permitting the next recording; it still does not mean processing is complete.

Audio-only recording accepts audio-only channels, such as `[{channelId: "mic:default", type: "audio"}]`, optionally with `system_audio:default`. No video channel or window selection is required. The binary supplies a black picture for ingestion; the result remains a video. Empty selections and multiple video sources remain invalid. Use `--audio-only` with the acceptance test to verify this flow.

Windows preview.3 stores recordings under `%LOCALAPPDATA%\videodb-recorder`, rather than roaming AppData. Automatic migration of preview.2 pending jobs is not provided: finish their delivery using preview.2 before upgrading. Keep old pending data if recovery is still required.

`startRecording` and `startSession` accept `resolution: '720p' | '1080p'` (default `'720p'`). Displays keep their aspect ratio; windows use a 16:9 canvas. Audio-only output is unaffected.

Register `recording-notice` before starting; call `getNotices()` to read `{notices}` for active conditions. Each event includes `code`, `severity`, `active`, `recordingId`, and optional `sessionId`, `source`, `minutesLeft`, `minutesIdle`. Handle activation and clearing, and ignore unknown codes.

```js
client.on('recording-notice', notice => {
  switch (notice.code) {
    case 'LOW_STORAGE':
    case 'STORAGE_STOPPED':
    case 'MIC_SILENT':
    case 'AUDIO_IDLE':
      updateNotice(notice); // Host UI: remove it when active is false.
      break;
  }
});
const {notices} = await client.getNotices();
```

Native rejections preserve `CaptureCommandError.code`: `INSUFFICIENT_STORAGE` means capture did not start; `INVALID_RESOLUTION` means choose 720p or 1080p. Capture binary 0.3.10 allows several recorder processes under one OS account and no longer sends `INSTANCE_ALREADY_RUNNING` or `INSTANCE_LOCK_UNAVAILABLE`. Older binaries still do; the SDK rejects initialization with them, forwards them on `error`, and does not restart in a loop. Pass a stable `clientName` so recovery finds your recordings. A live `local-recording-ready` or history entry exposes duration and partial status, without local paths or media metadata. The older tokenless result type remains only for legacy adapters.

Linux x64 requires Ubuntu 22.04 or newer, PipeWire (`libpipewire-0.3.so.0`) and xdg-desktop-portal with a ScreenCast backend. Linux ARM64 is not included. Binary 0.3.5 adds microphone-aware meeting detection and `meeting-ended`; events are forwarded by the SDK.

### 0.3.6 instant start

A successful start and `recording-started` with `live: "connecting"` mean local capture is running, not that live streams are available. Register `recording-live` before starting and wait for its `{sessionId, recordingId, streams}` payload before consuming live streams. `LIVE_UNAVAILABLE` is a warning notice: local recording continues and is delivered. The SDK forwards both events. All currently pinned platforms use 0.3.9; inspect advertised capabilities when using an older or custom binary.

### Public 0.3.6 interfaces

`getCapabilities()` exposes `resolutions`, `recordingNotices` and `instantStart` when the binary advertises them. These fields are optional: absence on older binaries is not proof that a feature is unavailable. `managedDeferredRecording` remains a boolean. The SDK does not infer capabilities from version numbers.

`startSession()` now returns `CaptureSessionStarted` with `sessionId`, `status`, and optional `recordingId`. Existing callers can still simply await and ignore the result. TypeScript code explicitly requiring `Promise<void>` must update its annotation or await the call in a wrapper. The returned recording ID can be used with delivery APIs; start acknowledgement does not mean live streams are ready.

```ts
client.on('recording-live', ({sessionId, recordingId, streams}) => {
  // Live streams are now ready for this session.
});
const started = await client.startSession({sessionId, channels});
// started.recordingId is available on 0.3.6, optional on older binaries.
await client.pauseTracks(['display:1', 'mic:default']);
await client.resumeTracks(['display:1', 'mic:default']);
```

For 0.3.6, pause/resume accepts channel IDs supplied at start, as well as legacy `screen`, `mic`, `system_audio` names. The binary validates that the recording selected the requested channel and its native errors are preserved. Use legacy track names for older binaries. Existing `Channel.pause()` / `resume()` helpers retain those legacy names for compatibility.

`live: false` belongs on authorized deferred `startRecording({owner, collectionId, uploadToken, channels, live: false})`, not `startSession()`. The SDK also sends `mode: 'deferred'` so the established deferred path works on older binaries. It rejects `live: true` on this method; use `startSession()` for session-backed live capture. No tokenless recording path is introduced.

### Linux deferred capture

Linux x64 0.3.6 supports authorized `startRecording()` (including `live: false`) when `getCapabilities().managedDeferredRecording` is true. Use a selected display and/or supported audio channels. Stop acknowledges finalization; wait for processing completion before treating delivery as successful. The SDK forwards Linux `getWindows()` to the native recorder. Inspect `supported` and the returned mode capabilities; desktop-portal capture does not imply macOS/Windows window-picker parity.

### Earlier Windows rebuild validation

Windows rebuild 2 fixes stop crashes and timeouts, quiet system-audio delivery, microphone buffering, and recorder lifetime races. The recorder team tested it on a Windows VM with Remote Desktop audio; physical microphones, speakers, Bluetooth, sleep and lid-close behavior remain unverified. This describes the earlier `0.3.4-windows.2` artifact; the current SDK selects `0.3.9`.
