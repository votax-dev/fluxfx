const pools: Record<number, Float32Array[]> = { 2: [], 3: [], 4: [] };

function take(n: 2 | 3 | 4, a: number, b: number, c = 0, d = 1): Float32Array {
    const v = pools[n].pop() ?? new Float32Array(n);
    v[0] = a;
    v[1] = b;
    if (n > 2) v[2] = c;
    if (n > 3) v[3] = d;
    return v;
}

function give(n: 2 | 3 | 4, buf: Float32Array): void {
    if (pools[n].length < 128) pools[n].push(buf);
}

export class BufferPool {
    public static readonly scratchVec2 = new Float32Array(2);
    public static readonly scratchVec3 = new Float32Array(3);
    public static readonly scratchVec4 = new Float32Array(4);

    static acquireVec2(x = 0, y = 0): Float32Array { return take(2, x, y); }
    static releaseVec2(buf: Float32Array): void { give(2, buf); }
    static acquireVec3(x = 0, y = 0, z = 0): Float32Array { return take(3, x, y, z); }
    static releaseVec3(buf: Float32Array): void { give(3, buf); }
    static acquireVec4(x = 0, y = 0, z = 0, w = 1): Float32Array { return take(4, x, y, z, w); }
    static releaseVec4(buf: Float32Array): void { give(4, buf); }

    static hexToVec3Into(hex: string, out: Float32Array): Float32Array {
        const s = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
        const h = s.length === 3 ? s[0] + s[0] + s[1] + s[1] + s[2] + s[2] : s;
        const n = parseInt(h, 16);
        out[0] = Number.isNaN(n) ? 1 : ((n >> 16) & 255) / 255;
        out[1] = Number.isNaN(n) ? 1 : ((n >> 8) & 255) / 255;
        out[2] = Number.isNaN(n) ? 1 : (n & 255) / 255;
        return out;
    }
}
