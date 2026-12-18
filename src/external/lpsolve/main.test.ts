/**
 * Tests for lp_solve stdout parsing.
 *
 * clean_data() is line-ending sensitive: lp_solve emits LF on Linux/macOS and
 * CRLF on Windows. Splitting on "\r\n" alone (the historical behaviour) turned
 * the entire Unix output into a single unparsable line. See PR #104.
 */
import { describe, expect, it } from "vitest";
import lpsolve from "./main";
import External from "../main";

const cleanData = (lpsolve as { clean_data: (data: string) => Record<string, string> }).clean_data;

/** Typical `lp_solve -S2` body, in whatever line ending the host produces. */
function lpSolveOutput(eol: string): string {
    return ["Actual values of the variables:", "table: 8", "dresser: 3", "offcut: 0", ""].join(eol);
}

describe("lpsolve clean_data", () => {
    it("is reachable through the external solver registry", () => {
        expect(typeof External.lpsolve?.clean_data).toBe("function");
    });

    it("parses LF-terminated output (Linux/macOS)", () => {
        expect(cleanData(lpSolveOutput("\n"))).toEqual({ table: "8", dresser: "3" });
    });

    it("parses CRLF-terminated output (Windows)", () => {
        expect(cleanData(lpSolveOutput("\r\n"))).toEqual({ table: "8", dresser: "3" });
    });

    it("normalizes every line break, not just the first", () => {
        // PR #104 used String.prototype.replace with a string pattern, which
        // only rewrites the first occurrence. With three CRLF-joined lines a
        // non-global replace still leaves the tail glued together.
        const result = cleanData(lpSolveOutput("\r\n"));
        expect(Object.keys(result)).toHaveLength(2);
    });

    it("unescapes literal backslash-r-backslash-n sequences", () => {
        const escaped = "table: 8\\r\\ndresser: 3\\r\\n";
        expect(cleanData(escaped)).toEqual({ table: "8", dresser: "3" });
    });

    it("drops zero-valued variables", () => {
        expect(cleanData("table: 8\noffcut: 0\n")).toEqual({ table: "8" });
    });

    it("drops header and blank lines that do not end in a digit", () => {
        const result = cleanData(lpSolveOutput("\n"));
        expect(result).not.toHaveProperty("Actual values of the variables:");
        expect(Object.keys(result)).toEqual(["table", "dresser"]);
    });

    it("returns an empty object for output with no variables", () => {
        expect(cleanData("")).toEqual({});
        expect(cleanData("no solution\n")).toEqual({});
    });
});
