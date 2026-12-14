<script>
  import { onMount } from 'svelte'
  import { RE2JS } from 're2js'

  let regex = $state('(?<name>[a-zA-Z0-9._%+-]+)@(?<domain>[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})')
  let string = $state('max.power@example.com')

  let caseInsensitiveFlag = $state(false)
  let dotallFlag = $state(false)
  let multilineFlag = $state(false)
  let disableUnicodeGroupsflag = $state(false)
  let longestMatchFlag = $state(false)
  let lookbehindsFlag = $state(false)

  let results = $state({})

  const execRE2JS = (regexInput, stringInput, flagsInput = 0) => {
    try {
      const p = RE2JS.compile(regexInput, flagsInput)

      const mFind = p.matcher(stringInput)
      const found = mFind.find()

      const mMatches = p.matcher(stringInput)
      const matches = mMatches.matches()

      const mLookingAt = p.matcher(stringInput)
      const startWith = mLookingAt.lookingAt()

      const contains = p.test(stringInput)
      const allMatches = [...p.matchAll(stringInput)]

      const serializableMatches = allMatches.map((match) => ({
        match: match[0],
        groups: match.groups,
        index: match.index,
        input: match.input,
        captures: match.slice(1)
      }))

      results = {
        success: true,
        programSize: p.programSize(),
        matches: matches,
        contains: contains,
        startWith: startWith,
        groupCount: p.groupCount(),
        namedGroups: p.namedGroups(),
        // Extract groups safely from the dedicated mFind matcher
        groupsArray: found
          ? Array.from(Array(p.groupCount() + 1)).map((_, index) => mFind.group(index))
          : null,
        groupsHash: found ? mFind.getNamedGroups() : null,
        allMatches: found ? serializableMatches : null
      }
    } catch (err) {
      results = {
        success: false,
        error: err.message.toString()
      }
    }
  }

  const debounce = (callback, wait) => {
    let timeoutId = null
    return (...args) => {
      window.clearTimeout(timeoutId)
      timeoutId = window.setTimeout(() => {
        callback.apply(null, args)
      }, wait)
    }
  }

  const execRE2JSDebounce = debounce(execRE2JS, 300)

  const {
    CASE_INSENSITIVE,
    DOTALL,
    MULTILINE,
    DISABLE_UNICODE_GROUPS,
    LONGEST_MATCH,
    LOOKBEHINDS
  } = RE2JS

  $effect(() => {
    let flags = 0
    if (caseInsensitiveFlag) {
      flags = flags | CASE_INSENSITIVE
    }
    if (dotallFlag) {
      flags = flags | DOTALL
    }
    if (multilineFlag) {
      flags = flags | MULTILINE
    }
    if (disableUnicodeGroupsflag) {
      flags = flags | DISABLE_UNICODE_GROUPS
    }
    if (longestMatchFlag) {
      flags = flags | LONGEST_MATCH
    }
    if (lookbehindsFlag) {
      flags = flags | LOOKBEHINDS
    }
    // debounce result
    execRE2JSDebounce(regex, string, flags)
  })

  onMount(() => {
    globalThis.RE2JS = RE2JS // expose RE2JS to global scope
    console.log(
      '%c Feel free to try RE2JS here 😎',
      `color: light-dark(
      oklch(50% 0.15 100),
      oklch(90% 0.15 100)
    )`
    )
  })
</script>

<svelte:head>
  <title>RE2JS Playground</title>
  <meta name="description" content="RE2JS Playground" />
</svelte:head>

<article class="grid regex-block">
  <div>
    <label for="regex">Regular expression</label>
    <input
      type="text"
      id="regex"
      name="regex"
      placeholder="Insert your regular expression here"
      bind:value={regex}
      aria-invalid={results && !results.success}
    />

    <label for="string">Test string</label>
    <textarea
      class="string-input"
      id="string"
      name="string"
      placeholder="Insert your test string here"
      bind:value={string}></textarea>
  </div>

  <div>
    <fieldset>
      <legend>Regular expression flags</legend>
      <label class="label-wrapper" for="caseInsensitiveFlag">
        <input
          type="checkbox"
          id="caseInsensitiveFlag"
          name="caseInsensitiveFlag"
          bind:checked={caseInsensitiveFlag}
        />
        <div class="label-text-wrapper">
          <span>Case insensitive</span>
          <span class="label-text-flag">(CASE_INSENSITIVE)</span>
        </div>
      </label>
      <label class="label-wrapper" for="dotallFlag">
        <input type="checkbox" id="dotallFlag" name="dotallFlag" bind:checked={dotallFlag} />
        <div class="label-text-wrapper">
          <span>"." matches all characters</span>
          <span class="label-text-flag">(DOTALL)</span>
        </div>
      </label>
      <label class="label-wrapper" for="multilineFlag">
        <input
          type="checkbox"
          id="multilineFlag"
          name="multilineFlag"
          bind:checked={multilineFlag}
        />
        <div class="label-text-wrapper">
          <span>Multiline matching</span>
          <span class="label-text-flag">(MULTILINE)</span>
        </div>
      </label>
      <label class="label-wrapper" for="disableUnicodeGroupsflag">
        <input
          type="checkbox"
          id="disableUnicodeGroupsflag"
          name="disableUnicodeGroupsflag"
          bind:checked={disableUnicodeGroupsflag}
        />
        <div class="label-text-wrapper">
          <span>Disable unicode groups</span>
          <span class="label-text-flag">(DISABLE_UNICODE_GROUPS)</span>
        </div>
      </label>
      <label class="label-wrapper" for="longestMatchFlag">
        <input
          type="checkbox"
          id="longestMatchFlag"
          name="longestMatchFlag"
          bind:checked={longestMatchFlag}
        />
        <div class="label-text-wrapper">
          <span>Matches longest possible string</span>
          <span class="label-text-flag">(LONGEST_MATCH)</span>
        </div>
      </label>
      <label class="label-wrapper" for="lookbehindsFlag">
        <input
          type="checkbox"
          id="lookbehindsFlag"
          name="lookbehindsFlag"
          bind:checked={lookbehindsFlag}
        />
        <div class="label-text-wrapper">
          <span>Captureless lookbehinds</span>
          <span class="label-text-flag">(LOOKBEHINDS)</span>
        </div>
      </label>
    </fieldset>

    <a href="https://github.com/google/re2/wiki/Syntax" target="_blank" rel="noreferrer noopener">
      <small>Google RE2 Syntax Documentation</small>
    </a>
  </div>
</article>

{#if results}
  <article>
    {#if results.success}
      <table role="grid">
        <thead>
          <tr>
            <th scope="col">Check</th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="key-cell">Fully match regex pattern <small>(matches/testExact)</small></td>
            <td class="val-cell">
              <span
                class="status-tag"
                class:status-tag__yes={results.matches}
                class:status-tag__no={!results.matches}
              >
                {results.matches ? 'yes' : 'no'}
              </span>
            </td>
          </tr>
          <tr>
            <td class="key-cell">Contain regex pattern <small>(test)</small></td>
            <td class="val-cell">
              <span
                class="status-tag"
                class:status-tag__yes={results.contains}
                class:status-tag__no={!results.contains}
              >
                {results.contains ? 'yes' : 'no'}
              </span>
            </td>
          </tr>
          <tr>
            <td class="key-cell">Start with regex pattern <small>(lookingAt)</small></td>
            <td class="val-cell">
              <span
                class="status-tag"
                class:status-tag__yes={results.startWith}
                class:status-tag__no={!results.startWith}
              >
                {results.startWith ? 'yes' : 'no'}
              </span>
            </td>
          </tr>
          <tr>
            <td class="key-cell">Program Size <small>(programSize)</small></td>
            <td class="val-cell">
              {#if results.programSize}
                <div>{results.programSize}</div>
              {:else}
                <span class="status-tag status-tag__no">no match</span>
              {/if}
            </td>
          </tr>
          <tr>
            <td class="key-cell">Group Count <small>(groupCount)</small></td>
            <td class="val-cell">{results.groupCount}</td>
          </tr>
          <tr>
            <td class="key-cell">Named Groups <small>(namedGroups)</small></td>
            <td class="val-cell">
              <div class="long-text">{JSON.stringify(results.namedGroups)}</div>
            </td>
          </tr>
          <tr>
            <td class="key-cell">Groups Content <small>(group)</small></td>
            <td class="val-cell">
              {#if results.groupsArray}
                <div class="long-text">{JSON.stringify(results.groupsArray)}</div>
              {:else}
                <span class="status-tag status-tag__no">no match</span>
              {/if}
            </td>
          </tr>
          <tr>
            <td class="key-cell">All Named Groups <small>(getNamedGroups)</small></td>
            <td class="val-cell">
              {#if results.groupsHash}
                <div class="long-text">{JSON.stringify(results.groupsHash)}</div>
              {:else}
                <span class="status-tag status-tag__no">no match</span>
              {/if}
            </td>
          </tr>
          <tr>
            <td class="key-cell">Matches info <small>(matchAll)</small></td>
            <td class="val-cell">
              {#if results.allMatches}
                <div class="long-text">{JSON.stringify(results.allMatches)}</div>
              {:else}
                <span class="status-tag status-tag__no">no match</span>
              {/if}
            </td>
          </tr>
        </tbody>
      </table>
    {:else if results.error}
      <div class="error-message">
        {results.error}
      </div>
    {/if}
  </article>
{/if}

<style>
  .string-input {
    resize: vertical;
  }

  .key-cell {
    width: 40%;
  }

  .val-cell {
    width: 60%;
  }

  .status-tag {
    color: #f0f0f0;
    text-transform: uppercase;
    letter-spacing: 0.15rem;
    padding: 3px 5px 2px 5px;
    font-size: 0.8rem;
  }

  .status-tag__yes {
    background-color: var(--pico-ins-color);
  }

  .status-tag__no {
    background-color: var(--pico-del-color);
  }

  .label-wrapper {
    display: flex;
    gap: 0.25rem;
    align-items: center;
    flex-wrap: nowrap;
  }

  .label-wrapper input {
    flex-shrink: 0;
  }

  .label-text-wrapper {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .label-text-flag {
    font-size: 0.8rem;
  }

  .long-text {
    word-wrap: break-word; /* Older browsers */
    overflow-wrap: break-word; /* Modern browsers */
    word-break: break-all; /* To prevent long words from overflowing */
  }

  .error-message {
    display: flex;
    align-items: center;
    justify-content: center;
    color: #f0f0f0;
    background-color: var(--pico-del-color);
    letter-spacing: 0.15rem;
    padding: 3px 5px 2px 5px;
    font-size: 0.8rem;
  }

  @media (width > 992px) {
    .regex-block {
      grid-template-columns: 60% 40%;
    }
  }
</style>
