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

## Place an existing window

Choose an ID from the current `windows` result. This example uses illustrative
ID `42`, zero-based workspace `1`, and monitor `0`; substitute current values:

```sh
gnome-winctl place 42 --workspace 1 --monitor 0 \
  --geometry 30,40,1200,800 --state normal --wait --timeout 20
```

Geometry is relative to the chosen monitor in logical pixels. Work-area clamping
is enabled by default. Monitor `0` means index zero, not the primary monitor;
use `--monitor primary` when that is the intended behavior. Exact window IDs
expire with the Shell session: never use yesterday's ID to identify today's
window.

`--wait` requires verified placement. Without it, exit success can mean only that
the request was accepted. A window on an inactive workspace can remain deferred;
waiting does not switch workspaces for you. Read the returned token with:

```sh
gnome-winctl expectation TOKEN --json
```

Cancel a pending request with `gnome-winctl cancel TOKEN`. Cancellation does not
undo a placement already applied.

Restore clients that require an inactive-workspace handoff can submit a JSON
`--target-json` with `stage_before_handoff: true`. This requires the advertised
`staged_placement_handoff` capability. GNOME keeps the complete final target and
returns `handoff_owned: true` with its receipt. It queues active resize work,
waits for a new window's first nonzero frame, then verifies the saved monitor,
workspace, geometry and state. For a normal window, it observes the size
acknowledgement, corrects a late position offset at most once without issuing
another resize, and requires a stable frame before handoff. A workspace switch
during staging returns the same final intent to the queue on the active workspace;
GNOME does not activate workspaces. The request stays pending across screen locking
without moving or exposing the client behind the lock. The same token resumes
after unlock; caller timeouts do not discard or recreate its final destination.
Clients should observe that token and cancel it explicitly if no longer wanted.

## Restore without disturbing the user

A session manager that opens many windows can hold a quiet-restore lease while
it works. Each concurrent restore uses its own token and renews the lease before
it lapses (at most 600 seconds); `--seconds 0` ends it:

```sh
gnome-winctl quiet --token login --seconds 60 --app-id kitty --app-id google-chrome
gnome-winctl quiet --token login --seconds 0
```

While any lease is current, a new normal window of a listed application is
veiled before its first frame: it is transparent, ignores pointer input and keeps
no keyboard focus. A window born within three seconds of the user's own key,
button or touch input stays visible. It keeps focus only if the user was in the
same application; otherwise focus it takes without user input returns to the
user's window until the user selects it or `--hold` passes. Staged placements also
veil a window the user is not using. A veiled window is revealed when its
placement settles, after `--hold` seconds unclaimed (default 90), when the last
lease ends, or when the user selects it. A placement that never settles is
revealed after two minutes. A window revealed on the active workspace goes below
the user's windows.

The lease also returns keyboard focus that a veiled window takes without user
input, dismisses its attention notifications, and returns to the user's workspace
when an application activates a window elsewhere. Switches by the user, the Shell
or other extensions are kept. After 30 returns within a minute the workspace
guard pauses until older returns age out of that minute, so a long restore never
exhausts it while an application that keeps activating cannot flicker the desktop. Staging still happens on the active workspace, because Mutter 46 applies
monitor moves and maximize only to mapped windows.

## Request a close for one window

Read the window's `id`, `workspace`, and `pid` and the top-level `enable_epoch`
from one `gnome-winctl state --json` response. Use those values together.

```sh
gnome-winctl close 42 --workspace 1 --pid 1234 --epoch ENABLE_EPOCH --json
```

Pass `--workspace-name NAME` when closing windows for a configured static
workspace. The service rechecks the name, index and close eligibility with each
request. `requested` means the compositor sent the close event. Poll the state
to confirm the window disappeared and let the application handle save prompts.
`absent` means the ID is already gone in the current epoch. Both exit with code
0. A refusal returns `reason` and `message` with code 1, while input and service
errors return code 2.

### Close an X11 window

`windows` reports `client_type` as `wayland` or `x11`. An X11 window has
`close_blocker: unsupported_client`, because Mutter can fall back to killing an
X11 client that ignores the close request. Add `--allow-x11` to accept that risk
for one call; this requires the `close_x11_window` capability:

```sh
gnome-winctl close 42 --workspace 1 --pid 1234 --epoch ENABLE_EPOCH \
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

### Refusals and exit codes

`close`, `workspace-remove` and `workspace-insert` print their receipt as JSON on
stdout, even when refused, and exit with code 1 for `refused`. Read stdout when
the exit code is 1; it holds `status`, `reason`, `message` and `ok: false`.
Usage and service errors exit with code 2.

### Close a window with transient children

Each window in `windows` reports `transient_for`: the ID of its parent window,
or `null` (the parent's ID is given even when it is not in the list). A window
with transient children, or a transient window itself, is refused with
`transient`. With the `close_transient` capability, `--allow-transient` accepts
closing the family:

```sh
gnome-winctl close 42 --workspace 1 --pid 1234 --epoch ENABLE_EPOCH \
  --workspace-name=NAME --allow-transient --json
```

The Shell checks every member first, then sends `delete` to the descendants from
the deepest one up and finally to the window itself, in one call. The receipt
adds `closed`, the IDs in that order. A transient window alone is closed directly.
Sticky, override-redirect, non-closable and PID checks still apply to each
member, and an X11 member also needs `--allow-x11`. One refused member refuses
the whole call before any delete. Dialog-type windows remain unsupported.

## Add or remove a named workspace

With the `edit_workspaces` capability, a static workspace can be inserted or
removed together with its name in `workspace-names`. Use the `enable_epoch` from
a current `state --json` response:

```sh
gnome-winctl workspace-remove --index 1 --epoch ENABLE_EPOCH --workspace-name=NAME
gnome-winctl workspace-insert --index 1 --epoch ENABLE_EPOCH --workspace-name=NAME
```

Both return `removed` or `inserted` with the resulting `workspaces` (`index` and
`name`), or `refused` with a `reason` and exit code 1. Removal is refused for
dynamic workspaces, a locked screen, a stale epoch, a name that is not unique at
that index, the last workspace, and a workspace holding any window other than
sticky, override-redirect, desktop or dock surfaces. Insertion is refused for a
name that already exists (compared ignoring case) or an index outside `0..N`
(`N` is the current count). Both are refused with `placements_pending` while a
placement request or window reservation is still active; wait for it or cancel
it, then retry. Deferred placements (for example a window waiting for a missing
monitor) are kept and follow their named workspace; only removing the workspace
they target is refused.
Windows on other workspaces stay on their own workspaces, so later indices
shift. `num-workspaces` always matches the new count.

## Reserve placement for a new window

Before launching an application, register a reservation with `expect`. Use an
application identifier appropriate for the window you will launch:

```sh
gnome-winctl expect --app-id org.gnome.TextEditor \
  --workspace 1 --monitor primary --geometry 30,40,1200,800 \
  --state maximized --timeout 30
```

Launch the application separately and poll the returned token. Reservations match
new windows; they do not restore application content. Add `--wait` only when
another process will create the matching window while the command waits.
Selectors must identify one window; ambiguous titles or application matches are
rejected rather than choosing an arbitrary window.

## Troubleshooting

| Symptom | Check and action |
|---|---|
| Service unavailable | Confirm a Wayland GNOME session, extension enabled, and `gdbus` installed. After an extension update, use the next normal login. |
| `legacy-session-bridge` backend | A migration bridge is loaded. Its reduced capabilities are reported by `status`; the standalone extension loads at the next normal login. |
| Accepted or deferred, but no visible move | Query the token. An inactive workspace can delay application; activate it normally and check again. |
| Selector rejected | Refresh `windows`; use an exact current ID or a unique selector. |
| Display unavailable or ambiguous | Refresh `monitors` and check physical connections. The service refuses to substitute an unrelated display. |
| Wait timed out | Inspect the token's current state; the wait deadline does not prove that a deferred placement was cancelled. Cancel explicitly if no longer wanted. |
| Installed files differ from loaded behavior | Compare `status --json` build revision and enable epoch when the backend advertises `runtime_build`. Older backends may omit these fields; copying files does not reload the running Shell module. |

## Update documentation

`docs/architecture.puml` is the diagram source. Render its committed SVG with:

```sh
plantuml -tsvg docs/architecture.puml
```

The screenshot in the README is a current service-diagnostics capture. Refresh it
when the diagnostic contract changes; omit window inventories and private display
identities from public captures.

Reproduce the CLI screenshot with `python3 docs/capture-cli.py` from the repository
root. This requires Chrome or Chromium for an isolated headless render, plus a
running GNOME service. The capture allowlists capability fields; it is not an
unfiltered dump of the complete status response.


## Placement capture

The placement screenshot runs the actual extension and client against a disposable
headless GNOME Shell, three virtual monitors, and one synthetic GTK window. It
uses a private session bus without service activation, temporary XDG directories,
and software rendering. It does not change the running desktop or override HOME.
The capture injects a control method into only the temporary extension copy to
activate the disposable workspace; production extension files are unchanged.

Requirements: GNOME Shell 46 with headless support, `dbus-run-session`, `gdbus`,
`glib-compile-schemas`, Python with PyGObject/GTK 3, and Chrome or Chromium for the
final output rendering. From the repository root:

```sh
capture_dir=$(mktemp -d)
python3 docs/capture-placement.py --run --output "$capture_dir"
```

This updates `docs/screenshots/placement.png` only after real verified placement.
Private diagnostic logs and temporary results remain in `capture_dir`; remove
that directory after inspection. The published screenshot includes only selected
fields from synthetic data. Before activation, `placed` is false and status is
`deferred`; afterwards the same token reports `verified` and `placed` true.
The request geometry uses monitor-relative coordinates; the observed window
geometry uses global desktop coordinates.
