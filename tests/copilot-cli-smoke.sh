#!/usr/bin/env bash
# Install this marketplace into a scratch Copilot CLI home and check, in the real interactive
# CLI, that the m365 extension loads, that its commands answer, and that doing so used no
# model at all (zero requests and zero AI credits in the CLI's own usage report). It also
# installs independent-review and checks that its agent starts.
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
model= # the process standing in for the model, while it runs

tm() { tmux -L "$sock" "$@"; }
cleanup() {
  tm kill-server 2>/dev/null || true
  [[ -z "$model" ]] || kill "$model" 2>/dev/null || true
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

echo "== the independent-reviewer agent starts"
# /env lists custom agents only when signed in, so start the agent instead. Offline, with a
# server of our own in place of the model: it answers "agent-loaded" only when the request
# carries the text of the agent's definition.
marker='あなたは独立レビューの担当です'
grep -qF "$marker" "$repo/copilot-plugins/independent-review/agents/independent-reviewer.agent.md" ||
  fail 'the agent definition no longer has the text this test looks for'
node -e '
  const [portFile, marker] = process.argv.slice(1)
  const server = require("node:http").createServer((req, res) => {
    let body = ""
    req.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => {
      let q = {}
      try { q = JSON.parse(body) } catch {}
      const content = JSON.stringify(q.messages ?? "").includes(marker) ? "agent-loaded" : "agent-missing"
      const base = { id: "x", created: 1, model: "stub" }
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      if (!q.stream) {
        res.writeHead(200, { "content-type": "application/json" })
        const message = { role: "assistant", content }
        return res.end(JSON.stringify({ ...base, object: "chat.completion", usage, choices: [{ index: 0, message, finish_reason: "stop" }] }))
      }
      const chunk = (delta, finish_reason, more) =>
        "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...more }) + "\n\n"
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(chunk({ role: "assistant", content }, null) + chunk({}, "stop", { usage }) + "data: [DONE]\n\n")
    })
  })
  server.listen(0, "127.0.0.1", () => require("node:fs").writeFileSync(portFile, String(server.address().port)))
' "$work/port" "$marker" &
model=$!
end=$((SECONDS + 10))
until [[ -s "$work/port" ]]; do
  ((SECONDS < end)) || fail 'the stand-in for the model did not start'
  sleep 0.2
done
answer=$(cd "$work/project" && COPILOT_OFFLINE=true COPILOT_MODEL=stub \
  COPILOT_PROVIDER_BASE_URL="http://127.0.0.1:$(<"$work/port")/v1" \
  timeout 60 "$copilot" --no-auto-update --agent independent-review:independent-reviewer --prompt hello 2>&1) || true
kill "$model" 2>/dev/null || true
model=
grep -qF 'agent-loaded' <<<"$answer" || { echo "$answer"; fail 'the independent-reviewer agent did not start'; }

echo "OK"
