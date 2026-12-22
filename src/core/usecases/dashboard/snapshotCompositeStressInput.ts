import type { SimulationParams } from '@/core/entities/types';

// Recognize our detached records when the calculation gate snapshots twice;
// external null-prototype records remain unsupported, as before.
const detachedRecords = new WeakSet<object>();

/** Copy only bounded own data properties; never execute input getters or iterators. */
export function snapshotCompositeStressInput(input: SimulationParams): SimulationParams {
  let remaining = 10_000;
  const seen = new WeakSet<object>();
  const copy = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 20 || seen.has(value) || --remaining < 0) throw new Error('Unsafe input');
    seen.add(value);
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!array && prototype === null && !detachedRecords.has(value)) throw new Error('Unsafe input');
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining) throw new Error('Unsafe input');
    remaining -= keys.length;
    const length = array ? Object.getOwnPropertyDescriptor(value, 'length') : undefined;
    if (array && (!length || !('value' in length) || !Number.isSafeInteger(length.value) || length.value > 10_000)) throw new Error('Unsafe input');
    // Keep non-plain prototypes for rejection, but detach plain records from
    // Object.prototype so missing fields cannot resolve to inherited getters.
    const result = array ? new Array(length!.value) : Object.create(prototype === Object.prototype ? null : prototype);
    if (!array && Object.getPrototypeOf(result) === null) detachedRecords.add(result);
    if (array && prototype !== Array.prototype) Object.setPrototypeOf(result, prototype);
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) throw new Error('Unsafe input');
      Object.defineProperty(result, key, { value: copy(descriptor.value, depth + 1), enumerable: descriptor.enumerable, writable: true, configurable: true });
    }
    seen.delete(value);
    return result;
  };
  return copy(input, 0) as SimulationParams;
}
