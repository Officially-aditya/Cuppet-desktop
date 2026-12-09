/**
 * Semantic versions and npm-style version ranges (the subset described here).
 *
 * VERSIONS
 *   "MAJOR.MINOR.PATCH", optionally followed by "-PRERELEASE" and then "+BUILD".
 *   - One optional leading "v" or "=" is allowed ("v1.2.3"). Leading/trailing whitespace is ignored.
 *   - MAJOR, MINOR and PATCH are non-negative decimal integers without leading zeros ("01.2.3" is invalid).
 *   - PRERELEASE is one or more dot-separated identifiers made of [0-9A-Za-z-]. An identifier that is
 *     all digits must not have a leading zero ("1.2.3-01" is invalid, "1.2.3-0a" is fine).
 *   - BUILD is one or more dot-separated identifiers made of [0-9A-Za-z-]. It is ignored when comparing.
 *
 * PRECEDENCE (compareVersions)
 *   Compare MAJOR, MINOR, PATCH numerically. If they are equal, a version with a prerelease is lower than
 *   the same version without one. Two prereleases are compared identifier by identifier from the left:
 *   all-digit identifiers compare numerically, other identifiers compare in ASCII order, and an all-digit
 *   identifier is lower than a non-digit one. If every shared identifier is equal, the version with more
 *   identifiers is higher ("1.0.0-alpha" < "1.0.0-alpha.1" < "1.0.0-alpha.beta" < "1.0.0-beta" <
 *   "1.0.0-beta.2" < "1.0.0-beta.11" < "1.0.0-rc.1" < "1.0.0").
 *
 * RANGES
 *   A range is one or more comparator sets separated by "||". A version satisfies the range if it
 *   satisfies at least one set. A set is a whitespace-separated list of comparators, all of which must
 *   match. An empty set ("" or only whitespace) matches every version, like "*".
 *
 *   A comparator is an optional operator ("<", "<=", ">", ">=", "=", "~", "^") followed by a version.
 *   Whitespace is allowed between any operator and the version (">= 1.2.3" and "~ 1.2.3" are each one
 *   comparator). The version may be
 *   partial, where a missing part or a part written as "x", "X" or "*" is a wildcard: "1", "1.x", "1.2",
 *   "1.2.*", "*". Only a full version (all three parts numbers) may carry a prerelease.
 *   Every comparator is first rewritten ("desugared") into primitive comparators on full versions, and the
 *   rewritten comparators are what get tested. The rewrites are:
 *
 *   Wildcards without an operator (or with "="):
 *     "*" -> matches everything        "1" and "1.x" -> ">=1.0.0 <2.0.0-0"        "1.2" -> ">=1.2.0 <1.3.0-0"
 *   Wildcards with an operator:
 *     ">1" -> ">=2.0.0"     ">1.2" -> ">=1.3.0"      ">=1" -> ">=1.0.0"    ">=1.2" -> ">=1.2.0"
 *     "<1" -> "<1.0.0-0"    "<1.2" -> "<1.2.0-0"     "<=1" -> "<2.0.0-0"   "<=1.2" -> "<1.3.0-0"
 *     ">*" and "<*" match nothing; ">=*" and "<=*" match everything.
 *   Tilde (allows patch-level changes, or minor-level if only a major is given):
 *     "~1.2.3" -> ">=1.2.3 <1.3.0-0"   "~1.2" -> ">=1.2.0 <1.3.0-0"   "~1" -> ">=1.0.0 <2.0.0-0"
 *     "~0.2.3" -> ">=0.2.3 <0.3.0-0"   "~1.2.3-beta.2" -> ">=1.2.3-beta.2 <1.3.0-0"   "~*" -> matches everything
 *   Caret (allows changes that do not modify the left-most non-zero part of MAJOR.MINOR.PATCH):
 *     "^1.2.3" -> ">=1.2.3 <2.0.0-0"   "^0.2.3" -> ">=0.2.3 <0.3.0-0"   "^0.0.3" -> ">=0.0.3 <0.0.4-0"
 *     "^1.2.3-beta.2" -> ">=1.2.3-beta.2 <2.0.0-0"   "^0.0.3-beta" -> ">=0.0.3-beta <0.0.4-0"
 *     "^1.2" and "^1.2.x" -> ">=1.2.0 <2.0.0-0"   "^0.2" -> ">=0.2.0 <0.3.0-0"
 *     "^0.0" and "^0.0.x" -> ">=0.0.0 <0.1.0-0"   "^1" -> ">=1.0.0 <2.0.0-0"   "^0" and "^0.x" -> ">=0.0.0 <1.0.0-0"
 *     "^*" -> matches everything
 *   Hyphen ranges: a set of the exact form "A - B" (whitespace on both sides of the hyphen) means
 *     ">=A <=B". A partial A has its missing parts filled with 0 ("1.2 - 2.3.4" -> ">=1.2.0 <=2.3.4").
 *     A partial B becomes an exclusive upper bound ("1.2.3 - 2.3" -> ">=1.2.3 <2.4.0-0",
 *     "1.2.3 - 2" -> ">=1.2.3 <3.0.0-0"). A or B of "*" removes that bound.
 *
 *   "-0" is the lowest possible prerelease, so "<2.0.0-0" excludes 2.0.0 and every 2.0.0 prerelease.
 *
 * PRERELEASE RULE
 *   A version that has a prerelease satisfies a comparator set only if it matches every comparator in the
 *   set AND at least one of the set's (desugared) comparators has a prerelease and the same
 *   MAJOR.MINOR.PATCH as the version. So "1.2.3-alpha.7" satisfies ">1.2.3-alpha.3", but
 *   "3.4.5-alpha.9" does not, and "1.0.0-rc.1" does not satisfy "*" or ">=0.9.0".
 *
 * ERRORS
 *   compareVersions throws a TypeError if either argument is not a valid version.
 *   satisfies returns false for an invalid version (or a non-string), and throws a TypeError if the range
 *   is not a string or cannot be parsed.
 *   maxSatisfying skips invalid versions and throws a TypeError for an invalid range (even if the list is
 *   empty).
 */

/** Returns -1, 0 or 1 by precedence. */
export function compareVersions(a, b) {
  throw new Error('not implemented');
}

/** True if `version` satisfies `range`. */
export function satisfies(version, range) {
  throw new Error('not implemented');
}

/** The highest version in `versions` (returned exactly as given) that satisfies `range`, or null. */
export function maxSatisfying(versions, range) {
  throw new Error('not implemented');
}
