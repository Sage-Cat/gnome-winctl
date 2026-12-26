from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from gnome_winctl.cli import _geometry, _selector, main
from gnome_winctl.client import (
    _edid_hashes,
    _gdbus_value,
    add_monitor_identities,
)


class ClientTests(unittest.TestCase):
    def test_parses_gdbus_single_value_tuple(self):
        payload = json.dumps({"available": True})
        self.assertEqual(_gdbus_value(repr((payload,))), payload)

    def test_parses_gdbus_boolean(self):
        self.assertIs(_gdbus_value("(true,)"), True)
        self.assertIs(_gdbus_value("(false,)"), False)

    def test_enriches_shell_monitor_with_persistent_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            (home / ".config").mkdir()
            (home / ".config/monitors.xml").write_text("""
<monitors version="2"><configuration><logicalmonitor>
<x>1920</x><y>0</y><scale>2</scale><monitor><monitorspec>
<connector>DP-1</connector><vendor>GSM</vendor>
<product>LG HDR 4K</product><serial>ABC</serial>
</monitorspec><mode><width>3840</width><height>2160</height></mode></monitor>
</logicalmonitor></configuration></monitors>
""")
            state = {
                "monitors": [{
                    "index": 0, "x": 1920, "y": 0,
                    "width": 1920, "height": 1080,
                }],
                "windows": [{"monitor": 0}],
            }
            with patch("gnome_winctl.client.Path.home", return_value=home), patch(
                "gnome_winctl.client._edid_hashes", return_value={"DP-1": "edid"},
            ):
                add_monitor_identities(state)
        self.assertEqual(state["monitors"][0]["identity"]["serial"], "ABC")
        self.assertEqual(state["monitors"][0]["identity"]["edid_hash"], "edid")
        self.assertEqual(state["windows"][0]["monitor_identity"]["product"], "LG HDR 4K")

    def test_drm_hdmi_a_connector_hash_matches_mutters_hdmi_name(self):
        fake = type("FakeEdid", (), {
            "parent": type("Parent", (), {"name": "card1-HDMI-A-2"})(),
            "read_bytes": lambda self: b"edid",
        })()
        with patch("gnome_winctl.client.Path.glob", return_value=[fake]):
            hashes = _edid_hashes()
        self.assertEqual(hashes["HDMI-A-2"], hashes["HDMI-2"])


class CliTests(unittest.TestCase):
    def test_windows_keeps_recovery_intent_separate_from_the_observed_monitor(self):
        intent = {"connector": "HDMI-1", "serial": "saved-display"}
        monitor = {"index": 1, "connector": "DP-1", "x": 1920, "y": 0}
        state = {
            "monitors": [{"index": 0, **intent}, monitor],
            "windows": [{"monitor": 1, "monitor_intent": intent}],
        }
        with patch("gnome_winctl.client._json_call", return_value=state), patch(
            "gnome_winctl.client._monitor_xml_identities", return_value={},
        ), patch(
            "gnome_winctl.client._edid_hashes", return_value={"DP-1": "fallback-display"},
        ), patch("gnome_winctl.cli._print") as output:
            self.assertEqual(main(["windows", "--json"]), 0)
        window = output.call_args.args[0][0]
        self.assertEqual(window["monitor"], 1)
        self.assertEqual(window["monitor_identity"]["edid_hash"], "fallback-display")
        self.assertEqual(window["monitor_intent"], intent)

    def test_geometry_requires_four_integers(self):
        self.assertEqual(_geometry("1,2,800,600")["width"], 800)
        with self.assertRaisesRegex(ValueError, "X,Y,WIDTH,HEIGHT"):
            _geometry("1,2,3")

    def test_json_selector_is_preserved(self):
        args = type("Args", (), {
            "selector_json": '{"app_id":"google-chrome"}',
            "window_id": None,
            "pid": None,
            "title": None,
            "app_id": None,
        })()
        self.assertEqual(_selector(args), {"app_id": "google-chrome"})

    def test_quiet_lease_sends_token_seconds_and_options(self):
        with patch("gnome_winctl.client._run", return_value="('{\"token\": \"login\", \"active\": true}',)") as run, \
                patch("gnome_winctl.cli._print") as printed:
            self.assertEqual(main(["quiet", "--token", "login", "--seconds", "60.4", "--app-id", "kitty",
                                   "--app-id", "google-chrome", "--app-id", "kitty", "--windows-json",
                                   '[{"key": "study/1", "app_ids": ["kitty"], "workspace": "Study"}]', "--json"]), 0)
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("--method") + 1], "org.sagecat.GnomeWinCtl1.QuietRestore")
        self.assertEqual(command[-3:-1], ["login", "60"])
        self.assertEqual(json.loads(command[-1]), {"app_ids": ["google-chrome", "kitty"], "windows": [
            {"key": "study/1", "app_ids": ["kitty"], "workspace": "Study"}]})
        self.assertEqual(printed.call_args.args[0], {"token": "login", "active": True, "ok": True})

    def test_quiet_lease_end_sends_zero_seconds(self):
        with patch("gnome_winctl.client._run", return_value="('{\"token\": \"login\", \"active\": false}',)") as run, \
                patch("gnome_winctl.cli._print"):
            self.assertEqual(main(["quiet", "--token", "login", "--seconds", "0"]), 0)
        command = run.call_args.args[0]
        self.assertEqual(command[-3:], ["login", "0", '{"app_ids":[],"windows":[]}'])


class ReleaseTests(unittest.TestCase):
    def test_a_release_has_every_file_of_the_extension(self):
        root = Path(__file__).resolve().parents[1]
        [extension] = json.loads((root / ".github/release.json").read_text())["extensions"]
        self.assertEqual({item.name for item in (root / extension["directory"]).iterdir()}, set(extension["files"]))


if __name__ == "__main__":
    unittest.main()
