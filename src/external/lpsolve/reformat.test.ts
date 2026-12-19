/**
 * Tests for LP format conversion (reformat.js).
 *
 * Binary variables must survive conversion to LP text: without a `bin`
 * declaration the external solver treats them as continuous variables with
 * no upper bound, silently changing the problem.
 */
import { describe, expect, it } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reformat = require("./reformat.js") as (model: unknown) => any;

describe("reformat (JSON -> LP text)", () => {
    it("emits bin declarations for binary variables", () => {
        const output = reformat({
            optimize: "o",
            opType: "max",
            constraints: { c1: { max: 10 } },
            variables: { x: { o: 1, c1: 1 }, y: { o: 2, c1: 1 } },
            binaries: { x: 1 },
            ints: { y: 1 },
        }) as string;
        expect(output).toContain("bin x;");
        expect(output).toContain("int y;");
    });

    it("round-trips binaries, ints, and unrestricted variables", () => {
        const text = reformat({
            optimize: "o",
            opType: "max",
            constraints: { c1: { max: 10 } },
            variables: {
                x: { o: 1, c1: 1 },
                y: { o: 2, c1: 1 },
                z: { o: 1, c1: 1 },
            },
            binaries: { x: 1 },
            ints: { y: 1 },
            unrestricted: { z: 1 },
        }) as string;
        const model = reformat(text);
        expect(model.binaries).toEqual({ x: 1 });
        expect(model.ints).toEqual({ y: 1 });
        expect(model.unrestricted).toEqual({ z: 1 });
    });

    it("treats false int/binary/unrestricted flags as unset", () => {
        const output = reformat({
            optimize: "o",
            opType: "max",
            constraints: { c1: { max: 10 } },
            variables: { x: { o: 1, c1: 1 } },
            binaries: { x: false },
            ints: { x: false },
            unrestricted: { x: false },
        }) as string;
        expect(output).not.toContain("bin ");
        expect(output).not.toContain("int ");
        expect(output).not.toContain("unrestricted ");
    });

    it("omits bin declarations when there are no binary variables", () => {
        const output = reformat({
            optimize: "o",
            opType: "max",
            constraints: { c1: { max: 10 } },
            variables: { x: { o: 1, c1: 1 } },
        }) as string;
        expect(output).not.toContain("bin ");
    });

    it("labels constraint rows so lp_solve keeps single-variable rows", () => {
        // An unlabelled "1 x <= 0;" row is read by lp_solve as a bound,
        // and the following "bin x;" would reset it to 0..1.
        const output = reformat({
            optimize: "o",
            opType: "max",
            constraints: { off: { max: 0 } },
            variables: { x: { o: 1, off: 1 } },
            binaries: { x: 1 },
        }) as string;
        expect(output).toContain("R1: 1 x <= 0;");
        expect(output).toContain("bin x;");
        const model = reformat(output);
        expect(model.binaries).toEqual({ x: 1 });
        expect(Object.values(model.constraints)).toEqual([{ max: 0 }]);
    });
});
