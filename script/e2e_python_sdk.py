#!/usr/bin/env python3
"""Official Futu Python SDK (futu-api) E2E connection and paper-trade probe.

Connects to FutuOpenD with RSA protocol encryption enabled, checks
get_global_state(), discovers a TrdEnv.SIMULATE account via get_acc_list(),
and runs strictly read-only paper-trade queries (accinfo_query,
position_list_query, order_list_query). Prints sanitized JSON to stdout.
"""

import argparse
import contextlib
import io
import json
import os
import sys


def is_truthy(val):
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return val != 0
    if isinstance(val, str):
        return val.strip().lower() in ("1", "true", "yes", "on")
    return bool(val)


def scrub_secrets(text):
    if not text:
        return text
    out = text
    for env_key in ("FUTU_ACCOUNT_ID", "FUTU_ACCOUNT_PWD_MD5", "FUTU_ACCOUNT_PWD"):
        secret = os.environ.get(env_key, "").strip()
        if secret:
            out = out.replace(secret, "***")
    return out


def _flush_sdk_logs(buf):
    captured = buf.getvalue()
    if captured:
        sys.stderr.write(scrub_secrets(captured))
        if not captured.endswith("\n"):
            sys.stderr.write("\n")


def _extract_simulate_acc_ids(acc_df, sim_env_value):
    if acc_df is None or len(acc_df) == 0:
        return []
    sim_df = acc_df[acc_df["trd_env"] == sim_env_value]
    count = len(sim_df)
    if count == 0:
        return []
    acc_ids = []
    for idx in range(count):
        acc_ids.append(int(sim_df.iloc[idx]["acc_id"]))
    return acc_ids


def run_probe(host, port, rsa_key, security_firm="NONE", futu_mod=None):
    sdk_out = io.StringIO()
    try:
        with contextlib.redirect_stdout(sdk_out):
            if futu_mod is None:
                import futu as futu_mod  # type: ignore[import-not-found]

            futu_mod.SysConfig.set_all_thread_daemon(True)
            futu_mod.SysConfig.enable_proto_encrypt(True)
            futu_mod.SysConfig.set_init_rsa_file(rsa_key)

            quote_ctx = futu_mod.OpenQuoteContext(
                host=host,
                port=port,
                is_encrypt=True,
            )
            try:
                ret, state = quote_ctx.get_global_state()
                if ret != futu_mod.RET_OK:
                    raise RuntimeError(f"get_global_state failed: {state}")
                if not isinstance(state, dict):
                    raise RuntimeError(
                        f"get_global_state returned unexpected payload type: {type(state).__name__}"
                    )
                qot_logined = is_truthy(state.get("qot_logined"))
                trd_logined = is_truthy(state.get("trd_logined"))
                if not qot_logined:
                    raise RuntimeError("get_global_state reported qot_logined=False")
                if not trd_logined:
                    raise RuntimeError("get_global_state reported trd_logined=False")
                server_ver = state.get("server_ver", state.get("serverVer"))
            finally:
                quote_ctx.close()

            firm = getattr(futu_mod.SecurityFirm, security_firm, None)
            if firm is None:
                raise ValueError(f"Unknown SecurityFirm enum: {security_firm}")

            trd_ctx = futu_mod.OpenSecTradeContext(
                filter_trdmarket=futu_mod.TrdMarket.NONE,
                host=host,
                port=port,
                is_encrypt=True,
                security_firm=firm,
            )
            try:
                ret, acc_df = trd_ctx.get_acc_list()
                if ret != futu_mod.RET_OK:
                    raise RuntimeError(f"get_acc_list failed: {acc_df}")

                sim_acc_ids = _extract_simulate_acc_ids(acc_df, futu_mod.TrdEnv.SIMULATE)
                if not sim_acc_ids:
                    raise RuntimeError("No TrdEnv.SIMULATE paper-trade account returned by get_acc_list")

                sim_acc_id = sim_acc_ids[0]

                ret, accinfo_df = trd_ctx.accinfo_query(
                    trd_env=futu_mod.TrdEnv.SIMULATE,
                    acc_id=sim_acc_id,
                    refresh_cache=True,
                )
                if ret != futu_mod.RET_OK:
                    raise RuntimeError(f"accinfo_query(SIMULATE) failed: {accinfo_df}")
                accinfo_rows = len(accinfo_df)
                if accinfo_rows < 1:
                    raise RuntimeError("accinfo_query(SIMULATE) returned 0 rows")

                ret, pos_df = trd_ctx.position_list_query(
                    trd_env=futu_mod.TrdEnv.SIMULATE,
                    acc_id=sim_acc_id,
                    refresh_cache=True,
                )
                if ret != futu_mod.RET_OK:
                    raise RuntimeError(f"position_list_query(SIMULATE) failed: {pos_df}")

                ret, ord_df = trd_ctx.order_list_query(
                    trd_env=futu_mod.TrdEnv.SIMULATE,
                    acc_id=sim_acc_id,
                    refresh_cache=True,
                )
                if ret != futu_mod.RET_OK:
                    raise RuntimeError(f"order_list_query(SIMULATE) failed: {ord_df}")
            finally:
                trd_ctx.close()
    finally:
        _flush_sdk_logs(sdk_out)

    return {
        "ok": True,
        "global_state": {
            "qot_logined": qot_logined,
            "trd_logined": trd_logined,
            "server_ver": str(server_ver) if server_ver is not None else None,
        },
        "simulate_account_count": len(sim_acc_ids),
        "accinfo": {"ok": True, "rows": accinfo_rows},
        "positions": {"ok": True, "rows": len(pos_df)},
        "orders": {"ok": True, "rows": len(ord_df)},
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="Verify Futu Python SDK connection and paper-trade access")
    parser.add_argument("--host", default="127.0.0.1", help="FutuOpenD host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=11111, help="FutuOpenD API port (default: 11111)")
    parser.add_argument("--rsa-key", required=True, help="Path to futu.pem RSA private key")
    parser.add_argument("--security-firm", default="NONE", help="SecurityFirm enum name (default: NONE)")
    args = parser.parse_args(argv)

    try:
        summary = run_probe(
            host=args.host,
            port=args.port,
            rsa_key=args.rsa_key,
            security_firm=args.security_firm,
        )
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(scrub_secrets(f"ERROR: {exc}\n"))
        return 1

    sys.stdout.write(json.dumps(summary) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
