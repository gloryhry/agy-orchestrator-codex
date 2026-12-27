'use strict';

// SSH hosts run Lab's own patched Linux server, uploaded from this computer,
// under Lab's own directories: the original app's SSH install and its
// ~/.gemini (and the Google account signed in there) stay untouched.

const fs = require('node:fs');
const { bundledLinuxServer } = require('./linux-server.cjs');
const { CLOUD_HOST, FOREIGN_STATUS, ALIAS_STATUS, UNKNOWN_STATUS, UNAVAILABLE_STATUS } = require('./ssh-proxy.cjs');
const { reviewIntervalEnvValue } = require('./orchestrator-review.cjs');
const { LINK_SCRIPT } = require('./wsl.cjs');

const INSTALL_ROOT = '.agy-lab-hub-server';
const GEMINI_DIR = '.agy-lab/gemini';
// Never fetched: the bootstrap is patched to always ask for an upload, and
// upload() reads the bundled file for these instead.
const UPLOAD_URL = 'https://agy-lab.invalid/language_server-linux-';
const MISSING_SERVER = {
  x64: '此 Lab 构建未包含 Linux x64 语言服务，不能连接 x64 SSH 主机，请在构建时加上 --linux-server。',
  arm64: '此 Lab 构建未包含 Linux arm64 语言服务，不能连接 arm64 SSH 主机，请在构建时加上 --linux-server-arm64。',
};

// Part of the install directory name, so a rebuilt patch for the same release
// is uploaded again instead of reusing the host's older copy.
function serverTag(arch = 'x64') {
  const server = bundledLinuxServer(arch);
  return server ? server.sha256.slice(0, 12) : 'missing';
}

function artifacts(version) {
  return {
    version,
    x64: { url: `${UPLOAD_URL}x64` },
    arm64: { url: `${UPLOAD_URL}arm64` },
  };
}

// The local file to upload for `url`, or the reason there is none.
function uploadSource(url) {
  let arch;
  if (url === `${UPLOAD_URL}x64`) arch = 'x64';
  else if (url === `${UPLOAD_URL}arm64`) arch = 'arm64';
  else return { error: `Unexpected server URL: ${url}` };
  const server = bundledLinuxServer(arch);
  if (!server) return { error: MISSING_SERVER[arch] };
  return { stream: () => fs.createReadStream(server.path) };
}

// Run by the bootstrap before it starts a server; failures only cost sharing.
const SHARE_SCRIPT = `(
  set +u
  ${LINK_SCRIPT}
) </dev/null >/dev/null 2>&1 || :`;

// Shell assignments of one connection's forward (ssh-proxy.cjs prepare()) for
// the bootstrap; empty values when there is none. The token goes to the host in
// the script (ssh's stdin), never in an argument.
function bootstrapVars(lab, reviewInterval) {
  const values = {
    agy_lab_port: lab ? String(lab.port) : '',
    agy_lab_tok: lab?.offer ? lab.token : '',
    agy_lab_chk_path: lab ? lab.check.path : '',
    agy_lab_chk: lab ? lab.check.value : '',
    agy_lab_marker: lab ? lab.marker : '',
    agy_lab_review_interval: reviewIntervalEnvValue(reviewInterval),
  };
  return Object.entries(values).map(([name, value]) => {
    if (!/^[A-Za-z0-9/._-]*$/.test(value)) throw new Error(`Invalid ${name} for the SSH bootstrap`);
    return `  ${name}='${value}'`;
  }).join('\n');
}

// Sets agy_lab_ok=1 once the forwarded port answers this connection's one-time
// check (so it reaches this computer's gate, not another user's listener). Else
// a listener of another user on the port is reported: it may be after the token.
const FORWARD_FUNCTIONS = String.raw`agy_lab_forward() {
  agy_lab_ok=
  agy_lab_foreign=
  agy_lab_nocheck=
  [ -n "$agy_lab_port" ] || return 0
  if command -v curl >/dev/null 2>&1; then
    agy_lab_tool=curl
  elif command -v wget >/dev/null 2>&1; then
    case $(wget --help 2>&1 </dev/null) in
      *--no-proxy*) agy_lab_tool=wget ;;
      *) agy_lab_nocheck=1; return 0 ;;
    esac
  else
    agy_lab_nocheck=1
    return 0
  fi
  agy_lab_u="http://127.0.0.1:$agy_lab_port$agy_lab_chk_path"
  agy_lab_i=0
  while [ "$agy_lab_i" -lt 5 ]; do
    if [ "$agy_lab_tool" = curl ]; then
      agy_lab_r=$(curl -fsS --max-time 2 --noproxy '*' "$agy_lab_u" 2>/dev/null </dev/null) || agy_lab_r=
    else
      agy_lab_r=$(wget -q -T 2 -t 1 --no-proxy -O - "$agy_lab_u" 2>/dev/null </dev/null) || agy_lab_r=
    fi
    if [ "$agy_lab_r" = "$agy_lab_chk" ]; then
      agy_lab_ok=1
      return 0
    fi
    agy_lab_i=$((agy_lab_i + 1))
    [ "$agy_lab_i" -lt 5 ] && sleep 1
  done
  agy_lab_hex=$(printf '%04X' "$agy_lab_port")
  agy_lab_uid=$(awk -v p=":$agy_lab_hex" '$2 ~ (p "$") && $4 == "0A" { print $8; exit }' \
    /proc/net/tcp /proc/net/tcp6 2>/dev/null </dev/null) || agy_lab_uid=
  if [ -n "$agy_lab_uid" ] && [ "$agy_lab_uid" != "$(id -u)" ]; then
    agy_lab_foreign=1
    agy_emit STATUS ${FOREIGN_STATUS}
  fi
  return 0
}

# A non-secret marker names the forward the running LS was started with.
agy_lab_attached() {
  case " $agy_c " in *" --cloud_code_endpoint http://${CLOUD_HOST} "*) ;; *) return 0 ;; esac
  agy_lab_mf=$agy_disc.agy-lab-forward
  agy_lab_instance= agy_lab_oldport= agy_lab_owner=
  agy_holder "$agy_dpid"
  if [ -O "$agy_lab_mf" ] &&
     { IFS='|' read -r agy_lab_instance agy_lab_oldport agy_lab_owner <"$agy_lab_mf"; } 2>/dev/null &&
     [ "$agy_lab_instance" = "$agy_h" ] &&
     [ -n "$agy_lab_oldport" ] && [ -n "$agy_lab_owner" ]; then
    if [ "$agy_lab_oldport" = "$agy_lab_port" ] && [ "$agy_lab_owner" = "$agy_lab_marker" ]; then
      if [ "${'$'}{agy_lab_ok:-}" != 1 ] && [ "${'$'}{agy_lab_foreign:-}" != 1 ] && [ "${'$'}{agy_lab_nocheck:-}" != 1 ]; then
        agy_emit STATUS ${UNAVAILABLE_STATUS}
        exit 1
      fi
      return 0
    fi
    agy_emit STATUS "${ALIAS_STATUS}$agy_lab_oldport:$agy_lab_owner"
    return 0
  fi
  agy_emit STATUS ${UNKNOWN_STATUS}
}

agy_lab_mark() {
  [ "$agy_lab_ok" = 1 ] && [ -n "$agy_lab_tok" ] && [ -n "$agy_lab_marker" ] || return 0
  agy_holder "$agy_lspid"
  case $agy_h in ''|*' ') return 0 ;; esac
  agy_lab_mf=$agy_disc.agy-lab-forward
  { printf '%s|%s|%s\n' "$agy_h" "$agy_lab_port" "$agy_lab_marker" >"$agy_lab_mf.$$" &&
    mv -f "$agy_lab_mf.$$" "$agy_lab_mf"; } 2>/dev/null || rm -f "$agy_lab_mf.$$" 2>/dev/null
}
`;

// In agy_exec_ls: a server started over a checked forward sends Cloud Code to
// this computer's proxy. Only http:// goes through HTTP_PROXY (Go skips it for
// localhost), and the gate passes only CLOUD_HOST. Commands the agents run
// inherit it: uppercase only, which curl, wget and apt ignore (Go and Python
// tools still read it).
const EXEC_PROXY = String.raw`  if [ -n "${'$'}{agy_lab_review_interval:-}" ]; then
    AGY_LAB_REVIEW_INTERVAL="$agy_lab_review_interval"
    export AGY_LAB_REVIEW_INTERVAL
  else
    unset AGY_LAB_REVIEW_INTERVAL
  fi
  if [ "$agy_lab_ok" = 1 ] && [ -n "$agy_lab_tok" ]; then
    HTTP_PROXY="http://lab:$agy_lab_tok@127.0.0.1:$agy_lab_port"
    export HTTP_PROXY
    set -- "$@" --cloud_code_endpoint http://${CLOUD_HOST}
  fi`;

module.exports = {
  INSTALL_ROOT,
  FORWARD_FUNCTIONS,
  EXEC_PROXY,
  bootstrapVars,
  GEMINI_DIR,
  SHARE_SCRIPT,
  artifacts,
  serverTag,
  uploadSource,
};
