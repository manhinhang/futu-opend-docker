import contextlib
import io
import json
import os
import sys
import unittest

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import e2e_python_sdk  # noqa: E402


class _FakeSeries:
    def __init__(self, values):
        self._values = list(values)

    def __eq__(self, other):
        return [v == other for v in self._values]


class _FakeIloc:
    def __init__(self, rows):
        self._rows = rows

    def __getitem__(self, idx):
        return self._rows[idx]


class _FakeDataFrame:
    def __init__(self, rows):
        self._rows = list(rows)
        self.iloc = _FakeIloc(self._rows)

    def __len__(self):
        return len(self._rows)

    def __getitem__(self, key):
        if isinstance(key, str):
            return _FakeSeries([row[key] for row in self._rows])
        if isinstance(key, list):
            return _FakeDataFrame([row for row, keep in zip(self._rows, key) if keep])
        raise TypeError(f"Unsupported key type: {type(key)}")


def make_fake_futu(
    *,
    global_state=None,
    acc_rows=None,
    accinfo_rows=None,
    pos_rows=None,
    ord_rows=None,
    fail_stage=None,
    accinfo_transient_failures=0,
    transient_acc_ids=None,
):
    events = []
    calls = []
    accinfo_attempts = 0
    transient_ids = set(transient_acc_ids or ())

    class _FakeSysConfig:
        @staticmethod
        def set_all_thread_daemon(flag):
            events.append(("set_all_thread_daemon", flag))

        @staticmethod
        def enable_proto_encrypt(flag):
            events.append(("enable_proto_encrypt", flag))

        @staticmethod
        def set_init_rsa_file(path):
            events.append(("set_init_rsa_file", path))

    class _FakeQuoteContext:
        def __init__(self, host, port, is_encrypt):
            events.append(("OpenQuoteContext", host, port, is_encrypt))
            self.closed = False

        def get_global_state(self):
            print("SDK banner: connecting with account 999888777")
            if fail_stage == "get_global_state":
                return -1, "global state error"
            return 0, (
                global_state
                if global_state is not None
                else {"qot_logined": "True", "trd_logined": True, "server_ver": "1012"}
            )

        def close(self):
            self.closed = True
            events.append(("quote_ctx.close",))

    class _FakeTradeContext:
        def __init__(self, filter_trdmarket, host, port, is_encrypt, security_firm):
            events.append(
                ("OpenSecTradeContext", filter_trdmarket, host, port, is_encrypt, security_firm)
            )
            self.closed = False

        def get_acc_list(self):
            if fail_stage == "get_acc_list":
                return -1, "acc list error"
            rows = (
                acc_rows
                if acc_rows is not None
                else [
                    {"trd_env": "REAL", "acc_id": 1111},
                    {"trd_env": "SIMULATE", "acc_id": 2222},
                ]
            )
            return 0, _FakeDataFrame(rows)

        def accinfo_query(self, trd_env, acc_id, refresh_cache):
            nonlocal accinfo_attempts
            accinfo_attempts += 1
            calls.append(("accinfo_query", trd_env, acc_id, refresh_cache))
            if acc_id in transient_ids:
                return -1, "此数据暂时还未准备好"
            if accinfo_attempts <= accinfo_transient_failures:
                return -1, "此数据暂时还未准备好"
            if fail_stage == "accinfo_query":
                return -1, "accinfo error"
            rows = accinfo_rows if accinfo_rows is not None else [{"total_assets": 1000000.0}]
            return 0, _FakeDataFrame(rows)

        def position_list_query(self, trd_env, acc_id, refresh_cache):
            calls.append(("position_list_query", trd_env, acc_id, refresh_cache))
            if fail_stage == "position_list_query":
                return -1, "positions error"
            return 0, _FakeDataFrame(pos_rows if pos_rows is not None else [])

        def order_list_query(self, trd_env, acc_id, refresh_cache):
            calls.append(("order_list_query", trd_env, acc_id, refresh_cache))
            if fail_stage == "order_list_query":
                return -1, "orders error"
            return 0, _FakeDataFrame(ord_rows if ord_rows is not None else [])

        def close(self):
            self.closed = True
            events.append(("trd_ctx.close",))

    class _FakeFutuModule:
        RET_OK = 0
        SysConfig = _FakeSysConfig
        OpenQuoteContext = _FakeQuoteContext
        OpenSecTradeContext = _FakeTradeContext

        class TrdEnv:
            SIMULATE = "SIMULATE"
            REAL = "REAL"

        class TrdMarket:
            NONE = "NONE"

        class SecurityFirm:
            NONE = "NONE"

    return _FakeFutuModule, events, calls


class TestE2EPythonSdk(unittest.TestCase):
    def test_is_truthy_handles_bools_and_strings(self):
        self.assertTrue(e2e_python_sdk.is_truthy(True))
        self.assertTrue(e2e_python_sdk.is_truthy("True"))
        self.assertTrue(e2e_python_sdk.is_truthy("true"))
        self.assertTrue(e2e_python_sdk.is_truthy(1))
        self.assertFalse(e2e_python_sdk.is_truthy(False))
        self.assertFalse(e2e_python_sdk.is_truthy("False"))
        self.assertFalse(e2e_python_sdk.is_truthy("0"))

    def test_run_probe_configures_rsa_selects_simulate_and_sanitizes_output(self):
        fake_futu, events, calls = make_fake_futu()
        old_id = os.environ.get("FUTU_ACCOUNT_ID")
        os.environ["FUTU_ACCOUNT_ID"] = "999888777"
        stderr_buf = io.StringIO()
        try:
            with contextlib.redirect_stderr(stderr_buf):
                result = e2e_python_sdk.run_probe(
                    host="127.0.0.1",
                    port=11111,
                    rsa_key="/tmp/futu.pem",
                    futu_mod=fake_futu,
                )
        finally:
            if old_id is None:
                os.environ.pop("FUTU_ACCOUNT_ID", None)
            else:
                os.environ["FUTU_ACCOUNT_ID"] = old_id

        self.assertEqual(events[0], ("set_all_thread_daemon", True))
        self.assertEqual(events[1], ("enable_proto_encrypt", True))
        self.assertEqual(events[2], ("set_init_rsa_file", "/tmp/futu.pem"))
        self.assertIn(("OpenQuoteContext", "127.0.0.1", 11111, True), events)
        self.assertIn(("quote_ctx.close",), events)
        self.assertIn(("trd_ctx.close",), events)

        self.assertEqual(
            calls,
            [
                ("accinfo_query", "SIMULATE", 2222, False),
                ("position_list_query", "SIMULATE", 2222, False),
                ("order_list_query", "SIMULATE", 2222, False),
            ],
        )

        self.assertEqual(
            result,
            {
                "ok": True,
                "global_state": {
                    "qot_logined": True,
                    "trd_logined": True,
                    "server_ver": "1012",
                },
                "simulate_account_count": 1,
                "selected_sim_acc_type": "",
                "selected_trdmarket_auth": [],
                "accinfo": {"ok": True, "rows": 1},
                "positions": {"ok": True, "rows": 0},
                "orders": {"ok": True, "rows": 0},
            },
        )
        serialized = json.dumps(result)
        self.assertNotIn("2222", serialized)
        self.assertNotIn("999888777", stderr_buf.getvalue())
        self.assertIn("***", stderr_buf.getvalue())

    def test_run_probe_closes_contexts_and_fails_on_missing_simulate_account(self):
        fake_futu, events, _ = make_fake_futu(acc_rows=[{"trd_env": "REAL", "acc_id": 1111}])
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            with self.assertRaisesRegex(RuntimeError, "No TrdEnv.SIMULATE"):
                e2e_python_sdk.run_probe("127.0.0.1", 11111, "/tmp/futu.pem", futu_mod=fake_futu)
        self.assertIn(("quote_ctx.close",), events)
        self.assertIn(("trd_ctx.close",), events)

    def test_run_probe_fails_when_trd_not_logined(self):
        fake_futu, events, _ = make_fake_futu(
            global_state={"qot_logined": True, "trd_logined": "False", "server_ver": "1012"}
        )
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            with self.assertRaisesRegex(RuntimeError, "trd_logined=False"):
                e2e_python_sdk.run_probe("127.0.0.1", 11111, "/tmp/futu.pem", futu_mod=fake_futu)
        self.assertIn(("quote_ctx.close",), events)

    def test_run_probe_fails_on_query_error_and_closes_trade_context(self):
        for stage in ("get_acc_list", "accinfo_query", "position_list_query", "order_list_query"):
            fake_futu, events, _ = make_fake_futu(fail_stage=stage)
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                with self.assertRaises(RuntimeError):
                    e2e_python_sdk.run_probe(
                        "127.0.0.1", 11111, "/tmp/futu.pem", futu_mod=fake_futu
                    )
            self.assertIn(("quote_ctx.close",), events)
            self.assertIn(("trd_ctx.close",), events)

    def test_run_probe_retries_transient_not_ready_and_succeeds(self):
        fake_futu, events, calls = make_fake_futu(accinfo_transient_failures=2)
        sleeps = []
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            result = e2e_python_sdk.run_probe(
                "127.0.0.1",
                11111,
                "/tmp/futu.pem",
                futu_mod=fake_futu,
                max_query_attempts=6,
                retry_delay_s=3.0,
                sleep_fn=sleeps.append,
            )

        self.assertTrue(result["ok"])
        self.assertEqual(sleeps, [3.0, 3.0])
        accinfo_calls = [c for c in calls if c[0] == "accinfo_query"]
        self.assertEqual(len(accinfo_calls), 3)
        self.assertIn("retrying in 3.0s", stderr_buf.getvalue())
        self.assertIn(("trd_ctx.close",), events)

    def test_run_probe_does_not_retry_non_transient_error(self):
        fake_futu, events, calls = make_fake_futu(fail_stage="accinfo_query")
        sleeps = []
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            with self.assertRaisesRegex(RuntimeError, "accinfo error"):
                e2e_python_sdk.run_probe(
                    "127.0.0.1",
                    11111,
                    "/tmp/futu.pem",
                    futu_mod=fake_futu,
                    max_query_attempts=6,
                    retry_delay_s=3.0,
                    sleep_fn=sleeps.append,
                )

        self.assertEqual(sleeps, [])
        accinfo_calls = [c for c in calls if c[0] == "accinfo_query"]
        self.assertEqual(len(accinfo_calls), 1)
        self.assertIn(("trd_ctx.close",), events)

    def test_run_probe_prefers_stock_simulated_account_over_option(self):
        fake_futu, _, calls = make_fake_futu(
            acc_rows=[
                {"trd_env": "SIMULATE", "acc_id": 4444, "sim_acc_type": "OPTION"},
                {"trd_env": "SIMULATE", "acc_id": 3333, "sim_acc_type": "STOCK"},
            ]
        )
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            result = e2e_python_sdk.run_probe(
                "127.0.0.1",
                11111,
                "/tmp/futu.pem",
                futu_mod=fake_futu,
            )

        self.assertEqual(result["simulate_account_count"], 2)
        self.assertEqual(result["selected_sim_acc_type"], "STOCK")
        self.assertEqual(calls[0], ("accinfo_query", "SIMULATE", 3333, False))
        self.assertNotIn("3333", json.dumps(result))
        self.assertNotIn("4444", json.dumps(result))

    def test_run_probe_falls_back_to_next_simulate_account_on_not_ready(self):
        fake_futu, events, calls = make_fake_futu(
            acc_rows=[
                {
                    "trd_env": "SIMULATE",
                    "acc_id": 3333,
                    "sim_acc_type": "STOCK",
                    "trdmarket_auth": ["HK"],
                    "acc_status": "ACTIVE",
                },
                {
                    "trd_env": "SIMULATE",
                    "acc_id": 4444,
                    "sim_acc_type": "OPTION",
                    "trdmarket_auth": ["US", "HK"],
                    "acc_status": "ACTIVE",
                },
            ],
            transient_acc_ids={3333},
        )
        sleeps = []
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            result = e2e_python_sdk.run_probe(
                "127.0.0.1",
                11111,
                "/tmp/futu.pem",
                futu_mod=fake_futu,
                sleep_fn=sleeps.append,
            )

        self.assertEqual(sleeps, [])
        self.assertEqual(
            calls,
            [
                ("accinfo_query", "SIMULATE", 3333, False),
                ("accinfo_query", "SIMULATE", 4444, False),
                ("position_list_query", "SIMULATE", 4444, False),
                ("order_list_query", "SIMULATE", 4444, False),
            ],
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["simulate_account_count"], 2)
        self.assertEqual(result["selected_sim_acc_type"], "OPTION")
        self.assertEqual(result["selected_trdmarket_auth"], ["US", "HK"])
        self.assertNotIn("3333", json.dumps(result))
        self.assertNotIn("4444", json.dumps(result))
        self.assertNotIn("3333", stderr_buf.getvalue())
        self.assertNotIn("4444", stderr_buf.getvalue())
        self.assertIn("simulate_accounts=", stderr_buf.getvalue())
        self.assertIn(("trd_ctx.close",), events)
