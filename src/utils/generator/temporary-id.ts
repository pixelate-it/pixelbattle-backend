export class TemporaryId {
    private sequence = 1;

    get nextId() {
        this.sequence = (this.sequence + 1) >>> 0;
        return this.sequence;
    }
}
