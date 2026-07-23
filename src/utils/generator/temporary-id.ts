export class TemporaryId {
    private sequence = 0;

    get nextId() {
        this.sequence = (this.sequence + 1) >>> 0;
        // 0 is the wire-level sentinel for "uncorrelated" (see Envelope.id
        // usage in websocket.ts/pixel.op.ts) - never hand it out, even after
        // a uint32 wraparound on a very long-lived connection.
        if (this.sequence === 0) this.sequence = 1;
        return this.sequence;
    }
}
