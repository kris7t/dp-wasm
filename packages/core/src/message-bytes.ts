/**
 * At most the bytes `value` takes in JSON, as a channel between processes
 * carries it (`Uint8Array`s in base64, see `frames.ts` in `packages/node`), if
 * it is a JSON value whose only other objects are `Uint8Array`s; `Infinity`
 * for anything else, or once it is over `limit`. The walk stops there, so a
 * value with shared references or cycles, which a structured clone may hold,
 * can't make it long. A `Uint8Array` counts its whole buffer, which a
 * structured clone copies with it.
 */
export function messageBytes(value: unknown, limit: number): number {
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    switch (typeof item) {
      case "undefined":
        break;
      case "boolean":
      case "number":
        total += 1;
        break;
      case "string":
        total += item.length + 2;
        break;
      case "object": {
        if (item === null) {
          total += 4;
        } else if (item instanceof Uint8Array) {
          if (!(item.buffer instanceof ArrayBuffer)) return Infinity;
          total += item.buffer.byteLength;
        } else if (Array.isArray(item)) {
          // Sparse or with properties of its own: no JSON array.
          total += Math.max(2, item.length + 1);
          if (total > limit || Object.keys(item).length !== item.length) return Infinity;
          for (const element of item as unknown[]) stack.push(element);
        } else if (Object.getPrototypeOf(item) === Object.prototype) {
          total += 1;
          for (const [key, element] of Object.entries(item)) {
            // JSON leaves the property out.
            if (element === undefined) continue;
            total += key.length + 4;
            if (total > limit) return Infinity;
            stack.push(element);
          }
        } else {
          return Infinity;
        }
        break;
      }
      default:
        return Infinity;
    }
    if (total > limit) return Infinity;
  }
  return total;
}
