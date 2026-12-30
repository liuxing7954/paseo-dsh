/**
 * Zero-dependency SemVer 2.0.0 parser and range evaluator matching DSH 0.4's
 * `isExactPluginVersion` and `semver.satisfies(v, r, { includePrerelease: true })`.
 *
 * Uses plain functions and data records only (no ES6 classes).
 *
 * @module dsh-paseo/server/dsh-semver
 */

const MAX_LENGTH = 256;

const NUMERIC_ID = /^(?:0|[1-9]\d*)$/;
const ALPHA_OR_NUMERIC_ID = /^[0-9A-Za-z-]+$/;
const BUILD_ID = /^[0-9A-Za-z-]+$/;
const DIGITS_ONLY = /^\d+$/;

const CANONICAL_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const XRANGE_ID = "(?:0|[1-9]\\d*|x|X|\\*)";
const PRERELEASE_PART =
  "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*";
const BUILD_PART = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";

const PARTIAL_VERSION_SOURCE =
  `v?(${XRANGE_ID})(?:\\.(${XRANGE_ID})(?:\\.(${XRANGE_ID})(?:-((?:${PRERELEASE_PART})))?(?:\\+(?:${BUILD_PART}))?)?)?`;

const HYPHEN_RANGE_RE = new RegExp(
  `^\\s*(${PARTIAL_VERSION_SOURCE})\\s+-\\s+(${PARTIAL_VERSION_SOURCE})\\s*$`,
);

const COMPARATOR_RE = new RegExp(
  `^(~>|~|\\^|>=|<=|>|<|=)?${PARTIAL_VERSION_SOURCE}$`,
);

const EMPTY_SET_SENTINEL: Comparator = {
  op: "<",
  version: { major: 0, minor: 0, patch: 0, prerelease: [0], build: [] },
};

// Numeric `0` (not string `"0"`): in SemVer 2.0.0, numeric identifiers sort lower than non-numeric ones.
const ZERO_PRE_SUFFIX: readonly (string | number)[] = [0];

export interface ParsedSemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly build: readonly string[];
}

type ComparatorOp = "" | "=" | ">" | ">=" | "<" | "<=";

interface Comparator {
  readonly op: ComparatorOp;
  readonly version: ParsedSemVer;
}

function parseSafeUint(text: string): number | undefined {
  if (!NUMERIC_ID.test(text)) return undefined;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function parsePrereleaseIds(text: string | undefined): (string | number)[] | undefined {
  if (text === undefined) return [];
  const parts = text.split(".");
  const result: (string | number)[] = [];
  for (const part of parts) {
    if (part.length === 0 || !ALPHA_OR_NUMERIC_ID.test(part)) return undefined;
    if (DIGITS_ONLY.test(part)) {
      if (!NUMERIC_ID.test(part)) return undefined;
      const value = Number(part);
      if (Number.isSafeInteger(value) && value >= 0) {
        result.push(value);
      } else {
        // Matches node-semver: huge numeric prerelease ids are valid and stay strings.
        result.push(part);
      }
    } else {
      result.push(part);
    }
  }
  return result;
}

function parseBuildIds(text: string | undefined): string[] | undefined {
  if (text === undefined) return [];
  const parts = text.split(".");
  for (const part of parts) {
    if (part.length === 0 || !BUILD_ID.test(part)) return undefined;
  }
  return parts;
}

/**
 * Parse a strict canonical SemVer 2.0.0 string (no leading/trailing whitespace,
 * no `v`/`=` prefix, no leading zeroes in numeric identifiers).
 */
export function parseSemVer(value: string): ParsedSemVer | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) {
    return undefined;
  }
  const match = CANONICAL_SEMVER_RE.exec(value);
  if (!match) return undefined;
  const major = parseSafeUint(match[1]);
  const minor = parseSafeUint(match[2]);
  const patch = parseSafeUint(match[3]);
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  const prerelease = parsePrereleaseIds(match[4]);
  const build = parseBuildIds(match[5]);
  if (prerelease === undefined || build === undefined) return undefined;
  return { major, minor, patch, prerelease, build };
}

/**
 * Equivalent to DSH `isExactPluginVersion(value)`: rejects ranges, `v`/`=`
 * prefixes, whitespace, leading zeroes, and malformed versions, while allowing
 * valid prerelease and build metadata.
 */
export function isCanonicalSemVer(value: string): boolean {
  return parseSemVer(value) !== undefined;
}

function parseVersionInput(value: string): ParsedSemVer | undefined {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return undefined;
  const trimmed = value.trim();
  const normalized = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  return parseSemVer(normalized);
}

function compareIdentifiers(a: string | number, b: string | number): number {
  const aStr = String(a);
  const bStr = String(b);
  const aNum = DIGITS_ONLY.test(aStr);
  const bNum = DIGITS_ONLY.test(bStr);
  if (aNum && bNum) {
    if (typeof a === "number" && typeof b === "number") {
      return a === b ? 0 : a < b ? -1 : 1;
    }
    if (aStr.length !== bStr.length) return aStr.length < bStr.length ? -1 : 1;
    return aStr === bStr ? 0 : aStr < bStr ? -1 : 1;
  }
  if (aNum) return -1;
  if (bNum) return 1;
  return aStr === bStr ? 0 : aStr < bStr ? -1 : 1;
}

/**
 * Compare two parsed SemVer versions according to SemVer 2.0.0 precedence.
 * Build metadata is ignored.
 */
export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aLen = a.prerelease.length;
  const bLen = b.prerelease.length;
  if (aLen === 0 && bLen === 0) return 0;
  if (aLen === 0) return 1;
  if (bLen === 0) return -1;

  const limit = Math.min(aLen, bLen);
  for (let i = 0; i < limit; i += 1) {
    const cmp = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (cmp !== 0) return cmp;
  }
  if (aLen === bLen) return 0;
  return aLen < bLen ? -1 : 1;
}

function isWildcard(part: string | undefined): boolean {
  return part === undefined || part === "" || part === "x" || part === "X" || part === "*";
}

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (string | number)[] = [],
): ParsedSemVer {
  return { major, minor, patch, prerelease, build: [] };
}

interface ParsedPartial {
  readonly anyMajor: boolean;
  readonly anyMinor: boolean;
  readonly anyPatch: boolean;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

function parsePartialParts(
  majorStr: string,
  minorStr: string | undefined,
  patchStr: string | undefined,
  preStr: string | undefined,
): ParsedPartial | undefined {
  const anyMajor = isWildcard(majorStr);
  const anyMinor = isWildcard(minorStr);
  const anyPatch = isWildcard(patchStr);

  // Reject invalid x positions like `x.1`, `*.2`, or `1.x.2`
  if (anyMajor && (minorStr !== undefined && !anyMinor || patchStr !== undefined && !anyPatch)) {
    return undefined;
  }
  if (anyMinor && patchStr !== undefined && !anyPatch) {
    return undefined;
  }
  // If a wildcard component is present, prerelease is invalid in strict mode unless matching node-semver behavior
  // node-semver allows e.g. `1.2.x-alpha` and ignores prerelease on partial replacement in x-range
  let major = 0;
  let minor = 0;
  let patch = 0;
  if (!anyMajor) {
    const parsed = parseSafeUint(majorStr);
    if (parsed === undefined) return undefined;
    major = parsed;
  }
  if (!anyMinor) {
    const parsed = parseSafeUint(minorStr!);
    if (parsed === undefined) return undefined;
    minor = parsed;
  }
  if (!anyPatch) {
    const parsed = parseSafeUint(patchStr!);
    if (parsed === undefined) return undefined;
    patch = parsed;
  }

  const prerelease = parsePrereleaseIds(preStr);
  if (prerelease === undefined) return undefined;

  return { anyMajor, anyMinor, anyPatch, major, minor, patch, prerelease };
}

function expandHyphen(
  from: ParsedPartial,
  to: ParsedPartial,
): Comparator[] {
  const result: Comparator[] = [];

  if (!from.anyMajor) {
    if (from.anyMinor) {
      result.push({ op: ">=", version: makeVersion(from.major, 0, 0, ZERO_PRE_SUFFIX) });
    } else if (from.anyPatch) {
      result.push({ op: ">=", version: makeVersion(from.major, from.minor, 0, ZERO_PRE_SUFFIX) });
    } else if (from.prerelease.length > 0) {
      result.push({ op: ">=", version: makeVersion(from.major, from.minor, from.patch, from.prerelease) });
    } else {
      // Matches node-semver's hyphenReplace with `includePrerelease: true`:
      // e.g. `1.2.3 - 2.3.4` expands lower bound to `>=1.2.3-0`.
      result.push({ op: ">=", version: makeVersion(from.major, from.minor, from.patch, ZERO_PRE_SUFFIX) });
    }
  }

  if (!to.anyMajor) {
    if (to.anyMinor) {
      result.push({ op: "<", version: makeVersion(to.major + 1, 0, 0, ZERO_PRE_SUFFIX) });
    } else if (to.anyPatch) {
      result.push({ op: "<", version: makeVersion(to.major, to.minor + 1, 0, ZERO_PRE_SUFFIX) });
    } else if (to.prerelease.length > 0) {
      result.push({ op: "<=", version: makeVersion(to.major, to.minor, to.patch, to.prerelease) });
    } else {
      result.push({ op: "<", version: makeVersion(to.major, to.minor, to.patch + 1, ZERO_PRE_SUFFIX) });
    }
  }

  return result;
}

function expandCaret(p: ParsedPartial): Comparator[] {
  if (p.anyMajor) return [];
  if (p.anyMinor) {
    return [
      { op: ">=", version: makeVersion(p.major, 0, 0, ZERO_PRE_SUFFIX) },
      { op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) },
    ];
  }
  if (p.anyPatch) {
    if (p.major === 0) {
      return [
        { op: ">=", version: makeVersion(0, p.minor, 0, ZERO_PRE_SUFFIX) },
        { op: "<", version: makeVersion(0, p.minor + 1, 0, ZERO_PRE_SUFFIX) },
      ];
    }
    return [
      { op: ">=", version: makeVersion(p.major, p.minor, 0, ZERO_PRE_SUFFIX) },
      { op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) },
    ];
  }

  const lower = makeVersion(p.major, p.minor, p.patch, p.prerelease);
  if (p.major === 0) {
    if (p.minor === 0) {
      return [
        { op: ">=", version: lower },
        { op: "<", version: makeVersion(0, 0, p.patch + 1, ZERO_PRE_SUFFIX) },
      ];
    }
    return [
      { op: ">=", version: lower },
      { op: "<", version: makeVersion(0, p.minor + 1, 0, ZERO_PRE_SUFFIX) },
    ];
  }
  return [
    { op: ">=", version: lower },
    { op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) },
  ];
}

function expandTilde(p: ParsedPartial): Comparator[] {
  if (p.anyMajor) return [];
  if (p.anyMinor) {
    return [
      { op: ">=", version: makeVersion(p.major, 0, 0, ZERO_PRE_SUFFIX) },
      { op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) },
    ];
  }
  if (p.anyPatch) {
    return [
      { op: ">=", version: makeVersion(p.major, p.minor, 0, ZERO_PRE_SUFFIX) },
      { op: "<", version: makeVersion(p.major, p.minor + 1, 0, ZERO_PRE_SUFFIX) },
    ];
  }
  return [
    { op: ">=", version: makeVersion(p.major, p.minor, p.patch, p.prerelease) },
    { op: "<", version: makeVersion(p.major, p.minor + 1, 0, ZERO_PRE_SUFFIX) },
  ];
}

function expandXRange(op: ComparatorOp, p: ParsedPartial): Comparator[] {
  if (p.anyMajor) {
    if (op === ">" || op === "<") return [EMPTY_SET_SENTINEL];
    return [];
  }

  if (p.anyMinor) {
    switch (op) {
      case ">":
        return [{ op: ">=", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) }];
      case ">=":
        return [{ op: ">=", version: makeVersion(p.major, 0, 0, ZERO_PRE_SUFFIX) }];
      case "<":
        return [{ op: "<", version: makeVersion(p.major, 0, 0, ZERO_PRE_SUFFIX) }];
      case "<=":
        return [{ op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) }];
      case "":
      case "=":
        return [
          { op: ">=", version: makeVersion(p.major, 0, 0, ZERO_PRE_SUFFIX) },
          { op: "<", version: makeVersion(p.major + 1, 0, 0, ZERO_PRE_SUFFIX) },
        ];
    }
  }

  if (p.anyPatch) {
    switch (op) {
      case ">":
        return [{ op: ">=", version: makeVersion(p.major, p.minor + 1, 0, ZERO_PRE_SUFFIX) }];
      case ">=":
        return [{ op: ">=", version: makeVersion(p.major, p.minor, 0, ZERO_PRE_SUFFIX) }];
      case "<":
        return [{ op: "<", version: makeVersion(p.major, p.minor, 0, ZERO_PRE_SUFFIX) }];
      case "<=":
        return [{ op: "<", version: makeVersion(p.major, p.minor + 1, 0, ZERO_PRE_SUFFIX) }];
      case "":
      case "=":
        return [
          { op: ">=", version: makeVersion(p.major, p.minor, 0, ZERO_PRE_SUFFIX) },
          { op: "<", version: makeVersion(p.major, p.minor + 1, 0, ZERO_PRE_SUFFIX) },
        ];
    }
  }

  return [{ op: op === "" ? "=" : op, version: makeVersion(p.major, p.minor, p.patch, p.prerelease) }];
}

function parseComparatorToken(token: string): Comparator[] | undefined {
  const match = COMPARATOR_RE.exec(token);
  if (!match) return undefined;
  const op = match[1] ?? "";
  const partial = parsePartialParts(match[2], match[3], match[4], match[5]);
  if (!partial) return undefined;

  if (op === "^") return expandCaret(partial);
  if (op === "~" || op === "~>") return expandTilde(partial);
  return expandXRange(op as ComparatorOp, partial);
}

function parseComparatorSet(raw: string): Comparator[] | undefined {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed === "") return [];

  // Hyphen range: `a - b` (requires whitespace around `-`)
  const hyphen = HYPHEN_RANGE_RE.exec(trimmed);
  if (hyphen) {
    const from = parsePartialParts(hyphen[2], hyphen[3], hyphen[4], hyphen[5]);
    const to = parsePartialParts(hyphen[7], hyphen[8], hyphen[9], hyphen[10]);
    if (!from || !to) return undefined;
    return expandHyphen(from, to);
  }

  // Collapse whitespace between operator and version (e.g. `>= 0.4.0`, `^ 0.4.0`, `~> 0.4.0`)
  const normalized = trimmed.replace(/(~>|~|\^|>=|<=|>|<|=)\s+/g, "$1");
  const tokens = normalized.split(" ");
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    const expanded = parseComparatorToken(token);
    if (expanded === undefined) return undefined;
    for (const c of expanded) comparators.push(c);
  }
  return comparators;
}

function testComparator(version: ParsedSemVer, comparator: Comparator): boolean {
  const cmp = compareSemVer(version, comparator.version);
  switch (comparator.op) {
    case "":
    case "=":
      return cmp === 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
  }
}

/**
 * Evaluate whether `version` satisfies `range` using node-semver semantics with
 * `{ includePrerelease: true }`.
 *
 * Returns `false` if `version` is invalid or if any `||` branch of `range`
 * contains an unparseable token.
 */
export function satisfiesSemVerRange(version: string, range: string): boolean {
  const parsedVersion = parseVersionInput(version);
  if (!parsedVersion || typeof range !== "string" || range.length > MAX_LENGTH * 16) {
    return false;
  }
  const branches = range.split("||");
  const sets: Comparator[][] = [];
  for (const branch of branches) {
    const parsed = parseComparatorSet(branch);
    if (parsed === undefined) return false;
    sets.push(parsed);
  }
  return sets.some((set) => set.every((comparator) => testComparator(parsedVersion, comparator)));
}
