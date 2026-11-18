# Third-party notices

The current tree contains no third-party source code. Packages installed by `npm install` are not part of this repository; their licenses travel with them (`package-lock.json` lists them).

## Earlier versions: D3

From 27 June to 4 July 2026 the dashboard loaded D3 7.9.0 from the cdnjs CDN when it was opened. Those commits contain no D3 code; opening such an old dashboard fetches that script over the network.

From 4 July to 11 November 2026, `bin/dashboard.html` embedded minified code from three D3 modules, each under the ISC license with the notice below:

- d3-selection 3.0.0: https://github.com/d3/d3-selection/tree/v3.0.0
- d3-dispatch 3.0.1: https://github.com/d3/d3-dispatch/tree/v3.0.1
- d3-drag 3.0.0: https://github.com/d3/d3-drag/tree/v3.0.0

They drew and dragged the dependency graph of the dashboard until 26 August 2026, when the graph was redrawn as plain SVG markup; from then on the embedded modules were no longer called, and they were removed in November 2026. Every commit of this history whose dashboard contains them also contains this notice (see [docs/history/git-history.md](docs/history/git-history.md)).

```text
Copyright 2010-2021 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```
