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

Replaying the delta log on boot, onto a 1000×1000 canvas.

| deltas        | px/delta | total px |        file |      recover |
| ------------- | -------: | -------: | ----------: | -----------: |
| 1,000         |        1 |       1K |      0.0 MB |       396 ms |
| 10,000        |        1 |      10K |      0.3 MB |       368 ms |
| 100,000       |        1 |     100K |      2.6 MB |       534 ms |
| **1,000,000** |    **1** |   **1M** | **25.6 MB** | **2,395 ms** |
| 10,000        |      100 |       1M |     13.3 MB |     1,265 ms |
| 1,000         |    1,000 |       1M |     13.2 MB |     1,176 ms |

A million deltas recovers in **~2.4 s**. Subtracting the ~375 ms canvas
allocation, replay runs at roughly **500K chunks/s** or **1.1M pixels/s**.

Chunk framing dominates at one pixel per delta: the same million pixels packed
into realistically-sized ticks costs about half as much. For scale, one delta
per `config.syncTime` means 1M deltas is ~173 days of continuous play — this is
far past any real season, and loading is not a concern at any plausible size.

## 2. Canvas allocation and memory

Constructing a blank canvas (`blank()` — a `Uint8ClampedArray` plus the
`pixels` Map).

| canvas              | pixels |    alloc |    RSS | bytes/px |
| ------------------- | -----: | -------: | -----: | -------: |
| 1000×1000           |     1M |   434 ms | 181 MB |      190 |
| 1224×1224 (the cap) |   1.5M |   480 ms | 212 MB |      148 |
| 2000×2000           |     4M | 1,457 ms | 722 MB |      189 |
| 3162×3162           |    10M | 3,498 ms |      — |        — |

Roughly **0.35 µs and 190 bytes per pixel**, linear in area.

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
`readChunks` and molten's reader reject anything over 64 MiB as corrupt —
truncating the recording from that offset on. Fully painted:

| canvas                  |   pixels |    keyframe | vs 64 MiB |
| ----------------------- | -------: | ----------: | --------: |
| 500×500                 |     250K |      5.0 MB |        8% |
| 1000×1000               |       1M |     19.9 MB |       31% |
| **1224×1224 (the cap)** | **1.5M** | **29.8 MB** |   **47%** |
| 1414×1414               |       2M |     39.8 MB |       62% |
| 2000×2000               |       4M |     81.4 MB |  **127%** |

Measured cost is **~21 bytes/pixel**, putting the true ceiling at ~3.2M pixels.
`MAX_CANVAS_AREA` (1.5M, `src/modules/canvas/types.ts`) sits at 47% — about 2×
headroom, which is where it should be.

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

### It is one line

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

## Recommendations

**Done:** the dirty flag and `compressionLevel: 6` (§3).

**Not done, and deliberately so — typed arrays for `pixels`.** Replacing the
Map with parallel `BigUint64Array`s would make resize row memcpys (~6 ms instead
of 626 ms) and drop memory ~190 → ~19 B/px. But `resize` is only 626 ms of the
1,613 ms locked span; the other 987 ms is `sparsePixels()` + protobuf encode,
which typed arrays barely touch since the `PixelData` objects still have to be
materialised. Realistically it takes the freeze from ~1.76 s to ~1.0 s — **under
2×, not 100×** — on an admin operation that happens a handful of times a season,
in exchange for refactoring the structure read on every single pixel placement.

Revisit when one of these becomes true:

- `MAX_CANVAS_AREA` is raised past ~2M;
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
extrapolates to ~5.3 s of blocking, the keyframe to ~350 MB (unreadable — 5×
over the 64 MiB chunk limit), and the canvas to ~3 GB of RSS.
