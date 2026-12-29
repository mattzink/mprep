# futures

Potential work only — candidates, gaps and open decisions. Durable facts about
how things behave today belong in `design.md`; futures items cross-reference it.

## GUI follow-ups

- Language control breadth: the row language select offers a fixed common
  list with the track's own language added when it sits outside it; a
  searchable or free-entry language control would drop the fixed list.
- Title lookup provider breadth: the Look up button uses keyless Wikipedia
  search and extracts, so it depends on outbound network and anonymous rate
  limits and has no caching. A keyed movie database (TMDB/OMDb) with a local
  cache could be offered as a richer or preferred provider.
- Automated frontend verification: the HTML/CSS/JS layer is checked by hand
  in a browser while the Blood tests cover the API. A headless-browser or DOM
  harness driving the page against `mise run serve` would turn that checklist
  into a repeatable gate.
- Live job logs over SSE: the job drawer polls `/api/jobs/{id}` every 250 ms
  while a conversion runs; streaming through `pkg/http`'s `StreamApp`/`SseHub`
  surface would push log lines instead and is the original SSE shape.

## Upstream reports worth filing

- conda-forge `clangdev` sysroot link scripts (`libc.so`, `libm.so` in
  `lib64`, `lib`, `usr/lib64`, `usr/lib`) `GROUP()` RHEL-style `/lib64/...`
  paths that fail on Debian/Ubuntu multiarch hosts; `scripts/fix-conda-sysroot.sh`
  repairs them locally and in CI setup, and the upstream package still carries
  the broken paths.
- `GET /api/analysis?file=…` once `@http.query_params` is exercised: the
  derive documents query binding, so the original shape is reachable;
  the endpoint stayed a POST body and can move when the churn is worth it.
- `pkg/http`: documented query-parameter support for `@derive(http.Api)`
  routes would let the analysis endpoint take `GET` parameters cleanly
  (design.md records the deviation).
