# Canvas performance benchmarks

Measurements of the in-memory canvas: how long a season takes to load on boot,
what a canvas costs to hold, and what an expansion costs to perform.

**Hardware:** Intel Xeon E5-2630 v2 @ 2.60 GHz (12 threads), 31 GB RAM, Bun
1.3.14, Linux 7.1.5. Single run per data point unless noted — treat these as
orders of magnitude, not precision figures.

**Method:** throwaway scripts driving `CanvasService` and `RecordingService`
directly, through the private-constructor cast used in `canvas.test.ts` (the
real `create()` arms two intervals and renders a PNG). `config.recording.dir`
is read at call time, so pointing it at a temp directory is enough to keep a
benchmark off the real recordings — **use a fresh directory per case**, or
`RecordingService.create()` recovers the previous case's file and silently
resizes the canvas before the run starts.

---

## 1. Season loading (`RecordingService.recover`)

Replaying the delta log on boot. Re-measured on the coordinate format, where a
recording is a pure log of placements and there is nothing in the file to seek
to - see §4.

| canvas    | deltas | px/delta | total px |     file |      recover |
| --------- | -----: | -------: | -------: | -------: | -----------: |
| 200×200   |  1,000 |       20 |      20K |   0.5 MB |        76 ms |
| 200×200   |  5,760 |       20 |     115K |   2.9 MB |       199 ms |
| 500×500   |  5,760 |      100 |     576K |  14.4 MB |       995 ms |
| 1000×1000 |  6,000 |      500 |       3M |  77.0 MB |     4,948 ms |
| 1000×1000 |  6,000 |    1,000 |   **6M** | 156.9 MB | **9,606 ms** |

**Placements are what costs, not chunks.** The two 5,760-delta rows differ only
in pixels per delta, and time tracks pixels almost exactly. The old measurement
had framing dominating because it was taken at one pixel per delta, which no
real season looks like.

The whole range is one line:

```
boot ≈ total placements / 620,000 per second
```

Independent of canvas size, delta count and file size - a pixel costs a decode,
a `pack`, a Map entry and three array writes, and nothing else in the loop
scales.

### When this stops being free

| season                             | placements |     boot |
| ---------------------------------- | ---------: | -------: |
| a real test season here (measured) |        29K |   ~50 ms |
| 10 players, 1s cooldown, 7 days    |       6.0M |    ~10 s |
| 50 players, 1s cooldown, 7 days    |        30M |    ~48 s |
| r/place 2022, for scale            |       160M | ~4.3 min |

A boot is a window with no server in it: a redeploy, and every crash. Five
seconds nobody notices; a minute makes every deploy an outage.

**At the scale this game actually runs at, loading is free** - two orders of
magnitude short of mattering. It becomes worth fixing somewhere north of a
sustained ten concurrent painters for a week.

### The fix, when it is needed

A **snapshot beside the file** - never in it. The recording keeps being a pure
log; a sidecar holds a full canvas plus the byte offset it corresponds to, and
boot loads the snapshot and replays only the deltas after it. Written every few
minutes, boot becomes constant no matter how long the season has run.

It is safe precisely because it is derived: missing, stale or corrupt, the
reader falls back to replaying from byte 0 and is merely slow. Nothing in the
format changes, and no reader that does not know about it is affected.

Note what that is: the full-canvas keyframe, moved out of the format and into
a file that gets overwritten. Removing it from the recording was right - inside
the file it cost 91% of every season, forever, to buy nothing (§4). Beside the
file it costs one snapshot at a time and buys the whole of this section.

> **Sections 2 and 4-7 predate the coordinate change and the `Resize` chunk,
> and some of what they measure no longer exists.** §4 measures a resize
> keyframe, which is gone; §6.5 and §7 measure recording costs that moved with
> it; §2's per-pixel memory changed when `PixelMeta` started carrying a
> coordinate. Treat their numbers as history until they are re-run. §1, §3, §8
> and §9 are current.

## 2. Canvas allocation and memory

Constructing a blank canvas (`blank()` — a `Uint8ClampedArray` plus the
`pixels` Map).

| canvas              | pixels |    alloc |    RSS | bytes/px |
| ------------------- | -----: | -------: | -----: | -------: |
| 1000×1000           |     1M |   346 ms | 179 MB |      188 |
| 1224×1224 (the cap) |   1.5M |   443 ms | 204 MB |      143 |
| 2000×2000           |     4M | 1,457 ms | 722 MB |      189 |
| 3162×3162           |    10M | 3,498 ms |      — |        — |

Roughly **0.35 µs and 190 bytes per pixel**, linear in area.

Re-measured after `PixelMeta` gained `placedAt` (a fourth field, when it
already had three): **unchanged within run-to-run noise**, 190 → 188 B/px at
1000² and 148 → 143 at the cap. A fourth number appears to fit in slots the
object already had. Measure one canvas per process if you repeat this — running
the sizes in sequence lets a GC of the previous case land inside the next
case's RSS delta, which produced a nonsensical 18 B/px and even negative
figures.

**10k×10k (100M pixels) was not run**: at these rates it needs **~19 GB** and
~36 s just to allocate, against 21 GB free. It would thrash and risk the OOM
killer.

The cost is almost entirely `pixels: Map<number, PixelMeta>` — one JS object
plus a Map entry per pixel. `colors` is 3 B/px, so the flat colour buffer for
100M pixels would be just 300 MB.

## 3. `buildImage()` PNG encode

Runs on a **1 second interval** to serve the HTTP image routes. Encode cost is
driven by image **content** at least as much as by size, so the fixture matters:

- `blank` — untouched, what sits there between seasons.
- `art` — flat blocks of a 12-colour palette: co-ordinated pixel art.
- `mixed` — 70% art, 30% per-pixel churn. **The realistic case.**
- `noise` — every pixel independent. A pessimistic bound.

| canvas              | content   |    level 9 |    level 6 |  png @9 |  png @6 |
| ------------------- | --------- | ---------: | ---------: | ------: | ------: |
| 1000×1000           | blank     |      21 ms |       5 ms | 0.00 MB | 0.01 MB |
| 1000×1000           | art       |      15 ms |      10 ms | 0.02 MB | 0.03 MB |
| 1000×1000           | mixed     |     295 ms |     107 ms | 1.30 MB | 1.38 MB |
| 1000×1000           | noise     |     119 ms |      91 ms | 2.87 MB | 2.87 MB |
| 1224×1224 (the cap) | blank     |      30 ms |       7 ms | 0.01 MB | 0.01 MB |
| 1224×1224 (the cap) | art       |      21 ms |      15 ms | 0.02 MB | 0.04 MB |
| **1224×1224**       | **mixed** | **458 ms** | **164 ms** | 1.96 MB | 2.03 MB |
| 1224×1224 (the cap) | noise     |     177 ms |     128 ms | 4.30 MB | 4.30 MB |
| 2000×2000           | mixed     |   1,016 ms |     365 ms | 5.13 MB | 5.26 MB |

Two things worth internalising. **`mixed` is slower than `noise`** at level 9 —
zlib works hardest on partly-compressible data and gives up quickly on pure
entropy, so the realistic canvas is the expensive one, not the pathological
fixture. And **level 9 costs 2.8× level 6 on that realistic case** (458 → 164 ms
at the cap) to save 3.5% of the bytes, on an image served with `max-age=1`.

### What changed

Both fixed. `compressionLevel` is now `PNG_COMPRESSION = 6`, and `buildImage()`
is guarded by a `dirty` flag set on every mutation and cleared when a render
starts (before the await, so a pixel placed mid-encode is not swallowed).
`buildRegion` deliberately stays at level 9 — an avatar is a few hundred pixels,
encoded once, served immutable for a year.

Ten render ticks at the cap on `mixed` content:

| scenario                       | encodes |      cpu |
| ------------------------------ | ------: | -------: |
| idle (between seasons)         |  0 / 10 |     0 ms |
| a pixel every 5th tick (quiet) |  2 / 10 |   319 ms |
| one pixel every tick (busy)    | 10 / 10 | 1,597 ms |

Net at the cap: a busy canvas went from ~458 ms/s to ~160 ms/s (46% → 16% of a
core), and an idle one from ~458 ms/s to **zero**. sharp runs off the JS thread
throughout, so none of this ever blocked the event loop — it was just burning a
core. The old numbers (355 ms at 1000², 530 ms at 1224², 1,510 ms at 2000²) were
level 9 on a noise-heavy fixture and are superseded by the table above.

## 4. Resize keyframe size

A resize keyframe carries the whole painted canvas in **one chunk**, and both
`readRecording` and molten's reader reject anything over 64 MiB as corrupt —
truncating the recording from that offset on.

Fully painted, and split by whether pixels carry a tag — the single biggest
variable in the chunk, since a tag is a snowflake and adds ~10 B/pixel alone.

| canvas                  |   pixels |    untagged |      tagged | tagged vs 64 MiB |
| ----------------------- | -------: | ----------: | ----------: | ---------------: |
| 500×500                 |     250K |      4.7 MB |      7.1 MB |              11% |
| 1000×1000               |       1M |     19.0 MB |     28.6 MB |              45% |
| **1224×1224 (the cap)** | **1.5M** | **28.5 MB** | **42.8 MB** |          **67%** |
| 1414×1414               |       2M |     38.1 MB |     57.2 MB |              89% |

Measured cost is **20.0 B/pixel untagged and 30.0 tagged**, flat across every
size. The true ceiling is **~3.3M pixels untagged but only ~2.2M tagged**.

> **This section previously read ~21 B/px and 47% at the cap.** That figure was
> measured when nothing ever wrote `MongoUser.tag` — the tags module was
> commented out of the router and had no route that created anything, so every
> `PixelData` had an empty tag field. The untagged column above reproduces it
> exactly. Now that tags are real, the cap sits at **67%, not 47%**, and
> headroom is ~1.5×, not ~2×.

`MAX_CANVAS_AREA` (1.5M, `src/modules/canvas/types.ts`) is still comfortably
inside the limit, but the margin is thinner than the old number implied, and a
fully-tagged 2M-pixel canvas would be at 89% — close enough that a future field
on `PixelData` could push it over. Past the limit both `readRecording` and
molten's reader reject the chunk as corrupt and **truncate the recording from
that offset on**, so the failure mode is silent data loss rather than an error.

Deltas carry an `offset` per pixel now (see §6), which adds ~3 B/pixel there.
Keyframes deliberately do not: their pixels were painted at arbitrary points in
the past, so a keyframe offers a bound rather than a time, and the field would
cost ~6 B/pixel to say nothing — pushing the cap from 67% to ~80%.

---

## 5. Canvas expansion

`GameService.expand()` is `flush → resize → writeResize` under one
`exclusive()` lock, then `buildImage()` outside it. Center anchor.

| expansion     | painted | resize | keyframe |  **locked** | buildImage |   total |
| ------------- | ------: | -----: | -------: | ----------: | ---------: | ------: |
| 100² → 200²   |    100% |  12 ms |    18 ms |   **30 ms** |      18 ms |   48 ms |
| 500² → 700²   |    100% | 195 ms |   249 ms |  **445 ms** |      69 ms |  514 ms |
| 500² → 1000²  |    100% | 604 ms |   353 ms |  **957 ms** |      73 ms | 1031 ms |
| 1000² → 1224² |     10% | 590 ms |   421 ms | **1011 ms** |     168 ms | 1179 ms |
| 1000² → 1224² |     50% | 621 ms |   719 ms | **1340 ms** |    974 ms¹ | 2314 ms |
| 1000² → 1224² |    100% | 626 ms |   987 ms | **1613 ms** |     200 ms | 1813 ms |
| 1100² → 1224² |    100% | 700 ms |  1136 ms | **1836 ms** |     195 ms | 2032 ms |

¹ GC outlier; every other row is ~200 ms.

`resize` costs the same at 10%, 50% and 100% painted — it scales with the **new
canvas area**, not with how much art exists. Only the keyframe phase tracks the
painted fraction. Anchor choice is irrelevant (606–784 ms across all five, which
is noise):

| anchor       | resize |
| ------------ | -----: |
| top-left     | 641 ms |
| top-right    | 784 ms |
| bottom-left  | 638 ms |
| bottom-right | 627 ms |
| center       | 606 ms |

### Expansion freezes the event loop

`resize()` is synchronous by design, and `sparsePixels()` + `RecordingChunk.encode`
inside `writeResize()` are synchronous too. So an expansion is not "placements
queue up" — it is the event loop stopping. Measured with a 5 ms heartbeat:

| expansion         |         wall | **worst single stall** | stalls >20 ms | total blocked |
| ----------------- | -----------: | ---------------------: | ------------: | ------------: |
| 200² → 400²       |       122 ms |              **91 ms** |             1 |         98 ms |
| 500² → 700²       |       506 ms |             **429 ms** |             1 |        443 ms |
| 700² → 1000²      |     1,037 ms |             **924 ms** |             1 |        936 ms |
| **1000² → 1224²** | **1,962 ms** |           **1,756 ms** |         **1** |  **1,776 ms** |

One uninterrupted **1.76 second** stall at the cap. Nothing runs during it:
HTTP, WebSocket frames, pings, PoW handshakes. Given the frontend has a
`CLIENT_ACK_TIMEOUT` close code, an expansion may be disconnecting clients.
`buildImage` is the only part that does not block — sharp is off-thread, which
is why wall (1,962 ms) exceeds blocked (1,776 ms).

### It was one line — and it is gone

`pixels` is sparse as of the change below: an entry exists only for a pixel
somebody painted, and `contains()` answers the bounds question the missing
entry used to. `colors` is untouched and still dense — it is what sharp
renders, and a row of it moves as one memcpy.

Re-measured 1000² → 1224², center anchor, **on a different machine** (Ryzen
laptop, Bun 1.3.14) — so read the two columns against each other and not
against the table above:

| painted | seeded (before) | sparse (after) |
| ------- | --------------: | -------------: |
| blank   |          441 ms |     **9.1 ms** |
| 10%     |          592 ms |    **88.9 ms** |
| 50%     |          895 ms |   **357.5 ms** |
| 100%    |        1,073 ms |   **787.2 ms** |

Faster at every fill level, and the gap widens as the canvas gets emptier —
which is the direction every real canvas points. Growing a `Map` from empty
beats seeding it and overwriting even when every pixel is painted, isolated:

```
grow from empty     : 582ms
array -> new Map    : 641ms   (V8 does not pre-size from it)
seed then overwrite : 1070ms
```

The remaining cost at 100% is `Map` growth, which is inherent; the copy loop
itself no longer allocates, since the old map is dropped whole and its entries
are re-addressed in place.

Memory follows the same shape by construction: ~190 B per **painted** pixel
rather than per addressable one. A 1224² canvas 5% painted holds 75K entries
instead of 1.5M.

### What the cost used to be

Breaking `resize()` apart at 1224²:

```
colors alloc+fill : 3ms
colors row copy   : 3ms
pixels pre-seed   : 470ms   <- 1,498,176 entries, 99% of resize
```

The typed-array work is 6 ms of memcpy. All of the cost is:

```ts
for (let id = 0; id < width * height; id++) {
    pixels.set(id, { id, author: null, tag: null });
}
```

One object plus a Map entry per pixel, allocated for every id whether or not
anyone ever painted it. The same structure is behind the 190 B/px in §2 and the
full-Map scan in §4.

---

## 6. What the newer features cost

Three things now allocate per pixel alongside the canvas. All are flat typed
arrays, so the sizes are exact by construction rather than measured:

| what                                | shape                       | bytes/px | at the cap |
| ----------------------------------- | --------------------------- | -------: | ---------: |
| heat map (`Heatmap.counts`)         | `Uint32Array(area)`         |        4 |     6.0 MB |
| one replay checkpoint               | `Uint8ClampedArray(3·area)` |        3 |     4.5 MB |
| eight checkpoints (`ReplaySession`) | —                           |       24 |    36.0 MB |
| stats ownership pass                | 2 × `BigUint64Array(area)`  |       16 |    24.0 MB |

None of these hold a `PixelMeta` object, which is the whole reason they are
cheap: the canvas costs ~190 B/px for the same coverage. The stats aggregation
deliberately does **not** reuse `CanvasService` for exactly this reason — it
would allocate 1.5M objects to track state it never reads back, ~290 MB against
24 MB.

The heat map and the replay checkpoints are only live while someone is looking
at them; the stats arrays exist for the duration of one aggregation.

`PixelData.offset` costs ~3 B/pixel in deltas — 10% on a tagged pixel. An
absolute epoch-ms `uint64` would have been ~7 B (+23%) for the same information,
since the top 40 bits are identical for every pixel in the file.

## 6.5. What a mode that resizes the canvas costs the recording

A `relocates` mode changes the canvas size as part of how its season is played,
and **every size change writes a keyframe carrying the whole painted canvas**.
Measured by writing one resize keyframe into a real `.mltn` and diffing the file
size (Ryzen laptop, Bun 1.3.14):

| canvas  | painted | pixels | keyframe |  per pixel |
| ------- | ------: | -----: | -------: | ---------: |
| 100×100 |    100% |    10K |  215 KiB | **22.0 B** |
| 100×100 |     25% |   2.5K |   54 KiB |     22.0 B |
| 200×200 |    100% |    40K |  882 KiB |     22.6 B |
| 320×320 |    100% |   102K |  2.3 MiB |     23.8 B |

It tracks the **painted** count, not the area - a quarter-painted canvas costs a
quarter as much - which is the same sparseness `sparsePixels` always had and
which §5's change made cheap to walk.

22 B/px against the 12.3 B/px a mode's _delta_ pixel costs (§7), because a
keyframe carries an absolute id per pixel where a delta packs a run of them.

What that means for Inflation at its default 100×100 ceiling, breathing between
96 and 100 as it does at equilibrium:

| cut every | keyframes/day | per day (full canvas) |
| --------- | ------------: | --------------------: |
| 1 minute  |         1,440 |            **300 MB** |
| 2 minutes |           720 |                150 MB |
| 5 minutes |           288 |                 60 MB |

A three-day season at two minutes is ~450 MB, against ~40 MB for the deltas of
the same season. **The keyframes are the recording.** Two consequences worth
stating before such a season is announced: the shrink delay is a storage knob as
much as a gameplay one, and molten's per-resize video segment has to be dealt
with (a single canvas scaled to a fixed frame) or a season produces thousands of
segments.

---

## 7. What a painting game mode costs the recording

A mode that paints writes ordinary deltas, so its pixels cost what any pixel
costs. Measured by writing 100 deltas of 60 pixels each — one flush's worth of
the Infection mode at its default 4 px/s over the 15 s `syncTime` — into a real
`.mltn` and diffing the file size:

| what                           | measured |
| ------------------------------ | -------: |
| bytes per mode-painted pixel   | **12.3** |
| Infection at 4 px/s, per day   |   4.3 MB |
| Infection at `maxPerTick` (64) |    68 MB |

12.3 B/px rather than the ~9 B a player's pixel costs, because every one
carries an author (`SYSTEM_AUTHORS`) and an `offset`, and none carries a tag.

The 4 px/s figure is the one that matters: a three-day season adds ~13 MB,
which is noise next to what the players themselves write. `maxPerTick` is the
ceiling a misconfigured season could reach, not a rate anything sustains — the
growth curve falls off with the blot's own area, so 64 px/s is only reachable
while the blot is tiny.

`MODES_MAX_PIXELS_PER_SWEEP` (2048) bounds every mode together, which at one
sweep per second is 25 MB/s of recording in the worst case. That is the number
to revisit before adding a third painting mode — not because the disk cares,
but because the same pixels go out to every connected client as `Batch` frames.

**Not measured yet:** how a season-long blot affects `recover()` (§1). The
replay cost is per delta chunk, so it should scale exactly with the figures
above, but a real season is the only way to know.

---

## 8. What a broadcast costs

Everything above measures one canvas. This section measures the other side of a
placement: `broadcast()` (then `src/utils/broadcast.ts`, now `src/core/websocket/broadcast.ts`) walking `clients.all` and
calling `send()` once per socket, which is what `pixel.op.ts` does on **every**
pixel.

**Method:** a Fastify instance with `@fastify/websocket` registered exactly as
`core/app/websocket.ts` registers it (`clientTracking`, `maxPayload: 512`, no
permessage-deflate), a verbatim copy of `broadcast()`, and real
`Envelope.encode(...)` frames. Clients are Bun's native `WebSocket` in four
separate processes, so their decoding never competes with the server's loop.
Nothing else from the app is in the harness — no PoW, no auth, no canvas — since
none of it is per-frame work. Same machine as §1–§5.

Frame sizes, and what building them costs (flat across every run):

| frame                   | bytes | encode |
| ----------------------- | ----: | -----: |
| `pixel` broadcast copy  |  20 B | 2.3 µs |
| `pixel` ack (+cooldown) |  33 B | 2.7 µs |
| `batch` of 64 pixels    | 717 B |  21 µs |

Encoding is not the story. A placement encodes both frames in **~5 µs**, which
is under half a percent of what sending them costs at 1000 clients.

### The cost is the per-socket write, and it is linear

Unpaced, one pre-encoded 20 B frame to everybody:

| clients | µs per broadcast | ns per send | broadcasts/s |
| ------- | ---------------: | ----------: | -----------: |
| 100     |            1,073 |      10,731 |          932 |
| 500     |            5,847 |      11,694 |          171 |
| 1,000   |           11,470 |      11,470 |           87 |
| 2,000   |           26,116 |      13,058 |           38 |
| 5,000   |           73,303 |      14,661 |           14 |

**~11.5 µs per socket, near enough flat**, and CPU time equals wall time to
within 1% — this is one core doing synchronous work, not waiting on anything.

The closure form `pixel.op.ts` actually uses — `broadcast((client) => client ===
socket ? ack : copy)`, a call and a comparison per client — measures the same
(11.2, 11.4, 11.5, 11.4, 12.6 µs per send across the same five sizes). Giving
the author a different frame is free. So is the frame's content: it is the
`send()` that costs, not what is in it.

That gives one number to plan against:

> **~87,000 frames per second.** A broadcast to `N` clients costs `N` of them,
> so the budget is `online × placements/s ≲ 87,000`.

At `GAME_DEFAULT_COOLDOWN=500`, a player placing flat out is 2 frames/s per
viewer, so a season where everyone is placing saturates at **~200 players**.
Nobody plays flat out — but the product `online × rate` is what to watch, and
it is quadratic in a busy season.

### What that does to a running season

200 placements/s for 10 s, one envelope per placement, exactly as today:

| clients | achieved rate | CPU | ran behind by |
| ------- | ------------: | --- | ------------: |
| 100     |         200/s | 39% |             — |
| 500     |         179/s | 97% |         1.2 s |
| 1,000   |          87/s | 99% |        12.9 s |
| 2,000   |          43/s | 99% |        36.2 s |
| 5,000   |          17/s | 99% |       104.8 s |

Multiply the achieved rate by the client count and it is 87–90k every time.

**A saturated tick does not yield at all.** The heartbeat §5 used records
nothing in these rows, and that is the finding rather than an absence of one:
the send loop has no `await` in it, so once the work per tick exceeds the tick,
the process stops returning to the event loop entirely. Pings, PoW handshakes,
HTTP and the sync timer are not "delayed" — they do not run. At 5,000 clients a
**single placement is 73 ms** of uninterrupted synchronous work, which is §5's
expansion freeze except that it happens per pixel rather than a handful of times
a season.

### Coalescing into `Batch` fixes the rate

Same seasons, but the crowd hears one `Batch` envelope per 50 ms tick while the
author still gets its own correlated ack (unicast, so O(1) per placement):

| clients | achieved rate | CPU | worst stall |
| ------- | ------------: | --- | ----------: |
| 100     |         200/s | 18% |      9.7 ms |
| 500     |         200/s | 27% |     12.2 ms |
| 1,000   |         200/s | 38% |     30.3 ms |
| 2,000   |         200/s | 60% |     40.0 ms |
| 5,000   |         167/s | 98% |           — |

Where one envelope per pixel managed 87/s at 1,000 clients, one `Batch` per tick
carries the full 200/s at **38% of a core** — and fewer bytes with it, since a
batched pixel is ~11 B against a 20 B envelope of its own.

Two limits it does not remove. The stall column is real work this time (the loop
does yield between ticks): **one fanout still walks every socket**, so at 2,000
clients a tick blocks for 40 ms whatever it carries. And at 5,000 clients the
ticks alone are 20 × 5,000 = 100k sends/s, past the ceiling alone — the tick
would have to grow, trading latency for reach.

### Measured again, on the code that shipped

The table above models the change; this one is the change. `PlacementPublisher`
(`src/modules/canvas/publisher.ts`) and the real `broadcast()`, driven exactly
as `announce()` drives them — a unicast ack per placement, the id handed to the
publisher for everybody else — with the harness' sockets registered in the real
`clients.all`:

| clients | before      | after     | CPU before | CPU after |
| ------- | ----------- | --------- | ---------: | --------: |
| 1,000   | 87/s of 200 | **200/s** |        99% |   **52%** |
| 2,000   | 43/s of 200 | **200/s** |        99% |   **64%** |

Higher than the 38% the model predicted at 1,000 clients, and the difference is
real work the model left out: the ack is encoded and written per placement, and
the publisher keeps a `Set` and its metrics. The shape is what matters — the
full rate with half a core spare, where before it was 43% of the rate with none.

The worst stall is unchanged by any of this (24 ms at 1,000, 41 ms at 2,000):
one fanout still walks every socket, which is the next section's problem and
not one batching can reach.

### The per-socket write itself, on the other hand, is not fixed

The same fanout on Bun's native WebSocket server (`Bun.serve`), 1,000 clients:

| transport                               | ns per send | broadcasts/s |
| --------------------------------------- | ----------: | -----------: |
| `ws` per-socket `send()` — today        |      11,470 |           87 |
| Bun native, per-socket `send()`         |      12,707 |           79 |
| **Bun native, `server.publish(topic)`** |     **779** |    **1,284** |

The per-socket loop costs the same on both, so **`ws` is not the overhead** —
walking sockets is. `publish()` frames the message once for the whole topic and
fans it out in native code, which is **16× cheaper per client**. Paced at 200
placements/s it holds the full rate at 39% CPU where the `ws` build managed 87/s
at 99%.

It also happens to have the semantics `announce()` wants: `ws.publish()` from
the placing socket goes to every subscriber **except** the sender — checked
directly, three subscribers, and the publisher receives nothing — which is the
ack/copy split the closure exists to express.

**This shipped.** The socket is served by `Bun.serve` on its own port, every
connection subscribes to one topic, and `broadcast()` publishes to it. What it
cost is what the estimate said: the upgrade path, the origin check, `bindUser`,
the PoW handshake and the close-code contract all moved out of the Fastify
route, and `@fastify/websocket` and `ws` left the dependency list with them.
What it bought is in §9.

### Caveats

- Loopback, no TLS, no `cloudflared`. What is measured is the server's own CPU
  per frame, which is the part that saturates; real egress adds to it.
- The four client processes share the same 12 threads (~70% of a core each
  during the 2,000 and 5,000 rows), so those two rows are pessimistic by an
  unknown margin — some of the 11.5 → 14.7 µs drift is likely theirs.
- Single run per data point, as everywhere else here.
- `setPixel`, the recording and the cooldown are not in the harness. §1–§7 cover
  those; this section is the fanout alone.

---

## 9. How many players it carries, and how it fails

§8 measures the cost of a frame. This measures the thing an operator actually
asks: how many people can be placing before it stops working, and what "stops
working" looks like.

**Method:** `bench/stress.ts` — the real `PlacementPublisher` and `broadcast()`,
the harness' sockets in the real `clients.all`, every client placing once per
cooldown, so offered placements/s equals the client count. Each placement sends
a unicast ack to the client that placed it (round-robin) and hands its id to
the publisher, which is what `announce()` does. 15 s per point, cooldown
1000 ms, 50 ms tick.

| clients | offered |    served | CPU  | socket queue | publisher queue | dropped |
| ------- | ------: | --------: | ---- | -----------: | --------------: | ------: |
| 1,000   | 1,000/s |   1,000/s | 53%  |            0 |               — |       0 |
| 2,000   | 2,004/s |   1,997/s | 77%  |            0 |               — |       0 |
| 3,000   | 3,000/s |   2,994/s | 98%  |            0 |               — |       0 |
| 4,000   | 4,002/s | **857/s** | 100% |            0 |           91 px |       0 |
| 5,000   | 5,004/s |  **15/s** | 99%  |            0 |            0 px |       0 |
| 6,000   | 6,000/s |  **12/s** | 100% |            0 |            0 px |       0 |

**The knee is between 3,000 and 4,000**, and past it the fall is steep rather
than gentle.

### It does not accumulate and it does not crash

Worth being precise about, because the intuition is usually the other way. At
every point above — including 6,000 clients, where 12 placements a second get
through out of 6,000 — **no socket holds any queue at all, the publisher holds
none, nothing is dropped, and every client stays connected.**

That follows from the shape of the loop rather than from luck: writing to the
sockets _is_ the bottleneck and it is synchronous, so the server cannot queue
work faster than it drains it. Overload turns into **latency, not memory**. The
process pins one core and serves less and less, and the player sees pixels that
do not appear rather than an error.

Which also means the backpressure limit from §8 never fires here, and should
not be expected to: it is for one client reading slower than the server writes,
which is a different failure from the server being out of core. **There is no
protection against the second one**, and its symptom is silence.

### Two caveats, without which the numbers mislead

- **The clients share the machine.** Six Bun processes hold up to 6,000 sockets
  and take ~100k frames/s on the same 12 threads. At 5,000+ the harness is near
  saturation itself, so the collapse to 12–15/s is the right direction with an
  overstated magnitude. The points up to 3,000 are barely affected.
- An earlier version of the harness bounded its run by a step count rather than
  by the clock, which past saturation simply never finished — 15 s of offered
  load ran for over five minutes. That is a property of the harness and not of
  the server; it is fixed, and it is worth knowing before reading any run that
  takes suspiciously long. Its sibling mistake was sampling the queue every Nth
  step, which past saturation samples about nine times and reports "no queue"
  when it means "never looked".

### After the transport moved

The fanout is `server.publish` on a `Bun.serve` listener now, not a loop over
sockets. Same harness, same cooldown, same 15 s:

| clients | offered | served before | served after | CPU after |
| ------- | ------: | ------------: | -----------: | --------: |
| 3,000   | 3,000/s |       2,994/s |      2,989/s |      104% |
| 5,000   | 5,004/s |      **15/s** |  **4,987/s** |      101% |
| 8,000   | 8,000/s |             — |      6,040/s |      100% |

**The knee moved from ~3,000 to ~6,000**, and what happens past it changed
shape: 8,000 players get 75% of their placements through, where 5,000 used to
get 0.3%. Still no queue anywhere, still nothing dropped, still everybody
connected.

Twofold rather than the fifteenfold §8 measured per frame, and the reason is
the one §8's last paragraph predicted: **the fanout is no longer what runs
out.** The per-placement path is — one unicast ack encoded and written per
placement, which at 6,000 placements a second is what now fills the core. That
is an ordinary throughput problem in a handler rather than a quadratic one in
the fanout, and it wants measuring on its own terms.

### What moves it

The tick costs `clients` writes every 50 ms whatever the cooldown, so this
ceiling is now about **viewers, not placements** — 3,000 people watching cost
the same at a 500 ms cooldown as at a 5 s one. Which is why the next thing to do
is `server.publish` (§8): at 0.78 µs against 11.5 µs per client it is aimed
exactly at the number that runs out here.

## Recommendations

**Done:** the dirty flag and `compressionLevel: 6` (§3).

**Done — coalescing the pixel broadcast, and a backpressure limit (§8).**
`announce()` now hands the pixel id to `PlacementPublisher` and keeps only the
correlated ack as a unicast, which takes 1,000 viewers from 87 of 200
placements a second at a full core to the full 200 at half of one. A socket
holding more than `WEBSOCKET_MAX_BUFFERED_BYTES` of unsent data is closed
rather than written to; before that the queue was server memory with no bound
on it at all. What is left of the problem is the stall — one fanout still walks
every socket, 41 ms at 2,000 clients — and that one needs the transport, not
the protocol.

**Not done, and deliberately so — typed arrays for `pixels`.** Replacing the
Map with parallel `BigUint64Array`s would make resize row memcpys (~6 ms instead
of 626 ms) and drop memory ~190 → ~19 B/px. But `resize` is only 626 ms of the
1,613 ms locked span; the other 987 ms is `sparsePixels()` + protobuf encode,
which typed arrays barely touch since the `PixelData` objects still have to be
materialised. Realistically it takes the freeze from ~1.76 s to ~1.0 s — **under
2×, not 100×** — on an admin operation that happens a handful of times a season,
in exchange for refactoring the structure read on every single pixel placement.

Revisit when one of these becomes true:

- `MAX_CANVAS_AREA` is raised past ~2M — note §4 now puts the tagged ceiling
  at ~2.2M, so this is nearer than it was;
- per-instance memory starts mattering (several canvases, tighter containers);
- production shows `CLIENT_ACK_TIMEOUT` disconnects correlated with expansions.

**If the expansion freeze itself is the problem**, the higher-leverage target is
the keyframe encode (61% of the locked span), not the Map. The buffer can be
built incrementally across microtasks and still written as one chunk — the
format needs one chunk on disk, not one synchronous encode.

A cheaper middle option for the Map: make it _sparse_ (only touched pixels).
`blank()` becomes instant, which also helps every `canvas.reset()` at season
start (~480 ms inside the lock in `start()`), and a 10%-painted expansion drops
to ~60 ms. A fully-painted one does not improve.

Loading (§1) needs no work at any plausible season size.

**Considered and rejected — lowering `config.syncTime` from 15 s.** The case
for it was that a delta covering 15 s made a slow molten render stutter: a
window's pixels landing in one frame, then a freeze. That is no longer true.
`PixelData.offset` (§6) lets the renderer place each pixel at its real time
_within_ a delta, so the flush interval no longer sets the video's time
resolution. What remained did not justify it:

- crash loss is already bounded at one tick and fsynced per delta, so 15× the
  fsyncs would save at most 15 s of placements players simply repaint;
- the heat map counts flush windows by definition, so changing the interval
  silently rescales what "hot" means between seasons;
- §1 shows framing cost dominates at low pixels-per-delta — more, smaller
  deltas make recovery slower, not faster.

## On "expansion used to take 10 minutes"

There is no older implementation to compare against — at `HEAD`,
`CanvasService.width/height` are `readonly`, there is no `resize()` method, and
`src/modules/game/routes/` contains only `get`/`patch`/`index`. Canvas
expansion is **new in this changeset**.

Two candidates for the 10-minute memory, neither verified:

- Before an expand endpoint existed, growing a canvas meant changing config and
  restarting — which replays the entire season log (§1) on top of process
  startup.
- The old recording format wrote periodic keyframes on
  `KEYFRAME_MAX_INTERVAL_MS = 60_000 * 10` — **exactly 10 minutes** (removed in
  this changeset). A change might not have been durably snapshotted for up to
  that long.

Also note the ~2 s figure is bounded by `MAX_CANVAS_AREA`. The routes as
originally written allowed 4096×4096 (16.7M pixels), where the pre-seed alone
extrapolates to ~5.3 s of blocking, the keyframe to ~500 MB at the tagged rate
(unreadable — 8× over the 64 MiB chunk limit), and the canvas to ~3 GB of RSS.
