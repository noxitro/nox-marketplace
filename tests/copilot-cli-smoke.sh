#!/usr/bin/env bash
# Install this marketplace into a scratch Copilot CLI home and check, in the real interactive
# CLI, that the m365 extension loads, that its commands answer, and that doing so used no
# model at all (zero requests and zero AI credits in the CLI's own usage report). It also
# installs independent-review and checks that /env lists its agent.
#
#   tests/copilot-cli-smoke.sh            uses `copilot` from PATH
#   COPILOT_BIN=/path/to/copilot tests/copilot-cli-smoke.sh
#
# Needs tmux. Runs without signing in: nothing here may need the model.

set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
copilot=${COPILOT_BIN:-copilot}
work=$(mktemp -d)
export COPILOT_HOME="$work/home"
# The CLI must not find a credential: a signed-in run could hide a model call.
unset GH_TOKEN GITHUB_TOKEN COPILOT_GITHUB_TOKEN
sock="m365-smoke-$$"

tm() { tmux -L "$sock" "$@"; }
cleanup() {
  tm kill-server 2>/dev/null || true
  # The CLI can still be writing its logs; what is left there is no reason to fail.
  rm -rf "$work" || true
}
trap cleanup EXIT

screen() { tm capture-pane -t cli -p -S -400 2>/dev/null || true; }
fail() {
  echo "FAIL: $*"
  echo "----- screen -----"
  screen
  echo "----- logs -----"
  tail -n 40 "$COPILOT_HOME"/logs/*.log 2>/dev/null || true
  exit 1
}
# Type a command, then press Enter separately: an Enter that arrives with the text can be
# taken by the input box's completion list instead of submitting.
run() {
  tm send-keys -t cli -l -- "$1"
  sleep 1
  tm send-keys -t cli Enter
}

echo "== $("$copilot" --version | head -n 1)"

echo "== install from the marketplace"
"$copilot" plugin marketplace add "$repo"
"$copilot" plugin install m365@nox-marketplace
"$copilot" plugin list | grep -F 'm365@nox-marketplace' || fail 'm365 is not in the plugin list'
"$copilot" plugin install independent-review@nox-marketplace
"$copilot" plugin list | grep -F 'independent-review@nox-marketplace' || fail 'independent-review is not in the plugin list'

mkdir -p "$work/project"
git -C "$work/project" init -q

echo "== start the interactive CLI"
tm new-session -d -s cli -x 200 -y 100 \
  "cd '$work/project' && M365_COPILOT_BROWSER=0 '$copilot' --experimental --no-auto-update --usage-output-file '$work/usage.json'; sleep 600"

# A new folder asks for trust before extensions load. The first choice trusts it for this run.
end=$((SECONDS + 90))
until screen | grep -qF 'Do you trust'; do
  ((SECONDS < end)) || fail 'the folder trust prompt did not appear'
  sleep 1
done
tm send-keys -t cli Enter

echo "== wait for the extension"
# The CLI asks before it launches an extension. The first choice allows this run only, and is
# given once, to this extension and no other.
launch='Launch extension "plugin:m365:m365"?'
asked=
end=$((SECONDS + 90))
until grep -lF 'm365/extension.mjs' "$COPILOT_HOME"/logs/*.log 2>/dev/null | xargs -r grep -qF '=== ready ==='; do
  if [[ -z "$asked" ]] && screen | grep -qF "$launch" && screen | grep -qE '❯ 1\. Yes *│?$'; then
    asked=1
    tm send-keys -t cli Enter
  fi
  ((SECONDS < end)) || fail 'the m365 extension did not report ready'
  sleep 1
done

echo "== /m365 opens the screen"
# A CLI with canvases opens the screen as one. Without a desktop it shows a link instead, with
# the address inside the link and not on the screen (hence -e). A CLI without canvases leaves it
# to the extension, which prints the address (there is no browser: M365_COPILOT_BROWSER=0).
screen_url() {
  tm capture-pane -t cli -p -e -J -S -400 2>/dev/null | tr -d '\n' |
    grep -oE 'http://127\.0\.0\.1:[0-9]+/m365/[A-Za-z0-9_-]+/' | head -n 1 || true
}
run '/m365 smoke-test-question'
url=
end=$((SECONDS + 30))
until [[ -n "$url" ]]; do
  ((SECONDS < end)) || fail '/m365 gave no address of the screen'
  sleep 1
  url=$(screen_url)
done

echo "== the screen answers, and shows what would be sent"
curl -fsS "$url" | grep -qF '<textarea id="question"' || fail 'the screen page did not load'
curl -fsS -H 'Content-Type: application/json' -d '{"question":"smoke-test-question","plain":true}' "${url}api/preview" |
  grep -qF 'smoke-test-question' || fail 'the preview did not come back'

echo "== /env lists the independent-reviewer agent"
run '/env'
end=$((SECONDS + 30))
until screen | grep -qF 'independent-reviewer'; do
  ((SECONDS < end)) || fail '/env does not list the independent-reviewer agent'
  sleep 1
done

echo "== exit and read the usage report"
run '/exit'
end=$((SECONDS + 60))
until [[ -s "$work/usage.json" ]]; do
  ((SECONDS < end)) || fail 'no usage report was written'
  sleep 1
done
node -e '
  const u = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const used = { requests: u.totalUserRequests, premiumRequests: u.totalPremiumRequestCost, nanoAiu: u.totalNanoAiu }
  console.log("usage:", JSON.stringify(used))
  if (Object.values(used).some((v) => v !== 0)) { console.error("FAIL: the commands used the model"); process.exit(1) }
' "$work/usage.json"

echo "OK"
