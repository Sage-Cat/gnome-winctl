# Architecture

[Overview](../README.md) · [Usage](usage.md) · [PlantUML source](architecture.puml)

![GNOME Window Control component architecture](architecture.svg)

The Python CLI translates selectors and requested workspace, monitor, geometry,
and state into the versioned session-bus contract. The GNOME Shell extension is
the authority for compositor operations. It owns both explicit placement and
monitor recovery, so two independent components do not compete to move windows.

| Component | Responsibility | Source |
|---|---|---|
| Client | Parse requests, add monitor identities to the state, call D-Bus | [`src/gnome_winctl`](../src/gnome_winctl) |
| Bus service | Enumerate, move and close windows, edit workspaces, run the reconnect pass | [`extension.js`](../extension/gnome-winctl-v3@sagecat.local/extension.js) |
| Monitor identity | Match physical displays across topology changes | [`monitorPolicy.js`](../extension/gnome-winctl-v3@sagecat.local/monitorPolicy.js) |
| Restore lease | Give expected windows their workspace before the first show without moving the focus | [`quietRestore.js`](../extension/gnome-winctl-v3@sagecat.local/quietRestore.js) |
| Public contract | Versioned methods and argument types | [D-Bus XML](../dbus/org.sagecat.GnomeWinCtl1.xml) |

The mover moves every window once. A request is answered at once; the calls
follow immediately or once GNOME can take them. Nothing checks the result,
repeats a move or activates a workspace. The requested target stays listed until
the window has been visible for a second (up to ten if it does not take its
size), so a save can record it. A covered window does not count as visible.
Placement
checks exist only in the integration tests.

The service does not launch applications or save their contents. Session managers
own those tasks. Window IDs and enable epochs belong to the running Shell
session, not a durable application identity.
