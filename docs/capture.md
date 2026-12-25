# Capture

Record the screen, microphone and system audio from a desktop app, and get a VideoDB video back.
Use a live session when you need real-time streams. Record without one when you only need the finished video.

## Install and supported platforms

```bash
npm install videodb
```

The install step downloads the capture binary for your platform. SDK 0.4.3 uses capture binary 0.3.11.
Set `VIDEODB_SKIP_CAPTURE_INSTALL=1` to skip the download where you don't record, such as on a server.

| Platform | Requirements |
|---|---|
| macOS | 13 or newer, Apple Silicon or Intel |
| Windows x64 | Window capture needs Windows 10 build 19041 or newer |
| Linux x64 (preview) | Ubuntu 22.04 or newer, PipeWire, and xdg-desktop-portal with a ScreenCast backend |

Linux ARM64 is not supported.

## Record a live session

Create the session and its token on your backend. Keep your API key there and send only the token to the app.

```ts
import { connect } from 'videodb';

const conn = connect({ apiKey: process.env.VIDEO_DB_API_KEY });
const coll = await conn.getCollection();
const session = await coll.createCaptureSession({ endUserId: userId });
const token = await conn.generateClientToken(3600, userId);
// Send session.id and token to the app.
```

Then record in the app:

```ts
import { CaptureClient } from 'videodb/capture';

const client = new CaptureClient({
  sessionToken: token,
  clientName: 'my-app',
  getRecorderToken, // Delivery needs a fresh token after the stop. See "Fresh tokens" below.
});
client.on('error', event => console.error(event.code, event.message));
client.on('recording-live', ({ streams }) => console.log('Live', streams));

await client.requestPermission('microphone');
await client.requestPermission('screen-capture');

const { displays, mics } = await client.listChannels();
const channels = [displays.default, mics.default].flatMap(channel =>
  channel ? [{ channelId: channel.id, type: channel.type, store: true }] : []
);
await client.startSession({ sessionId, channels, resolution: '1080p' });

// Later, when the user stops:
await client.stopSession();
const { result } = await client.waitForProcessing({ sessionId });
console.log(result.videoId);
await client.shutdown();
```

A live session takes one screen or window plus audio, or audio only. Anything else fails with
`LOCAL_CHANNELS_UNSUPPORTED`.

`resolution` is `'720p'` (default) or `'1080p'`.

Pass a stable `clientName` for your app. Recovery only finds recordings made with the same `clientName`.

`requestPermission()` returns `'denied'` when the user refused. In this release it returns `'granted'` while a dialog is
still open. On macOS a refused screen request also returns `'granted'`, because the system doesn't tell the two apart.
Call `getPermissionStatus()` to check. It returns `'granted'`, `'denied'` or `'undetermined'`.
From 0.5.0 `requestPermission()` returns `'undetermined'` in those cases.

Microphone-only recording doesn't need screen access. On macOS, system audio needs the Screen Recording permission.
Without that permission, microphone-only recording on macOS has no echo cancellation.

### Choose what to keep

Set `store` to `true` on a channel if you want the recording later. In this release a channel without `store` is stored,
with a `DeprecationWarning`. From 0.5.0 the default is `false`.

`startSession()` returns a `delivery` value that says what happens to the recording:

| Channels with `store: true` | `delivery` | Result |
|---|---|---|
| All | `recorder` | You get a video after the stop. It needs a [fresh token](#fresh-tokens-and-recovery-after-a-restart) |
| Some | `server` | The server keeps only the stored channels. Call `session.export()` on your backend to get the video |
| None | `none` | Live streams only. Nothing is kept |

With `recorder`, recording starts at once. Wait for `recording-live` before you use the live streams.

With `server` and `none`, `startSession()` resolves once the live streams are ready. This can take a few minutes.
These sessions send no `recording-live` and no recording notices. `shutdown()` doesn't wait for them, and
`waitForProcessing()` rejects at once.

If the screen isn't stored and only audio is, there is no exported video today.

Capture binaries before 0.3.11 don't send `delivery`. Treat those sessions as `recorder`.

## Record without a live session

This mode creates no live streams. It needs a recorder token from your backend, and a connection when it starts.

```ts
// Backend: check that the user may record into this collection first.
const authorization = await conn.generateRecorderToken({ collectionId, userId });
// Send authorization.token and authorization.collectionId to the app.
```

```ts
import { CaptureClient } from 'videodb/capture';

const client = new CaptureClient({ clientName: 'my-app' });
const { recordingId } = await client.startRecording({
  owner: userId,
  collectionId: authorization.collectionId,
  uploadToken: authorization.token,
  channels: [
    { channelId: 'display:1', type: 'video' },
    { channelId: 'mic:default', type: 'audio' },
    { channelId: 'system_audio:default', type: 'audio' },
  ],
});

// Later, when the user stops:
const stopped = await client.stopRecording();
if (stopped.status === 'ready') {
  const { result } = await client.waitForProcessing({ recordingId });
  console.log(result.videoId);
}
await client.shutdown();
```

Choose at most one display or window, plus the default microphone and system audio if you want them.
Audio-only recordings work too. The result is still a video, with a black picture.

`stopRecording()` resolves when the recording is finalized and queued for upload. The video is not ready yet.
If you stop before anything was recorded, `status` is `'cancelled'` and nothing is uploaded.

To record a window, call `getWindows()` and use a returned `channelId`. Check `supported` first, mainly on Linux.
`switchWindow()` changes the window. `setWindowEnabled({ enabled: false })` shows gray instead of the window.

`pauseTracks()` and `resumeTracks()` take the channel IDs you started with, or `mic`, `system_audio` and `screen`.
A paused screen keeps its last picture.

## Fresh tokens and recovery after a restart

A live session with `delivery` set to `recorder` needs a fresh token after it stops. Any token can expire before an
upload finishes.
Pass `getRecorderToken` and the client asks for a new one when needed.

```ts
import { CaptureClient } from 'videodb/capture';

const client = new CaptureClient({
  clientName: 'my-app',
  getRecorderToken: async request => {
    // Your backend checks ownership, then issues a new token for the same user.
    return fetchFreshToken(request);
  },
});

// After a restart, list the user's recordings to resume their uploads.
for (const recording of await client.listRecordings({ owner: userId })) {
  if (['ready', 'uploaded', 'processing'].includes(recording.stage)) {
    await client.waitForProcessing({ recordingId: recording.recordingId });
  }
}
```

The request has a `recordingId`. It also has `owner` and `collectionId`, or a `sessionId` for a live session.
Use `generateRecorderToken()` for the first kind and `generateClientToken(expiresIn, userId)` for live sessions.

Always return a new token, because a repeated one is rejected. Return `null` for a recording the user doesn't own.
Check ownership on your backend for every request.

The client asks for up to three tokens per recording, then emits `recording-token-error` and stops.
List the recordings again to restart it. Change the limit with `maxTokenRefreshAttempts`.
Without a live session, upload progress resets the count.

For live sessions, use `listLocalRecordings()`. It returns every user's sessions, so check ownership of each `sessionId`.

To handle tokens yourself, leave out `getRecorderToken`. Listen for `recording-token-needed` and call
`relayRecording({ recordingId, owner, uploadToken })`. Leave out `owner` for live sessions.

If the app closed while a recording was starting, it is listed with the stage `authorizing`.
To continue, pass its `recordingId` to `startRecording()` with the same owner and collection, and a fresh token.

## Shutdown

`shutdown()` stops any active recording, waits for uploads and processing, then stops the recorder.
It waits up to 15 minutes for each recording. Change that with `timeoutMs`.

If processing fails or times out, `shutdown()` emits a `DeprecationWarning` and stops the recorder.
The recording is kept, and its upload can resume on the next launch.
The same happens if your app hasn't supplied a token within 10 seconds of `recording-token-needed`.

Pass `waitForProcessing: true` to get a rejection instead. The recorder then keeps running so you can recover.
This becomes the default in 0.5.0.

Uploads waiting to retry don't block it. They resume the next time you list recordings.

```ts
// Quit now and finish the uploads on the next launch.
await client.shutdown({ waitForProcessing: false });
```

## Events and recording notices

Add listeners before you start recording. Always add an `error` listener.

| Event | Meaning |
|---|---|
| `recording-started` | Recording is running |
| `recording-live` | The live streams are ready. Live sessions with `delivery` `recorder` only |
| `recording-ready`, `local-recording-ready` | The recording is finalized, without or with a live session |
| `recording-token-needed`, `recording-token-error` | A fresh token is needed, or could not be used |
| `processing-progress` | `percent` (0 to 99) and `etaSeconds`, which can be `null` |
| `processing-complete` | The video is ready in `result` |
| `processing-failed`, `recording-relay-failed` | Delivery failed, without or with a live session |
| `recording-failed`, `local-recording-failed` | The recording failed, without or with a live session |
| `recording-notice` | A condition the user should know about started or cleared |
| `meeting-detected`, `meeting-ended` | A meeting started or ended on this device |

Only `processing-complete` means the video is ready. If a failure has `retrying: true`, delivery is still going on.

A recording can be delivered with `partial: true`, for example when its video ended early.
`partialReason` is `video_format_changed`, `video_dropout`, `writer_failed` or a newer value. Show it to the user.

Notices tell the user about problems during a recording. Live sessions send them only when `delivery` is `recorder`.
Show one when `active` is true and remove it when false.

```ts
client.on('recording-notice', notice => {
  if (notice.active) showNotice(notice.code, notice.severity);
  else hideNotice(notice.code);
});
const { notices } = await client.getNotices(); // Active right now.
```

| Code | Meaning |
|---|---|
| `LOW_STORAGE`, `STORAGE_STOPPED` | Disk space is low, or too low and the recording stopped |
| `LOW_BATTERY`, `BATTERY_STOPPED` | Battery is low, or at 5% and the recording stopped |
| `MIC_SILENT`, `AUDIO_IDLE` | The microphone is silent, or there has been no sound for a while |
| `SYSTEM_OVERLOADED` | The computer can't keep up |
| `LIVE_UNAVAILABLE` | Live streams are not available, and recording continues |

Ignore codes you don't know. A recording stopped by low battery is still delivered.

## Audio activity and microphone holders

```ts
const activity = await client.getAudioActivity();
const holders = await client.getMicHolders();
```

Both calls only read state. They work before and during a recording.

`getAudioActivity()` returns `recording`, `mic` and `systemAudio`. A source that isn't recorded is `null`.
Each source has `quietSignalSeconds`, `quietSoundSeconds` and `paused`. Both times are `null` while it is paused.

`getMicHolders()` returns the apps using the microphone in `mic.apps`, and the camera in `camera.inUse` and `camera.apps`.
`observedAt` is the time of the reading.

The first call starts the detection and returns `available: false` with `warming_up` in `limits`. Call again after about
2 seconds. It can take up to 30 seconds on macOS.

`limits` explains missing data: `mic_unavailable`, `camera_unavailable`, `camera_device_wide` or `slow_observation`.
Ignore values you don't know.

## Errors

A command the recorder rejects throws `CaptureCommandError` with a `code`. Some errors also set `retryable`.
`reason` is the plain message.

```ts
import { CaptureCommandError } from 'videodb/capture';

try {
  await client.startSession({ sessionId, channels });
} catch (error) {
  if (error instanceof CaptureCommandError) console.error(error.code, error.reason);
  else throw error;
}
```

In this release `error.message` holds the raw result as JSON, as in earlier versions. From 0.5.0 it holds the plain message.
Use `code` and `reason` to be ready for that.

| Code | Meaning |
|---|---|
| `INSUFFICIENT_STORAGE`, `INSUFFICIENT_BATTERY` | Too little disk space or battery to start |
| `LOCAL_CHANNELS_UNSUPPORTED` | A live session takes one screen or window plus audio, or audio only |
| `INVALID_RESOLUTION` | Use `720p` or `1080p` |
| `NETWORK_ERROR` | The recording could not start because of the network |
| `NATIVE_START_FAILED` | Capture did not start, for example because a window sent no picture |
| `CAPTURE_INTERRUPTED` | Capture was interrupted, for example by a stop while it was starting |
| `BUSY` | A recording is already active |
| `RECORDING_BUSY` | The recording is already being delivered, so try again shortly |
| `TOKEN_REFRESH_FAILED` | No fresh token was accepted, so list the recordings again |

Several recorders can run under one OS account. Binaries older than 0.3.10 report `INSTANCE_ALREADY_RUNNING` instead.

`waitForProcessing()` rejects on a final failure, on a timeout (15 minutes by default) or if the recorder exits.
A timeout doesn't cancel the upload. Set `timeoutMs` to wait longer.

## Python and Node names

Both SDKs share the same recorder and the same behavior. Python uses snake_case arguments and timeouts in seconds.
Node uses camelCase arguments and `timeoutMs` in milliseconds. Result and event keys are camelCase in both.

| Python | Node | What it does |
|---|---|---|
| `CaptureClient(client_token, client_name=..., get_recorder_token=...)` | `new CaptureClient({ sessionToken, clientName, getRecorderToken })` | Creates the client |
| `events()` | `on(name, listener)` | Receives recorder events |
| `request_permission(kind)` | `requestPermission(kind)` | Asks for an OS permission |
| `get_permission_status(kind)` | `getPermissionStatus(kind)` | Reads a permission without prompting |
| `get_capabilities()` | `getCapabilities()` | Reports what the installed recorder supports |
| `list_channels()` | `listChannels()` | Lists microphones, displays and system audio |
| `start_session(capture_session_id, channels, resolution=...)` | `startSession({ sessionId, channels, resolution })` | Starts a live session |
| `stop_session()` | `stopSession()` | Stops a live session |
| `start_recording(owner=..., collection_id=..., upload_token=..., channels=...)` | `startRecording({ owner, collectionId, uploadToken, channels })` | Starts a recording without live streams |
| `stop_recording(timeout=...)` | `stopRecording({ timeoutMs })` | Stops it and waits for the recording to be finalized |
| `wait_for_processing(recording_id=...)` or `(session_id=...)` | `waitForProcessing({ recordingId })` or `({ sessionId })` | Waits for the video |
| `list_recordings(owner)` | `listRecordings({ owner })` | Lists an owner's recordings and resumes delivery |
| `list_local_recordings()` | `listLocalRecordings()` | Lists live-session recordings |
| `relay_recording(recording_id, upload_token, owner=...)` | `relayRecording({ recordingId, uploadToken, owner })` | Submits a fresh token |
| `pause_tracks(tracks)`, `resume_tracks(tracks)` | `pauseTracks(tracks)`, `resumeTracks(tracks)` | Pauses and resumes sources |
| `get_windows()` | `getWindows()` | Lists windows that can be recorded |
| `switch_window(channel_id)` | `switchWindow({ channelId })` | Changes the recorded window |
| `set_window_enabled(enabled)` | `setWindowEnabled({ enabled })` | Hides or shows the window picture |
| `get_notices()` | `getNotices()` | Returns the active notices |
| `get_audio_activity()` | `getAudioActivity()` | Reports quiet time per audio source |
| `get_mic_holders()` | `getMicHolders()` | Reports apps using the microphone and camera |
| `shutdown(wait_for_processing=..., timeout=...)` | `shutdown({ waitForProcessing, timeoutMs })` | Stops the recorder |
| `conn.generate_client_token(expires_in, user_id)` | `conn.generateClientToken(expiresIn, userId)` | Backend token for live sessions |
| `conn.generate_recorder_token(collection_id, user_id, expires_in)` | `conn.generateRecorderToken({ collectionId, userId, expiresIn })` | Backend token for recordings without a live session |

Two defaults differ. `request_permission()` returns a boolean in Python and a status string in Node.
`Channel` objects in Python default to `store=False`, while plain channel configurations default to `true` in both SDKs.
Set `store` yourself to be sure.
