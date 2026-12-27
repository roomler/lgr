/**
 * FR-20.129 (#1293): which versions of LGR work together, said in this one place.
 *
 * **The oldest supported server** is the release before the newest one. The sale page of a release works on it (a way back), and it
 * serves the page of the newest (an update), and the newest LGR Desktop sells on it. Two releases back is outside the rule.
 *
 * **At each server release**, in the commit that sets its version (`packages/server/Cargo.toml`):
 *  1. set `OLDEST_SUPPORTED_SERVER` to the release before it. `scripts/check-supported-server.ts` stops the signed build otherwise;
 *  2. run, between that server and the new one, the lab lanes `way-back` with the proof of the version before, `skew`, and
 *     `shop-ubuntu` twice: the newest LGR Desktop on the oldest supported server, the oldest allowed one on the new server.
 *
 * ⚠ **The oldest allowed LGR Desktop is not here, and no server holds one by itself.** `DESKTOP_MIN_VERSION` alone sets it, and it is
 * empty. Below it a till gets no credential (426), and the shell needs one to look for its update, to fetch it, and to say which
 * version it runs: a till below the floor can neither update by itself nor come back after an update by hand, until it is enrolled
 * anew or the floor is lowered. A floor belongs here once a till below it can still update by itself (#1697).
 * Until then "the oldest allowed one" above is the oldest one **proven**: 0.1.18. An older one is taken, updates by itself, and is not proven.
 */
export const OLDEST_SUPPORTED_SERVER = '0.1.17'
