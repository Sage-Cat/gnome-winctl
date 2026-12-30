# Quick start and troubleshooting

[Overview](../README.md) · [Architecture](architecture.md)

## Inspect before changing placement

Use a native GNOME Wayland session. The extension currently declares support for
GNOME Shell 46. The Python client requires Python 3.10+, `gdbus`, and the matching
Shell extension; Node.js is required for development checks.

From a checkout:

```sh
make test
make install
gnome-extensions enable gnome-winctl-v3@sagecat.local
gnome-winctl status --json
```

A first installation or an updated Shell module may require a normal logout and
login before it becomes available. Installation does not restart Shell. The
standalone installer links the CLI to this checkout, so keep the checkout in
place. A higher-level release installer may instead install an immutable copy.

Inspect available targets without moving anything:

```sh
gnome-winctl windows --json
gnome-winctl monitors --json
gnome-winctl workspaces --json
```

These results can contain private window titles and monitor identities. Review
and redact them before publishing an issue or screenshot.

## Move a window

Choose an ID from the current `windows` result. This example uses illustrative
ID `42`, zero-based workspace `1` and connector `DP-1`; substitute current values:

```sh
gnome-winctl place 42 --workspace 1 --monitor DP-1 \
  --geometry 30,40,1200,800 --state normal --json
```

Only the workspace is required; a missing monitor, geometry or state is left
alone. Geometry is the normal rectangle relative to the monitor in logical
pixels and is clamped to the work area. `--target-json` takes the same target
with a workspace name and a monitor identity. Window IDs expire with the Shell
session: never use yesterday's ID to identify today's window.

The move is issued once and the answer comes at once. Nothing checks where the
window ended up.

Turn on **Workspaces on all displays** in GNOME Settings, Multitasking. Otherwise
GNOME shows the windows of the other monitors on every workspace: they cannot
have a workspace of their own, and `close` refuses them as `sticky`.

| Status | Meaning |
|---|---|
| `applied` | the calls were issued |
| `deferred` | GNOME can take them only later (the window has no content yet, the screen is locked, the displays are settling or a named monitor's identities are still unknown); they are issued once then |
| `displaced` | the monitor is not connected; the window goes to the primary one and moves to its own monitor when that connects |
| `failed` | no window or more than one matches, or the workspace does not exist |

A window on a hidden workspace, or fully covered by others, often takes its size
only when it comes to the front. Until it has been visible for one second (up to
ten if it does not take its size; if displaced, also until its monitor is
connected), `windows` reports the requested `target` next to the current place.
Until then the mover asks for a size that the window has not taken again: after
each new drawing, because an app may answer an older request first, and when the
focus or the visibility changes, because GNOME may send the old size again then.
A newer request, a move by you and the end of the window drop the target and a
waiting move. A new window gets the workspace at once, before GNOME shows it.
Monitor identities that are still unknown when a lease ends count as a missing
monitor.

## Restore without disturbing the user

A session manager announces the windows it is about to open with one lease of at
most 600 seconds, and ends it with `--seconds 0`:

```sh
gnome-winctl quiet --token login --seconds 200 --app-id google-chrome \
  --windows-json '[{"key": "study/window-1", "app_ids": ["google-chrome"], "workspace": "Study"}]'
gnome-winctl quiet --token login --seconds 0
```

While a lease is current:

- Windows of a listed application do not announce themselves with "is ready"
  notifications.
- A new window of an expected application gets its workspace before GNOME shows
  it: Wayland windows at their first size, X11 windows at creation. Dialogs,
  transient windows and windows that you activated (Wayland only) are left alone.
  Among several workspaces a hidden one is chosen.
- An expected window ends when `place` names its `key`. When the last one of an
  application ended that way, its other held windows go to the workspace where
  they appeared. When the lease ends first, they stay.
- While a restored window waits for its first show on the active workspace,
  `focus-new-windows` is `strict`, so it does not take the keyboard focus. Your
  value is kept in `$XDG_STATE_HOME/gnome-winctl/focus-new-windows` meanwhile.

No window is activated, raised or focused.

## After a display reconnect

When the displays have settled, each window that GNOME moved off its monitor
moves back once, on every workspace. The pass waits for the end of a lease, for
an unlocked screen and for known monitor identities. A drag or a monitor
shortcut of yours wins, also while the displays settle. A displaced window also
gets the requested size and state, unless you changed them meanwhile. Windows
that GNOME rearranges afterwards stay until you move them.

## Request a close for one window

Read the window's `id`, `workspace_name`, and `pid` and the top-level `enable_epoch`
from one `gnome-winctl state --json` response. Use those values together.

```sh
gnome-winctl close 42 --pid 1234 --epoch ENABLE_EPOCH --workspace-name=NAME --json
```

The service rechecks the static workspace and close eligibility with each
request. `requested` means the compositor sent the close event. Poll the state
to confirm the window disappeared and let the application handle save prompts.
`absent` means the ID is already gone in the current epoch. A refusal returns
`reason` and `message`.

### Close an X11 window

`windows` reports `client_type` as `wayland` or `x11`. An X11 window has
`close_blocker: unsupported_client`, because Mutter can fall back to killing an
X11 client that ignores the close request. Add `--allow-x11` to accept that risk
for one call; this requires the `close_x11_window` capability:

```sh
gnome-winctl close 42 --pid 1234 --epoch ENABLE_EPOCH \
  --workspace-name=NAME --allow-x11 --json
```

All other checks still apply, and the result format is unchanged. Without the
flag, X11 windows are still refused.

### Windows the main list omits

`windows` lists only normal windows that have a compositor actor. Other windows
managed by Mutter (dialogs, utilities, windows without an actor) appear in
`other_windows` of `state --json`, or with `gnome-winctl other-windows --json`.
Override-redirect, desktop and dock surfaces are excluded. Each entry has `id`,
`pid`, `type` (`dialog`, `modal_dialog`, `utility`, `normal`, ...), `workspace`
(index or `null`), `sticky`, `transient_for`, `title`, `wm_class`, `client_type`
and `close_blocker`. Each workspace in `workspaces` lists the non-sticky ones as
`blockers` (IDs); `blocking_windows` keeps their count. Desktop Icons NG windows
(marked `customJS_ding`) stay listed with `desktop_icons: true` but are never
counted as blockers, because Mutter moves them when a workspace is removed.

### Exit codes

Every answer of the mover, also `failed` and `refused`, is JSON on stdout with
exit code 0. Exit code 2 means that the mover did not answer or that the
arguments are wrong; with `--json`, stdout then holds `ok: false` and `error`.

### Close a window with transient children

Each window in `windows` reports `transient_for`: the ID of its parent window,
or `null` (the parent's ID is given even when it is not in the list). A window
with transient children, or a transient window itself, is refused with
`transient`. With the `close_transient` capability, `--allow-transient` accepts
closing the family:

```sh
gnome-winctl close 42 --pid 1234 --epoch ENABLE_EPOCH \
  --workspace-name=NAME --allow-transient --json
```

The Shell checks every member first, then sends `delete` to the descendants from
the deepest one up and finally to the window itself, in one call. The receipt
adds `closed`, the IDs in that order. A transient window alone is closed directly.
Sticky, override-redirect, non-closable and PID checks still apply to each
member, and an X11 member also needs `--allow-x11`. One refused member refuses
the whole call before any delete. Dialog-type windows remain unsupported.

## Add and remove named workspaces

With the `edit_workspaces` capability, one call edits static workspaces together
with their names in `workspace-names`:

```sh
gnome-winctl workspaces-edit --epoch ENABLE_EPOCH --json --request-json \
  '{"insert": ["Study"], "remove": ["Work"], "order": ["Main", "Work", "Study"]}'
```

Missing names are added where `order` puts them, then the named empty slots are
removed. The answer holds the resulting `workspaces` and `refused` entries with
`name` and `reason`: `workspace_blocked` (it holds a window), `last_workspace`,
`dynamic_workspaces` or `stale_epoch`.

## Troubleshooting

| Symptom | Check and action |
|---|---|
| Service unavailable | Confirm a Wayland GNOME session, extension enabled, and `gdbus` installed. After an extension update, use the next normal login. |
| Deferred, but no visible move | A locked screen or a window without content delays the calls. A hidden workspace shows the size when first activated. |
| Selector rejected | Refresh `windows`; use an exact current ID or a unique selector. |
| Displaced | Refresh `monitors` and check physical connections. |
| Installed files differ from loaded behavior | Compare `status --json` build revision and enable epoch when the backend advertises `runtime_build`. Older backends may omit these fields; copying files does not reload the running Shell module. |

## Update documentation

`docs/architecture.puml` is the diagram source. Render its committed SVG with:

```sh
plantuml -tsvg docs/architecture.puml
```

Reproduce the CLI screenshot with `python3 docs/capture-cli.py` from the repository
root. This requires Chrome or Chromium for an isolated headless render, plus a
running GNOME service. The capture allowlists capability fields; it is not an
unfiltered dump of the complete status response.
