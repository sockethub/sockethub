import { describe, expect, test } from "bun:test";

import { CAPS_VER, capsVerification } from "./caps.js";

describe("XEP-0115 caps", () => {
    test("the verification string is stable", () => {
        // Pinned to a known value: the caps test in index.test.ts compares against
        // the code's own CAPS_VER, so a broken verification-string algorithm would
        // otherwise still pass.
        expect(CAPS_VER).toEqual("rCwKFD2N289g77Zno4YHjSXTCwo=");
        expect(capsVerification()).toEqual(CAPS_VER);
    });
});
