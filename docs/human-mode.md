# Human mode

Human mode is an opt-in search setting, off by default. It was built under the
2026-11-12 founder freeze exception. It stays out of
launch claims, marketing copy and accuracy figures until it is validated.

It reorders organic results on Google, Bing and DuckDuckGo results pages so
discussions, forums, Q&A, community reference and older pages come first. It
never hides or removes a result. It reads only what the results page already
shows: each result's address and a date printed at the start of its snippet.
It never opens, fetches or sends anything, and it stores nothing about the
page.

## Where it lives

| Surface | Setting | Page behaviour |
| --- | --- | --- |
| Windows and macOS | Settings → Browsing → Search engine → Human mode (`human_mode`) | `src/inject/human_mode.js` runs before `src/serp.js` (`src/human_mode.rs`, `src/webview_factory.rs`) |
| iOS/iPadOS | Settings → Browsing → Human mode (`kitsuvo.humanMode`) | Same script through the shared core (`crates/kitsuvo-core`, `serp` tool) |
| Android | Settings → Search engine → Human mode (`humanMode`) | Same script through the shared core |
| Browser extensions | Popup → Human mode (`humanMode` in extension storage) | Generated copy `extensions/shared/human-mode.js`, driven by `extensions/shared/search.js` |

The extension asks for the same search-site access as its other search
settings, in the checkbox's own click. Desktop works with the AI filter on or
off. The Brave-backed Kitsuvo Search page is not covered: it is not an engine
results page.

## Scoring

Each organic result gets a score from 0 to 3:

| Signal | Points | Read from |
| --- | --- | --- |
| Discussion or Q&A source | +2 | The result's host or path |
| Community reference | +1 | The result's host |
| Older page | +1 | A date at the start of the snippet, before 2023-01-01 |

Discussion or Q&A sources are `reddit.com`, `news.ycombinator.com`, `lobste.rs`
and the Stack Exchange network (`stackoverflow.com`, `*.stackexchange.com`,
`superuser.com`, `serverfault.com`, `askubuntu.com`, `mathoverflow.net`,
`stackapps.com`), each with its subdomains. Forum hosts also count: a host with
at least three labels whose first label (after `www.` or `m.`) is `forum`,
`forums`, `community`, `communities`, `discuss`, `discussion`, `discussions`
or `discourse`. GitHub issues, pull requests and discussions count too
(`github.com/<owner>/<repo>/issues|pull|discussions…` and
`github.com/orgs/<org>/discussions…`). Community reference is `*.wikipedia.org`.

The date must lead the snippet and be followed by the engine's separator
(`—`, `–`, `·`, `|`, `…`, `...` or ` - `). Formats include `Mar 5, 2019`,
`5 Mar 2019`, `5. März 2019`, `5 de mar. de 2019`, `2019-03-05`, `05.03.2019`,
`3/5/2019`, `2019年3月5日` and `2019. 3. 5.`. Relative dates ("3 days ago") and
years elsewhere in the text do not count.

## Ordering rules

- Results sort by score, highest first. The sort is stable: equal scores keep
  the engine's order.
- Results the AI filter hides keep their engine position. They are not scored,
  moved or counted, and they stay hidden. Their Show, Wrong? and Why? controls
  are unchanged.
- Results move only among siblings in the same results list. A result's own
  Kitsuvo lines (hidden or flagged) and DuckDuckGo Lite companion rows move with
  it. Ads, image results and engine panels are never moved.
- Results loaded later (more results, infinite scroll) are ordered among
  themselves below the results already placed, so nothing already seen jumps.
  A result the engine inserts between others keeps that engine position for
  Original order and for turning the setting off. The position comes from the
  results on either side of it when they are also next to each other in the
  engine's order, or from the engine's first result. When the page does not
  show where it belongs, it goes after the results already seen. This also
  applies when the setting is turned off before the next pass has read the
  new result. A result the engine briefly removes, or reuses for a new
  address in place, keeps its engine spot.
- A note appears before the results only when the order differs from the
  engine's: "Human mode reordered these results · Original order". Original
  order restores the engine's order for this page; the note then offers Human
  mode order. A new search uses Human mode again. Turning the setting off
  restores the engine's order and removes the note.
- A result that moves up shows the signals that raised it, and the note
  beside Original order summarizes the signals used on the page. The reasons
  disappear when the engine's order is restored.

## Tests

- `tests/human-mode.test.cjs`: the scorer, sources and dates in Node; the
  original layout on Google, Bing and DuckDuckGo Lite, the desktop Kitsuvo
  Search redraw, localized labels and the extension's search script in headless
  Chromium with local fixtures and no network.
- `src/human_mode.rs` and `src/state.rs` unit tests: the script bundle,
  command, labels and the default-off setting.
