# @scdevbrazil/instant-nav

Dev tooling for the **perf-instant-nav** standard: in a signed-in Next.js app, every navigation paints its shell
(the frame) at once, and the data streams in behind it. The standard itself lives in the SCDEV workspace
(`standards/areas/perf-instant-nav/SPEC.md`).

> **Status: 0.0.0, skeleton.** Every command below reports **exit 3 (cannot measure)** until it is built.
> Nothing here certifies a project yet.

```bash
npm i -D @scdevbrazil/instant-nav     # public npm, from 1.0.0
npx instant-nav check
```

| Command                    | What it does                                                  | Built in   |
| -------------------------- | ------------------------------------------------------------- | ---------- |
| `check`                    | static check of `src/app` (TypeScript AST, not regex)         | chunks 3-4 |
| `baseline [--prune]`       | the debt list that may only shrink                            | chunk 3    |
| `measure`                  | shell vs content time on production, signed in, never writing (one exception: Clerk's post-sign-in cache refresh, while signing in only, listed in the report) | chunk 6    |
| `scaffold-loading <route>` | a `loading.tsx` to review                                     | chunk 9    |
| `stamp-verify`             | vendored reference blocks vs their stamps                     | chunk 9    |

### Reading `measure`

With Cache Components on, Next keeps the last few pages hidden in the browser and shows them again. So a click on a page
that was open a moment ago is not the same thing as opening it, and each route has two results:

- **first opening** (`firstOpening`): the starting page is loaded anew before every click, so no earlier copy exists.
  This is what a person waits for on a page they have not opened yet.
- **return** (`shell`, `content`, `roundTrips`): back and forth between two routes, the same runs as in earlier
  versions. `arrivals` counts what they really were: a kept page shown again (`return`), a page drawn again
  (`first`), or `unknown` when the page has no shell element of its own (a marker in the layout tells nothing).

Only what is visible counts: a shell or a skeleton inside a hidden page is ignored. A return shows that no skeleton is
left, not that the data on the page is new.

### `SWITCH_MISMATCH`

`standards.json` and `next.config` must agree on whether Cache Components are on, because some rules only run when
`standards.json` says so. The setting is read from the source of `next.config` and of the files it imports by a
relative path. A value that only exists at run time is exit 3; a config built in a package or behind a path alias is not
followed and counts as off.

### Pages inside a wrapper

A page, layout or default file whose component the check cannot find gives exit 3 with its file and line, never a pass:
until 1.0.6 such a file looked like one without a fault. The component must stand in the file itself.

If your app wraps its pages in a function, name it by module and export in `standards.json`, and the check looks
through it at the component inside:

```json
"perf-instant-nav": { "wrappers": ["@/lib/access#page"] }
```

Write the module as the pages import it; a relative import is compared by its path in the project
(`src/lib/access#page`). List only wrappers that wait for nothing themselves: the check reads the component, not the
wrapper.

Exit codes: `0` pass · `1` violations · `2` usage · `3` cannot measure (an input is missing or unreadable;
the message names it).

**Requirements:** Node >= 24, Next.js >= 16.3.0 < 17. The parser is a pinned TypeScript 5.9 that ships with this
package, so the check keeps working when an app moves to TypeScript 7 (whose package no longer exposes the classic
compiler API).
