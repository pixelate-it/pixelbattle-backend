import type { CanvasService } from "@modules/canvas/service";

/**
 * Hands a stopped mode's pixels back to nobody.
 *
 * The colours stay exactly as they are - the point is not to undo the mode but
 * to stop its work being *its* work: nothing will grow it, nothing counts it,
 * and it reads to the rest of the server like a moderator fill. Players can
 * paint over it as they always could.
 *
 * Not broadcast, and deliberately so: no pixel changes colour, so there is
 * nothing a client could render differently. The writes still go into the next
 * delta, which is what keeps the recording's account of authorship honest.
 *
 * The caller holds `canvas.exclusive()`.
 */
export function releasePixels(canvas: CanvasService, author: bigint): number {
    let released = 0;

    for (const [, meta] of canvas.pixels) {
        if (meta.author !== author) continue;

        canvas.setPixel(
            {
                x: meta.x,
                y: meta.y,
                color: canvas.getColor(meta.x, meta.y),
                author: null,
                tag: null,
            },
            /* Its own placement time, not now: the pixel was painted when it
             * was painted, and restamping the lot would tell every reader the
             * canvas was repainted wholesale at the moment somebody reached
             * for the off switch. */
            meta.placedAt,
        );

        released++;
    }

    return released;
}
