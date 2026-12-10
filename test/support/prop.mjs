/**
 * Zero-dependency deterministic property-based testing harness.
 *
 * Provides a seeded PRNG (mulberry32), composable rose-tree generators with
 * integrated shrinking, and sync/async property runners that print exact
 * `PROP_SEED=<seed>` reproduction instructions on failure.
 */

const DEFAULT_BASE_SEED = 20261209;
const DEFAULT_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-_';
const PATH_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789_-';

function hashString32(input) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function normalizeSeed(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return (raw >>> 0);
  }
  const text = String(raw).trim();
  if (/^-?\d+$/.test(text)) {
    return (Number.parseInt(text, 10) >>> 0);
  }
  return hashString32(text);
}

/**
 * Resolve deterministic uint32 seed:
 * 1. Explicit `seed` argument if provided.
 * 2. `process.env.PROP_SEED` if set (`"random"` picks a fresh uint32).
 * 3. Deterministic hash of `name` mixed with `DEFAULT_BASE_SEED`.
 */
export function resolveSeed(seed, name = '') {
  if (seed !== undefined && seed !== null) {
    return normalizeSeed(seed);
  }
  const envRaw = process.env.PROP_SEED;
  if (typeof envRaw === 'string' && envRaw.trim() !== '') {
    if (envRaw.trim().toLowerCase() === 'random') {
      return ((Date.now() ^ Math.floor(Math.random() * 0x100000000)) >>> 0);
    }
    return normalizeSeed(envRaw);
  }
  if (!name) return DEFAULT_BASE_SEED;
  return (DEFAULT_BASE_SEED ^ hashString32(String(name))) >>> 0;
}

/** Mulberry32 deterministic PRNG. */
export function createPrng(seed) {
  let state = normalizeSeed(seed);

  function nextUint32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0);
  }

  function nextFloat() {
    return nextUint32() / 0x100000000;
  }

  function int(min, max) {
    if (max < min) throw new RangeError(`Invalid int range [${min}, ${max}]`);
    const span = max - min + 1;
    return min + (nextUint32() % span);
  }

  function bool(probability = 0.5) {
    return nextFloat() < probability;
  }

  function pick(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new RangeError('Cannot pick from empty array');
    }
    return items[int(0, items.length - 1)];
  }

  return { seed: normalizeSeed(seed), nextUint32, nextFloat, int, bool, pick };
}

function tree(value, children = () => []) {
  return { value, children };
}

function mapTree(t, fn) {
  return tree(fn(t.value), function* () {
    for (const child of t.children()) {
      yield mapTree(child, fn);
    }
  });
}

function bindTree(t, fn) {
  const inner = fn(t.value);
  return tree(inner.value, function* () {
    for (const outerChild of t.children()) {
      yield bindTree(outerChild, fn);
    }
    for (const innerChild of inner.children()) {
      yield innerChild;
    }
  });
}

function shrinkIntCandidates(value, origin) {
  if (value === origin) return [];
  const out = [origin];
  const seen = new Set([value, origin]);
  let diff = value - origin;
  while (Math.abs(diff) > 1) {
    diff = Math.trunc(diff / 2);
    const candidate = value - diff;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  const step = value > origin ? value - 1 : value + 1;
  if (!seen.has(step)) {
    seen.add(step);
    out.push(step);
  }
  return out;
}

function intTree(value, origin) {
  return tree(value, function* () {
    for (const next of shrinkIntCandidates(value, origin)) {
      yield intTree(next, origin);
    }
  });
}

function arrayTree(itemTrees, minLength) {
  return tree(
    itemTrees.map((t) => t.value),
    function* () {
      const len = itemTrees.length;
      if (len > minLength) {
        if (minLength === 0 && len > 1) {
          yield arrayTree([], 0);
        }
        if (len >= 4) {
          const mid = Math.floor(len / 2);
          if (mid >= minLength) yield arrayTree(itemTrees.slice(0, mid), minLength);
          if (len - mid >= minLength) yield arrayTree(itemTrees.slice(mid), minLength);
        }
        for (let i = 0; i < len; i += 1) {
          const next = itemTrees.slice(0, i).concat(itemTrees.slice(i + 1));
          yield arrayTree(next, minLength);
        }
      }
      for (let i = 0; i < len; i += 1) {
        for (const shrunkItem of itemTrees[i].children()) {
          const next = itemTrees.slice();
          next[i] = shrunkItem;
          yield arrayTree(next, minLength);
        }
      }
    },
  );
}

function tupleTree(itemTrees) {
  return tree(
    itemTrees.map((t) => t.value),
    function* () {
      for (let i = 0; i < itemTrees.length; i += 1) {
        for (const shrunkItem of itemTrees[i].children()) {
          const next = itemTrees.slice();
          next[i] = shrunkItem;
          yield tupleTree(next);
        }
      }
    },
  );
}

function makeGen(generate) {
  const g = {
    generate,
    map(fn) {
      return makeGen((rng, size) => mapTree(generate(rng, size), fn));
    },
    flatMap(fn) {
      return makeGen((rng, size) => bindTree(generate(rng, size), (v) => fn(v).generate(rng, size)));
    },
    filter(pred, maxTries = 64) {
      return makeGen((rng, size) => {
        for (let i = 0; i < maxTries; i += 1) {
          const t = generate(rng, size);
          if (pred(t.value)) {
            const filterTree = (node) => tree(node.value, function* () {
              for (const child of node.children()) {
                if (pred(child.value)) yield filterTree(child);
              }
            });
            return filterTree(t);
          }
        }
        throw new Error(`gen.filter failed to satisfy predicate after ${maxTries} attempts`);
      });
    },
  };
  return g;
}

export const gen = {
  constant(value) {
    return makeGen(() => tree(value));
  },

  boolean() {
    return makeGen((rng) => {
      const val = rng.bool();
      return val ? tree(true, function* () { yield tree(false); }) : tree(false);
    });
  },

  integer(min = 0, max = 100) {
    if (max < min) throw new RangeError(`gen.integer invalid range [${min}, ${max}]`);
    const origin = (min <= 0 && max >= 0) ? 0 : (min > 0 ? min : max);
    return makeGen((rng) => intTree(rng.int(min, max), origin));
  },

  oneOf(values) {
    if (!Array.isArray(values) || values.length === 0) {
      throw new RangeError('gen.oneOf requires a non-empty array');
    }
    return gen.integer(0, values.length - 1).map((idx) => values[idx]);
  },

  choice(...generators) {
    if (generators.length === 0) throw new RangeError('gen.choice requires at least one generator');
    return makeGen((rng, size) => {
      const idx = rng.int(0, generators.length - 1);
      return generators[idx].generate(rng, size);
    });
  },

  array(itemGen, { minLength = 0, maxLength = 10 } = {}) {
    return makeGen((rng, size) => {
      const cap = Math.max(minLength, Math.min(maxLength, minLength + size));
      const len = rng.int(minLength, cap);
      const items = [];
      for (let i = 0; i < len; i += 1) {
        items.push(itemGen.generate(rng, size));
      }
      return arrayTree(items, minLength);
    });
  },

  string({ minLength = 0, maxLength = 16, alphabet = DEFAULT_ALPHABET } = {}) {
    const chars = Array.from(alphabet);
    return gen.array(gen.oneOf(chars), { minLength, maxLength }).map((arr) => arr.join(''));
  },

  bytes({ minLength = 0, maxLength = 64 } = {}) {
    return gen.array(gen.integer(0, 255), { minLength, maxLength }).map((arr) => Buffer.from(arr));
  },

  tuple(...generators) {
    return makeGen((rng, size) => tupleTree(generators.map((g) => g.generate(rng, size))));
  },

  record(shape) {
    const keys = Object.keys(shape);
    const gens = keys.map((k) => shape[k]);
    return gen.tuple(...gens).map((values) => {
      const obj = {};
      for (let i = 0; i < keys.length; i += 1) {
        obj[keys[i]] = values[i];
      }
      return obj;
    });
  },

  operations(opGen, { minLength = 0, maxLength = 16 } = {}) {
    return gen.array(opGen, { minLength, maxLength });
  },

  pathSegment({
    allowTraversal = false,
    allowDot = false,
    allowNull = false,
    allowSpecial = false,
  } = {}) {
    const normal = gen.string({ minLength: 1, maxLength: 8, alphabet: PATH_ALPHABET });
    const choices = [normal, normal, normal];
    if (allowTraversal) choices.push(gen.constant('..'));
    if (allowDot) choices.push(gen.constant('.'));
    if (allowNull) {
      choices.push(normal.map((s) => `${s}\0x`));
    }
    if (allowSpecial) {
      choices.push(gen.oneOf(['a b', '中文目录', 'file.v2', '.hidden', 'a$1b']));
    }
    return gen.choice(...choices);
  },

  relativePath({
    minDepth = 1,
    maxDepth = 4,
    allowTraversal = false,
    allowDot = false,
    allowNull = false,
    allowSpecial = false,
  } = {}) {
    const segGen = gen.pathSegment({ allowTraversal, allowDot, allowNull, allowSpecial });
    return gen.array(segGen, { minLength: minDepth, maxLength: maxDepth }).map((segs) => segs.join('/'));
  },

  map(g, fn) {
    return g.map(fn);
  },

  flatMap(g, fn) {
    return g.flatMap(fn);
  },

  filter(g, pred, maxTries = 64) {
    return g.filter(pred, maxTries);
  },
};

function safeFormat(value) {
  try {
    return JSON.stringify(value, (_key, val) => (Buffer.isBuffer(val) ? `<Buffer(${val.length}) ${val.toString('hex').slice(0, 32)}>` : val));
  } catch {
    return String(value);
  }
}

function formatFailure({ name, seed, run, shrinks, original, minimal, error }) {
  const label = name ? ` [${name}]` : '';
  const detail = error instanceof Error ? error.message : String(error);
  const message = [
    `Property failed${label} on run #${run} (PROP_SEED=${seed}, shrunk ${shrinks} step(s)):`,
    `  minimal counterexample:  ${safeFormat(minimal)}`,
    ...(shrinks > 0 ? [`  original counterexample: ${safeFormat(original)}`] : []),
    `  error: ${detail}`,
    `  reproduce: PROP_SEED=${seed}`,
  ].join('\n');
  const wrapped = new Error(message, { cause: error });
  wrapped.seed = seed;
  wrapped.run = run;
  wrapped.shrinks = shrinks;
  wrapped.counterexample = minimal;
  wrapped.originalCounterexample = original;
  return wrapped;
}

function isThenable(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/**
 * Run a synchronous property test with deterministic PRNG and minimal-counterexample shrinking.
 */
export function forAll(generator, predicate, {
  runs = 100,
  seed,
  maxShrinks = 200,
  name = '',
} = {}) {
  const actualSeed = resolveSeed(seed, name);
  const rng = createPrng(actualSeed);

  for (let i = 0; i < runs; i += 1) {
    const size = Math.min(20, 1 + Math.floor((i * 20) / Math.max(1, runs)));
    const candidate = generator.generate(rng, size);
    let failedError = null;
    let ret;
    try {
      ret = predicate(candidate.value, { run: i + 1, seed: actualSeed });
    } catch (error) {
      failedError = error;
    }
    if (failedError === null && isThenable(ret)) {
      throw new TypeError('forAll() received an async/thenable predicate; use await forAllAsync(...) instead');
    }
    if (failedError === null && ret === false) {
      failedError = new Error('Predicate returned false');
    }
    if (failedError !== null) {
      let current = candidate;
      let lastError = failedError;
      let shrinks = 0;
      while (shrinks < maxShrinks) {
        let progressed = false;
        for (const child of current.children()) {
          let childError = null;
          try {
            const childRet = predicate(child.value, { run: i + 1, seed: actualSeed, shrinking: true });
            if (childRet === false) childError = new Error('Predicate returned false');
          } catch (error) {
            childError = error;
          }
          if (childError !== null) {
            current = child;
            lastError = childError;
            shrinks += 1;
            progressed = true;
            break;
          }
        }
        if (!progressed) break;
      }
      throw formatFailure({
        name,
        seed: actualSeed,
        run: i + 1,
        shrinks,
        original: candidate.value,
        minimal: current.value,
        error: lastError,
      });
    }
  }
  return { ok: true, runs, seed: actualSeed };
}

/**
 * Run an asynchronous property test with deterministic PRNG and minimal-counterexample shrinking.
 */
export async function forAllAsync(generator, predicate, {
  runs = 100,
  seed,
  maxShrinks = 200,
  name = '',
} = {}) {
  const actualSeed = resolveSeed(seed, name);
  const rng = createPrng(actualSeed);

  for (let i = 0; i < runs; i += 1) {
    const size = Math.min(20, 1 + Math.floor((i * 20) / Math.max(1, runs)));
    const candidate = generator.generate(rng, size);
    let failedError = null;
    try {
      const ret = await predicate(candidate.value, { run: i + 1, seed: actualSeed });
      if (ret === false) failedError = new Error('Predicate returned false');
    } catch (error) {
      failedError = error;
    }
    if (failedError !== null) {
      let current = candidate;
      let lastError = failedError;
      let shrinks = 0;
      while (shrinks < maxShrinks) {
        let progressed = false;
        for (const child of current.children()) {
          let childError = null;
          try {
            const childRet = await predicate(child.value, { run: i + 1, seed: actualSeed, shrinking: true });
            if (childRet === false) childError = new Error('Predicate returned false');
          } catch (error) {
            childError = error;
          }
          if (childError !== null) {
            current = child;
            lastError = childError;
            shrinks += 1;
            progressed = true;
            break;
          }
        }
        if (!progressed) break;
      }
      throw formatFailure({
        name,
        seed: actualSeed,
        run: i + 1,
        shrinks,
        original: candidate.value,
        minimal: current.value,
        error: lastError,
      });
    }
  }
  return { ok: true, runs, seed: actualSeed };
}
