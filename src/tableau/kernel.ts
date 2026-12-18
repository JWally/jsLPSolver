/**
 * @file src/tableau/kernel.ts
 * @description WebAssembly SIMD kernels for pivot normalization and row updates
 *
 * The pivot's rank-1 update (row -= coefficient * pivotRow for every active row)
 * is the dominant cost in large LP/MIP solves. This module builds a compact,
 * zero-dependency WebAssembly SIMD (f64x2) module at load time providing:
 *
 * - `normalize`: 4x-unrolled f64x2 pivot-row division + noise zeroing (|x|<=1e-16),
 *   producing a dense scratch copy and recording the byte offsets of non-zero
 *   64-byte (8-double / cache-line) blocks.
 * - `collectSparse`: packs non-zero (colByteOffset, value) pairs in WASM memory
 *   for very sparse pivot rows.
 * - `update`: 4x-unrolled dense f64x2 rank-1 update across all columns.
 * - `updateBlocks`: cache-line block-sparse f64x2 rank-1 update that skips all
 *   zero 64-byte blocks of the pivot row, cutting DRAM traffic on sparse/semi-sparse
 *   tableaus while producing bit-identical results.
 * - `updateSparse`: 2x-unrolled indexed-sparse WASM rank-1 update for ultra-sparse
 *   pivot rows (eliminating the JS fallback and rescan).
 *
 * All three update kernels optionally mirror column 0 (RHS) into a contiguous
 * L1-resident Float64Array in WASM memory (`rhsOut >= 0`) so dual simplex's
 * leaving-row scan avoids striding across multi-megabyte matrices.
 */

/** update(pivotRowByteOffset, width, height, pivotRow, pivotColumn, quotient, rhsOut) */
type UpdateFunction = (
    pivotRowOffset: number,
    width: number,
    height: number,
    pivotRow: number,
    pivotColumn: number,
    quotient: number,
    rhsOut: number
) => void;

/** updateBlocks(pivotRowByteOffset, blkOut, nBlocks, width, height, pivotRow, pivotColumn, quotient, rhsOut) */
type UpdateBlocksFunction = (
    pivotRowOffset: number,
    blkOut: number,
    nBlocks: number,
    width: number,
    height: number,
    pivotRow: number,
    pivotColumn: number,
    quotient: number,
    rhsOut: number
) => void;

/** updateSparse(idxOut, valOut, nSparse, width, height, pivotRow, pivotColumn, quotient, rhsOut) */
type UpdateSparseFunction = (
    idxOut: number,
    valOut: number,
    nSparse: number,
    width: number,
    height: number,
    pivotRow: number,
    pivotColumn: number,
    quotient: number,
    rhsOut: number
) => void;

/** normalize(pivotRowByteOffset, width, quotient, scratchByteOffset, blkOut, blkCountPtr): entries kept */
type NormalizeFunction = (
    rowOffset: number,
    width: number,
    quotient: number,
    scratchOffset: number,
    blkOut: number,
    blkCountPtr: number
) => number;

/** collectSparse(pivotRowByteOffset, width, idxOut, valOut): nSparse */
type CollectSparseFunction = (
    pivotRowOffset: number,
    width: number,
    idxOut: number,
    valOut: number
) => number;

/** Kernel bound to one matrix allocation. */
export interface PivotKernel {
    update: UpdateFunction;
    updateBlocks: UpdateBlocksFunction;
    updateSparse: UpdateSparseFunction;
    /**
     * Divide the pivot row by the pivot element, zero entries that are or
     * become noise, leave a dense copy in pivotRow, and record non-zero
     * 64-byte block offsets in blockOffsets / blockCount[0].
     */
    normalize: NormalizeFunction;
    collectSparse: CollectSparseFunction;
    /** Dense pivot row scratch, in the same memory as the matrix. */
    pivotRow: Float64Array;
    /** Byte offset of pivotRow in the memory. */
    pivotRowOffset: number;
    /** Byte offset of 64-byte non-zero block offsets (Int32Array). */
    blockOffsetsByte: number;
    /** Single-element Int32Array holding nBlocks written by normalize. */
    blockCount: Int32Array;
    /** Byte offset of blockCount[0]. */
    blockCountByte: number;
    /** Byte offset of sparse column byte offsets (Int32Array). */
    sparseIdxByte: number;
    /** Byte offset of sparse column values (Float64Array). */
    sparseValByte: number;
    /** Contiguous RHS mirror (Float64Array) in WASM memory for L1-resident phase 1 scans. */
    rhsMirror: Float64Array;
    /** Byte offset of rhsMirror in WASM memory. */
    rhsMirrorByte: number;
}

/** Matrices below this many cells stay plain arrays (setup would cost more than it saves). */
const MIN_CELLS = 2048;
const PAGE_BYTES = 65536;

// --- Minimal WebAssembly binary emitter (zero dependencies) ---

const I32 = 0x7f;
const F64 = 0x7c;
const V128 = 0x7b;

function uleb(v: number): number[] {
    const out: number[] = [];
    let n = v >>> 0;
    do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
    } while (n !== 0);
    return out;
}

function sleb(v: number): number[] {
    const out: number[] = [];
    let n = v | 0;
    let more = true;
    while (more) {
        let b = n & 0x7f;
        n >>= 7;
        if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
            more = false;
        } else {
            b |= 0x80;
        }
        out.push(b);
    }
    return out;
}

function f64Bytes(v: number): number[] {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    return Array.from(new Uint8Array(buf));
}

function section(id: number, body: number[]): number[] {
    return [id, ...uleb(body.length), ...body];
}

function encodeFunc(locals: Array<[number, number]>, code: number[]): number[] {
    const body: number[] = [...uleb(locals.length)];
    for (const [count, type] of locals) {
        body.push(...uleb(count), type);
    }
    body.push(...code, 0x0b);
    return [...uleb(body.length), ...body];
}

const EPS_BYTES = f64Bytes(1e-16);
const ZERO_BYTES = f64Bytes(0);

// Opcode helpers
const localGet = (i: number) => [0x20, ...uleb(i)];
const localSet = (i: number) => [0x21, ...uleb(i)];
const localTee = (i: number) => [0x22, ...uleb(i)];
const i32Const = (n: number) => [0x41, ...sleb(n)];
const f64ConstEps = () => [0x44, ...EPS_BYTES];
const f64ConstZero = () => [0x44, ...ZERO_BYTES];
const i32Load = (o = 0) => [0x28, 2, ...uleb(o)];
const f64Load = (o = 0) => [0x2b, 3, ...uleb(o)];
const i32Store = (o = 0) => [0x36, 2, ...uleb(o)];
const f64Store = (o = 0) => [0x39, 3, ...uleb(o)];
const v128Load = (o = 0) => [0xfd, 0, 3, ...uleb(o)];
const v128Store = (o = 0) => [0xfd, 11, 3, ...uleb(o)];
const f64x2Splat = [0xfd, 20];
const f64x2Le = [0xfd, 75];
const v128Not = [0xfd, 77];
const v128And = [0xfd, 78];
const v128Or = [0xfd, 80];
const i64x2Bitmask = [0xfd, 196, 1];
const f64x2Abs = [0xfd, 236, 1];
const f64x2Sub = [0xfd, 241, 1];
const f64x2Mul = [0xfd, 242, 1];
const f64x2Div = [0xfd, 243, 1];

/** Emit a single 16-byte lane of normalize at offset `o` from `$c` and `$p`, leaving bitmask on stack. */
function emitNormLane(
    c: number,
    p: number,
    o: number,
    v: number,
    x: number,
    keep: number,
    q: number,
    eps: number
): number[] {
    return [
        ...localGet(c),
        ...v128Load(o),
        ...localTee(v),
        ...localGet(q),
        ...f64x2Div,
        ...localTee(x),
        ...f64x2Abs,
        ...localGet(eps),
        ...f64x2Le,
        ...localGet(v),
        ...f64x2Abs,
        ...localGet(eps),
        ...f64x2Le,
        ...v128Or,
        ...v128Not,
        ...localTee(keep),
        ...localGet(x),
        ...v128And,
        ...localSet(x),
        ...localGet(c),
        ...localGet(x),
        ...v128Store(o),
        ...localGet(p),
        ...localGet(x),
        ...v128Store(o),
        ...localGet(keep),
        ...i64x2Bitmask,
    ];
}

/** Emit a single 16-byte lane of rank-1 update: mem[c+o] -= v * mem[q+o]. */
function emitUpdateLane(c: number, q: number, v: number, o: number): number[] {
    return [
        ...localGet(c),
        ...localGet(c),
        ...v128Load(o),
        ...localGet(v),
        ...localGet(q),
        ...v128Load(o),
        ...f64x2Mul,
        ...f64x2Sub,
        ...v128Store(o),
    ];
}

/** Emit optional RHS mirror store: if (rhsOut >= 0) mem[rhsOut + r*8] = mem[row]. */
function emitRhsMirrorStore(rhsOut: number, r: number, row: number): number[] {
    return [
        ...localGet(rhsOut),
        ...i32Const(0),
        0x4e, // i32.ge_s
        0x04,
        0x40, // if
        ...localGet(rhsOut),
        ...localGet(r),
        ...i32Const(3),
        0x74, // i32.shl
        0x6a, // i32.add
        ...localGet(row),
        ...f64Load(0),
        ...f64Store(0),
        0x0b, // end if
    ];
}

function buildKernelModule(): Uint8Array {
    // Function 0: normalize(row:i32, w:i32, quot:f64, p:i32, blkOut:i32, blkCountPtr:i32) -> i32
    // Params: 0=$row, 1=$w, 2=$quot, 3=$p, 4=$blkOut, 5=$blkCountPtr
    // Locals:
    //   i32: 6=$c, 7=$end, 8=$end2, 9=$end8, 10=$n, 11=$nb, 12=$mask, 13=$off
    //   v128: 14=$v, 15=$x, 16=$keep, 17=$q, 18=$eps
    //   f64: 19=$s, 20=$t
    const fnNormalize = encodeFunc(
        [
            [8, I32],
            [5, V128],
            [2, F64],
        ],
        [
            ...localGet(2),
            ...f64x2Splat,
            ...localSet(17),
            ...f64ConstEps(),
            ...f64x2Splat,
            ...localSet(18),
            ...localGet(0),
            ...localSet(6), // c = row
            ...localGet(0),
            ...localGet(1),
            ...i32Const(3),
            0x74, // shl
            0x6a, // add
            ...localTee(7), // end = row + w*8
            ...i32Const(15),
            0x6b, // sub
            ...localSet(8), // end2 = end - 15
            ...localGet(0),
            ...localGet(1),
            ...i32Const(-8),
            0x71, // w & ~7
            ...i32Const(3),
            0x74,
            0x6a,
            ...localSet(9), // end8 = row + (w & ~7) * 8

            // Main 64-byte (8-double) loop: records non-zero 64-byte block offsets
            0x02,
            0x40, // block $d8
            0x03,
            0x40, // loop $l8
            ...localGet(6),
            ...localGet(9),
            0x4f, // ge_u
            0x0d,
            1, // br_if $d8
            ...emitNormLane(6, 3, 0, 14, 15, 16, 17, 18),
            ...emitNormLane(6, 3, 16, 14, 15, 16, 17, 18),
            ...i32Const(2),
            0x74,
            0x72, // or
            ...emitNormLane(6, 3, 32, 14, 15, 16, 17, 18),
            ...i32Const(4),
            0x74,
            0x72,
            ...emitNormLane(6, 3, 48, 14, 15, 16, 17, 18),
            ...i32Const(6),
            0x74,
            0x72,
            ...localTee(12), // mask
            0x04,
            0x40, // if (mask !== 0)
            ...localGet(10),
            ...localGet(12),
            0x69, // i32.popcnt
            0x6a,
            ...localSet(10), // n += popcnt(mask)
            ...localGet(4),
            ...localGet(11),
            ...i32Const(2),
            0x74,
            0x6a,
            ...localGet(13), // off
            ...i32Store(0),
            ...localGet(11),
            ...i32Const(1),
            0x6a,
            ...localSet(11), // nb++
            0x0b, // end if
            ...localGet(6),
            ...i32Const(64),
            0x6a,
            ...localSet(6),
            ...localGet(3),
            ...i32Const(64),
            0x6a,
            ...localSet(3),
            ...localGet(13),
            ...i32Const(64),
            0x6a,
            ...localSet(13),
            0x0c,
            0, // br $l8
            0x0b,
            0x0b, // end loop, block

            // 16-byte tail loop
            0x02,
            0x40, // block $d2
            0x03,
            0x40, // loop $l2
            ...localGet(6),
            ...localGet(8),
            0x4f,
            0x0d,
            1,
            ...localGet(10),
            ...emitNormLane(6, 3, 0, 14, 15, 16, 17, 18),
            0x69, // popcnt
            0x6a,
            ...localSet(10),
            ...localGet(6),
            ...i32Const(16),
            0x6a,
            ...localSet(6),
            ...localGet(3),
            ...i32Const(16),
            0x6a,
            ...localSet(3),
            0x0c,
            0,
            0x0b,
            0x0b,

            // Final scalar tail
            ...localGet(6),
            ...localGet(7),
            0x49, // lt_u
            0x04,
            0x40,
            ...localGet(6),
            ...f64Load(0),
            ...localTee(19),
            ...localGet(2),
            0xa3, // f64.div
            ...localTee(20),
            0x99, // abs
            ...f64ConstEps(),
            0x65, // le
            ...localGet(19),
            0x99,
            ...f64ConstEps(),
            0x65,
            0x72, // i32.or
            0x04,
            0x40,
            ...f64ConstZero(),
            ...localSet(20),
            0x05, // else
            ...localGet(10),
            ...i32Const(1),
            0x6a,
            ...localSet(10),
            0x0b,
            ...localGet(6),
            ...localGet(20),
            ...f64Store(0),
            ...localGet(3),
            ...localGet(20),
            ...f64Store(0),
            0x0b,

            // Store nb at blkCountPtr and return n
            ...localGet(5),
            ...localGet(11),
            ...i32Store(0),
            ...localGet(10),
        ]
    );

    // Function 1: collectSparse(p:i32, w:i32, idxOut:i32, valOut:i32) -> i32
    // Params: 0=$p, 1=$w, 2=$idxOut, 3=$valOut
    // Locals: i32: 4=$off, 5=$end, 6=$n; f64: 7=$val
    const fnCollectSparse = encodeFunc(
        [
            [3, I32],
            [1, F64],
        ],
        [
            ...localGet(1),
            ...i32Const(3),
            0x74,
            ...localSet(5), // end = w * 8
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(4),
            ...localGet(5),
            0x4f,
            0x0d,
            1,
            ...localGet(0),
            ...localGet(4),
            0x6a,
            ...f64Load(0),
            ...localTee(7),
            ...f64ConstZero(),
            0x62, // f64.ne
            0x04,
            0x40,
            ...localGet(2),
            ...localGet(6),
            ...i32Const(2),
            0x74,
            0x6a,
            ...localGet(4),
            ...i32Store(0),
            ...localGet(3),
            ...localGet(6),
            ...i32Const(3),
            0x74,
            0x6a,
            ...localGet(7),
            ...f64Store(0),
            ...localGet(6),
            ...i32Const(1),
            0x6a,
            ...localSet(6),
            0x0b,
            ...localGet(4),
            ...i32Const(8),
            0x6a,
            ...localSet(4),
            0x0c,
            0,
            0x0b,
            0x0b,
            ...localGet(6),
        ]
    );

    // Function 2: update(p:i32, w:i32, h:i32, pr:i32, pc:i32, quot:f64, rhsOut:i32)
    // Params: 0=$p, 1=$w, 2=$h, 3=$pr, 4=$pc, 5=$quot, 6=$rhsOut
    // Locals:
    //   i32: 7=$r, 8=$row, 9=$c, 10=$end, 11=$end2, 12=$end4, 13=$q, 14=$pcaddr, 15=$rowBytes, 16=$pcOff
    //   f64: 17=$coef
    //   v128: 18=$v
    const fnUpdate = encodeFunc(
        [
            [10, I32],
            [1, F64],
            [1, V128],
        ],
        [
            ...localGet(1),
            ...i32Const(3),
            0x74,
            ...localSet(15), // rowBytes = w * 8
            ...localGet(4),
            ...i32Const(3),
            0x74,
            ...localSet(16), // pcOff = pc * 8
            0x02,
            0x40, // block $done
            0x03,
            0x40, // loop $rows
            ...localGet(7),
            ...localGet(2),
            0x4f, // ge_u
            0x0d,
            1,
            ...localGet(7),
            ...localGet(3),
            0x47, // ne
            0x04,
            0x40, // if r != pr
            ...localGet(8),
            ...localGet(16),
            0x6a,
            ...localTee(14), // pcaddr
            ...f64Load(0),
            ...localTee(17), // coef
            0x99, // abs
            ...f64ConstEps(),
            0x65, // le
            0x45, // eqz
            0x04,
            0x40, // if |coef| > 1e-16
            ...localGet(17),
            ...f64x2Splat,
            ...localSet(18),
            ...localGet(8),
            ...localSet(9), // c = row
            ...localGet(0),
            ...localSet(13), // q = p
            ...localGet(8),
            ...localGet(15),
            0x6a,
            ...localTee(10), // end = row + rowBytes
            ...i32Const(15),
            0x6b,
            ...localSet(11), // end2
            ...localGet(10),
            ...i32Const(63),
            0x6b,
            ...localSet(12), // end4
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(9),
            ...localGet(12),
            0x4f,
            0x0d,
            1,
            ...emitUpdateLane(9, 13, 18, 0),
            ...emitUpdateLane(9, 13, 18, 16),
            ...emitUpdateLane(9, 13, 18, 32),
            ...emitUpdateLane(9, 13, 18, 48),
            ...localGet(9),
            ...i32Const(64),
            0x6a,
            ...localSet(9),
            ...localGet(13),
            ...i32Const(64),
            0x6a,
            ...localSet(13),
            0x0c,
            0,
            0x0b,
            0x0b,
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(9),
            ...localGet(11),
            0x4f,
            0x0d,
            1,
            ...emitUpdateLane(9, 13, 18, 0),
            ...localGet(9),
            ...i32Const(16),
            0x6a,
            ...localSet(9),
            ...localGet(13),
            ...i32Const(16),
            0x6a,
            ...localSet(13),
            0x0c,
            0,
            0x0b,
            0x0b,
            ...localGet(9),
            ...localGet(10),
            0x49,
            0x04,
            0x40,
            ...localGet(9),
            ...localGet(9),
            ...f64Load(0),
            ...localGet(17),
            ...localGet(13),
            ...f64Load(0),
            0xa2,
            0xa1,
            ...f64Store(0),
            0x0b,
            ...localGet(14),
            ...localGet(17),
            0x9a, // neg
            ...localGet(5),
            0xa3, // div
            ...f64Store(0),
            ...emitRhsMirrorStore(6, 7, 8),
            0x0b, // end if |coef|
            0x0b, // end if r != pr
            ...localGet(8),
            ...localGet(15),
            0x6a,
            ...localSet(8), // row += rowBytes
            ...localGet(7),
            ...i32Const(1),
            0x6a,
            ...localSet(7), // r++
            0x0c,
            0,
            0x0b,
            0x0b,
        ]
    );

    // Function 3: updateBlocks(p:i32, blkOut:i32, nb:i32, w:i32, h:i32, pr:i32, pc:i32, quot:f64, rhsOut:i32)
    // Params: 0=$p, 1=$blkOut, 2=$nb, 3=$w, 4=$h, 5=$pr, 6=$pc, 7=$quot, 8=$rhsOut
    // Locals:
    //   i32: 9=$r, 10=$row, 11=$c, 12=$q, 13=$bi, 14=$bEnd, 15=$off, 16=$pcaddr, 17=$rowBytes, 18=$pcOff, 19=$tailOff, 20=$end, 21=$end2
    //   f64: 22=$coef
    //   v128: 23=$v
    const fnUpdateBlocks = encodeFunc(
        [
            [13, I32],
            [1, F64],
            [1, V128],
        ],
        [
            ...localGet(3),
            ...i32Const(3),
            0x74,
            ...localSet(17), // rowBytes = w * 8
            ...localGet(6),
            ...i32Const(3),
            0x74,
            ...localSet(18), // pcOff = pc * 8
            ...localGet(3),
            ...i32Const(-8),
            0x71, // w & ~7
            ...i32Const(3),
            0x74,
            ...localSet(19), // tailOff = (w & ~7) * 8
            ...localGet(1),
            ...localGet(2),
            ...i32Const(2),
            0x74,
            0x6a,
            ...localSet(14), // bEnd = blkOut + nb * 4
            0x02,
            0x40, // block $done
            0x03,
            0x40, // loop $rows
            ...localGet(9),
            ...localGet(4),
            0x4f,
            0x0d,
            1,
            ...localGet(9),
            ...localGet(5),
            0x47,
            0x04,
            0x40, // if r != pr
            ...localGet(10),
            ...localGet(18),
            0x6a,
            ...localTee(16), // pcaddr
            ...f64Load(0),
            ...localTee(22), // coef
            0x99,
            ...f64ConstEps(),
            0x65,
            0x45,
            0x04,
            0x40, // if |coef| > 1e-16
            ...localGet(22),
            ...f64x2Splat,
            ...localSet(23),
            ...localGet(1),
            ...localSet(13), // bi = blkOut
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(13),
            ...localGet(14),
            0x4f,
            0x0d,
            1,
            ...localGet(13),
            ...i32Load(0),
            ...localTee(15), // off
            ...localGet(10),
            0x6a,
            ...localSet(11), // c = row + off
            ...localGet(0),
            ...localGet(15),
            0x6a,
            ...localSet(12), // q = p + off
            ...emitUpdateLane(11, 12, 23, 0),
            ...emitUpdateLane(11, 12, 23, 16),
            ...emitUpdateLane(11, 12, 23, 32),
            ...emitUpdateLane(11, 12, 23, 48),
            ...localGet(13),
            ...i32Const(4),
            0x6a,
            ...localSet(13),
            0x0c,
            0,
            0x0b,
            0x0b,
            // Tail (< 8 doubles at end of row)
            ...localGet(19),
            ...localGet(17),
            0x49, // tailOff < rowBytes
            0x04,
            0x40,
            ...localGet(10),
            ...localGet(19),
            0x6a,
            ...localSet(11), // c = row + tailOff
            ...localGet(0),
            ...localGet(19),
            0x6a,
            ...localSet(12), // q = p + tailOff
            ...localGet(10),
            ...localGet(17),
            0x6a,
            ...localTee(20), // end = row + rowBytes
            ...i32Const(15),
            0x6b,
            ...localSet(21), // end2
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(11),
            ...localGet(21),
            0x4f,
            0x0d,
            1,
            ...emitUpdateLane(11, 12, 23, 0),
            ...localGet(11),
            ...i32Const(16),
            0x6a,
            ...localSet(11),
            ...localGet(12),
            ...i32Const(16),
            0x6a,
            ...localSet(12),
            0x0c,
            0,
            0x0b,
            0x0b,
            ...localGet(11),
            ...localGet(20),
            0x49,
            0x04,
            0x40,
            ...localGet(11),
            ...localGet(11),
            ...f64Load(0),
            ...localGet(22),
            ...localGet(12),
            ...f64Load(0),
            0xa2,
            0xa1,
            ...f64Store(0),
            0x0b,
            0x0b, // end tail
            ...localGet(16),
            ...localGet(22),
            0x9a,
            ...localGet(7),
            0xa3,
            ...f64Store(0),
            ...emitRhsMirrorStore(8, 9, 10),
            0x0b, // end if |coef|
            0x0b, // end if r != pr
            ...localGet(10),
            ...localGet(17),
            0x6a,
            ...localSet(10),
            ...localGet(9),
            ...i32Const(1),
            0x6a,
            ...localSet(9),
            0x0c,
            0,
            0x0b,
            0x0b,
        ]
    );

    // Function 4: updateSparse(idxOut:i32, valOut:i32, nSparse:i32, w:i32, h:i32, pr:i32, pc:i32, quot:f64, rhsOut:i32)
    // Params: 0=$idxOut, 1=$valOut, 2=$nSparse, 3=$w, 4=$h, 5=$pr, 6=$pc, 7=$quot, 8=$rhsOut
    // Locals:
    //   i32: 9=$r, 10=$row, 11=$ip, 12=$vp, 13=$iEnd2, 14=$iEnd, 15=$addr, 16=$pcaddr, 17=$rowBytes, 18=$pcOff
    //   f64: 19=$coef
    const fnUpdateSparse = encodeFunc(
        [
            [10, I32],
            [1, F64],
        ],
        [
            ...localGet(3),
            ...i32Const(3),
            0x74,
            ...localSet(17), // rowBytes = w * 8
            ...localGet(6),
            ...i32Const(3),
            0x74,
            ...localSet(18), // pcOff = pc * 8
            ...localGet(0),
            ...localGet(2),
            ...i32Const(2),
            0x74,
            0x6a,
            ...localTee(14), // iEnd = idxOut + nSparse * 4
            ...i32Const(4),
            0x6b,
            ...localSet(13), // iEnd2 = iEnd - 4
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(9),
            ...localGet(4),
            0x4f,
            0x0d,
            1,
            ...localGet(9),
            ...localGet(5),
            0x47,
            0x04,
            0x40,
            ...localGet(10),
            ...localGet(18),
            0x6a,
            ...localTee(16),
            ...f64Load(0),
            ...localTee(19),
            0x99,
            ...f64ConstEps(),
            0x65,
            0x45,
            0x04,
            0x40,
            ...localGet(0),
            ...localSet(11), // ip
            ...localGet(1),
            ...localSet(12), // vp
            0x02,
            0x40,
            0x03,
            0x40,
            ...localGet(11),
            ...localGet(13),
            0x4f,
            0x0d,
            1,
            // element 0
            ...localGet(10),
            ...localGet(11),
            ...i32Load(0),
            0x6a,
            ...localTee(15),
            ...localGet(15),
            ...f64Load(0),
            ...localGet(19),
            ...localGet(12),
            ...f64Load(0),
            0xa2,
            0xa1,
            ...f64Store(0),
            // element 1
            ...localGet(10),
            ...localGet(11),
            ...i32Load(4),
            0x6a,
            ...localTee(15),
            ...localGet(15),
            ...f64Load(0),
            ...localGet(19),
            ...localGet(12),
            ...f64Load(8),
            0xa2,
            0xa1,
            ...f64Store(0),
            ...localGet(11),
            ...i32Const(8),
            0x6a,
            ...localSet(11),
            ...localGet(12),
            ...i32Const(16),
            0x6a,
            ...localSet(12),
            0x0c,
            0,
            0x0b,
            0x0b,
            // tail element
            ...localGet(11),
            ...localGet(14),
            0x49,
            0x04,
            0x40,
            ...localGet(10),
            ...localGet(11),
            ...i32Load(0),
            0x6a,
            ...localTee(15),
            ...localGet(15),
            ...f64Load(0),
            ...localGet(19),
            ...localGet(12),
            ...f64Load(0),
            0xa2,
            0xa1,
            ...f64Store(0),
            0x0b,
            ...localGet(16),
            ...localGet(19),
            0x9a,
            ...localGet(7),
            0xa3,
            ...f64Store(0),
            ...emitRhsMirrorStore(8, 9, 10),
            0x0b,
            0x0b,
            ...localGet(10),
            ...localGet(17),
            0x6a,
            ...localSet(10),
            ...localGet(9),
            ...i32Const(1),
            0x6a,
            ...localSet(9),
            0x0c,
            0,
            0x0b,
            0x0b,
        ]
    );

    const encType = (params: number[], results: number[]) => [
        0x60,
        ...uleb(params.length),
        ...params,
        ...uleb(results.length),
        ...results,
    ];
    const encStr = (s: string) => [s.length, ...Array.from(s, (ch) => ch.charCodeAt(0))];

    const typeSec = section(1, [
        5,
        ...encType([I32, I32, F64, I32, I32, I32], [I32]), // 0: normalize
        ...encType([I32, I32, I32, I32], [I32]), // 1: collectSparse
        ...encType([I32, I32, I32, I32, I32, F64, I32], []), // 2: update
        ...encType([I32, I32, I32, I32, I32, I32, I32, F64, I32], []), // 3: updateBlocks
        ...encType([I32, I32, I32, I32, I32, I32, I32, F64, I32], []), // 4: updateSparse
    ]);
    const importSec = section(2, [1, ...encStr("e"), ...encStr("mem"), 0x02, 0x00, 1]);
    const funcSec = section(3, [5, 0, 1, 2, 3, 4]);
    const exportSec = section(7, [
        5,
        ...encStr("normalize"),
        0x00,
        0,
        ...encStr("collectSparse"),
        0x00,
        1,
        ...encStr("update"),
        0x00,
        2,
        ...encStr("updateBlocks"),
        0x00,
        3,
        ...encStr("updateSparse"),
        0x00,
        4,
    ]);
    const codeSec = section(10, [
        5,
        ...fnNormalize,
        ...fnCollectSparse,
        ...fnUpdate,
        ...fnUpdateBlocks,
        ...fnUpdateSparse,
    ]);

    return new Uint8Array([
        0x00,
        0x61,
        0x73,
        0x6d,
        0x01,
        0x00,
        0x00,
        0x00,
        ...typeSec,
        ...importSec,
        ...funcSec,
        ...exportSec,
        ...codeSec,
    ]);
}

type WebAssemblyApi = {
    Module: new (bytes: Uint8Array) => unknown;
    Instance: new (
        module: unknown,
        imports: Record<string, Record<string, unknown>>
    ) => { exports: Record<string, unknown> };
    Memory: new (descriptor: { initial: number }) => { buffer: ArrayBuffer };
};

let wasmModule: unknown | null | undefined;
const kernels = new WeakMap<Float64Array, PivotKernel>();

function kernelDisabled(): boolean {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
        ?.env;
    return env?.JSLP_NO_WASM === "1";
}

function getApi(): WebAssemblyApi | null {
    const api = (globalThis as { WebAssembly?: WebAssemblyApi }).WebAssembly;
    return api === undefined || kernelDisabled() ? null : api;
}

/**
 * Allocate a zeroed matrix of `cells` doubles. When the kernel is available
 * the matrix lives in WebAssembly memory with scratch space for pivot row,
 * block-sparse offsets, sparse (col, val) pairs, and contiguous RHS mirror;
 * otherwise this is a plain Float64Array.
 */
export function allocMatrix(cells: number, width: number): Float64Array {
    const api = cells >= MIN_CELLS ? getApi() : null;
    if (api === null) return new Float64Array(cells);
    try {
        if (wasmModule === undefined) wasmModule = new api.Module(buildKernelModule());
        if (wasmModule === null) return new Float64Array(cells);
        const scratch = Math.max(width, 16) * 2;
        const maxRows =
            cells >= 65536 ? Math.max(Math.ceil(cells / Math.max(width, 1)) + 64, 64) : 0;

        // Layout inside WebAssembly.Memory (16-byte aligned sections):
        //   [0, cells*8): matrix
        //   pivotRowOffset: Float64Array(scratch)
        //   blockCountByte: Int32Array(1) + pad to 16
        //   blockOffsetsByte: Int32Array(ceil(scratch / 8) + 4)
        //   sparseIdxByte: Int32Array(scratch)
        //   sparseValByte: Float64Array(scratch)
        //   rhsMirrorByte: Float64Array(maxRows)
        const align16 = (n: number) => (n + 15) & ~15;
        const pivotRowOffset = align16(cells * 8);
        const blockCountByte = align16(pivotRowOffset + scratch * 8);
        const blockOffsetsByte = align16(blockCountByte + 16);
        const maxBlocks = Math.ceil(scratch / 8) + 4;
        const sparseIdxByte = align16(blockOffsetsByte + maxBlocks * 4);
        const sparseValByte = align16(sparseIdxByte + scratch * 4);
        const rhsMirrorByte = align16(sparseValByte + scratch * 8);
        const totalBytes = rhsMirrorByte + maxRows * 8;

        const memory = new api.Memory({ initial: Math.ceil(totalBytes / PAGE_BYTES) });
        const instance = new api.Instance(wasmModule, { e: { mem: memory } });
        const matrix = new Float64Array(memory.buffer, 0, cells);
        kernels.set(matrix, {
            update: instance.exports.update as UpdateFunction,
            updateBlocks: instance.exports.updateBlocks as UpdateBlocksFunction,
            updateSparse: instance.exports.updateSparse as UpdateSparseFunction,
            normalize: instance.exports.normalize as NormalizeFunction,
            collectSparse: instance.exports.collectSparse as CollectSparseFunction,
            pivotRow: new Float64Array(memory.buffer, pivotRowOffset, scratch),
            pivotRowOffset,
            blockOffsetsByte,
            blockCount: new Int32Array(memory.buffer, blockCountByte, 1),
            blockCountByte,
            sparseIdxByte,
            sparseValByte,
            rhsMirror: new Float64Array(memory.buffer, rhsMirrorByte, maxRows),
            rhsMirrorByte,
        });
        return matrix;
    } catch {
        // No SIMD, or WebAssembly compilation is forbidden (CSP).
        wasmModule = null;
        return new Float64Array(cells);
    }
}

/** The kernel for a matrix from allocMatrix, if it has one. */
export function kernelOf(matrix: Float64Array): PivotKernel | undefined {
    return kernels.get(matrix);
}
