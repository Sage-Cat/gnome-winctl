from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from gnome_winctl import cli, client


class RequestContractTests(unittest.TestCase):
    def test_close_sends_identity_in_one_native_call(self):
        with patch.object(client, '_json_call', return_value={'status': 'requested'}) as call:
            result = client.close_window(42, workspace=0, pid=123, epoch='enable-one', workspace_name='Test Space')
        self.assertEqual(result, {'status': 'requested'})
        call.assert_called_once()
        method, identity_json = call.call_args.args
        self.assertEqual(method, 'CloseWindow')
        self.assertEqual(json.loads(identity_json), {
            'id': 42, 'workspace': 0, 'pid': 123, 'epoch': 'enable-one', 'workspace_name': 'Test Space',
        })

    def test_close_does_not_fall_back_to_legacy_service(self):
        with patch.object(client, '_json_call', side_effect=client.WinCtlError('unknown method')), \
             patch.object(client, '_legacy_call') as legacy:
            with self.assertRaisesRegex(client.WinCtlError, 'unknown method'):
                client.close_window(42, workspace=0, pid=123, epoch='enable-one')
        legacy.assert_not_called()

    def test_close_rejects_a_malformed_receipt(self):
        with patch.object(client, '_json_call', return_value={'status': []}):
            with self.assertRaisesRegex(client.WinCtlError, 'invalid result'):
                client.close_window(42, workspace=0, pid=123, epoch='enable-one')

    def test_close_exit_codes_and_json_distinguish_outcomes(self):
        arguments = ['close', '42', '--workspace', '0', '--pid', '123', '--epoch', 'enable-one', '--json']
        for status, code in (('requested', 0), ('absent', 0), ('refused', 1)):
            with self.subTest(status=status), patch.object(cli, 'close_window', return_value={'status': status}) as close, \
                 patch.object(cli, '_print') as output:
                self.assertEqual(cli.main(arguments), code)
                close.assert_called_once_with(42, workspace=0, pid=123, epoch='enable-one', workspace_name=None, allow_x11=False, allow_transient=False)
                output.assert_called_once_with({'status': status, 'ok': code == 0}, as_json=True)
        with patch.object(cli, 'close_window', side_effect=client.WinCtlError('backend offline')), \
             patch.object(cli, '_print') as output:
            self.assertEqual(cli.main(arguments), 2)
            output.assert_called_once_with({'ok': False, 'error': 'backend offline'}, as_json=True)

    def test_close_sends_x11_consent_only_when_requested(self):
        with patch.object(client, '_json_call', return_value={'status': 'requested'}) as call:
            client.close_window(42, workspace=0, pid=123, epoch='e')
            client.close_window(42, workspace=0, pid=123, epoch='e', allow_x11=True, allow_transient=True)
        self.assertNotIn('allow_x11', json.loads(call.call_args_list[0].args[1]))
        self.assertNotIn('allow_transient', json.loads(call.call_args_list[0].args[1]))
        self.assertIs(json.loads(call.call_args_list[1].args[1])['allow_transient'], True)
        self.assertIs(json.loads(call.call_args_list[1].args[1])['allow_x11'], True)
        arguments = ['close', '42', '--workspace', '0', '--pid', '123', '--epoch', 'e', '--workspace-name=N', '--allow-x11', '--allow-transient']
        with patch.object(cli, 'close_window', return_value={'status': 'requested'}) as close, \
             patch.object(cli, '_print'):
            self.assertEqual(cli.main(arguments), 0)
            close.assert_called_once_with(42, workspace=0, pid=123, epoch='e', workspace_name='N', allow_x11=True, allow_transient=True)

    def test_workspace_edits_send_one_native_call_and_map_exit_codes(self):
        for command, method, success, function in (
            ('workspace-remove', 'RemoveWorkspace', 'removed', 'remove_workspace'),
            ('workspace-insert', 'InsertWorkspace', 'inserted', 'insert_workspace'),
        ):
            with self.subTest(command=command):
                with patch.object(client, '_json_call', return_value={'status': success, 'workspaces': []}) as call:
                    result = getattr(client, function)(2, epoch='e', workspace_name='N')
                self.assertEqual(result['status'], success)
                self.assertEqual(call.call_args.args[0], method)
                self.assertEqual(json.loads(call.call_args.args[1]), {'index': 2, 'epoch': 'e', 'workspace_name': 'N'})
                with patch.object(client, '_json_call', return_value={'status': 'bogus'}):
                    with self.assertRaisesRegex(client.WinCtlError, 'invalid result'):
                        getattr(client, function)(2, epoch='e', workspace_name='N')
                arguments = [command, '--index', '2', '--epoch', 'e', '--workspace-name=N', '--json']
                for status, code in ((success, 0), ('refused', 1)):
                    with patch.object(cli, function, return_value={'status': status}) as edit, \
                         patch.object(cli, '_print') as output:
                        self.assertEqual(cli.main(arguments), code)
                        edit.assert_called_once_with(2, epoch='e', workspace_name='N')
                        output.assert_called_once_with({'status': status, 'ok': code == 0}, as_json=True)

    def test_refusals_print_json_to_stdout_with_exit_code_one(self):
        import contextlib, io
        cases = (
            ('close', ['close', '42', '--workspace', '0', '--pid', '1', '--epoch', 'e'], 'close_window'),
            ('workspace-remove', ['workspace-remove', '--index', '1', '--epoch', 'e', '--workspace-name=N'], 'remove_workspace'),
            ('workspace-insert', ['workspace-insert', '--index', '1', '--epoch', 'e', '--workspace-name=N'], 'insert_workspace'),
        )
        refusal = {'status': 'refused', 'reason': 'workspace_blocked', 'message': 'blocked'}
        for name, arguments, function in cases:
            for extra in ([], ['--json']):
                with self.subTest(command=name, extra=extra), patch.object(cli, function, return_value=dict(refusal)):
                    out, err = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                        code = cli.main(arguments + extra)
                    self.assertEqual(code, 1)
                    self.assertEqual(json.loads(out.getvalue()), {**refusal, 'ok': False})
                    self.assertEqual(err.getvalue(), '')

    def test_other_windows_command_prints_the_state_list(self):
        import contextlib, io
        with patch.object(cli, 'get_state', return_value={'other_windows': [{'id': 7}]}):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(cli.main(['other-windows', '--json']), 0)
        self.assertEqual(json.loads(out.getvalue()), [{'id': 7}])

    def test_monitor_zero_is_not_replaced_by_primary(self):
        args = cli.parser().parse_args(['place', '1', '--monitor', '0', '--workspace', '0', '--geometry', '0,0,10,10'])
        self.assertEqual(cli._target(args)['monitor'], 0)

    def test_wait_requires_verified_completion_across_all_active_states(self):
        states = [{'status': state, 'placed': state == 'verified'}
                  for state in ('accepted', 'deferred', 'applied', 'verified')]
        with patch.object(client, 'expectation_status', side_effect=states) as status, patch.object(client.time, 'sleep'):
            self.assertEqual(client.wait_for_expectation('one')['status'], 'verified')
        self.assertEqual(status.call_count, 4)

    def test_legacy_deferred_placed_never_becomes_success_at_timeout(self):
        with patch.object(client, 'expectation_status', return_value={'status': 'placed', 'placed': True, 'deferred': True}), \
             patch.object(client.time, 'monotonic', side_effect=[0, 0, 0, 2]), patch.object(client.time, 'sleep'):
            result = client.wait_for_expectation('one', timeout=1)
        self.assertEqual(result['status'], 'deferred')
        self.assertFalse(result['placed'])
        self.assertTrue(result['wait_timed_out'])

    def test_terminal_replay_error_returns_immediately(self):
        with patch.object(client, 'expectation_status', return_value={'status': 'failed', 'message': 'replay rejected'}), patch.object(client.time, 'sleep') as sleep:
            self.assertEqual(client.wait_for_expectation('one')['message'], 'replay rejected')
        sleep.assert_not_called()

    def test_place_exit_code_distinguishes_acceptance_and_requested_verification(self):
        arguments = ['place', '1', '--target-json', '{}']
        result = {'token': 'one', 'status': 'deferred', 'placed': False}
        with patch.object(cli, 'place_window', return_value=result), patch.object(cli, '_print'), \
             patch.object(cli, 'wait_for_expectation', return_value=result):
            self.assertEqual(cli.main(arguments), 0)
            self.assertEqual(cli.main(arguments + ['--wait']), 1)


class LegacyInstallerTests(unittest.TestCase):
    def test_real_directory_is_preserved_and_replaced_with_exact_symlink(self):
        spec = importlib.util.spec_from_file_location('stub_installer', Path(__file__).resolve().parents[1] / 'scripts/install_legacy_stub.py')
        installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(installer)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / 'source'
            source.mkdir()
            destination = root / 'extensions/old-uuid'
            destination.mkdir(parents=True)
            (destination / 'user-file').write_text('preserve me')
            installer.install(source, destination)
            self.assertTrue(destination.is_symlink())
            self.assertEqual(destination.resolve(), source)
            backups = list(destination.parent.glob('old-uuid.pre-symlink-*'))
            self.assertEqual(len(backups), 1)
            self.assertEqual((backups[0] / 'user-file').read_text(), 'preserve me')
            installer.install(source, destination)
            self.assertEqual(len(list(destination.parent.glob('old-uuid.pre-symlink-*'))), 1)

    def test_symlink_failure_rolls_back_directory_migration(self):
        spec = importlib.util.spec_from_file_location('stub_installer', Path(__file__).resolve().parents[1] / 'scripts/install_legacy_stub.py')
        installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(installer)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, destination = root / 'source', root / 'old-uuid'
            source.mkdir()
            destination.mkdir()
            (destination / 'user-file').write_text('preserve me')
            with patch.object(installer.os, 'replace', side_effect=OSError('simulated failure')):
                with self.assertRaises(OSError):
                    installer.install(source, destination)
            self.assertFalse(destination.is_symlink())
            self.assertEqual((destination / 'user-file').read_text(), 'preserve me')


if __name__ == '__main__':
    unittest.main()
