from __future__ import annotations

import ast
import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any, Iterable
from xml.etree import ElementTree

BUS = "org.sagecat.GnomeWinCtl1"
OBJECT = "/org/sagecat/GnomeWinCtl1"
INTERFACE = BUS


class WinCtlError(RuntimeError):
    """The placement service did not answer."""


def _run(args: Iterable[str], *, timeout: float = 10) -> str:
    command = list(args)
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=timeout)
    except FileNotFoundError as error:
        raise WinCtlError(f"required command is unavailable: {command[0]}") from error
    except subprocess.TimeoutExpired as error:
        raise WinCtlError(f"{' '.join(command)} timed out") from error
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
        raise WinCtlError(detail)
    return result.stdout.strip()


def _gdbus_value(output: str) -> Any:
    raw = output.strip().rstrip(",")
    if raw in {"(true,)", "(true)", "true"}:
        return True
    if raw in {"(false,)", "(false)", "false"}:
        return False
    try:
        value = ast.literal_eval(raw)
    except (SyntaxError, ValueError) as error:
        raise WinCtlError(f"invalid D-Bus response: {output!r}") from error
    return value[0] if isinstance(value, tuple) else value


def _call(method: str, *arguments: str, timeout: float = 10) -> Any:
    output = _run([
        "gdbus", "call", "--session", "--dest", BUS,
        "--object-path", OBJECT, "--method", f"{INTERFACE}.{method}",
        *arguments,
    ], timeout=timeout)
    return _gdbus_value(output)


def _json_call(method: str, *arguments: str, timeout: float = 10) -> Any:
    payload = _call(method, *arguments, timeout=timeout)
    try:
        return json.loads(str(payload))
    except (TypeError, json.JSONDecodeError) as error:
        raise WinCtlError(f"{method} returned invalid JSON") from error


def _edid_hashes() -> dict[str, str]:
    result: dict[str, str] = {}
    for path in Path("/sys/class/drm").glob("card*-*/edid"):
        try:
            raw = path.read_bytes()
        except OSError:
            continue
        if not raw:
            continue
        entry = path.parent.name
        connector = entry.split("-", 1)[1] if "-" in entry else entry
        checksum = hashlib.sha256(raw).hexdigest()
        result[connector] = checksum
        if connector.startswith("HDMI-A-"):
            result[f"HDMI-{connector.removeprefix('HDMI-A-')}"] = checksum
    return result


def _monitor_xml_identities(monitors: list[dict[str, Any]]) -> dict[int, dict[str, str]]:
    path = Path.home() / ".config/monitors.xml"
    try:
        root = ElementTree.parse(path).getroot()
    except (OSError, ElementTree.ParseError):
        return {}

    by_rect = {
        (int(item["x"]), int(item["y"]), int(item["width"]), int(item["height"])): item
        for item in monitors
    }
    for configuration in root.findall("configuration"):
        matches: list[tuple[int, dict[str, str]]] = []
        for logical in configuration.findall("logicalmonitor"):
            monitor = logical.find("monitor")
            spec = monitor.find("monitorspec") if monitor is not None else None
            mode = monitor.find("mode") if monitor is not None else None
            if spec is None or mode is None:
                continue
            try:
                scale = float(logical.findtext("scale", "1"))
                rect = (
                    int(logical.findtext("x", "0")),
                    int(logical.findtext("y", "0")),
                    round(int(mode.findtext("width", "0")) / scale),
                    round(int(mode.findtext("height", "0")) / scale),
                )
            except (ValueError, ZeroDivisionError):
                continue
            shell_monitor = by_rect.get(rect)
            if shell_monitor is None:
                continue
            identity = {
                key: spec.findtext(key, "")
                for key in ("connector", "vendor", "product", "serial")
            }
            matches.append((int(shell_monitor["index"]), identity))
        if len(matches) == len(by_rect) and matches:
            return dict(matches)
    return {}


def add_monitor_identities(result: dict[str, Any]) -> dict[str, Any]:
    """Add connector and SHA-256 EDID identities when Mutter omits either."""
    monitors = result.get("monitors", [])
    xml_identities = _monitor_xml_identities(monitors)
    edid_hashes = _edid_hashes()
    for monitor in monitors:
        index = int(monitor.get("index", -1))
        identity = dict(xml_identities.get(index, {}))
        identity.update({
            key: str(monitor.get(key) or identity.get(key) or "")
            for key in ("connector", "vendor", "product", "serial")
        })
        connector = identity.get("connector", "")
        if connector in edid_hashes:
            identity["edid_hash"] = edid_hashes[connector]
        checksum = monitor.get("edid_checksum")
        if checksum:
            identity["edid_checksum"] = str(checksum)
        monitor["identity"] = identity

    by_index = {int(item["index"]): item for item in monitors}
    for window in result.get("windows", []):
        monitor = by_index.get(int(window.get("monitor", -1)))
        if monitor:
            window["monitor_identity"] = dict(monitor.get("identity") or {})
    return result


def _object_call(method: str, *arguments: str) -> dict[str, Any]:
    result = _json_call(method, *arguments)
    if not isinstance(result, dict):
        raise WinCtlError(f"{method} did not return an object")
    return result


def _compact(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"))


def get_state() -> dict[str, Any]:
    return add_monitor_identities(_object_call("GetState"))


def get_capabilities() -> dict[str, Any]:
    return _object_call("GetCapabilities")


def close_window(
    window_id: int, *, pid: int, epoch: str, workspace_name: str,
    allow_x11: bool = False, allow_transient: bool = False,
) -> dict[str, Any]:
    """Request a native close for an identity from the current Shell state.

    X11 windows are closed only with ``allow_x11``: Mutter may fall back to
    killing the client when it ignores the delete request. With
    ``allow_transient`` a window's transient descendants are closed first.
    """
    identity: dict[str, Any] = {
        "id": window_id, "pid": pid, "epoch": epoch, "workspace_name": workspace_name,
    }
    if allow_x11:
        identity["allow_x11"] = True
    if allow_transient:
        identity["allow_transient"] = True
    result = _object_call("CloseWindow", _compact(identity))
    if result.get("status") not in ("requested", "absent", "refused"):
        raise WinCtlError("CloseWindow returned an invalid result")
    return result


def edit_workspaces(request: dict[str, Any], *, epoch: str) -> dict[str, Any]:
    """Insert and remove named static workspaces in one call."""
    return _object_call("EditWorkspaces", _compact({**request, "epoch": epoch}))


def place_window(selector: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
    """Ask for one move; the answer says what the mover did with it."""
    return _object_call("PlaceWindow", _compact(selector), _compact(target))


def quiet_restore(
    token: str, seconds: float, *, app_ids: Iterable[str] = (),
    windows: Iterable[dict[str, Any]] = (),
) -> dict[str, Any]:
    """Begin a restore lease and announce its windows; 0 seconds ends it."""
    options = {"app_ids": sorted(set(app_ids)), "windows": list(windows)}
    return _object_call("QuietRestore", token, str(max(0, round(seconds))), _compact(options))
