# Session Control Lifecycle

How `SessionControl` moves across active, rotated, and destroyed states when regenerating or destroying a request's session control handle.

## Reading

- A row fires when `from` matches the current control state and `event` matches the invoked method.
- `to` is the control state after the method returns.
- `successor` is `minted` when `control.successor` holds a new `SessionInterface` instance, or `cleared` when it is `undefined`.
- `destroyed` is `retained` while `control.destroyed` is `false`, or `marked` once `control.destroyed` is `true`.

## Axes

| column    | part      | from                                                |
| --------- | --------- | --------------------------------------------------- |
| from      | condition | control lifecycle state prior to the call           |
| event     | condition | `SessionControl` method invoked                     |
| to        | outcome   | control lifecycle state after the call              |
| successor | outcome   | `minted` or `cleared` state of `control.successor`  |
| destroyed | outcome   | `retained` or `marked` state of `control.destroyed` |

## Rows

| id               | from      | event      | to        | successor | destroyed | why                                                                                 | state | today |
| ---------------- | --------- | ---------- | --------- | --------- | --------- | ----------------------------------------------------------------------------------- | ----- | ----- |
| sessionControl-1 | active    | regenerate | rotated   | minted    | retained  | Regenerating an active control mints a successor while keeping destroyed cleared.   | holds |       |
| sessionControl-2 | active    | destroy    | destroyed | cleared   | marked    | Destroying an active control marks destroyed and leaves successor cleared.          | holds |       |
| sessionControl-3 | rotated   | regenerate | rotated   | minted    | retained  | Regenerating a rotated control mints a successor while keeping destroyed cleared.   | holds |       |
| sessionControl-4 | rotated   | destroy    | destroyed | cleared   | marked    | Destroying a rotated control clears its successor and marks destroyed.              | holds |       |
| sessionControl-5 | destroyed | regenerate | destroyed | cleared   | marked    | Regenerating a destroyed control refuses any successor and keeps destroyed marked.  | holds |       |
| sessionControl-6 | destroyed | destroy    | destroyed | cleared   | marked    | Destroying a destroyed control leaves successor cleared and keeps destroyed marked. | holds |       |
