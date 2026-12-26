from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import unittest
from unittest.mock import patch

from gnome_winctl import cli, client


class RequestContractTests(unittest.TestCase):
    def test_close_sends_identity_in_one_native_call(self):
        with patch.object(client, '_json_call', return_value={'status': 'requested'}) as call:
            result = client.close_window(42, pid=123, epoch='enable-one', workspace_name='Test Space')
        self.assertEqual(result, {'status': 'requested'})
        call.assert_called_once()
        method, identity_json = call.call_args.args
        self.assertEqual(method, 'CloseWindow')
        self.assertEqual(json.loads(identity_json), {
            'id': 42, 'pid': 123, 'epoch': 'enable-one', 'workspace_name': 'Test Space',
        })

    def test_close_rejects_a_malformed_receipt(self):
        with patch.object(client, '_json_call', return_value={'status': []}):
            with self.assertRaisesRegex(client.WinCtlError, 'invalid result'):
                client.close_window(42, pid=123, epoch='enable-one', workspace_name='N')

    def test_close_sends_x11_consent_only_when_requested(self):
        arguments = ['close', '42', '--pid', '123', '--epoch', 'e', '--workspace-name=N']
        with patch.object(client, '_json_call', return_value={'status': 'requested'}) as call, \
             patch.object(cli, '_print'):
            self.assertEqual(cli.main(arguments), 0)
            self.assertEqual(cli.main(arguments + ['--allow-x11', '--allow-transient']), 0)
        plain, consented = (json.loads(item.args[1]) for item in call.call_args_list)
        self.assertNotIn('allow_x11', plain)
        self.assertNotIn('allow_transient', plain)
        self.assertIs(consented['allow_x11'], True)
        self.assertIs(consented['allow_transient'], True)

    def test_commands_reach_the_mover_in_one_call_each(self):
        cases = (
            (['place', '--selector-json', '{"id": 17}', '--target-json', '{"workspace": "Study", "key": "s/1"}'],
             'PlaceWindow', [{'id': 17}, {'workspace': 'Study', 'key': 's/1'}], {'status': 'deferred', 'message': 'm'}),
            (['place', '17', '--workspace', '1', '--monitor', 'DP-1', '--geometry', '0,0,10,10', '--state', 'normal'],
             'PlaceWindow', [{'id': 17}, {'workspace': 1, 'monitor': {'connector': 'DP-1'},
              'geometry': {'x': 0, 'y': 0, 'width': 10, 'height': 10}, 'state': 'normal'}], {'status': 'applied'}),
            (['workspaces-edit', '--epoch', 'e', '--request-json', '{"insert": ["Study"], "remove": [], "order": ["Study"]}'],
             'EditWorkspaces', [{'insert': ['Study'], 'remove': [], 'order': ['Study'], 'epoch': 'e'}],
             {'workspaces': [], 'refused': []}),
        )
        for arguments, method, sent, answer in cases:
            with self.subTest(arguments=arguments), patch.object(client, '_json_call', return_value=dict(answer)) as call, \
                 patch.object(cli, '_print') as output:
                self.assertEqual(cli.main(arguments + ['--json']), 0)
                call.assert_called_once()
                self.assertEqual(call.call_args.args[0], method)
                self.assertEqual([json.loads(item) for item in call.call_args.args[1:]], sent)
                output.assert_called_once_with({**answer, 'ok': True}, as_json=True)

    def test_every_answer_of_the_mover_exits_zero(self):
        close = ['close', '42', '--pid', '1', '--epoch', 'e', '--workspace-name=N']
        place = ['place', '1', '--target-json', '{}']
        for arguments, answer in (
            (close, {'status': 'refused', 'reason': 'workspace_blocked'}),
            (place, {'status': 'failed', 'message': 'no window matches selector'}),
            (place, {'status': 'displaced', 'message': 'm'}),
        ):
            with self.subTest(answer=answer), patch.object(client, '_json_call', return_value=dict(answer)):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(cli.main(arguments + ['--json']), 0)
                self.assertEqual(json.loads(out.getvalue()), {**answer, 'ok': True})

    def test_a_silent_mover_and_wrong_arguments_exit_two_with_json(self):
        cases = (
            ['state'], ['close', '42'], ['place', '1'], ['expect', '--app-id', 'x'], ['place', '1', '--wait'],
            ['place', '1', '--target-json', '[]'], ['quiet', '--token', 't', '--seconds', '1', '--windows-json', '{}'],
        )
        for arguments in cases:
            with self.subTest(arguments=arguments), \
                 patch.object(client, '_json_call', side_effect=client.WinCtlError('backend offline')):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    self.assertEqual(cli.main(arguments + ['--json']), 2)
                answer = json.loads(out.getvalue())
                self.assertIs(answer['ok'], False)
                self.assertTrue(answer['error'])
                self.assertEqual(err.getvalue(), '')

    def test_other_windows_command_prints_the_state_list(self):
        with patch.object(cli, 'get_state', return_value={'other_windows': [{'id': 7}]}):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(cli.main(['other-windows', '--json']), 0)
        self.assertEqual(json.loads(out.getvalue()), [{'id': 7}])


if __name__ == '__main__':
    unittest.main()
