#!/bin/bash

FUTU_OPEND_RSA_FILE_PATH=${FUTU_OPEND_RSA_FILE_PATH:-/.futu/futu.pem}
FUTU_OPEND_IP=${FUTU_OPEND_IP:-$(cat /etc/hostname)}

FUTU_OPEND_XML_SRC=${FUTU_OPEND_XML_SRC:-/bin/FutuOpenD.xml}
FUTU_OPEND_XML_PATH=${FUTU_OPEND_XML_PATH:-/tmp/FutuOpenD.xml}
FUTU_OPEND_BIN=${FUTU_OPEND_BIN:-/bin/FutuOpenD}

parse_bool() {
  local var_name="$1"
  local raw="$2"
  case "${raw,,}" in
  0 | false | no | off)
    echo "0"
    ;;
  1 | true | yes | on)
    echo "1"
    ;;
  *)
    echo "ERROR: invalid $var_name value '$raw' (expected 1/true/yes/on or 0/false/no/off)" >&2
    return 1
    ;;
  esac
}

check_no_newlines() {
  local var_name="$1"
  local raw="$2"
  if [[ $raw == *$'\n'* || $raw == *$'\r'* ]]; then
    echo "ERROR: $var_name must not contain newline characters." >&2
    return 1
  fi
}

append_bool_arg() {
  local var_name="$1"
  local cli_flag="$2"
  local raw="$3"
  if [ -n "$raw" ]; then
    local val
    val=$(parse_bool "$var_name" "$raw") || return 1
    FUTU_OPEND_ARGS+=("${cli_flag}=${val}")
  fi
}

append_enum_arg() {
  local var_name="$1"
  local cli_flag="$2"
  local raw="$3"
  shift 3
  if [ -z "$raw" ]; then
    return 0
  fi
  local lower="${raw,,}"
  local allowed
  for allowed in "$@"; do
    if [ "$lower" = "$allowed" ]; then
      FUTU_OPEND_ARGS+=("${cli_flag}=${lower}")
      return 0
    fi
  done
  echo "ERROR: invalid $var_name value '$raw' (expected one of: $*)" >&2
  return 1
}

LOGIN_BY_REMEMBER=0
if [ -n "${FUTU_OPEND_LOGIN_BY_REMEMBER:-}" ]; then
  LOGIN_BY_REMEMBER=$(parse_bool "FUTU_OPEND_LOGIN_BY_REMEMBER" "$FUTU_OPEND_LOGIN_BY_REMEMBER") || exit 1
fi

if [ "$LOGIN_BY_REMEMBER" = "1" ] && [ -z "${FUTU_ACCOUNT_ID:-}" ]; then
  echo "ERROR: FUTU_ACCOUNT_ID must be set when FUTU_OPEND_LOGIN_BY_REMEMBER is enabled." >&2
  exit 1
fi

if [ "$LOGIN_BY_REMEMBER" = "1" ]; then
  if [ -n "${FUTU_ACCOUNT_PWD_MD5:-}" ] || [ -n "${FUTU_ACCOUNT_PWD:-}" ]; then
    echo "INFO: FUTU_OPEND_LOGIN_BY_REMEMBER is enabled; ignoring password env vars." >&2
  fi
  FUTU_ACCOUNT_PWD_MD5=""
elif [ -z "${FUTU_ACCOUNT_PWD_MD5:-}" ] && [ -n "${FUTU_ACCOUNT_PWD:-}" ]; then
  echo "WARNING: FUTU_ACCOUNT_PWD is deprecated; set FUTU_ACCOUNT_PWD_MD5 instead. See README." >&2
  FUTU_ACCOUNT_PWD_MD5=$(echo -n "$FUTU_ACCOUNT_PWD" | md5sum | awk '{print $1}')
fi

FUTU_OPEND_ARGS=("-cfg_file=$FUTU_OPEND_XML_PATH")
if [ "$LOGIN_BY_REMEMBER" = "1" ]; then
  FUTU_OPEND_ARGS+=("-login_account=$FUTU_ACCOUNT_ID" "-login_by_remember=1")
fi

append_enum_arg "FUTU_OPEND_LOGIN_REGION" "-login_region" "${FUTU_OPEND_LOGIN_REGION:-}" hk gz sh us sg || exit 1

if [ -n "${FUTU_OPEND_AREA_CODE:-}" ]; then
  if [[ ! $FUTU_OPEND_AREA_CODE =~ ^[0-9]+$ ]]; then
    echo "ERROR: invalid FUTU_OPEND_AREA_CODE value '$FUTU_OPEND_AREA_CODE' (expected digits only)" >&2
    exit 1
  fi
  FUTU_OPEND_ARGS+=("-area_code=$FUTU_OPEND_AREA_CODE")
fi

append_enum_arg "FUTU_OPEND_LANG" "-lang" "${FUTU_OPEND_LANG:-}" en chs || exit 1
append_enum_arg "FUTU_OPEND_LOG_LEVEL" "-log_level" "${FUTU_OPEND_LOG_LEVEL:-}" no debug info warning error fatal || exit 1

if [ -n "${FUTU_OPEND_LOG_PATH:-}" ]; then
  check_no_newlines "FUTU_OPEND_LOG_PATH" "$FUTU_OPEND_LOG_PATH" || exit 1
  FUTU_OPEND_ARGS+=("-log_path=$FUTU_OPEND_LOG_PATH")
fi

append_bool_arg "FUTU_OPEND_NO_MONITOR" "-no_monitor" "${FUTU_OPEND_NO_MONITOR:-}" || exit 1
append_enum_arg "FUTU_OPEND_SIMULATE_TRADE" "-simulate_trade" "${FUTU_OPEND_SIMULATE_TRADE:-}" enable disable || exit 1
append_enum_arg "FUTU_OPEND_PUSH_PROTO_TYPE" "-push_proto_type" "${FUTU_OPEND_PUSH_PROTO_TYPE:-}" 0 1 || exit 1

if [ -n "${FUTU_OPEND_QOT_PUSH_FREQUENCY:-}" ]; then
  if [[ ! $FUTU_OPEND_QOT_PUSH_FREQUENCY =~ ^[1-9][0-9]*$ ]]; then
    echo "ERROR: invalid FUTU_OPEND_QOT_PUSH_FREQUENCY value '$FUTU_OPEND_QOT_PUSH_FREQUENCY' (expected positive integer ms)" >&2
    exit 1
  fi
  FUTU_OPEND_ARGS+=("-qot_push_frequency=$FUTU_OPEND_QOT_PUSH_FREQUENCY")
fi

append_bool_arg "FUTU_OPEND_PRICE_REMINDER_PUSH" "-price_reminder_push" "${FUTU_OPEND_PRICE_REMINDER_PUSH:-}" || exit 1
append_bool_arg "FUTU_OPEND_AUTO_HOLD_QUOTE_RIGHT" "-auto_hold_quote_right" "${FUTU_OPEND_AUTO_HOLD_QUOTE_RIGHT:-}" || exit 1

if [ -n "${FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE:-}" ]; then
  FUTURE_TZ="${FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE^^}"
  if [[ ! $FUTURE_TZ =~ ^UTC(\+([1-9]|1[0-2])|-([1-9]|1[0-1]))?$ ]]; then
    echo "ERROR: invalid FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE value '$FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE' (expected UTC or UTC+1..UTC+12 or UTC-11..UTC-1)" >&2
    exit 1
  fi
  FUTU_OPEND_ARGS+=("-future_trade_api_time_zone=$FUTURE_TZ")
fi

append_bool_arg "FUTU_OPEND_PDT_PROTECTION" "-pdt_protection" "${FUTU_OPEND_PDT_PROTECTION:-}" || exit 1
append_bool_arg "FUTU_OPEND_DTCALL_CONFIRMATION" "-dtcall_confirmation" "${FUTU_OPEND_DTCALL_CONFIRMATION:-}" || exit 1

if [ -n "${FUTU_OPEND_WEBSOCKET_PRIVATE_KEY:-}" ] || [ -n "${FUTU_OPEND_WEBSOCKET_CERT:-}" ]; then
  if [ -z "${FUTU_OPEND_WEBSOCKET_PRIVATE_KEY:-}" ] || [ -z "${FUTU_OPEND_WEBSOCKET_CERT:-}" ]; then
    echo "ERROR: FUTU_OPEND_WEBSOCKET_PRIVATE_KEY and FUTU_OPEND_WEBSOCKET_CERT must both be set together." >&2
    exit 1
  fi
  check_no_newlines "FUTU_OPEND_WEBSOCKET_PRIVATE_KEY" "$FUTU_OPEND_WEBSOCKET_PRIVATE_KEY" || exit 1
  check_no_newlines "FUTU_OPEND_WEBSOCKET_CERT" "$FUTU_OPEND_WEBSOCKET_CERT" || exit 1
  if [ -z "${FUTU_OPEND_WEBSOCKET_PORT:-}" ]; then
    echo "WARNING: WebSocket TLS cert/key set without FUTU_OPEND_WEBSOCKET_PORT; WebSocket remains disabled." >&2
  fi
  FUTU_OPEND_ARGS+=("-websocket_private_key=$FUTU_OPEND_WEBSOCKET_PRIVATE_KEY" "-websocket_cert=$FUTU_OPEND_WEBSOCKET_CERT")
fi

if [ -n "${FUTU_OPEND_WEBSOCKET_KEY_MD5:-}" ]; then
  if [[ ! $FUTU_OPEND_WEBSOCKET_KEY_MD5 =~ ^[0-9a-fA-F]{32}$ ]]; then
    echo "ERROR: invalid FUTU_OPEND_WEBSOCKET_KEY_MD5 (expected 32 hexadecimal characters)" >&2
    exit 1
  fi
  if [ -z "${FUTU_OPEND_WEBSOCKET_PORT:-}" ]; then
    echo "WARNING: FUTU_OPEND_WEBSOCKET_KEY_MD5 set without FUTU_OPEND_WEBSOCKET_PORT; WebSocket remains disabled." >&2
  fi
fi

# shellcheck disable=SC2153  # FUTU_ACCOUNT_ID is set externally (env var, not a typo of FUTU_ACCOUNT_PWD)
echo "FUTU_ACCOUNT_ID: ${FUTU_ACCOUNT_ID:-}"
echo "FUTU_OPEND_RSA_FILE_PATH: $FUTU_OPEND_RSA_FILE_PATH"
echo "FUTU_OPEND_IP: $FUTU_OPEND_IP"
echo "FUTU_OPEND_LOGIN_BY_REMEMBER: $LOGIN_BY_REMEMBER"

echo "Copy and configure FutuOpenD.xml"

cp "$FUTU_OPEND_XML_SRC" "$FUTU_OPEND_XML_PATH"

sed -i "s|<ip>.*<\/ip>|<ip>$FUTU_OPEND_IP</ip>|" "$FUTU_OPEND_XML_PATH"
sed -i "s|<api_port>.*<\/api_port>|<api_port>${FUTU_OPEND_PORT:-}</api_port>|" "$FUTU_OPEND_XML_PATH"
# telnet_ip mirrors the API ip — under host networking, the shipped default
# `futu-opend` doesn't resolve and telnet fails to bind silently.
sed -i "s|<telnet_ip>.*<\/telnet_ip>|<telnet_ip>$FUTU_OPEND_IP</telnet_ip>|" "$FUTU_OPEND_XML_PATH"
sed -i "s|<login_account>.*<\/login_account>|<login_account>${FUTU_ACCOUNT_ID:-}</login_account>|" "$FUTU_OPEND_XML_PATH"
if [ -n "${FUTU_ACCOUNT_PWD_MD5:-}" ]; then
  sed -i "s|<login_pwd_md5>.*<\/login_pwd_md5>|<login_pwd_md5>$FUTU_ACCOUNT_PWD_MD5</login_pwd_md5>|" "$FUTU_OPEND_XML_PATH"
else
  sed -i "s|<login_pwd_md5>.*<\/login_pwd_md5>|<!-- <login_pwd_md5></login_pwd_md5> -->|" "$FUTU_OPEND_XML_PATH"
fi
sed -i "s|<rsa_private_key>.*<\/rsa_private_key>|<rsa_private_key>$FUTU_OPEND_RSA_FILE_PATH</rsa_private_key>|" "$FUTU_OPEND_XML_PATH"

if [ -n "${FUTU_OPEND_TELNET_PORT:-}" ]; then
  sed -i "s|###FUTU_OPEND_TELNET_PORT###|$FUTU_OPEND_TELNET_PORT|" "$FUTU_OPEND_XML_PATH"
else
  sed -i "s|<telnet_port>.*<\/telnet_port>|<!-- <telnet_port>22222</telnet_port> -->|" "$FUTU_OPEND_XML_PATH"
fi

if [ -n "${FUTU_OPEND_WEBSOCKET_PORT:-}" ]; then
  FUTU_OPEND_WEBSOCKET_IP=${FUTU_OPEND_WEBSOCKET_IP:-0.0.0.0}
  sed -i "s|<!-- <websocket_ip>.*</websocket_ip> -->|<websocket_ip>$FUTU_OPEND_WEBSOCKET_IP</websocket_ip>|" "$FUTU_OPEND_XML_PATH"
  sed -i "s|<!-- <websocket_port>.*</websocket_port> -->|<websocket_port>$FUTU_OPEND_WEBSOCKET_PORT</websocket_port>|" "$FUTU_OPEND_XML_PATH"
  grep -q "<websocket_port>$FUTU_OPEND_WEBSOCKET_PORT</websocket_port>" "$FUTU_OPEND_XML_PATH" || {
    echo "ERROR: failed to enable websocket in $FUTU_OPEND_XML_PATH" >&2
    exit 1
  }
fi

if [ -n "${FUTU_OPEND_WEBSOCKET_KEY_MD5:-}" ]; then
  sed -i "s|<!-- <websocket_key_md5>.*</websocket_key_md5> -->|<websocket_key_md5>$FUTU_OPEND_WEBSOCKET_KEY_MD5</websocket_key_md5>|" "$FUTU_OPEND_XML_PATH"
  grep -q "<websocket_key_md5>$FUTU_OPEND_WEBSOCKET_KEY_MD5</websocket_key_md5>" "$FUTU_OPEND_XML_PATH" || {
    echo "ERROR: failed to configure websocket_key_md5 in $FUTU_OPEND_XML_PATH" >&2
    exit 1
  }
fi

exec "$FUTU_OPEND_BIN" "${FUTU_OPEND_ARGS[@]}"
