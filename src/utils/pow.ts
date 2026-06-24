export const DIFFICULTY = 4;
export const TIMEOUT = 10_000;

export function check(challenge: string, nonce: string): boolean {
    const hasher = new Bun.CryptoHasher("sha256");
    const hash = hasher.update(challenge).update(nonce).digest("hex");

    return hash.startsWith(PREFIX);
}

export function generate() {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
        "hex"
    );
}

const PREFIX = "0".repeat(DIFFICULTY);
