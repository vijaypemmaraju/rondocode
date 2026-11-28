# Following the music from another process

The existing local bridge also offers `GET http://127.0.0.1:6070/music`.
It is a read-only server-sent event stream; connecting to it does not replace
the editor's WebSocket session. Start the bridge and open the editor as
described in [the MCP bridge](mcp-bridge.md). The endpoint accepts only local
connections without a browser Origin header. It does not control playback.

Each `music` event contains JSON in this shape:

```json
{"version":1,"sentAt":1730000000.2,"audioTime":12.2,"cycle":3.1,
 "playing":true,"paused":false,"cps":0.5,"timeSig":{"num":4,"den":4},
 "events":[{"time":12.3,"duration":0.5,"cycle":3,
            "controls":{"sound":"bells","note":72,"gain":0.7}}]}
```

`audioTime` and event `time` are seconds on the same AudioContext clock. The
worklet and audio device can lag that host-side clock.
Events arrive ahead of playback: use `time - audioTime`, not receipt time,
to schedule them. `sentAt` is the browser's Unix clock in seconds, sampled
alongside `audioTime`; for two processes on one machine, it permits an
approximate wall-clock mapping: `sentAt + time - audioTime`. Transport and
network delay, clock adjustments, and audio output latency limit its
accuracy. This is not a sample-accurate clock or a network time protocol.

`cycle` is the transport position in bars; `cps` is bars per second and
`timeSig` is the time signature. Each event's `cycle` is its integer onset
cycle, and `duration` is seconds. Scalar controls are included, including
sound, note and gain when present; complex values are omitted. A pattern
event without a note can represent automation. Frames with empty `events`
carry state changes and periodic snapshots. On stop, pause, seek, or a new
session, discard scheduled future events that are no longer valid. A
`disconnected` event means the editor has gone away; stop extrapolating and
discard queued events. Reconnecting listeners receive subsequent frames,
not a history.

Invalid frames are dropped and logged with a rate-limited warning. A listener
that cannot keep up is disconnected before its buffered output exceeds 1 MiB.

The stream describes Rondo's live scheduled performance. It does not import
Cheeptune scores, render a score offline, or promise that another program has
received every event. For deterministic film output, preserve the score and
the generated audio and use their shared timeline rather than recording this
best-effort live stream.
