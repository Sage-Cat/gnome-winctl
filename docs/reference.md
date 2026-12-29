# Placement and reconnect reference

[Overview](../README.md) · [Usage](usage.md) · [Architecture](architecture.md)

## One move per request

`PlaceWindow` issues one call sequence in one turn: leave minimized, fullscreen
or maximized if a state is requested, `change_workspace`, `move_to_monitor`,
`move_resize_frame` with the work-area-clamped rectangle (the whole work area
for a maximized window), then `maximize`, `make_fullscreen` or `minimize`. A
resizable Wayland window smaller than the work area is maximized only after it
has drawn its full size: an app without hardware acceleration names a new size
one drawing too early, and GNOME would keep the window's clickable area at the
old one. The same goes for a window that started maximized and has not drawn that
size: GNOME can keep a smallest size for it that is larger than its new monitor.
A late drawing of its previous monitor does not count. Until then `target`
reports the requested state. A field that the target lacks leaves that part
alone. A new window takes the sequence once it has content and GNOME has given it
its first place, two `CALC_SHOWING` steps after a size or position change. No
call activates, raises or focuses a window, and nothing reads the result back.

## Monitor identity and reconnect

The extension obtains connector, model and serial sets asynchronously from Mutter
DisplayConfig and uses logical geometry only when Mutter exposes no physical
identity. A monitor is matched by serial, else by connector, vendor and product;
an absent or ambiguous one is never replaced by an unrelated display. Identities
are unknown while a read is running or after it failed; needing them starts one
new read.

Each window has an anchor: the monitor a move asked for, or the one where you or
an app last left it. A change made by a display change or behind a locked screen
does not move the anchor; during a settle, or while a requested move is not
finished, only your drags and changes of the focused window do: an app may draw
an older request late. After `monitors-changed` the displays settle for 1.5 s;
then one pass, after any restore lease and while the screen is unlocked, moves
each window off its anchor back once. A displaced move gets its whole target in
that pass if the window still has the state and size the mover gave it.
`GetState` and `ListWindows` report `monitor_intent` while the anchor's monitor
is not connected or a pass will move the window back; the CLI also adds the
observed `monitor_identity`. `monitor_policy.recovery_active` covers only the
settle time.

## D-Bus API

The extension owns `org.sagecat.GnomeWinCtl1` at
`/org/sagecat/GnomeWinCtl1`. The versioned XML contract is in
[`dbus/org.sagecat.GnomeWinCtl1.xml`](../dbus/org.sagecat.GnomeWinCtl1.xml).

The `one_way_v1` capability marks this contract. `PlaceWindow(selector, target)`
takes `id`, `pid`, `title` or `app_id` and `{workspace, monitor, geometry, state,
key}`, and returns `{status, message}` with `applied`, `deferred`, `displaced` or
`failed`. Listed windows carry `workspace_name`, and `target` while a move is
pending; the meaning of both is described in [Usage](usage.md#move-a-window).

The `quiet_restore` capability adds `QuietRestore(token, seconds, options)` with
`app_ids` and `windows`, described in
[Usage](usage.md#restore-without-disturbing-the-user). The reply and `GetState`'s
`quiet_restore` report `active` and `leases`. Disabling the extension ends every
lease and puts your focus setting back.

`GetCapabilities` and `GetState` report `build: {uuid, version, revision}` and a
unique `enable_epoch`. Release staging stamps `buildInfo.js`; a source checkout
reports revision `development`. This distinguishes installed files from the code
actually loaded in Shell without triggering a restart.

### Exact window close

The `close_window` capability adds `CloseWindow`, which accepts a JSON object
with integer `id` and `pid` fields and strings `epoch` and `workspace_name`. The
epoch must equal `GetState.enable_epoch` from the state that reported the window.
Each extension enable generates a new epoch, including after a Shell restart. The
name must be unique, in static workspace mode.

The Shell finds the window by ID in its managed window list and checks the
epoch, workspace, PID and eligibility in the same callback as the close. The
operation sends the native Wayland close event to that window's surface. The
client decides how to handle it, including whether to present a save dialog.
Sibling windows in the same process can remain open. The service refuses
sticky windows, transients, parents with transient children, locked sessions,
and clients outside native Wayland. Mutter's XWayland close can fall back to
disconnecting a client that lacks `WM_DELETE_WINDOW`. With the `close_x11_window`
capability, the identity may carry boolean `allow_x11: true`; an X11 window with
no other blocker is then closed like a Wayland one. Listed windows report
`client_type` (`wayland` or `x11`); `close_blocker` still reports
`unsupported_client` for X11. With the `close_transient` capability, boolean
`allow_transient: true` closes the window together with its transient
descendants: every member is checked first (X11 members also need `allow_x11`),
then `delete` goes to each descendant deepest first and finally to the window,
in one callback. The `requested` receipt adds `closed` with those IDs. Listed
windows report `transient_for`, the parent window ID or null.

The JSON receipt contains `status` with one of `requested`, `absent`, or
`refused`. Refusals include a `reason` code and `message` for diagnostics.
`requested` acknowledges the event and callers can poll `GetState` for the
result.

For preflight, `GetState` exposes `dynamic_workspaces` and `screen_unavailable`.
Each workspace reports `named` and `blocking_windows`. The count includes managed
windows missing from the normal window list, including dialogs, and excludes
desktop, dock, sticky and override-redirect surfaces. It matters only for
removing a workspace: a window closes independently of the others. Listed windows report `sticky` and `close_blocker`,
whose value is a refusal code or null when the window itself is eligible.

### Windows outside the main list

`GetState` adds `other_windows` for managed windows that are not in `windows`,
excluding override-redirect, desktop and dock surfaces, with `id`, `pid`, `type`
(lowercase Meta window type), `workspace` (index or null), `sticky`,
`transient_for`, `title`, `wm_class`, `client_type` and `close_blocker`. Each
workspace gains `blockers`, the IDs of its non-sticky entries, matching
`blocking_windows`. Desktop Icons NG windows carry `desktop_icons: true` and are
excluded from `blockers`, `blocking_windows` and removal checks.

### Workspace editing

The `edit_workspaces` capability adds `EditWorkspaces`, which takes `{insert,
remove, order, epoch}` and returns `{workspaces: [{index, name}], refused:
[{name, reason}]}`. Names are compared ignoring case. A missing name is inserted
before the next name of `order` that exists, else at the end; insertions precede
removals. A removal needs a slot without windows other than sticky,
override-redirect, desktop and dock ones, and at least two workspaces.

The call runs in one Shell callback: the workspace manager changes first, then
`workspace-names` and `num-workspaces` are written to match. Pending targets and
waiting moves hold workspace names, so an edit cannot redirect them.

The project was independently implemented against Mutter's window APIs. The
Window Calls extension was used as a behavioral reference for the established
pattern of exposing GNOME Shell window operations over the session bus; none of
its GPL-licensed source is incorporated here.
