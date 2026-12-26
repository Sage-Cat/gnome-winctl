from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from . import __version__
from .client import (
    WinCtlError,
    close_window,
    edit_workspaces,
    get_capabilities,
    get_state,
    place_window,
    quiet_restore,
)


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise ValueError(message)


def _json_object(value: str, label: str) -> dict[str, Any]:
    try:
        result = json.loads(value)
    except json.JSONDecodeError as error:
        raise ValueError(f"{label} is not valid JSON: {error.msg}") from error
    if not isinstance(result, dict):
        raise ValueError(f"{label} must be a JSON object")
    return result


def _geometry(value: str) -> dict[str, int]:
    try:
        x, y, width, height = (int(item.strip()) for item in value.split(","))
    except ValueError as error:
        raise ValueError("geometry must be X,Y,WIDTH,HEIGHT") from error
    if width < 1 or height < 1:
        raise ValueError("geometry width and height must be positive")
    return {"x": x, "y": y, "width": width, "height": height}


def _selector(args: argparse.Namespace) -> dict[str, Any]:
    if args.selector_json:
        return _json_object(args.selector_json, "selector")
    values = {"id": args.window_id, "pid": args.pid, "title": args.title, "app_id": args.app_id}
    selector = {key: value for key, value in values.items() if value not in (None, "")}
    if len(selector) != 1:
        raise ValueError("provide exactly one window selector")
    return selector


def _target(args: argparse.Namespace) -> dict[str, Any]:
    if args.target_json:
        return _json_object(args.target_json, "target")
    if args.workspace is None:
        raise ValueError("--workspace is required without --target-json")
    workspace: Any = args.workspace
    target: dict[str, Any] = {"workspace": int(workspace) if workspace.isdigit() else workspace}
    if args.monitor:
        target["monitor"] = {"connector": args.monitor}
    if args.geometry:
        target["geometry"] = _geometry(args.geometry)
    if args.state:
        target["state"] = args.state
    return target


def parser() -> argparse.ArgumentParser:
    root = Parser(prog="gnome-winctl", description="Control GNOME windows on native Wayland")
    root.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    commands = root.add_subparsers(dest="command", required=True, parser_class=Parser)
    commands.add_parser("status", help="check the Shell placement service")
    commands.add_parser("state", help="show the complete desktop window state")
    commands.add_parser("windows", help="list controllable windows")
    commands.add_parser("other-windows", help="list managed windows missing from the main window list")
    commands.add_parser("monitors", help="list logical monitors")
    commands.add_parser("workspaces", help="list GNOME workspaces")

    close = commands.add_parser("close", help="request a native close for one exact window")
    close.add_argument("window_id", metavar="ID", type=int)
    close.add_argument("--pid", required=True, type=int, help="expected compositor-reported PID")
    close.add_argument("--epoch", required=True, help="enable_epoch from the same state response as the window")
    close.add_argument("--workspace-name", required=True, metavar="NAME", help="expected static workspace")
    close.add_argument("--allow-x11", action="store_true", help="also close an X11 window (the client may be killed if it ignores the request)")
    close.add_argument("--allow-transient", action="store_true", help="also close transient child windows, deepest first")

    edit = commands.add_parser("workspaces-edit", help="insert and remove named static workspaces")
    edit.add_argument("--epoch", required=True, help="enable_epoch from a current state response")
    edit.add_argument("--request-json", required=True, metavar="JSON", help='{"insert", "remove", "order"}')

    place = commands.add_parser("place", help="move one existing window, once")
    place.add_argument("window_id", nargs="?", type=int)
    place.add_argument("--pid", type=int)
    place.add_argument("--title")
    place.add_argument("--app-id")
    place.add_argument("--selector-json", metavar="JSON")
    place.add_argument("--workspace", help="workspace name or zero-based index")
    place.add_argument("--monitor", metavar="CONNECTOR")
    place.add_argument("--geometry", metavar="X,Y,WIDTH,HEIGHT", help="normal rectangle relative to the monitor")
    place.add_argument("--state", choices=("normal", "maximized", "fullscreen", "minimized"))
    place.add_argument("--target-json", metavar="JSON")

    quiet = commands.add_parser("quiet", help="begin or end a restore lease")
    quiet.add_argument("--token", required=True, help="lease owner; each concurrent restore uses its own")
    quiet.add_argument("--seconds", required=True, type=float, help="lease length up to 600; 0 ends it")
    quiet.add_argument("--app-id", action="append", default=[], dest="app_ids", metavar="ID",
                       help="application whose new windows do not announce themselves (repeatable)")
    quiet.add_argument("--windows-json", metavar="JSON", help='expected windows: [{"key", "app_ids", "workspace"}]')
    return root


def _print(value: Any, *, as_json: bool) -> None:
    if as_json or isinstance(value, (dict, list)):
        print(json.dumps(value, indent=None if as_json else 2, sort_keys=True))
    else:
        print(value)


def main(argv: list[str] | None = None) -> int:
    """Exit 0 with every answer of the mover, 2 without one."""
    values = list(sys.argv[1:] if argv is None else argv)
    as_json = "--json" in values
    values = [item for item in values if item != "--json"]
    try:
        args = parser().parse_args(values)
        if args.command == "status":
            result = {"available": True, **get_capabilities()}
        elif args.command == "state":
            result = get_state()
        elif args.command in {"windows", "monitors", "workspaces", "other-windows"}:
            result = get_state().get(args.command.replace("-", "_"), [])
        elif args.command == "close":
            result = close_window(
                args.window_id, pid=args.pid, epoch=args.epoch, workspace_name=args.workspace_name,
                allow_x11=args.allow_x11, allow_transient=args.allow_transient,
            )
        elif args.command == "workspaces-edit":
            result = edit_workspaces(_json_object(args.request_json, "request"), epoch=args.epoch)
        elif args.command == "place":
            result = place_window(_selector(args), _target(args))
        else:
            windows = json.loads(args.windows_json) if args.windows_json else []
            if not isinstance(windows, list):
                raise ValueError("windows must be a JSON list")
            result = quiet_restore(args.token, args.seconds, app_ids=args.app_ids, windows=windows)
    except (ValueError, WinCtlError) as error:
        if as_json:
            _print({"ok": False, "error": str(error)}, as_json=True)
        else:
            print(f"gnome-winctl: {error}", file=sys.stderr)
        return 2

    if isinstance(result, dict):
        result.setdefault("ok", True)
    _print(result, as_json=as_json)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
