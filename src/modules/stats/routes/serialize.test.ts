import { expect, test } from "bun:test";
import { serializeSeasonRow } from "./serialize";

test("the public season row never exposes extension data", () => {
    const result = serializeSeasonRow({
        achievements: "0",
        behavior: { sample: 123 },
    } as never);
    expect(result).not.toHaveProperty("behavior");
    expect(JSON.stringify(result)).not.toContain("sample");
});
