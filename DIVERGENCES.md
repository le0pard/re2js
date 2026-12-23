# Differences from Go and RE2

RE2JS is a port, and most of it can still be read side by side with its sources. This document lists the places where it deliberately does something else, why, and which tests hold each difference in place.

Read it before you port an upstream change, before you change the parser, and when a result differs from Go or RE2 and you need to know whether that is a bug.

It covers the parser, the compiler and the one-pass engine in detail, because that is where the differences matter for safety. The last section lists the other differences that the source comments record; that list may not be complete.

## Where each part comes from

| Part | Files | Ported from |
| --- | --- | --- |
| Parser, syntax tree, simplifier | `Parser.js`, `Regexp.js`, `Simplify.js`, `CharClass.js` | Go `regexp/syntax`, through re2j |
| Compiler and program | `Compiler.js`, `Prog.js`, `Inst.js` | Go `regexp/syntax`, through re2j |
| Pike VM | `Machine.js` | Go `regexp`, through re2j |
| Backtracker, one-pass engine | `Backtracker.js`, `OnePass.js` | Go `regexp` (`backtrack.go`, `onepass.go`) |
| Lazy DFA | `DFA.js` | RE2 `dfa.cc` (Go has no DFA) |
| Tree walker | `RegexpWalker.js` | RE2 `walker-inl.h` |
| Sets | `Set.js` | Modelled on RE2's `RE2::Set` (Go has no equivalent) |
| Lookbehinds | parts of the parser, compiler and Pike VM | Neither. See the [README](README.md#lookbehinds-linear-time-execution) |
| `translateRegExp`, the public API, the prefilter's Aho-Corasick matcher | `TranslateRegExpString.js`, `index.js`, `Matcher.js`, `Prefilter.js` | RE2JS's own |

## Patterns that behave differently

These are the differences a user can observe. Everything else in this document changes how a result is computed, not what it is.

| Pattern | Go 1.27 | RE2JS | Why |
| --- | --- | --- | --- |
| More than 250 nested groups, for example 251 `(` | accepted up to a tree height of 1000 | `expression nests too deeply` | [Group nesting limit](#group-nesting-limit) |
| The same group name twice, `(?P<n>a)(?P<n>b)` | accepted | `duplicate capture group name` | Kept from re2j and RE2 |
| A lookbehind, `(?<=a)b` | rejected | accepted with the `LOOKBEHINDS` flag | RE2JS extension |
| `y{1000}y{1000}(?:aaa…a.){1000}` with a long literal | accepted, far over its size limit | `expression too large` | [Records of size and height](#records-of-size-and-height) |
| Alternatives that share a prefix and together exceed the size limit, `ax{1000}…\|ay{1000}…` | accepted, far over its size limit | `expression too large` | [Records of size and height](#records-of-size-and-height) |
| Many groups around a long literal, such as 250 `(?:` around 50,000 runes | `expression too large` | accepted | [Rune count](#rune-count) |
| A program that the parser did not measure and that exceeds the size limit | accepted | `RE2JSCompileException`: expression too large | [Compiler instruction budget](#compiler-instruction-budget) |

The size limit itself is also lower than Go's: 1,398,101 instructions instead of 3,355,443. Both come from the same 128 MB budget; an instruction object costs about 96 bytes in JavaScript and 40 in Go.

## Limits

### Group nesting limit

- **Go and RE2:** no limit on how deep groups nest. Go limits the height of the tree to 1000, and a non-capturing group adds no height. RE2 has no parse-time limit.
- **RE2JS:** `Parser.MAX_GROUP_DEPTH = 250`. Every group counts: capturing, named, non-capturing, flag groups such as `(?i:…)` and lookbehinds. All of them are opened through `Parser.leftParen()`, and `parseRightParen` closes them.
- **Why:** every level of grouping makes the parser go over what the levels inside it built. It hoists their concatenations and alternations into the enclosing one, which copies them, and it factors an alternation again from the start, because factoring a list twice does not give the same result as factoring it once. That work is levels × contents and cannot be removed without building other trees than Go does, so the levels are bounded. PCRE2 and the Rust `regex` crate use the same value.
- **Guarded by:** `group nesting limit` in `Parser.test.js`; the rows at 250 and 251 in `RE2Compile.test.js`.

A new kind of group must be opened with `leftParen()`. A `LEFT_PAREN` node created any other way is not counted.

### Records of size and height

Go records the size and the height of each node in two maps and sums the recorded values of a node's children. It measures the node it is checking again on every check (`calcSize(re, true)`) and trusts the records of the children.

- **Go:** a record is never dropped when its node changes, except the height when a node is recycled. Two cases let a pattern past the size limit: a literal is measured at its first rune and then grows (`maybeConcat`), and a recycled node keeps the size of its previous use (`reuse`).
- **RE2JS:** a record is valid only while its node is unchanged. `Parser.forget(re)` drops both records, and it is called wherever a node that may have been measured changes size or height: in `reuse`, in `maybeConcat`, in `removeLeadingString`, in `parseRightParen` when the opening parenthesis becomes a capture or a lookbehind, and by `forgetLimits`. Because a record that exists is right, `checkSize` and `checkHeight` do not measure a recorded node again, and `calcSize` and `calcHeight` have no `force` parameter.
- **Why:** it makes the size limit exact, and it removes work that grew with the depth of the pattern. Measuring the same node on each of the three pushes of every enclosing group was quadratic in the nesting depth.
- **Guarded by:** `recorded sizes and heights` (every record of the result must equal a fresh measurement, on a list of patterns and on seeded random ones), `size limit and literals that grow`, `size limit and recycled nodes`, `groups around a regexp that is already measured`, all in `Parser.test.js`.

Three further differences follow from the same rule:

- **In `factor`, `forgetLimits` replaces Go's `checkLimits`.** After a prefix is removed from an alternative, Go measures the alternative again. RE2JS drops its records and lets the check of the enclosing node measure it once. Guarded by `cost of factoring`.
- **`hoist` records a new concatenation from its parts.** The size is the sum of the parts; the height is one more than the highest part, where a hoisted concatenation counts one level less. Go measures the new node from all of its subexpressions. Guarded by `concatenations that grow through nested groups`.
- **A lookbehind counts as 4 instructions plus its subexpression,** which is what `Compiler.lookBehind` emits. Guarded by `compiler instruction budget`.

**If you add code that changes a node in place, call `forget` on it.** A changed node that keeps its record is a way past the size or height limit. The class rewrites in `mergeCharClass`, `cleanAlt` and `push` do not need it: a class is one instruction and one level whatever it matches.

### Rune count

- **Go:** `push` adds the runes of the node to `numRunes` on every push. A group pushes its content again, up to three times, when it closes, so the runes of a literal inside nested groups are counted many times.
- **RE2JS:** `push` counts; `repush`, used by `concat`, `alternate` and `parseRightParen`, does not. A node is counted when it first reaches the stack.
- **Why:** a small literal inside many groups was rejected as too large. Counted on each of the three pushes of 250 groups, 50,000 runes come to 37.5 million, more than `MAX_RUNES`.
- **Not counted:** a class that `swapVerticalBar` or `factor` merges out of literals holds a few runes per literal beyond the one that was counted. That stays within a small factor of the pattern length.
- **Guarded by:** `rune count` in `Parser.test.js`.

### Compiler instruction budget

- **Go:** no check in the compiler. **RE2:** the compiler counts instructions against a budget derived from `max_mem` (`Compiler::max_ninst_`).
- **RE2JS:** `Compiler.newInst` throws `RE2JSCompileException` once the program has `Parser.MAX_SIZE` instructions plus the two every program has (`Compiler.FIXED_INSTS`). The budget also applies to the combined program of an `RE2Set`.
- **Why:** the parser's limit is an estimate, and the parser does not measure at all while the number of nodes times the product of the repeat counts is small. The compiler's count is exact.
- **Invariant:** the compiler never emits more than the parser's estimate plus two. If you change what the compiler emits for an operator, change `Parser.sizeOf` with it.
- **Guarded by:** `compiler instruction budget` in `RE2Compile.test.js`; `RE2Set program size budget` in `Set.test.js`.

### One-pass engine

- **Go:** copies the program, then gives up if it has 1000 instructions or more. The copy shares the rune tables. There is no bound on the tables the check builds.
- **RE2:** does not run a program in one pass if its tables would not fit in a quarter of the DFA's memory budget.
- **RE2JS:** `OnePass.compile` tests `OnePass.MAX_INST` before it builds anything. The copy shares the rune tables with the compiled program. The tables are built against `OnePass.MAX_TABLE_BYTES` (8 MB, the default budget of the DFA cache); a program that needs more is not one-pass and runs on the other engines.
- **Why:** a private copy of every rune table, made before the length test, turned a 2.7 KB pattern into 2 GB. The check itself gives every instruction a table as large as its class.
- **Guarded by:** `memory of the one-pass program` in `OnePass.test.js`.

Nothing may write into an instruction's rune table: the one-pass program and the compiled program share them, and so do the instructions of a repeated class.

## No recursion over the pattern

The JavaScript call stack is small, fixed, and different in every engine and caller. Go can grow its stack, so its code recurses freely. In RE2JS nothing recurses to a depth that the pattern chooses.

| Function | Go | RE2JS |
| --- | --- | --- |
| `Parser.factor` | calls itself through `collapse` | a stack of frames, as in RE2's `FactorAlternation`; the rounds and the order of allocations are Go's |
| `Parser.calcSize`, `calcHeight`, `repeatIsValid`, `hasCapture` | recursive | loops with an explicit stack |
| `Regexp.equals`, `Regexp.maxCap` | recursive | loops; `equals` keeps Go's order and stops at the first difference |
| The `check` function of `OnePass.makeOnePass` | recursive | a loop; `checkInst` does the work for one instruction |
| `Simplify`, `Compiler`, `PrefilterTree.build` | recursive | `RegexpWalker`, as in RE2 |
| `Machine.add` | recursive | an explicit stack, as in RE2's `AddToThreadq` |

`factor` also stops with `expression nests too deeply` when its frame stack reaches `MAX_HEIGHT`. Every frame adds a level to the result, so such a result could only be rejected by the height check anyway.

`collapse` is split into `hoist` and `alternation`, and the four rounds of `factor` are separate methods (`factorRound1` to `factorRound4`). The statements and comments inside the rounds are Go's.

- **Guarded by:** `nesting chosen by the pattern` in `Parser.test.js`, which wraps these functions and fails if one is ever nested inside itself; `Compile-time walks are not limited by the JS stack` in `stability.test.js`; `Machine.add() uses an explicit stack` in `Machine.test.js`.

Still recursive, on purpose: `Regexp.appendTo` (nothing in `src/` calls it) and `Parser.removeLeadingString` (it follows a chain of leading concatenations, which the parser keeps flat).

## Cost of parsing

These change how much work the parser does, not its result.

| Place | Go | RE2JS |
| --- | --- | --- |
| `removeLeadingString` | copies the runes that are left | keeps them as an `Int32Array` view of the same storage |
| `popToPseudo` | re-slices the stack | truncates it in place; a copy per `\|` or `)` was quadratic |
| `maybeConcat` | `append` | the literal on the stack keeps a growable array |
| `CharClass.appendFoldedRange` | appends every rune of the range and its folds, one by one | appends the range once, then the folds of the runes in it that have any, found through `Unicode.foldOrbits()` |
| `CharClass.appendRange` | the list of ranges is sorted and merged once, when the class is complete | also whenever the list has doubled since it was last clean (`CharClass.cleanAt`) |
| `Parser.parseNamedClass` | looks for `:]` in the rest of the pattern at every `[:` inside a class | keeps what a search found (`Parser.posixClassEnd`), so the pattern is searched once |
| Checks after a prefix is removed, checks on a re-push, measuring a hoisted concatenation | measured again each time | see [Records of size and height](#records-of-size-and-height) |

Folding a range rune by rune cost its width: 125,000 steps for `(?i)[B-\x{1e942}]`, and seconds for a few KB of such ranges, although the class compiles to one instruction. The ranges come out in another order than from Go's loop, which no caller sees, because a class is cleaned before it is used; for a single rune the order is the same. `Unicode.foldOrbits()` is built on first use from what `simpleFold` answers, so it needs no generated table of its own.

A class is built as a list: appending merges a range only with the last two, and `cleanClass` sorts and merges the rest. Cleaned once, at the end, the list of `[\pL\pL\pL...]` (or of `\pL|\pL|\pL...`, which the parser merges into one class) holds every range of `\pL` once per mention: 2.9 GB for 180 KB of pattern, and a `RangeError` at twice that, for a class that compiles to one instruction. No limit of the parser sees this list. Here the list is cleaned whenever it has doubled since it was last clean, so it never holds more than twice the ranges its set took then, or `CharClass.MIN_CLEAN_LENGTH` (4096) entries; a class of ordinary size is still cleaned once, at the end. `Parser.mergeCharClass` makes a new builder over the same array for every alternative, so `toGrowableArray()` records the point of the next cleaning for the array it hands out, and the next builder takes it up. Cleaning early changes the order of the list and nothing else; the parse tree is the same.

When no `:]` follows, every `[:` inside a class is two literal characters, found out by a search to the end of the pattern: `[[:a[:a[:a...]` cost the square of its length (256 KB: 29 s; 3 s in Go and 5 s in RE2, whose search is faster). The answer for one position is also the answer for every position up to the `:]` that was found, so one field keeps it. Names and error messages are the same as Go's, including a name that runs to a `:]` far away. The `:]` is looked for after the `[:`, as in Go and RE2, so `[[:]` is the class of `[` and `:`; re2j begins at the `:` of `[:` and rejects it.

- **Guarded by:** `POSIX class names are found without searching the pattern again`, `cost of factoring`, `groups around a regexp that is already measured` and `concatenations that grow through nested groups` in `Parser.test.js`; `.appendFoldedRange does not walk the range` and `a class is cleaned while it grows` in `CharClass.test.js`, and `#foldOrbits` in `Unicode.test.js`. They count operations instead of timing them, so they do not depend on the machine. `Parsing large patterns stays linear` in `stability.test.js` measures scaling.

What remains: at the maximum nesting depth an alternation that gains many alternatives per level costs about 12 seconds per megabyte of pattern. Go and RE2 do the same work per level, without the bound on depth. The limits bound the work per character, not the length of the pattern.

## Cost of matching and of the prefilter

| Place | Go, re2j | RE2JS |
| --- | --- | --- |
| The submatches of a match (`Matcher.loadGroup`) | re2j searches again from the start of the match, unanchored; Go searches once with every capture slot | `RE2.submatches` goes over the match alone, anchored at its start, as RE2 does after its DFA has located the match |
| Capture slots of the Pike VM (`Machine.js`, `Queue`) | an array per thread | one flat array per queue, `ncap` slots per thread (`Queue.threadOf`), grown as threads are queued |
| Copying the capture slots of a thread (`Machine.copyCaps`) | `copy`, a memory move | in one piece (`TypedArray.set` of a view) for more than `Machine.MAX_LOOP_COPY` (32) slots, one by one for fewer |
| What the prefilter remembers (RE2JS only) | RE2's `FilteredRE2` asks once for a text, to choose the regexps to run | every search asks, and the searches of one `Matcher` share a `PrefilterState`: what each string search found |
| `PrefilterTree.build` (RE2JS only) | RE2 builds from the simplified regexp and gives up after 100,000 visits | built from the regexp as parsed, before `Simplify` |

**Submatches.** A search first finds where the match is, with two capture slots. The submatches are then found by going over the match with all of them. Done as an unanchored search, every position of the match starts a thread of its own, each with a full copy of the slots: `(a)` 2,000 times over 2,000 characters took 7 s (1.6 s in Go, 0.09 s in RE2). `RE2.submatches` searches with `RE2Flags.ANCHOR_POS`: the match begins where the search does, and the input stops at the end of the match. Of all the ways to match from there, the search took the one that leftmost-first (or leftmost-longest) matching prefers; stopping the input at its end removes none that come before it.

RE2 also asks that the match end where the input ends. That is not done here: a match that has to end there does not cut off the threads behind it, and an alternation whose first alternative matches at once (`.*(a)*|.*(a)*|...`) then carries every alternative to the end of the match, 60 times the work. Only a search that had to match all of the text (`matches()`) is repeated as it was, with `ANCHOR_BOTH`.

`ANCHOR_POS` is internal. `ANCHOR_START` and `ANCHOR_BOTH` keep their meaning: a match at position 0.

The input of that search stops at the end of the match, but `\b`, `$` and `(?m)$` there must still see what follows. A machine input therefore has a `contextEnd` next to its `end` (RE2: `text` and `context`). **Engines ask the input for the context (`input.context(pos)`), also at position 0;** building it from the runes they have read gives the end of the text where the input merely stops. The one-pass engine builds it from two runes it has read, as Go does, and asks the input where the input ends: a sequence anchored at the start is one-pass without a `$`, so its match can end before the text does (`^(foo\B)` in `foobar`).

**Capture slots.** A queue holds every instruction that a position reaches; only those that wait for a character or report a match are threads. Slots laid out by queue entry cost `ncap` integers for each of the hundreds of `ALT` and `CAPTURE` instructions that nested groups queue per thread: 64 KB of them took 23 GB for a search over 99 characters (Go: 69 MB).

**Copying slots.** Every thread that is queued gets a copy of all the slots. Copied one by one in JavaScript, that was seven times slower than Go's memory move once there were many groups. A copy in one piece needs a view of the source, which costs as much as copying 32 slots one by one (measured in V8 and JavaScriptCore), so only larger sets are copied that way.

**Asking the prefilter.** The prefilter says whether a match can begin at or after a position, and looks through the rest of the input to say so. A loop over all matches asks after every match. Asked afresh each time, a string that is not in the input was looked for to the end every time, and `matchAll`, `replaceAll` and `split` took the square of the input whenever one alternative of the pattern needs such a string: `(?:https?|ftp)://\S+|www\.\S+` over 640 KB of `www.example.com ` took 37 s, and 0.1 s without the prefilter. What a search finds holds for later positions too: a string that does not occur from one position on does not occur from a later one, and one that occurs at some index occurs from every position up to it. A `PrefilterState` keeps that for every string, or set of strings, that the prefilter looks for, and the searches of a loop go through the input once in all. A search that has no such state (a call of `RE2.executeEngine` on its own) asks only when it begins at the start of the input.

**Prefilter.** `Simplify` writes `a{1000}` out as a thousand copies, which require what one copy requires. Built from that, the prefilter of a 10 KB pattern took 1.4 million visits and 800 MB of short-lived requirements. Built from the regexp as parsed, a counted repetition is one node, the work is bounded by the length of the pattern, and repeated requirements do not appear twice.

- **Guarded by:** `the submatches of a match are found in the match alone` and `Machine capture slots belong to threads, not to queue entries` in `Machine.test.js`; `the submatches of a located match are those of one search with every slot` in `EngineConsistency.test.js`; `Machine copies the capture slots of a thread in one piece when there are many` in `Machine.test.js`; `groups of a match that is followed by more text` in `Matcher.test.js`; `Prefilter size and cost bounds` and `The prefilter goes through an input once, however often it is asked` in `Prefilter.test.js`.

What remains, as in Go and RE2: every thread carries a copy of all capture slots, so a search for submatches costs threads times groups for each character of the match (`(a?)` 2,000 times over 2,000 characters: 1 s; Go 1.5 s, RE2 3 s), and the slots themselves take threads times groups of memory (`(a)|` 16,000 times: 4 GB, as in Go). And a loop over all matches (`matchAll`, `replaceAll`, `split`) is quadratic in the text when an alternative that is tried first runs to the end of the text before a shorter one is taken (`a*b|a` over 40,000 `a`: 40 s; Go 15 s, RE2 1.5 s). The internal Go-style methods of `RE2` (`findSubmatch` and the like) still search once with every slot, as Go does.

## Other differences recorded in the source

| Place | Difference |
| --- | --- |
| `Parser` | A group name may be used once. Go 1.27 accepts duplicates; re2j and RE2 do not. |
| `Compiler.quest` | `a?` over a subexpression that cannot match compiles to the empty string, as in RE2's `Compiler::Quest`, so that no `FAIL` instruction becomes reachable. |
| `Backtracker` | A reachable `FAIL` instruction is a dead end, as in RE2's `BitState`. Go panics. |
| `Compiler` | One shared rune array per literal rune (RE2 keeps a similar cache; Go slices the literal's array). |
| `Prog.prefix` | The literal prefix stops at U+FFFD, as in Go, and also at a surrogate code point. |
| `Matcher` | Replacement strings follow `String.prototype.replace` by default and re2j / `java.util.regex` in Java mode. |
| `DFA`, `RE2.dfa` | A lazy DFA answers yes/no questions (`test`, `RE2Set`), with memory bounded as in RE2. Go has none. |

## Rules to keep

1. **A node that changes forgets its records.** Call `Parser.forget` wherever a node gains or loses runes or subexpressions, gets another operator, or is recycled.
2. **Nothing recurses over the tree or the program.** Use an explicit stack or `RegexpWalker`.
3. **A regexp is pushed with `push` once and with `repush` afterwards.**
4. **Groups are opened with `leftParen`.**
5. **`Parser.sizeOf` is never below what the compiler emits,** apart from the two fixed instructions.
6. **Rune tables of instructions are never written to.**
7. **The context of a position comes from the input (`input.context(pos)`),** never from the runes an engine has read: the input may stop before the text does.

## Porting an upstream change

- **Lexing, escapes, classes, flags, repetition syntax, `Simplify`, the compiler's fragments:** still close to Go. A Go diff maps over almost line for line.
- **Inside a round of `factor`:** the statements are Go's. Apply the change in the matching `factorRound` method; where Go recurses, the method returns the suffixes to the loop in `factor`, and where Go calls `checkLimits` after removing a prefix, RE2JS calls `forgetLimits`.
- **`checkLimits`, `calcSize`, `calcHeight`, `collapse`, `push`, `reuse`, `maybeConcat`:** these differ in design. Read [Records of size and height](#records-of-size-and-height) first, and decide what the change means under the rule that a record is valid while its node is unchanged.
- **`onepass.go`:** the check is split into `check` and `checkInst`, and every table it builds is preceded by `reserve`.
- **A new operator or node kind:** add it to `Parser.sizeOf`, `Regexp.equals` (`sameNode`, `comparedSubs`), the compiler and the walkers together.

## How to check a change

```bash
yarn lint
yarn test                 # includes the invariant tests named above
bun test
yarn fuzz                 # engines against each other, sets, native RegExp, Go, and scaling
```

The Go fuzzer compares compile acceptance and match results with Go on random patterns, so an unintended difference on ordinary patterns shows up there. It does not produce patterns near the limits; the tests named in this document cover those.

The scaling fuzzer repeats a random piece into patterns and texts of four sizes and fails when the time to compile or to search grows faster than the size, or when compiling costs far more than a literal of the same length. Results that are right but slow are invisible to the other fuzzers; this is the one that would have found the `[:` search and the folded ranges of the table above. It does not measure memory, and it leaves out what is known not to be in proportion (see [Cost of matching and of the prefilter](#cost-of-matching-and-of-the-prefilter)).

## Upstream fixes that were checked

RE2 fixed two bugs in prefix factoring that do not apply here:

- **December 2023, RE2 issue 467.** RE2's `AddFoldedRange` stopped early when the class already held the rune, so `0A|0[aA]` and its three variants factored differently. The Go-derived code adds every rune of the fold orbit without that shortcut. The four patterns are in the `.parse` table of `Parser.test.js` with RE2's expected tree.
- **February 2024, RE2 issue 477.** RE2's `LeadingString` dropped the Latin-1 flag of a factored prefix. RE2JS, like Go, has no Latin-1 parse mode; the only flag of a literal that later stages read is `FOLD_CASE`, which factoring keeps.
