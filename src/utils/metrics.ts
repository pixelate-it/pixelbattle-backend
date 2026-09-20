/**
 * A metrics registry, in about a hundred lines and with no dependency.
 *
 * What it exists for is `BENCHMARKS.md` §8: the fanout costs one write per
 * connected client per frame, so the thing that runs out is a product of two
 * numbers nobody was watching. A log line cannot answer "is it getting worse" -
 * that is a question about a trend, which is what a scrape is for.
 *
 * Deliberately small. There are no histogram buckets, so no quantiles: a
 * summary carries `_sum`, `_count` and a `_max`, which answers "what does this
 * cost on average" and "what was the worst one", and the worst one is the
 * figure that matters for a stall. Add buckets if a quantile is ever actually
 * needed, rather than carrying the machinery for one in advance.
 */

const PREFIX = "pixelbattle_";

interface Instrument {
    render(): string[];
}

const instruments: Instrument[] = [];

function register<T extends Instrument>(instrument: T): T {
    instruments.push(instrument);
    return instrument;
}

function head(name: string, help: string, type: string) {
    return [
        `# HELP ${PREFIX}${name} ${help}`,
        `# TYPE ${PREFIX}${name} ${type}`,
    ];
}

class Counter implements Instrument {
    private value = 0;

    constructor(
        private readonly name: string,
        private readonly help: string,
    ) {}

    public inc(by = 1) {
        this.value += by;
    }

    public render() {
        return [
            ...head(this.name, this.help, "counter"),
            `${PREFIX}${this.name} ${this.value}`,
        ];
    }
}

/**
 * A counter split by one label.
 *
 * **The label's values must come from a closed set** - an enum, a status, a
 * reason. A label carrying anything a client controls (an address, a user id)
 * turns this registry into a memory leak that grows with exactly the traffic
 * you would least like to be paying for.
 */
class LabelledCounter implements Instrument {
    private readonly values = new Map<string, number>();

    constructor(
        private readonly name: string,
        private readonly help: string,
        private readonly label: string,
    ) {}

    public inc(value: string, by = 1) {
        this.values.set(value, (this.values.get(value) ?? 0) + by);
    }

    public render() {
        if (!this.values.size) return [];

        return [
            ...head(this.name, this.help, "counter"),
            ...[...this.values].map(
                ([value, count]) =>
                    `${PREFIX}${this.name}{${this.label}="${escape(value)}"} ${count}`,
            ),
        ];
    }
}

/** Read at scrape time, so nothing has to be maintained per event. */
class Gauge implements Instrument {
    private read: (() => number) | null = null;

    constructor(
        private readonly name: string,
        private readonly help: string,
    ) {}

    /** Points the gauge at its source. Until then it renders nothing. */
    public bind(read: () => number) {
        this.read = read;
    }

    public render() {
        if (!this.read) return [];

        return [
            ...head(this.name, this.help, "gauge"),
            `${PREFIX}${this.name} ${this.read()}`,
        ];
    }
}

class Summary implements Instrument {
    private sum = 0;
    private count = 0;
    private max = 0;

    constructor(
        private readonly name: string,
        private readonly help: string,
    ) {}

    public observe(value: number) {
        this.sum += value;
        this.count++;
        if (value > this.max) this.max = value;
    }

    public render() {
        if (!this.count) return [];

        return [
            ...head(this.name, this.help, "summary"),
            `${PREFIX}${this.name}_sum ${this.sum}`,
            `${PREFIX}${this.name}_count ${this.count}`,
            ...head(`${this.name}_max`, `${this.help} (worst seen)`, "gauge"),
            `${PREFIX}${this.name}_max ${this.max}`,
        ];
    }
}

function escape(value: string) {
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "");
}

const counter = (name: string, help: string) =>
    register(new Counter(name, help));
const labelled = (name: string, help: string, label: string) =>
    register(new LabelledCounter(name, help, label));
const gauge = (name: string, help: string) => register(new Gauge(name, help));
const summary = (name: string, help: string) =>
    register(new Summary(name, help));

/**
 * Every instrument in the app, declared in one place so a name cannot be
 * claimed twice, and bound to its source by whichever plugin owns it.
 */
export const metrics = {
    ws: {
        clients: gauge("ws_clients", "Open WebSocket connections."),
        authenticated: gauge(
            "ws_clients_authenticated",
            "Signed-in players, which is the number shown as online.",
        ),
        framesSent: counter(
            "ws_frames_sent_total",
            "Frames written to a socket by broadcast().",
        ),
        bytesSent: counter(
            "ws_bytes_sent_total",
            "Bytes written to sockets by broadcast().",
        ),
        fanoutSeconds: summary(
            "ws_fanout_seconds",
            "Time one broadcast spent walking every socket.",
        ),
        bufferedMax: gauge(
            "ws_buffered_bytes_max",
            "Largest outbound queue held by any one socket.",
        ),
        backpressureDrops: counter(
            "ws_backpressure_drops_total",
            "Sockets closed for falling too far behind to catch up.",
        ),
        ipRateCloses: counter(
            "ws_ip_rate_closes_total",
            "Sockets closed for tipping their address' aggregate message rate.",
        ),
        connectRefused: counter(
            "ws_connect_refused_total",
            "Upgrade attempts refused for arriving faster than an address may open them.",
        ),
        violations: labelled(
            "ws_violations_total",
            "Anti-abuse strikes recorded, by reason.",
            "reason",
        ),
    },
    http: {
        rateLimited: labelled(
            "http_rate_limited_total",
            "HTTP requests refused with a 429, by rate-limit tier.",
            "tier",
        ),
    },
    canvas: {
        pixelsPlaced: counter(
            "pixels_placed_total",
            "Pixels accepted from players.",
        ),
        pending: gauge(
            "publisher_pending",
            "Pixels waiting to go out in the next batch.",
        ),
        flushSeconds: summary(
            "publisher_flush_seconds",
            "Time one batch flush took, fanout included.",
        ),
        painted: gauge(
            "canvas_painted_pixels",
            "Pixels somebody has painted this season.",
        ),
        width: gauge("canvas_width", "Canvas width."),
        height: gauge("canvas_height", "Canvas height."),
    },
    game: {
        running: gauge("game_running", "1 while a season is running."),
    },
    /* BaseRepository's in-memory cache, summed across every table's
     * repository - see core/app/repository.ts, the one place that can see
     * them all to bind these. Not split by table: this registry stays
     * intentionally small, and "which table" is a debugging question a log
     * line answers better than a permanent label would. */
    db: {
        cacheHits: counter(
            "db_cache_hits_total",
            "Repository reads served from memory, including a cached miss.",
        ),
        cacheMisses: counter(
            "db_cache_misses_total",
            "Repository reads that reached Postgres.",
        ),
        cacheEntries: gauge(
            "db_cache_entries",
            "Rows and cached misses currently held across every repository.",
        ),
        pendingWrites: gauge(
            "db_cache_pending_writes",
            "Keys BaseRepository's write-ordering guard is still tracking.",
        ),
    },
    process: {
        resident: gauge("process_resident_bytes", "Resident set size."),
    },

    /** The whole registry, in Prometheus text exposition format. */
    render() {
        const lines = instruments.flatMap((instrument) => instrument.render());
        return lines.length ? lines.join("\n") + "\n" : "";
    },
};

metrics.process.resident.bind(() => process.memoryUsage().rss);
