# CORS Header Resolution

How `createCORS` resolves preflight status, `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, and `Vary` across origin modes, origin matches, and preflight requests.

## Reading

- A row fires when `originMode`, `originMatch`, and `preflight` match the request and middleware configuration.
- Empty cells in `originMatch` match any value (`matched`, `unmatched`, or `missing`).
- `allowOrigin` is `wildcard` for `*`, `fixed` for a single configured origin, `echoed` when an allowlist echoes the request origin, or `absent` when the header is omitted.

## Axes

| column       | part      | from                                                                     |
| ------------ | --------- | ------------------------------------------------------------------------ |
| originMode   | condition | `wildcard`, `fixed`, or `list` configured origin policy                  |
| originMatch  | condition | `matched`, `unmatched`, or `missing` request `Origin` header state       |
| preflight    | condition | whether the request is a CORS preflight `OPTIONS` request                |
| status       | outcome   | `204` on preflight or `200` when forwarded downstream                    |
| allowOrigin  | outcome   | `wildcard`, `fixed`, `echoed`, or `absent` `Access-Control-Allow-Origin` |
| allowMethods | outcome   | `present` or `absent` `Access-Control-Allow-Methods` header state        |
| vary         | outcome   | `origin` when `Vary` names `Origin`, or `absent`                         |

## Rows

| id      | originMode | originMatch | preflight | status | allowOrigin | allowMethods | vary   | why                                                                                            | state | today |
| ------- | ---------- | ----------- | --------- | ------ | ----------- | ------------ | ------ | ---------------------------------------------------------------------------------------------- | ----- | ----- |
| cors-1  | wildcard   |             | false     | 200    | wildcard    | absent       | absent | Wildcard mode forwards non-preflight requests with `*` and no `Vary`.                          | holds |       |
| cors-2  | wildcard   |             | true      | 204    | wildcard    | present      | absent | Wildcard mode answers preflight with 204, `*`, allow-methods, and no `Vary`.                   | holds |       |
| cors-3  | fixed      |             | false     | 200    | fixed       | absent       | absent | Fixed origin mode forwards non-preflight requests with its fixed origin and no `Vary`.         | holds |       |
| cors-4  | fixed      |             | true      | 204    | fixed       | present      | absent | Fixed origin mode answers preflight with 204, its fixed origin, allow-methods, no `Vary`.      | holds |       |
| cors-5  | list       | matched     | false     | 200    | echoed      | absent       | origin | Allowlist mode echoes a matched origin on downstream responses with `Vary: Origin`.            | holds |       |
| cors-6  | list       | matched     | true      | 204    | echoed      | present      | origin | Allowlist mode answers matched preflight with 204, echoed origin, methods, `Vary: Origin`.     | holds |       |
| cors-7  | list       | unmatched   | false     | 200    | absent      | absent       | origin | Allowlist mode omits allow-origin for unmatched requests while setting `Vary: Origin`.         | holds |       |
| cors-8  | list       | unmatched   | true      | 204    | absent      | absent       | origin | Allowlist mode omits allow-origin and methods on unmatched preflight with `Vary: Origin`.      | holds |       |
| cors-9  | list       | missing     | false     | 200    | absent      | absent       | origin | Allowlist mode omits allow-origin when `Origin` is absent while setting `Vary: Origin`.        | holds |       |
| cors-10 | list       | missing     | true      | 204    | absent      | absent       | origin | Allowlist mode omits allow-origin and methods on missing-origin preflight with `Vary: Origin`. | holds |       |
