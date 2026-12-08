"""Structural checks for the public, manually dispatched pilot workflow."""

from pathlib import Path
import re

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"
PILOT = WORKFLOWS / "harbor-paired-pilot.yml"
NIGHTLY = WORKFLOWS / "nightly-harbor-eval.yml"
USES = re.compile(r"^ *(?:- )?uses: *([^\s#]+)(?: +#.*)?$", re.M)
# Exactly one of these expands to a secret per run; the other is the empty string.
SECRETS = {
    "ANTHROPIC_API_KEY": "${{ inputs.credential == 'api-key' && secrets.ANTHROPIC_API_KEY || '' }}",
    "CLAUDE_CODE_OAUTH_TOKEN": "${{ inputs.credential == 'oauth' && secrets.CLAUDE_CODE_OAUTH_TOKEN || '' }}",
}
GATE = "github.repository == 'griffinwork40/agent-afk' && github.ref == 'refs/heads/main'"


def check_yaml(workflow, nightly):
    # PyYAML safe_load implements YAML 1.1, where unquoted `on` is a boolean key.
    events = workflow.get("on", workflow.get(True))
    assert set(events) == {"workflow_dispatch"}
    dry_run = events["workflow_dispatch"]["inputs"]["dry_run"]
    assert dry_run["type"] == "boolean" and dry_run["default"] is True
    credential = events["workflow_dispatch"]["inputs"]["credential"]
    assert credential["type"] == "choice" and credential["options"] == ["api-key", "oauth"]
    assert credential["default"] == "api-key"
    assert workflow["permissions"] == {"contents": "read"}
    assert workflow["concurrency"] == nightly["concurrency"]
    jobs = workflow["jobs"]
    assert set(jobs) == {"gate", "plan", "build", "trial", "score"}
    assert jobs["gate"]["if"] == GATE and jobs["gate"]["permissions"] == {}
    assert "secrets." not in str(jobs["gate"])
    assert all(not job.get("permissions") for job in jobs.values())
    steps = [step for job in jobs.values() for step in job["steps"]]
    assert all("${{" not in step.get("run", "") for step in steps)
    launch, = (step for step in steps if "secrets." in str(step))
    assert launch in jobs["trial"]["steps"]
    assert {name: launch["env"][name] for name in SECRETS} == SECRETS
    assert "--prepare-only" in launch["run"]
    assert jobs["trial"]["strategy"]["fail-fast"] is False
    upload, = (step for step in jobs["trial"]["steps"] if "actions/upload-artifact@" in step.get("uses", ""))
    assert upload["if"] == "always()"
    assert upload["with"]["path"] == "${{ runner.temp }}/pilot-sanitized/*/*/result.json"
    assert "!inputs.dry_run" in jobs["score"]["if"]
    return [step["uses"] for step in steps if "uses" in step]


def section(text, key):
    match = re.search(rf"^{re.escape(key)}:\n((?:[ \t]+[^\n]*\n|\n)*)", text, re.M)
    assert match, f"missing {key} section"
    return match[1].strip("\n")


def check_text(text, nightly):
    """Check the checked-in workflow's conventional block/indent form without YAML."""
    events = section(text, "on")
    assert re.findall(r"^  (\S+):", events, re.M) == ["workflow_dispatch"]
    assert re.search(r"^    inputs:\n      dry_run:\n(?:        [^\n]+\n)*?"
                     r"        type: boolean\n        default: true$", events, re.M)
    assert section(text, "permissions") == "  contents: read"
    assert section(text, "concurrency") == section(nightly, "concurrency")
    job_text = section(text, "jobs")
    jobs = dict(re.findall(r"^  (\w+):\n(.*?)(?=^  \w+:|\Z)", job_text, re.M | re.S))
    assert list(jobs) == ["gate", "plan", "build", "trial", "score"]
    assert re.findall(r"^    permissions: (.+)$", job_text, re.M) == ["{}"]
    gate = jobs["gate"]
    assert f"    if: {GATE}\n" in gate
    assert "    permissions: {}\n" in gate and "secrets." not in gate
    trial = jobs["trial"]
    step, = (step for step in re.split(r"^      - ", trial, flags=re.M) if "secrets." in step)
    assert all(f"          {name}: {expr}\n" in step for name, expr in SECRETS.items())
    assert "--prepare-only" in step
    assert re.search(r"^      credential:\n(?:        [^\n]+\n)*?        type: choice\n"
                     r"        options:\n          - api-key\n          - oauth\n"
                     r"        default: api-key$", events, re.M)
    assert "      fail-fast: false\n" in trial
    assert "        if: always()\n        uses: actions/upload-artifact@" in trial
    assert "          path: ${{ runner.temp }}/pilot-sanitized/*/*/result.json\n" in trial
    assert "!inputs.dry_run" in jobs["score"]
    assert not any("${{" in run for run in re.findall(
        r"^ {6,8}(?:- )?run: *([^\n]*(?:\n {10,}[^\n]*)*)", text, re.M
    ))
    return USES.findall(text)


def test_dispatch_security_contract():
    text = PILOT.read_text(encoding="utf-8")
    nightly = NIGHTLY.read_text(encoding="utf-8")
    # Two secret references, both in the one launch step, each behind its own input guard.
    assert text.count("secrets.") == len(SECRETS) == 2
    assert all(text.count(expr) == 1 for expr in SECRETS.values())
    assert not re.search(r"\bsecrets\s*\[", text)
    try:
        import yaml
    except ImportError:
        actions = check_text(text, nightly)
    else:
        actions = check_yaml(yaml.safe_load(text), yaml.safe_load(nightly))
    assert actions and len(actions) == len(re.findall(r"^ *(?:- )?uses:", text, re.M))
    assert all(re.fullmatch(r"[\w.-]+/[\w.-]+@[0-9a-f]{40}", action) for action in actions)
    assert set(actions) <= set(USES.findall(nightly))
    assert text.count("persist-credentials: false") == sum(a.startswith("actions/checkout@") for a in actions)
