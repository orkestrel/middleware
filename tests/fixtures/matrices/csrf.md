# CSRF Verification and Nonce Issuance

How `createCSRF` admits or rejects requests and preserves or issues the CSRF nonce cookie across safe methods, token bindings, and submitted token states.

## Reading

- A row fires when `safeMethod`, `binding`, and `token` match the request method, active binding source, and submitted token.
- Empty cells in `binding` or `token` match any value on that axis.
- `decision` is `admitted` when `next()` returns `200`, or `forbidden` when `createCSRF` throws a `403` `HTTPError`.
- `cookie` is `issued` when the response sets a `csrf` `Set-Cookie` header, or `kept` when no CSRF cookie is written.

## Axes

| column     | part      | from                                                       |
| ---------- | --------- | ---------------------------------------------------------- |
| safeMethod | condition | whether the HTTP method is safe (`GET` vs `POST`)          |
| binding    | condition | active CSRF binding (`session`, `nonce`, or `empty`)       |
| token      | condition | submitted CSRF header token (`valid`, `invalid`, `absent`) |
| decision   | outcome   | `admitted` (200) or `forbidden` (403 `HTTPError`)          |
| cookie     | outcome   | `issued` when a CSRF cookie is emitted, or `kept`          |

## Rows

| id     | safeMethod | binding | token   | decision  | cookie | why                                                                               | state | today |
| ------ | ---------- | ------- | ------- | --------- | ------ | --------------------------------------------------------------------------------- | ----- | ----- |
| csrf-1 | true       | session |         | admitted  | kept   | Safe requests bound to an active session proceed without issuing a nonce cookie.  | holds |       |
| csrf-2 | true       | nonce   |         | admitted  | kept   | Safe requests carrying a valid nonce cookie proceed without reissuing it.         | holds |       |
| csrf-3 | true       | empty   |         | admitted  | issued | Safe requests with no binding proceed and issue a fresh CSRF nonce cookie.        | holds |       |
| csrf-4 | false      | session | valid   | admitted  | kept   | Unsafe requests with a valid session-bound token pass verification cleanly.       | holds |       |
| csrf-5 | false      | nonce   | valid   | admitted  | kept   | Unsafe requests with a valid nonce-bound token pass verification cleanly.         | holds |       |
| csrf-6 | false      | empty   | valid   | forbidden | kept   | Unsafe requests without an active binding reject even syntactically valid tokens. | holds |       |
| csrf-7 | false      |         | invalid | forbidden | kept   | Unsafe requests carrying an invalid submitted token reject with forbidden.        | holds |       |
| csrf-8 | false      |         | absent  | forbidden | kept   | Unsafe requests missing any submitted token reject with forbidden.                | holds |       |
