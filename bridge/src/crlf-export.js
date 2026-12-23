const CR = 13;
const LF = 10;

// Only for an explicitly requested text copy. ConPTY can emit CR CR LF
// when the program writes CR and LF separately. Hold at most two CRs
// across pages, including empty polls, without buffering a whole line.
export function createCrlfEncoder() {
  let pending = 0;
  return (data, final = false) => {
    const out = Buffer.allocUnsafe(data.length * 2 + pending);
    let used = 0;
    for (const byte of data) {
      if (byte === CR) {
        if (pending === 2) out[used++] = CR;
        else pending++;
        continue;
      }
      if (byte === LF) pending = 1;
      if (pending) {
        out[used++] = CR;
        if (pending === 2) out[used++] = CR;
        pending = 0;
      }
      out[used++] = byte;
    }
    if (final && pending) {
      out.fill(CR, used, used + pending);
      used += pending;
      pending = 0;
    }
    return out.subarray(0, used);
  };
}
