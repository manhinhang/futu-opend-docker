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
import time

TRANSIENT_NOT_READY_PATTERNS = (
    "此数据暂时还未准备好",
    "此數據暫時還未準備好",
    "数据暂时还未准备好",
    "數據暫時還未準備好",
    "not ready",
)


def is_transient_not_ready(msg):
    lowered = (msg or "").lower()
    return any(pat in lowered for pat in TRANSIENT_NOT_READY_PATTERNS)


def call_with_retry(fn, label, *, ok_code, max_attempts=6, delay_s=3.0, sleep_fn=time.sleep):
    for attempt in range(1, max_attempts + 1):
        ret, data = fn()
        if ret == ok_code:
            return data
        if attempt < max_attempts and is_transient_not_ready(str(data)):
            sys.stderr.write(
                scrub_secrets(
                    f"[e2e_python_sdk] {label} transient not-ready "
                    f"(attempt {attempt}/{max_attempts}); retrying in {delay_s}s...\n"
                )
            )
            sleep_fn(delay_s)
            continue
        raise RuntimeError(f"{label} failed: {data}")
    raise RuntimeError(f"{label} failed after {max_attempts} attempts")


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


def _normalize_str(val):
    if val is None:
        return ""
    text = str(val).strip()
    return "" if text.lower() in ("nan", "none", "") else text


def _normalize_str_list(val):
    if val is None:
        return []
    if hasattr(val, "tolist") and not isinstance(val, (str, bytes)):
        val = val.tolist()
    if isinstance(val, (list, tuple, set)):
        items = [_normalize_str(item) for item in val]
        return [item for item in items if item]
    text = _normalize_str(val)
    return [text] if text else []


def _format_acc_label(acc):
    sim_type = acc.get("sim_acc_type") or "UNKNOWN"
    markets = acc.get("trdmarket_auth") or []
    markets_str = ",".join(markets) if markets else "NONE"
    return f"sim_acc_type={sim_type},trdmarket_auth=[{markets_str}]"


def _extract_simulate_accounts(acc_df, sim_env_value):
    if acc_df is None or len(acc_df) == 0:
        return []
    sim_df = acc_df[acc_df["trd_env"] == sim_env_value]
    count = len(sim_df)
    if count == 0:
        return []
    accounts = []
    for idx in range(count):
        row = sim_df.iloc[idx]
        accounts.append(
            {
                "acc_id": int(row["acc_id"]),
                "sim_acc_type": _normalize_str(row.get("sim_acc_type")),
                "trdmarket_auth": _normalize_str_list(row.get("trdmarket_auth")),
                "acc_status": _normalize_str(row.get("acc_status")),
            }
        )
    accounts.sort(key=lambda item: 0 if item["sim_acc_type"].upper() == "STOCK" else 1)
    return accounts


def run_probe(
    host,
    port,
    rsa_key,
    security_firm="NONE",
    futu_mod=None,
    max_query_attempts=5,
    retry_delay_s=3.0,
    sleep_fn=time.sleep,
):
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
                selected = None
                accinfo_df = None
                sim_accounts = []
                for attempt in range(1, max_query_attempts + 1):
                    ret, acc_df = trd_ctx.get_acc_list()
                    if ret != futu_mod.RET_OK:
                        raise RuntimeError(f"get_acc_list failed: {acc_df}")

                    sim_accounts = _extract_simulate_accounts(
                        acc_df, futu_mod.TrdEnv.SIMULATE
                    )
                    if not sim_accounts:
                        raise RuntimeError(
                            "No TrdEnv.SIMULATE paper-trade account returned by get_acc_list"
                        )

                    if attempt == 1:
                        summary = [
                            {
                                "sim_acc_type": acc["sim_acc_type"],
                                "trdmarket_auth": acc["trdmarket_auth"],
                                "acc_status": acc["acc_status"],
                            }
                            for acc in sim_accounts
                        ]
                        sys.stderr.write(
                            scrub_secrets(
                                f"[e2e_python_sdk] simulate_accounts="
                                f"{json.dumps(summary, ensure_ascii=False)}\n"
                            )
                        )

                    attempt_errors = []
                    any_transient = False
                    for acc in sim_accounts:
                        ret, data = trd_ctx.accinfo_query(
                            trd_env=futu_mod.TrdEnv.SIMULATE,
                            acc_id=acc["acc_id"],
                            refresh_cache=False,
                        )
                        if ret == futu_mod.RET_OK:
                            if len(data) >= 1:
                                selected = acc
                                accinfo_df = data
                                break
                            msg = "returned 0 rows"
                            transient = False
                        else:
                            msg = str(data)
                            transient = is_transient_not_ready(msg)
                        if transient:
                            any_transient = True
                        attempt_errors.append((_format_acc_label(acc), msg))

                    if selected is not None:
                        break

                    error_summary = "; ".join(
                        f"{label}: {msg}" for label, msg in attempt_errors
                    )
                    if any_transient and attempt < max_query_attempts:
                        sys.stderr.write(
                            scrub_secrets(
                                f"[e2e_python_sdk] accinfo_query(SIMULATE) not ready across "
                                f"{len(sim_accounts)} account(s) "
                                f"(attempt {attempt}/{max_query_attempts}): {error_summary}; "
                                f"retrying in {retry_delay_s}s...\n"
                            )
                        )
                        sleep_fn(retry_delay_s)
                        continue
                    raise RuntimeError(
                        scrub_secrets(
                            f"accinfo_query(SIMULATE) failed across all {len(sim_accounts)} "
                            f"account(s): {error_summary}"
                        )
                    )

                if selected is None or accinfo_df is None:
                    raise RuntimeError("accinfo_query(SIMULATE) failed to select an account")

                accinfo_rows = len(accinfo_df)
                sim_acc_id = selected["acc_id"]

                pos_df = call_with_retry(
                    lambda: trd_ctx.position_list_query(
                        trd_env=futu_mod.TrdEnv.SIMULATE,
                        acc_id=sim_acc_id,
                        refresh_cache=False,
                    ),
                    "position_list_query(SIMULATE)",
                    ok_code=futu_mod.RET_OK,
                    max_attempts=max_query_attempts,
                    delay_s=retry_delay_s,
                    sleep_fn=sleep_fn,
                )

                ord_df = call_with_retry(
                    lambda: trd_ctx.order_list_query(
                        trd_env=futu_mod.TrdEnv.SIMULATE,
                        acc_id=sim_acc_id,
                        refresh_cache=False,
                    ),
                    "order_list_query(SIMULATE)",
                    ok_code=futu_mod.RET_OK,
                    max_attempts=max_query_attempts,
                    delay_s=retry_delay_s,
                    sleep_fn=sleep_fn,
                )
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
        "simulate_account_count": len(sim_accounts),
        "selected_sim_acc_type": selected["sim_acc_type"],
        "selected_trdmarket_auth": selected["trdmarket_auth"],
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
