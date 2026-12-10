"""Exercise the shipped Pi extension over real RPC and SDK child sessions.

The Plan UI is the only approval path: a read-only parent turn produces the
machine-readable plan, the extension opens its Execute/Continue/Cancel selector,
and the matrix answers that selector over RPC. Child roles run against local
scripted OpenAI-compatible routes, so every outbound request can be checked for
its tool allowlist and for the exact contract/candidate it carries.

Scenarios:
  advisory  clean single step, reviewer approves with minor/nit advisories
  repair    blocking finding, real fix in a fresh fixer session, fresh review
  finalfix  a blocking final combined review invokes the fixer with a null step
  check     reviewer approves but the mandatory operator check fails
  cancel    Cancel leaves the working tree, index and Plan mode untouched
  abort     Esc dismisses the selector and a late Execute dispatches nothing
  plain     non-Git directory is refused without indexing or launching agents
  dirty     staged, unstaged and untracked changes are refused and untouched
  skip      a lower-priority unreadable CLAUDE.md does not disturb policy
  block     an unreadable applicable AGENTS.md fails closed before a run
"""
import http.server
import json
import os
import pathlib
import re
import shlex
import subprocess
import sys
import tempfile
import threading
import time

RUNTIME = pathlib.Path(os.environ["PI_RUNTIME"]).resolve()
PLUGIN = pathlib.Path(__file__).resolve().parent.parent

# role -> (provider, model); the parent model does the planning itself.
ROLES = {
    "orchestrator": ("routing", "sol-route"),
    "worker": ("building", "flash-test"),
    "fixer": ("fixing", "flash-fix"),
    "reviewer": ("reviewing", "sol-review"),
}
PARENT = ("planning", "astra-test")
MARKERS = ("FIXTURE_WORKER_TRANSCRIPT", "FIXTURE_FIXER_TRANSCRIPT", "FIXTURE_RAW_CHECK_LOG")
PROJECT_RULE = "FIXTURE_PROJECT_RULE"
PROJECT_RULE_CHANGED = "FIXTURE_PROJECT_RULE_CHANGED"
GLOBAL_RULE = "FIXTURE_GLOBAL_RULE"
# Candidate-owned prompt files sit in the snapshot stage. A child loader that
# merely disables context files still discovers these; both must be suppressed.
CANDIDATE_SYSTEM_RULE = "FIXTURE_CANDIDATE_SYSTEM_RULE"
CANDIDATE_APPEND_RULE = "FIXTURE_CANDIDATE_APPEND_RULE"
TASK = "Make fixture.txt contain correct followed by a newline"
ACCEPTANCE = "fixture.txt contains correct followed by a newline"
CHOICES = (
    "Execute plan with the review relay",
    "Continue planning",
    "Cancel and leave Plan mode",
)
PLAN_TEXT = (
    "Read-only investigation complete. The single change is scoped to fixture.txt.\n\n"
    "```relay-plan\n"
    + json.dumps(
        {
            "steps": [
                {
                    "id": "S1",
                    "title": "Set expected output",
                    "scope": "fixture.txt",
                    "acceptance": [ACCEPTANCE],
                    "dependsOn": [],
                }
            ]
        }
    )
    + "\n```"
)
TREE = re.compile(r"Current working tree ID \(exact\): ([a-f0-9]{40,64})")


class AiFixture(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            delta = self.server.reply(self.path, req)
        except (AssertionError, KeyError, ValueError) as exc:
            self.server.errors.append(repr(exc))
            delta = {"content": "Fixture assertion failed"}
        finish = "tool_calls" if "tool_calls" in delta else "stop"

        def chunk(body, finish_reason=None):
            return {
                "id": "chat-fixture",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": req["model"],
                "choices": [{"index": 0, "delta": body, "finish_reason": finish_reason}],
            }

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for frame in (chunk({"role": "assistant", **delta}), chunk({}, finish)):
            self.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def scenario(mode):
    if mode in ("skip", "block") and hasattr(os, "geteuid") and os.geteuid() == 0:
        print("SKIP", mode, "(root can read mode-000 instruction files)")
        return
    seen, reviews, writes = [], [], set()

    def reply(path, req):
        model, history = req["model"], json.dumps(req["messages"])
        seen.append((path, model))
        tools = {item["function"]["name"] for item in req.get("tools", [])}

        def answer(obj):
            return {"content": json.dumps(obj)}

        if model == "astra-test":
            # The parent model plans read-only inside the extension's Plan mode.
            assert tools <= {"read", "grep", "find", "ls"}, tools
            assert not {"bash", "edit", "write", "powershell"} & tools, tools
            assert "REVIEW RELAY PLAN MODE ACTIVE" in history, "Plan contract missing"
            assert "```relay-plan" in history, "plan format instructions missing"
            assert mode != "block", "unreadable rules must block before the planner request"
            assert PROJECT_RULE in history and GLOBAL_RULE in history
            return {"content": PLAN_TEXT}

        if model == "sol-route":
            # Tool-free brief author; it never sees the diff or role transcripts.
            assert not tools, tools
            assert "diff --git" not in history
            assert not any(marker in history for marker in MARKERS)
            assert TASK in history, "task missing from brief"
            assert "fixture.txt" in history
            assert TREE.search(history), "exact candidate tree missing from brief"
            assert PROJECT_RULE in history and GLOBAL_RULE in history
            assert PROJECT_RULE_CHANGED not in history
            assert CANDIDATE_SYSTEM_RULE not in history and CANDIDATE_APPEND_RULE not in history
            repair = "Open blockers" in history
            if repair:
                assert mode in ("repair", "finalfix"), "unexpected repair brief in " + mode
                if "Final candidate." in history:
                    # Final-candidate repair: the immutable contracts come from
                    # the implementation's `steps` argument, not the brief.
                    assert mode == "finalfix"
                else:
                    assert ACCEPTANCE in history
            else:
                assert ACCEPTANCE in history
            directive = {
                "action": "proceed",
                "objective": "Repair exact output" if repair else "Implement exact output",
                "approach": ["Replace fixture value"],
                "guardrails": ["Do not edit another file"],
                "verification": ["Read the newline-terminated value"],
            }
            if repair:
                directive["findingIds"] = ["F1"]
            return answer(directive)

        if model in ("flash-test", "flash-fix"):
            # Workers get edit/write without any shell.
            assert tools <= {"read", "edit", "write", "grep", "find", "ls"}, tools
            assert "write" in tools and "edit" in tools, tools
            assert not {"bash", "powershell"} & tools, tools
            assert TASK in history
            assert ACCEPTANCE in history
            assert TREE.search(history), "exact candidate tree missing from worker prompt"
            assert PROJECT_RULE in history and GLOBAL_RULE in history
            assert PROJECT_RULE_CHANGED not in history
            assert CANDIDATE_SYSTEM_RULE not in history and CANDIDATE_APPEND_RULE not in history
            if model == "flash-fix":
                assert "one deliberate regression" in history
                assert "Restore correct output" in history
                assert ("Approved plan for the final candidate" if mode == "finalfix" else "Approved step contract") in history
            if model not in writes:
                assert MARKERS[0] not in history
                assert (
                    "Repair exact output" if model == "flash-fix" else "Implement exact output"
                ) in history
                writes.add(model)
                content = (
                    "correct\n"
                    if model == "flash-fix" or mode in ("advisory", "skip", "cancel", "plain")
                    else "defective\n"
                )
                return {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call_" + model,
                            "type": "function",
                            "function": {
                                "name": "write",
                                "arguments": json.dumps({"path": "fixture.txt", "content": content}),
                            },
                        }
                    ]
                }
            return {"content": MARKERS[1] if model == "flash-fix" else MARKERS[0]}

        if model == "sol-review":
            # Reviewers are read-only and see only the cumulative diff.
            assert tools <= {"read", "grep", "find", "ls"}, tools
            assert not {"bash", "edit", "write", "powershell"} & tools, tools
            assert not any(marker in history for marker in MARKERS)
            assert "diff --git a/fixture.txt b/fixture.txt" in history
            assert TASK in history and ACCEPTANCE in history
            # Captured instruction provenance applies to the reviewer too, and
            # no candidate-owned system/append prompt may reach it.
            assert PROJECT_RULE in history and GLOBAL_RULE in history
            assert PROJECT_RULE_CHANGED not in history
            assert CANDIDATE_SYSTEM_RULE not in history and CANDIDATE_APPEND_RULE not in history
            assert "one deliberate regression" not in history
            index = len(reviews)
            reviews.append(history)
            expected = {
                "advisory": ["+correct", "+correct"],
                "skip": ["+correct", "+correct"],
                "plain": ["+correct", "+correct"],
                "repair": ["+defective", "+correct", "+correct"],
                "finalfix": ["+defective", "+defective", "+correct"],
                "check": ["+defective", "+defective"],
                "cancel": [],
            }[mode][index]
            assert expected in history, ("review saw the wrong candidate", mode, index)
            blocking = (mode == "repair" and index == 0) or (mode == "finalfix" and index == 1)
            if blocking:
                return answer(
                    {
                        "verdict": "changes_requested",
                        "findings": [
                            {
                                "severity": "blocking",
                                "file": "fixture.txt",
                                "summary": "one deliberate regression",
                                "instruction": "Restore correct output",
                            }
                        ],
                    }
                )
            return answer(
                {
                    "verdict": "approve",
                    "findings": [
                        {"severity": severity, "file": "fixture.txt", "summary": "Optional " + severity}
                        for severity in ("minor", "nit")
                    ],
                }
            )
        raise ValueError("unexpected model " + model)

    with tempfile.TemporaryDirectory() as td, http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0), AiFixture
    ) as ai:
        ai.reply = reply
        ai.errors = []
        thread = threading.Thread(target=ai.serve_forever, daemon=True)
        thread.start()
        try:
            run_scenario(mode, ai, pathlib.Path(td).resolve(), seen, reviews)
        finally:
            ai.shutdown()
            thread.join()


def run_scenario(mode, ai, root, seen, reviews):
    project = root / "project"
    project.mkdir()
    home = root / "home"
    home.mkdir()
    agent = root / "agent"
    agent.mkdir()
    checks_log = root / "checks.log"
    env = {key: os.environ[key] for key in ("PATH", "LANG", "TMPDIR") if key in os.environ}
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_CACHE_HOME=str(home / "cache"),
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL="/dev/null",
    )

    (project / "fixture.txt").write_text("original\n")
    (project / "staged.txt").write_text("base\n")
    (project / "dirty.txt").write_text("base\n")
    # Candidate-owned prompt files are tracked so they appear in the snapshot
    # stage. With --approve the child loader trusts that stage and would
    # discover them unless systemPromptOverride/appendSystemPromptOverride
    # suppress it.
    (project / ".pi").mkdir()
    (project / ".pi" / "SYSTEM.md").write_text(CANDIDATE_SYSTEM_RULE + "\n")
    (project / ".pi" / "APPEND_SYSTEM.md").write_text(CANDIDATE_APPEND_RULE + "\n")
    if mode != "plain":
        (project / ".gitignore").write_text(".pi/review-relay.json\nAGENTS.md\n")
        git_init(project, env)

    # An ignored project rule must still reach roles from the original cwd; the
    # stage snapshot cannot contain it.
    (project / "AGENTS.md").write_text(PROJECT_RULE + "\n")
    (agent / "AGENTS.md").write_text(GLOBAL_RULE + "\n")
    if mode == "skip":
        # Lower precedence than the global AGENTS.md in the same directory, so
        # Pi selects AGENTS.md even though this file is unreadable. It lives in
        # the agent directory because the workspace snapshot must be able to
        # read every project file; the point is the loader's skip behavior.
        (agent / "CLAUDE.md").write_text("FIXTURE_LOWER_PRIORITY_RULE\n")
        os.chmod(agent / "CLAUDE.md", 0o000)
    elif mode == "block":
        # The applicable project instruction file is unreadable. Pi's loader
        # logs and skips it; the relay must fail closed instead of planning
        # and executing without the operator's policy.
        os.chmod(project / "AGENTS.md", 0o000)

    providers = {
        provider: {
            "api": "openai-completions",
            "baseUrl": f"http://127.0.0.1:{ai.server_port}/{provider}/v1",
            "apiKey": "local-fixture",
            "models": [{"id": model}],
        }
        for provider, model in (*ROLES.values(), PARENT)
    }
    (agent / "models.json").write_text(json.dumps({"providers": providers}))
    options = {
        "roles": {role: {"provider": provider, "model": model} for role, (provider, model) in ROLES.items()},
        "maxFixRounds": 0 if mode == "check" else 2,
        "maxParallel": 1,
        "checks": [
            {
                "name": "acceptance",
                "command": "printf 'FIXTURE_RAW_CHECK_LOG\\n' >> "
                + shlex.quote(str(checks_log))
                + ("; false" if mode == "check" else "; test -s fixture.txt"),
            }
        ],
    }
    (project / ".pi/review-relay.json").write_text(json.dumps(options))

    head_before = None
    index_bytes = refs_before = None
    expected_status = set()
    if mode != "plain":
        if mode == "dirty":
            (project / "staged.txt").write_text("staged\n")
            run_git(project, env, "add", "staged.txt")
            (project / "dirty.txt").write_text("dirty\n")
            (project / "untracked.txt").write_text("untracked\n")
            expected_status = {" M dirty.txt", "M  staged.txt", "?? untracked.txt"}
        head_before = git(project, env, "rev-parse", "HEAD")
        assert set(git_lines(project, env, "--no-optional-locks", "status", "--porcelain")) == expected_status
        index_bytes = (project / ".git/index").read_bytes()
        refs_before = git(project, env, "show-ref", "--head")

    refused_at_entry = mode in ("block", "plain", "dirty")
    not_applied = refused_at_entry or mode in ("check", "cancel", "abort")

    manifest = json.loads((PLUGIN / "package.json").read_text())
    extension = PLUGIN / manifest["pi"]["extensions"][0]
    command = [
        RUNTIME / "node_modules/.bin/pi",
        "--mode",
        "rpc",
        "--no-session",
        "--offline",
        "--approve",
        "--no-extensions",
        "--agent-dir",
        agent,
        "--model",
        "/".join(PARENT),
        "-e",
        extension,
    ]
    with (root / "stderr.log").open("w+") as err:
        proc = subprocess.Popen(
            command,
            cwd=project,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err,
            text=True,
            bufsize=1,
        )
        try:
            rpc = Rpc(proc, CHOICES[2] if mode == "cancel" else CHOICES[0], auto_select=mode != "abort")
            assert rpc.request("plan-mode", type="prompt", message="/plan-relay on")["disposition"] == "handled"
            if refused_at_entry:
                reason = {"block": r"cannot execute without project context",
                          "plain": r"git (?:repository|work(?:ing)?[ -]?tree)",
                          "dirty": r"uncommitted|dirty|\bclean Git worktree\b|not clean"}[mode]
                rpc.wait_for(
                    lambda: any(re.search(reason, text, re.I) for text in rpc.notifications),
                    "fail-closed Plan entry receipt",
                )
                assert rpc.request("plan", type="prompt", message=TASK)["disposition"] == "handled"
            else:
                # Change the ignored rule after entry: roles still use the captured policy.
                (project / "AGENTS.md").write_text(PROJECT_RULE_CHANGED + "\n")
                rpc.request("plan", type="prompt", message=TASK)
                if mode == "abort":
                    # Hold the selector open, abort the active turn, then deliver a
                    # late Execute response. The abort must dismiss the pending RPC
                    # request and revoke the approval.
                    rpc.wait_for(lambda: len(rpc.selects) >= 1, "plan selector")
                    rpc.request("abort", type="abort")
                    rpc.answer_select(CHOICES[0])
                    rpc.wait_for(
                        lambda: any("approval cancelled by abort" in text for text in rpc.notifications),
                        "abort receipt",
                    )
                elif mode == "cancel":
                    rpc.wait_for(lambda: any("plan discarded" in text for text in rpc.notifications), "cancel receipt")
                elif mode == "check":
                    rpc.wait_for(lambda: any("fix_exhausted" in text for text in rpc.notifications), "check gate")
                else:
                    rpc.wait_for(lambda: any("relay: approved" in text for text in rpc.notifications), "approval")
            assert not ai.errors, ai.errors

            # The selector offered exactly the explicit Plan choices.
            if refused_at_entry:
                assert len(rpc.selects) == 0, rpc.selects
            else:
                assert len(rpc.selects) == 1, rpc.selects
                assert tuple(rpc.selects[0]["options"]) == CHOICES, rpc.selects[0]["options"]

            models = {model for _, model in seen}
            expected = set() if refused_at_entry else {PARENT[1]}
            if not refused_at_entry and mode not in ("cancel", "abort"):
                expected |= {model for _, model in ROLES.values()}
            if mode not in ("repair", "finalfix"):
                expected.discard("flash-fix")
            assert models == expected, (models, expected)
            review_count = {
                "advisory": 2,
                "skip": 2,
                "plain": 0,
                "dirty": 0,
                "repair": 3,
                "finalfix": 3,
                "check": 2,
                "cancel": 0,
                "abort": 0,
                "block": 0,
            }[mode]
            assert len(reviews) == review_count, (len(reviews), review_count)

            # Only the approved candidate reaches the working tree.
            expected_fixture = "original\n" if not_applied else "correct\n"
            assert (project / "fixture.txt").read_text() == expected_fixture
            check_runs = checks_log.read_text().count("FIXTURE_RAW_CHECK_LOG") if checks_log.exists() else 0
            expected_checks = 0 if refused_at_entry or mode in ("cancel", "abort") else (2 if mode == "finalfix" else 1)
            assert check_runs == expected_checks, (check_runs, expected_checks)

            messages = json.dumps(rpc.request("messages", type="get_messages")["messages"])
            receipts = "\n".join(rpc.notifications)
            for marker in MARKERS:
                assert marker not in messages, "child output leaked into parent context"
                assert marker not in receipts, "raw check/fixture output leaked into a receipt"
            assert "diff --git" not in messages, "diff leaked into parent context"

            if not_applied:
                assert "relay: approved" not in receipts
                assert (project / "fixture.txt").read_text() == "original\n"
                if mode == "abort":
                    assert "approval cancelled by abort" in receipts, receipts
            else:
                assert all(text in receipts for text in ("relay: approved", "Optional minor", "Optional nit")), receipts

            if mode != "plain":
                if not_applied:
                    assert git(project, env, "rev-parse", "HEAD") == head_before
                    assert (project / ".git/index").read_bytes() == index_bytes
                    assert git(project, env, "show-ref", "--head") == refs_before
                else:
                    assert git(project, env, "rev-parse", "HEAD^") == head_before
                    assert git(project, env, "symbolic-ref", "HEAD") == "refs/heads/main"
                    assert git(project, env, "show", "HEAD:fixture.txt") == "correct"
                    assert git(project, env, "diff", "--name-only", "HEAD^", "HEAD") == "fixture.txt"
                if mode == "dirty":
                    assert (project / "staged.txt").read_text() == "staged\n"
                    assert (project / "dirty.txt").read_text() == "dirty\n"
                    assert (project / "untracked.txt").read_text() == "untracked\n"
                actual_status = set(git_lines(project, env, "--no-optional-locks", "status", "--porcelain"))
                assert actual_status == expected_status, (actual_status, expected_status)
            else:
                assert not (project / ".git").exists()
            print("PASS", mode)
        except Exception:
            err.seek(0)
            print(err.read())
            if "rpc" in locals():
                print(json.dumps(rpc.log[-6:], indent=2)[:6000])
            raise
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


class Rpc:
    """Line-JSON RPC client that answers extension UI select prompts."""

    def __init__(self, proc, select_value, auto_select=True):
        self.proc = proc
        self.select_value = select_value
        self.auto_select = auto_select
        self.log = []
        self.notifications = []
        self.selects = []
        self.pending = {}
        self.condition = threading.Condition()
        self.write_lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def _send(self, payload):
        with self.write_lock:
            self.proc.stdin.write(json.dumps(payload) + "\n")
            self.proc.stdin.flush()

    def answer_select(self, value):
        """Answer the most recent select request (used for late responses)."""
        event = self.selects[-1]
        self._send({"type": "extension_ui_response", "id": event["id"], "value": value})

    def _read(self):
        for raw in self.proc.stdout:
            if not raw.strip():
                continue
            event = json.loads(raw)
            with self.condition:
                self.log.append(event)
                if event.get("type") == "extension_ui_request":
                    method = event.get("method")
                    if method == "notify":
                        self.notifications.append(event.get("message", ""))
                    elif method == "select":
                        self.selects.append(event)
                        if self.auto_select:
                            self._send(
                                {
                                    "type": "extension_ui_response",
                                    "id": event["id"],
                                    "value": self.select_value,
                                }
                            )
                if event.get("type") == "response":
                    self.pending[event.get("id")] = event
                self.condition.notify_all()
        with self.condition:
            self.condition.notify_all()

    def request(self, ident, timeout=120, **payload):
        self._send({"id": ident, **payload})
        event = self.wait_for(
            lambda: self.pending.get(ident),
            "response " + ident,
            timeout=timeout,
            extract=lambda: self.pending.pop(ident, None),
        )
        assert event.get("success"), event
        return event.get("data", {})

    def wait_for(self, predicate, label, timeout=120, extract=None):
        deadline = time.monotonic() + timeout
        with self.condition:
            while True:
                if extract is not None:
                    value = extract()
                    if value:
                        return value
                elif predicate():
                    return True
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(
                        label + " timed out; receipts=" + "\n".join(self.notifications[-5:])
                    )
                self.condition.wait(min(remaining, 1))


def run_git(root, env, *args):
    return subprocess.check_output(
        ["git", *args], cwd=root, env=env, text=True, stderr=subprocess.DEVNULL
    ).strip()


def git_init(root, env):
    run_git(root, env, "init", "-b", "main")
    run_git(root, env, "config", "user.email", "fixture@example.invalid")
    run_git(root, env, "config", "user.name", "Fixture")
    run_git(root, env, "add", "-A")
    run_git(root, env, "commit", "-m", "Initial")


def git(root, env, *args):
    return run_git(root, env, *args)


def git_lines(root, env, *args):
    output = subprocess.check_output(
        ["git", *args], cwd=root, env=env, text=True, stderr=subprocess.DEVNULL
    )
    return output.splitlines()


if __name__ == "__main__":
    names = sys.argv[1:] or (
        "advisory",
        "repair",
        "finalfix",
        "check",
        "cancel",
        "abort",
        "plain",
        "dirty",
        "skip",
        "block",
    )
    for scenario_name in names:
        scenario(scenario_name)
