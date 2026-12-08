# @purpleume/rtc

Browser SDK for purpleUMe real-time video rooms with built-in video moderation.
No runtime dependencies. Ships ESM, CommonJS and TypeScript declarations.

## Install

```sh
npm install @purpleume/rtc
```

Preview release (`0.1.0-beta.3`) during beta testing: the API can still change between preview versions.
The first published version already supports the region `global`.

## Minimal example

Your server mints a connection token with your API key (`POST /v1/tokens`).
The API key never reaches the browser; the token is all the SDK needs, and
the server to connect to is derived from the token's region (normally
`global`: `wss://global.rtc.purpleume.com/rtc`).

```ts
import { Room, PurpleumeError } from '@purpleume/rtc';

const { token } = await (await fetch('/api/rtc-token?room=lobby')).json();

try {
  const room = await Room.connect(token, {
    // Called when the SDK needs a new token to reconnect (expired token, server restart).
    getToken: async () => (await (await fetch('/api/rtc-token?room=lobby')).json()).token,
  });

  // Remote tracks are subscribed automatically.
  room.on('trackSubscribed', ({ track }) => {
    document.querySelector('#remotes')!.append(track.attach()); // <video> or <audio>
  });
  room.on('trackUnsubscribed', ({ track }) => {
    track.detach().forEach((el) => el.remove());
  });
  room.on('disconnected', ({ reason }) => console.log('left the room:', reason));

  const camera = await room.localParticipant.publishCamera();
  await room.localParticipant.publishMicrophone();
  document.querySelector('#self')!.append(camera.track.attach());

  // Later:
  // await room.localParticipant.setMuted('microphone', true);
  // await room.disconnect();
} catch (e) {
  if (e instanceof PurpleumeError) console.error(e.code, e.message);
  else throw e;
}
```

Every rejection is a `PurpleumeError`; branch on `code`, never on `message`.
The complete contract, with defaults and error codes for every call, is
[`src/api.ts`](src/api.ts). Usage by topic (screen share, simulcast and
quality, adaptive stream, moderation, playback, mobile, reconnection, errors)
is in [`docs/sdk-interface.md`](../../docs/sdk-interface.md).

## Measuring round-trip time without joining a room

`listRegions` and `measureRtt` need no token and are not billed. Pages that
only measure RTT can import the small entry point, which contains none of
the room code:

```ts
import { listRegions, measureRtt } from '@purpleume/rtc/rtt';

const regions = (await listRegions()).filter((r) => r.status === 'available');
for (const region of regions) {
  const { rttMs, minMs, jitterMs } = await measureRtt({ pingUrl: region.pingUrl });
  console.log(`${region.name}: ${rttMs} ms (min ${minMs}, jitter ${jitterMs})`);
}
```

`measureRtt` sends one warm-up request (which pays for DNS, TCP and TLS) and
then times `samples` requests (default 5) on the kept-alive connection. It
uses Resource Timing (`responseStart - requestStart`) minus the server's
`Server-Timing`, and falls back to wall-clock time where the browser exposes
no timing data. `rttMs` is the median (compare regions by it), `minMs` the
fastest sample (the network path itself), `jitterMs` the interquartile range.

It works from a page on any origin: the ping endpoint answers with
`Access-Control-Allow-Origin: *` and `Timing-Allow-Origin: *` and exposes
`Server-Timing`.

The `global` entry also lists its cores (`region.cores`: Fremont and
Amsterdam, with their status). Connections normally go through the edges
and a core is only a cover, but an RTT display can measure the cores the
same way, next to the edges:

```ts
const global = (await listRegions()).find((r) => r.id === 'global');
for (const node of [...(global?.edges ?? []), ...(global?.cores ?? [])]) {
  console.log(node.name, (await measureRtt({ pingUrl: node.pingUrl })).rttMs);
}
```

The same two functions are also exported from `@purpleume/rtc` and are
tree-shakeable there.

### Without a bundler

`dist/rtt.js` is one ES module with no imports. A static site can copy it
and load it directly:

```html
<script type="module">
  import { listRegions, measureRtt } from './rtt.js'; // a copy of dist/rtt.js
  const [region] = (await listRegions()).filter((r) => r.status === 'available');
  console.log(await measureRtt({ pingUrl: region.pingUrl }));
</script>
```

## Behaviour worth knowing

- **Simulcast.** `publishCamera()` sends up to three layers (rids `q`, `h`,
  `f`: quarter, half and full resolution). The number follows the shorter
  side of the capture, the same in every purpleUMe SDK: three from 540 px,
  two (`h`, `f`) from 270 px, a single encoding below that or when the
  browser cannot send simulcast; `publication.layers` tells which. The
  bitrate budget (at most the camera limit of the session) is split
  1 : 3 : 11, or 1 : 3 for two layers, and the lowest layer is capped at
  15 fps (`maxFramerate`); the upper layers keep the capture's frame rate. Screen shares are always a single
  encoding. Opt out with `publishCamera({ simulcast: false })`.
- **Quality and priority.** `publication.setQuality('low' | 'medium' | 'high' | 'auto')`
  caps what the server forwards for a remote video, without renegotiation.
  `publication.setPriority(n)` decides who gets bandwidth first when the
  downlink is short. A video that does not fit at all is paused by the server
  (`publication.paused`, events `trackPaused` / `trackResumed`) so that audio
  survives.
- **Adaptive stream.** Off by default. `Room.connect(token, { adaptiveStream: true })`
  or `room.autoPrioritizeVisible()` watches the attached elements and asks
  for less for video that is off screen or shown small.
- **SDP.** The SDK never edits SDP. What the browser offers (including
  `transport-cc`, which the server's bandwidth estimate depends on) is what
  the server gets.
- **Autoplay.** `track.attach()` sets `autoplay` and `playsInline`. When the
  browser refuses to start an element, `playbackBlocked` fires for it; call
  `room.resumePlayback()` from a click or tap.
- **Background and devices.** When the system interrupts a camera or
  microphone the SDK captured while the page is in the background (iOS), it
  is captured again on return and swapped into the same publication
  (`trackRestarted`). When a device goes away while the page is visible the
  track is unpublished and `trackEnded` fires; `devicesChanged` tells you
  when to try again. Timer throttling in background tabs does not cause
  reconnects.
- **Edge or core.** Users normally connect through an edge media node;
  the cores (Fremont, Amsterdam), where rooms live, are a cover for when no
  edge can be used. Edges and cores take the same token and speak the same
  protocol. With the default `edge: 'auto'`, `Room.connect` looks up the
  region (`listRegions`) and measures each edge and each core in parallel
  (about 1.5 s at most), then connects to the edge with the best score:
  median round-trip time plus 0.5 ms per percent of the load the node
  reports (`Server-Timing: load;dur=<percent>`); edges at 90 % load or more
  are avoided. Edges in the same location (`pop`) count as one place, and
  inside it every participant of a room connects to the same edge, chosen
  from the room name, so a room is not split over the edges of one
  location. Only when no edge answers does it connect to the core with
  the lowest round-trip time, and when no core answers either (or the
  server lists none) to the region's URL. A node that cannot be reached or
  says it is unavailable before the room is joined (close `1012`, `1013`,
  `4503`, ...) is passed over for the next: the other edges, then the
  cores, then the region's URL; any failure of the lookup itself means the
  region's URL. A choice of an edge is remembered for about a minute per
  region; a fall-back to a core is not, so the next connect goes back to an
  edge as soon as one answers.
  On an edge, the room stays put: when the room moves from one core to the
  other, the edge follows it and the connection is kept; a network drop is
  resumed on the same edge. A room connected to a core directly chooses
  again when that connection is lost (a drop or `4002`) and joins as a new
  session (`reconnected.resumed === false`), since a resume holds only on
  the node that issued it. After a server restart the SDK chooses again
  without the draining node. `room.connectionInfo` says where the room is
  (`{ url, via: 'edge' | 'core' | 'home', edgeId?, coreId?, rttMs? }`).
  `{ edge: 'off' }` always uses the region's URL, and an explicit `rtcUrl`
  wins over both. `apiUrl` sets the REST API used for the lookup. The join
  carries the token, so from a list fetched over `https://` only `wss://`
  nodes are used: a plain one is left out, and a plain region URL gives way
  to the one derived from the token. Only an `apiUrl` of plain `http://` (a
  local development server) may lead to plain nodes.
- **Reconnection.** After a network drop the room goes to `reconnecting` and
  the SDK retries with exponential backoff and full jitter (at least 10
  attempts, and by default on until a minute after the server's 60-second
  resume window, about two minutes in all; an explicit `maxAttempts` stops
  at exactly that many). It first resumes the session (participant and
  track ids are kept); if that is no longer possible it joins again,
  republishes your tracks and restores subscriptions
  (`reconnected.resumed === false`). A node that cannot be reached three
  times in a row is left for another endpoint of the region. Muting and
  `unpublish` work while `reconnecting`: they take effect at once and reach
  the server on the new connection.
  Removal by the server (`kicked`, `room_closed`, `replaced`, `forbidden`,
  `unauthorized` without `getToken`) is final and never retried. Once the
  server has said `kicked`, a close that would otherwise be retried (the
  socket dropping before the close frame, `1006`) ends the room the same way,
  with the reason the notice gave.
  When the server said why (since `0.1.0-beta.2`), `disconnected.error` is a
  `PurpleumeError` with `code: 'forbidden'`, the server's message and
  `reason`: `kicked`, `banned` or `moderation` for the disconnect reason
  `kicked`; `account_suspended`, `free_allowance_exhausted` or `spending_limit` for `forbidden`.
  `participantLeft.reason` says why someone else left (`left`, `kicked`,
  `banned`, `moderation`, `replaced`, `timeout`, ...; `reconnect` when the
  SDK only noticed on a reconnect, and the participant may come back).
  After a resume your own tracks are brought in line with what the server
  holds: a mute or unmute the server made meanwhile fires `trackMuted`, a
  track that stopped being analysed (or is analysed again) fires
  `trackModerationStatus`, and previews are blurred or blacked out
  accordingly. Your own mute always stands: a reconnect never unmutes you.
- **Mute by the server.** When the server mutes one of your tracks (the REST
  API, for example a host), `publication.mutedByServer` is true and only the
  server can lift it: `setMuted(pub, false)` rejects with `forbidden` and
  nothing is sent meanwhile. Your own mute is kept apart
  (`publication.mutedByPublisher`): you can mute a track the server muted, and
  it then stays muted after the server lifts its mute. `trackMuted` fires when
  either changes.
- **getToken.** It must return a token for the same room and identity. A token
  for another one ends the room (`disconnected` with reason `unauthorized`,
  error code `invalid_token`) instead of joining that room.
- **Messages lost.** `messagesState` carries `lost: true` with `connecting`
  when the server let go of the messages connection because this client did
  not keep up: messages for it were dropped.
- **Limits.** `limitExceeded.limit` and `PurpleumeError.limit` carry the
  identifier the server names (`publish_tracks`, `subscribe_tracks`,
  `room_participants`, `project_participants`, `region_capacity`,
  `video_resolution`, `video_bitrate`, `free_allowance`, `spending_limit`;
  treat others as opaque). On a server that names none, a refused publish or
  subscribe reports `publish_tracks` / `subscribe_tracks`, and a refused
  `Room.connect` has no `limit`.
  `room.limits` (since `0.1.0-beta.2`) holds the session's limits as the
  server sent them (`maxPublishTracks`, `maxSubscribeTracks`,
  `maxParticipants`, `maxCameraBitrate`, `maxScreenBitrate`,
  `maxResolution`, `maxMessageBytes`); `undefined` before the room is
  joined, refreshed on every reconnect. In an audio room
  (`maxResolution: 'audio'`) `publishCamera`, `publishScreen` and video
  through `publishTrack` reject with `forbidden` before anything is captured.
- **Moderation.** While a track is flagged with action `blur`, every element
  attached through `track.attach()` gets a CSS `filter: blur(...)`, including
  your own preview. While the server withholds a track (flagged with action
  `block`, or not analysed under fail mode `closed`) its elements are blacked
  out (`filter: brightness(0)`) instead of showing the last frame. Disable
  the blur with `{ moderation: { autoBlur: false } }` and act on the events
  yourself; the blackout of a withheld track stays on regardless, so an
  element never keeps showing video the server stopped forwarding. Events:
  `moderation`, `moderationStatus` (the room) and
  `trackModerationStatus` (one track, with a `reason`). `trackModerationStatus`
  with `moderation: 'off'` says a change of the project's settings no longer
  moderates the track: `publication.moderation` is `'off'` and any blur or
  blackout is lifted. `moderation.incidentId`
  (since `0.1.0-beta.2`) is the incident's id in the REST API and webhooks,
  when the server recorded one.
  When the account's moderation is paused (the Free plan's monthly
  moderation minutes or its free allowance are used up, or the sign-up is
  under review), each moderated video track gets `moderation` with
  `state: 'paused'`, a `reason` (`'quota'`, `'review'`; treat others as
  opaque) and, when known, `resumesAt` (a `Date`); `category` and `action`
  are absent. `publication.moderation` is then `'paused'` and
  `publication.moderationPause` holds `{ reason, resumesAt? }`. No video is
  analysed: with fail mode `open` it keeps flowing, with `closed` the server
  holds back video that has not been analysed. The SDK shows no blur and no
  blackout, and `moderationStatus` does not change a paused track. What to do
  with unanalysed video is your choice (hold it back from public view, show a
  notice).
  `state: 'resumed'` ends the pause: `publication.moderation` is `'clear'`.
  A participant who joins during a pause sees `'paused'` on the publications
  without an event.
  `room.moderationStatus.processedIn` is the region analysing the frames (it
  can differ from the room's region; a change while available is a
  fail-over), `room.localParticipant.videoModerated` whether your video is
  being analysed right now, and `room.localParticipant.unmoderatedReason`
  why it is not when your project asked for it. A join the region cannot
  moderate under fail mode `closed` is rejected with `code: 'forbidden'`,
  `reason: 'moderation_unavailable_in_region'`.
- **Logging.** `logLevel` defaults to `"warn"`. Tokens, resume tokens, SDP and
  TURN credentials are never printed at any level.
- **Not in v1.** SVC, data channels and screen-share audio.

## Cross-platform API map

The SDKs use the same names for the same things; where the platforms force a difference it is
listed here. Web names are the reference.

| | Web (`@purpleume/rtc`) | Android (`com.purpleume:rtc`) | iOS |
| --- | --- | --- | --- |
| Connect | `Room.connect(token, options)` | `Room.connect(context, token, options)` (suspend) | preview — unverified |
| Events | `room.on('trackSubscribed', fn)` | `room.events.collect { }`, sealed `RoomEvent.TrackSubscribed` (same names, capitalised) | preview — unverified |
| Publish camera | `localParticipant.publishCamera(options)` | `localParticipant.publishCamera(CameraOptions)` | preview — unverified |
| Publish microphone | `localParticipant.publishMicrophone(options)` | `localParticipant.publishMicrophone(MicrophoneOptions)` | preview — unverified |
| Publish screen | `localParticipant.publishScreen(options)` (browser picker) | `localParticipant.publishScreen(consentIntent, ScreenOptions)` | preview — unverified |
| Unpublish, mute | `unpublish(pub \| source)`, `setMuted(pub \| source, muted)` | the same | preview — unverified |
| Who muted your track | `localPublication.mutedByServer`, `mutedByPublisher` (`muted` is either); `setMuted(..., false)` rejects with `forbidden` while the server mutes the track | the same names; `FORBIDDEN` | the same names; `forbidden` |
| Subscribe | `publication.subscribe()` / `unsubscribe()`; option `autoSubscribe`; events `trackSubscribed` / `trackUnsubscribed` | the same; `RoomEvent.TrackSubscribed` / `TrackUnsubscribed` | preview — unverified |
| setQuality | `publication.setQuality('low' \| 'medium' \| 'high' \| 'auto')`, `publication.quality` | `publication.setQuality(VideoQuality.LOW)` (suspend), `publication.quality` | preview — unverified |
| setPriority | `publication.setPriority(n)`, `publication.priority` | `publication.setPriority(n)` (suspend), `publication.priority` | preview — unverified |
| Paused | `publication.paused`; events `trackPaused` / `trackResumed` `{participant, publication, reason}` | `publication.paused`; `RoomEvent.TrackPaused` / `TrackResumed(participant, publication, reason)` | preview — unverified |
| Layers | `publication.layers`: `TrackLayer[] \| undefined` (`{rid, width?, height?}`), local and remote | `publication.layers`: `List<TrackLayer>?`, local and remote | preview — unverified |
| Moderation events | `moderation` (`state`: `flagged`, `clear`, `paused`, `resumed`; `reason` and `resumesAt` on `paused`), `moderationStatus`, `trackModerationStatus` | `RoomEvent.Moderation`, `ModerationStatus`, `TrackModerationStatus` | preview — unverified |
| Moderation state | `room.moderationStatus` (`available`, `failMode`, `processedIn`), `localParticipant.videoModerated`, `localParticipant.unmoderatedReason`, `publication.moderation` (`'paused'` while the account's moderation is paused), `publication.moderationPause`; option `moderation.autoBlur` (the blur only: the placeholder for withheld video is always applied) | the same names; `ModerationOptions(autoBlur)`, the same rule | preview — unverified |
| Errors | `PurpleumeError`: `code`, `retryable`, `retryAfterMs`, `reason`, `limit` | `PurpleumeException`: `code`, `retryable`, `retryAfterMs`, `reason`, `limit` | preview — unverified |
| Limits | event `limitExceeded` `{limit, message}`; `PurpleumeError.limit` on the refused call (`publish_tracks`, `subscribe_tracks`, `room_participants`, `project_participants`, `region_capacity`, or a value the SDK does not know) | `RoomEvent.LimitExceeded(limit, message)`; `PurpleumeException.limit` | preview — unverified |
| Rendering | `track.attach()` / `attach(element)` / `detach()`, `track.attachedElements` | `track.attach(SurfaceViewRenderer \| TextureViewRenderer)` / `detach()`, `track.attachedRenderers` | preview — unverified |
| Playback and lifecycle helpers | `room.resumePlayback()`, `room.playbackBlockedElements`, events `playbackBlocked`, `trackRestarted`, `trackEnded`, `devicesChanged`; `room.autoPrioritizeVisible()` | `room.audio` (`AudioRouter`), `RoomForegroundService`, `localParticipant.switchCamera()`; camera capture pauses in the background by itself | preview — unverified |
| Reconnection | events `reconnecting`, `reconnected`, `disconnected`; option `reconnect` (`false` to disable) | `RoomEvent.Reconnecting`, `Reconnected`, `Disconnected`; `reconnect` (`null` to disable) | preview — unverified |
| Own tracks after a resume | no new API: `trackMuted` and `trackModerationStatus` fire for your own publications, `publication.muted` / `publication.moderation` and the preview's blur or blackout follow | the same: `RoomEvent.TrackMuted`, `TrackModerationStatus` | preview — unverified |
| Stats | `room.getStats()`; event `connectionQuality` | `room.getStats()`; `RoomEvent.ConnectionQualityChanged` | preview — unverified |
| measureRtt | `measureRtt(region \| { pingUrl })`, `listRegions()` | `measureRtt(region \| RegionInfo)`, `listRegions()` | preview — unverified |

iOS: an SDK exists in [`sdk/ios`](../ios) as a preview that has **never been compiled or run** (see its
`VERIFY.md`). It follows the same names in Swift spelling (`RoomEvent.limitExceeded(limit:message:)`,
`PurpleumeError.limit`, ...); its own `README.md` lists them. Nothing here is a tested statement
about it, which is why its column says so instead of naming symbols.

The behaviour behind these names is fixed by [`docs/protocol.md`](../../docs/protocol.md) and is the same on
every platform: the number of simulcast layers by capture size (one below 270 px on the shorter
side, two (`h`, `f`) below 540 px, three (`q`, `h`, `f`) from there), the bitrate split
(1 : 3 : 11, or 1 : 3), the announced layer sizes, when `subscriptionQuality` may be sent, the
reconnect backoff (300 ms, factor 2, 5 s cap, full jitter, 10 attempts), what is shown while
a track is flagged or not analysed, how the state of your own tracks is taken from a resumed
`joined`, and which limit identifiers are reported.

## Development

```sh
npm ci
npm run typecheck   # tsc --noEmit over src and test
npm test            # vitest, against a scripted fake server and mock WebRTC
npm run build       # dist/: ESM + CJS (tsup) and .d.ts (tsc)
```

`npm run build` prints the bundle sizes and fails if the JavaScript exports
and the declarations (`src/api.ts`) disagree, if the RTT entry point pulls
in room code, or if `dist/rtt.js` is not a single self-contained module.

Browser differences live in one file, [`src/quirks.ts`](src/quirks.ts). The
tests run against mock WebRTC, so what real browsers do with simulcast,
autoplay and background capture has to be checked by hand before a release.

## License

Apache License 2.0 (`Apache-2.0`). Copyright 2026 Purple Computer, Inc. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
Copyright 2026 Purple Computer, Inc.
