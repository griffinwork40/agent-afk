"""Offline workflow integration: fake trials, real local git remote, mocked model."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from bench.harbor.afk_agent import AfkAgent
from bench.harbor.nightly_run import harbor_config
from bench.harbor.nightly_report import build_record
from bench.harbor.nightly_publish import publish, publish_records, report_issue

SPEC = json.loads(Path(__file__).with_name('nightly.json').read_text())
SPEC_GOD = json.loads(Path(__file__).with_name('nightly-god.json').read_text())
SPEC_MINIMAL = json.loads(Path(__file__).with_name('nightly-minimal.json').read_text())


def test_harbor_config(tmp_path, monkeypatch):
    from harbor.models.job.config import JobConfig
    from harbor.utils.env import resolve_env_vars
    monkeypatch.setenv('CLAUDE_CODE_OAUTH_TOKEN', 'fake-oauth')
    monkeypatch.delenv('ANTHROPIC_API_KEY', raising=False)
    config = harbor_config(SPEC, tmp_path / 'local.tgz', tmp_path, tmp_path)
    resolved = JobConfig.model_validate(config)
    agent = resolved.agents[0]
    assert agent.override_timeout_sec == 900
    assert agent.override_setup_timeout_sec == 600
    assert resolved.verifier.override_timeout_sec == 180
    assert resolved.n_concurrent_trials == 2
    assert resolved.retry.max_retries == 0
    assert resolved.datasets[0].task_names == SPEC['tasks']
    assert agent.env == {'CLAUDE_CODE_OAUTH_TOKEN': '${CLAUDE_CODE_OAUTH_TOKEN}'}
    assert resolve_env_vars(agent.env)['CLAUDE_CODE_OAUTH_TOKEN'] == 'fake-oauth'
    assert 'fake-oauth' not in json.dumps(config)
    monkeypatch.delenv('CLAUDE_CODE_OAUTH_TOKEN')
    monkeypatch.setenv('ANTHROPIC_API_KEY', 'fake-api')
    assert harbor_config(SPEC, tmp_path, tmp_path, tmp_path)['agents'][0]['env'] == {
        'ANTHROPIC_API_KEY': '${ANTHROPIC_API_KEY}'}


def test_local_package_uploaded_in_setup(tmp_path):
    package = tmp_path / 'built.tgz'
    package.write_bytes(b'fake-package')
    # Construct without Harbor/provider startup; exercise the actual install method.
    agent = AfkAgent.__new__(AfkAgent)
    agent._afk_package = package
    agent._afk_version = None
    agent._variant = 'full'
    agent.ensure_system_dependencies = AsyncMock()
    agent.exec_as_agent = AsyncMock()
    environment = MagicMock()
    environment.upload_file = AsyncMock()
    asyncio.run(agent.install(environment))
    environment.upload_file.assert_awaited_once_with(package, '/tmp/afk-under-test.tgz')
    cmd = agent.exec_as_agent.call_args.kwargs['command']
    assert 'npm install -g /tmp/afk-under-test.tgz' in cmd
    assert 'npm install -g agent-afk' not in cmd


def test_install_provisions_god_stub(tmp_path):
    """install() must write a SKILL.md stub to the skills/god directory for the
    god variant (F11 — previously untested path added by #5429).

    Verifies:
    - exec_as_agent is called with a command that creates skills/god/SKILL.md
    - the stub path is derived from environment_logs_dir (not hardcoded)
    - the stub content includes 'name: god' so the CLI recognises the slash command
    """
    package = tmp_path / 'built.tgz'
    package.write_bytes(b'fake-package')

    agent = AfkAgent.__new__(AfkAgent)
    agent._afk_package = package
    agent._afk_version = None
    agent._variant = 'god'
    agent.ensure_system_dependencies = AsyncMock()
    agent.exec_as_agent = AsyncMock()
    agent.environment_logs_dir = Path('/logs/agent')
    environment = MagicMock()
    environment.upload_file = AsyncMock()

    asyncio.run(agent.install(environment))

    # Collect all commands passed to exec_as_agent
    commands = [c.kwargs.get('command') or c.args[1] for c in agent.exec_as_agent.call_args_list]

    # At least one command must reference the god SKILL.md path
    skill_md_path = str(agent.environment_logs_dir / 'skills/god/SKILL.md')
    stub_cmds = [cmd for cmd in commands if 'SKILL.md' in cmd]
    assert stub_cmds, (
        "install() did not write a god SKILL.md stub; "
        f"exec_as_agent calls: {commands}"
    )
    # The path must be derived from environment_logs_dir
    assert skill_md_path in stub_cmds[0], (
        f"SKILL.md path {skill_md_path!r} not found in stub command: {stub_cmds[0]!r}"
    )
    # The stub must register 'name: god' so /god is a valid slash command
    assert 'name: god' in stub_cmds[0], (
        f"'name: god' not found in stub command: {stub_cmds[0]!r}"
    )


def test_run_pipeline_propagates_exit_code(tmp_path):
    # Match the adapter's pipefail construction with fake commands, no afk/model.
    from bench.harbor.test_afk_agent import _make_agent
    fixture = _make_agent(api_key=None)
    agent = fixture._agent
    agent._prompt_template_path = None
    agent._parse_done_metadata = MagicMock(return_value=None)
    agent.exec_as_agent = AsyncMock()
    asyncio.run(agent.run('hello', MagicMock(), MagicMock()))
    cmd = agent.exec_as_agent.call_args.kwargs['command']
    assert 'set -o pipefail;' in cmd
    script = "afk() { return 19; }; " + cmd.replace('/logs/agent/afk-stream.txt', str(tmp_path / 'stream'))
    result = subprocess.run(['bash', '-c', script], env={'PATH': os.environ['PATH'], 'HOME': str(tmp_path)})
    assert result.returncode == 19
    fixture.stop()


def test_publish_real_git_twice(tmp_path):
    remote = tmp_path / 'remote.git'
    subprocess.run(['git', 'init', '--bare', str(remote)], check=True, capture_output=True)
    job = tmp_path / 'job'
    for name in SPEC['tasks']:
        trial = job / name
        trial.mkdir(parents=True)
        (trial / 'result.json').write_text(json.dumps(dict(task_name=name,
            verifier_result={'rewards': {'reward': 1}})))
    meta = dict(date='2026-11-18', sha='a'*40, afk_version='5.359.0', run_id='123-1',
                run_url='https://github.com/test/actions/runs/123', event='schedule')
    record = build_record(job, SPEC, meta)
    text, decision = publish(record, str(remote), tmp_path / 'first')
    assert '100.0%' in text and not decision['alert']
    publish(record, str(remote), tmp_path / 'second')
    history = subprocess.check_output(['git', '--git-dir', str(remote), 'show', 'harbor-results:history.jsonl'], text=True)
    assert len(history.splitlines()) == 1
    assert json.loads(history)['mean'] == 1
    refs = subprocess.check_output(['git', '--git-dir', str(remote), 'show-ref'], text=True)
    assert 'refs/heads/main' not in refs
    identity = subprocess.check_output(['git', '--git-dir', str(remote), 'log', 'harbor-results', '-1', '--format=%an <%ae>'], text=True)
    assert identity.strip() == 'AFK Agent <agent@agentafk.com>'


# ---------------------------------------------------------------------------
# Tests: spec files — required keys and harbor_config integration
# ---------------------------------------------------------------------------

_REQUIRED_SPEC_KEYS = {
    'name', 'harbor_version', 'dataset', 'task_repository', 'task_commit',
    'tasks', 'model', 'concurrency', 'agent_timeout_sec', 'setup_timeout_sec',
    'verifier_timeout_sec', 'build_timeout_sec', 'max_turns', 'max_budget_usd',
    'variant',
}


@pytest.mark.parametrize('spec,spec_name', [
    (SPEC, 'nightly.json'),
    (SPEC_GOD, 'nightly-god.json'),
])
def test_spec_required_keys(spec, spec_name):
    """Both spec files must contain all required keys."""
    missing = _REQUIRED_SPEC_KEYS - spec.keys()
    assert not missing, f"{spec_name} missing keys: {missing}"


@pytest.mark.parametrize('spec,spec_name', [
    (SPEC, 'nightly.json'),
    (SPEC_GOD, 'nightly-god.json'),
    (SPEC_MINIMAL, 'nightly-minimal.json'),
])
def test_harbor_config_reflects_spec(spec, spec_name, tmp_path, monkeypatch):
    """harbor_config() must wire spec fields into the job config correctly."""
    from harbor.models.job.config import JobConfig
    monkeypatch.setenv('ANTHROPIC_API_KEY', 'fake-api')
    monkeypatch.delenv('CLAUDE_CODE_OAUTH_TOKEN', raising=False)
    config = harbor_config(spec, tmp_path / 'pkg.tgz', tmp_path, tmp_path)
    resolved = JobConfig.model_validate(config)
    agent = resolved.agents[0]
    assert agent.override_timeout_sec == spec['agent_timeout_sec']
    assert agent.override_setup_timeout_sec == spec['setup_timeout_sec']
    assert resolved.verifier.override_timeout_sec == spec['verifier_timeout_sec']
    assert resolved.n_concurrent_trials == spec['concurrency']
    assert resolved.datasets[0].task_names == spec['tasks']
    # variant and max_turns must flow through to agent kwargs
    assert config['agents'][0]['kwargs']['variant'] == spec['variant']
    assert config['agents'][0]['kwargs']['max_turns'] == spec['max_turns']


def test_prepare_only_writes_config(tmp_path, monkeypatch):
    """--prepare-only with --spec nightly-god.json must write config.json."""
    import sys
    from unittest.mock import patch as mpatch

    spec_path = Path(__file__).with_name('nightly-god.json')
    output = tmp_path / 'out'
    output.mkdir()

    # Build a fake tasks tree that satisfies the manifest check
    spec = json.loads(spec_path.read_text())
    for name in spec['tasks']:
        task_dir = tmp_path / 'tasks' / name
        task_dir.mkdir(parents=True)
        (task_dir / 'task.toml').write_text(
            f'[environment]\nbuild_timeout_sec = {spec["build_timeout_sec"]}\n'
        )

    pkg = tmp_path / 'pkg.tgz'
    pkg.write_bytes(b'fake')

    monkeypatch.setenv('ANTHROPIC_API_KEY', 'fake-api')
    argv = [
        'nightly_run',
        '--spec', str(spec_path),
        '--package', str(pkg),
        '--tasks', str(tmp_path / 'tasks'),
        '--output', str(output),
        '--prepare-only',
    ]
    with mpatch.object(sys, 'argv', argv):
        from bench.harbor.nightly_run import main
        main()

    config_path = output / 'config.json'
    assert config_path.exists(), '--prepare-only must write config.json'
    cfg = json.loads(config_path.read_text())
    assert cfg['agents'][0]['kwargs']['variant'] == 'god'
    # F12: verify that the loaded spec actually modifies task selection — not just
    # that the flag is parsed.  The god spec's task list must appear in the config.
    assert cfg['datasets'][0]['task_names'] == spec['tasks'], (
        "--spec nightly-god.json tasks must flow into harbor_config datasets, "
        "not fall back to the default nightly.json task list"
    )
    # Also confirm the god spec selects a different budget/timeout than the full spec
    assert cfg['agents'][0]['kwargs']['max_budget_usd'] == spec['max_budget_usd']


def test_runner_uses_shared_utc_date_and_attempt(tmp_path, monkeypatch):
    from bench.harbor.nightly_run import main

    tasks, output = tmp_path / 'tasks', tmp_path / 'out'
    for name in SPEC_MINIMAL['tasks']:
        (tasks / name).mkdir(parents=True)
        (tasks / name / 'task.toml').write_text(
            f'[environment]\nbuild_timeout_sec = {SPEC_MINIMAL["build_timeout_sec"]}\n')
    for key, value in dict(NIGHTLY_DATE='2026-01-23', ANTHROPIC_API_KEY='fake-api',
                           GITHUB_SHA='a'*40, GITHUB_RUN_ID='42', GITHUB_RUN_ATTEMPT='2',
                           GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='test/test',
                           GITHUB_EVENT_NAME='schedule').items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(sys, 'argv', ['nightly_run', '--spec',
                        str(Path(__file__).with_name('nightly-minimal.json')),
                        '--package', str(tmp_path / 'package.tgz'), '--tasks', str(tasks),
                        '--output', str(output)])
    with patch('bench.harbor.nightly_run.subprocess.run', return_value=MagicMock(returncode=0)):
        with pytest.raises(SystemExit, match='infrastructure failure'):
            main()  # No trials produced by the mock; still emit a sanitized record.
    record = json.loads((output / 'record.json').read_text())
    assert record['variant'] == 'minimal'
    assert record['metadata']['date'] == '2026-01-23'
    assert record['metadata']['run_id'] == '42-2'
    assert not record['valid_for_comparison'] and record['usage_incomplete']


def test_actual_baseagent_connection_exists():
    # Guard the inheritance chain; pure mocked fixtures alone could hide API drift.
    from harbor.agents.installed.base import BaseInstalledAgent
    assert hasattr(BaseInstalledAgent, 'model_connection')


def test_tracking_issue_reuses_closed(tmp_path):
    with patch('bench.harbor.nightly_publish.command') as command:
        command.side_effect = ['', '[{"number":42,"state":"CLOSED"}]', '', '']
        report_issue('regression', 'owner/repo', tmp_path / 'issue.md')
        calls = [call.args for call in command.call_args_list]
        assert any('reopen' in call for call in calls)
        assert any('comment' in call for call in calls)
        assert not any(call[:3] == ('gh', 'issue', 'create') for call in calls)


def test_tracking_issue_uses_newest_when_multiple(tmp_path):
    """gh returns newest first; issues[0] must be selected, not issues[-1]."""
    with patch('bench.harbor.nightly_publish.command') as command:
        # Two issues: newest (99, OPEN) first, oldest (1, CLOSED) last
        command.side_effect = [
            '',
            '[{"number":99,"state":"OPEN"},{"number":1,"state":"CLOSED"}]',
            '',
        ]
        report_issue('regression', 'owner/repo', tmp_path / 'issue.md')
        calls = [call.args for call in command.call_args_list]
        # Must comment on issue 99 (newest), not reopen/comment on 1 (oldest)
        assert any('99' in str(call) and 'comment' in call for call in calls)
        assert not any('reopen' in call for call in calls)


def test_publish_duplicate_no_double_alert(tmp_path):
    """Publishing the same record twice must not trigger regression the second time."""
    remote = tmp_path / 'remote.git'
    subprocess.run(['git', 'init', '--bare', str(remote)], check=True, capture_output=True)
    job = tmp_path / 'job'
    for name in SPEC['tasks']:
        trial = job / name
        trial.mkdir(parents=True)
        (trial / 'result.json').write_text(json.dumps(dict(task_name=name,
            verifier_result={'rewards': {'reward': 1}})))
    meta = dict(date='2026-11-18', sha='a'*40, afk_version='5.359.0', run_id='dup-1',
                run_url='https://github.com/test/actions/runs/1', event='schedule')
    record = build_record(job, SPEC, meta)
    _, decision1 = publish(record, str(remote), tmp_path / 'first')
    # Second publish with the same run_id must not alert
    _, decision2 = publish(record, str(remote), tmp_path / 'second')
    assert decision2['alert'] is False
    assert decision2['reason'] == 'Already recorded'


def test_publish_batch_same_attempt_as_one_commit_and_replay(tmp_path):
    remote = tmp_path / 'remote.git'
    subprocess.run(['git', 'init', '--bare', str(remote)], check=True, capture_output=True)
    meta = dict(date='2026-11-18', sha='a'*40, afk_version='5.359.0', run_id='123-1',
                run_url='https://github.com/test/actions/runs/123', event='schedule')
    full = build_record(tmp_path, SPEC, meta)
    minimal = build_record(tmp_path, SPEC_MINIMAL, meta)
    reports = publish_records([full, minimal], str(remote), tmp_path / 'first')
    assert [text.splitlines()[0] for text, _ in reports] == [
        '## Nightly Terminal-Bench — full — 2026-11-18',
        '## Nightly Terminal-Bench — minimal — 2026-11-18',
    ]
    del full['variant']  # Recognize an already-published full in the legacy format.
    outcomes = publish_records([full, minimal], str(remote), tmp_path / 'replay')
    assert all(d['reason'] == 'Already recorded' and not d['alert'] for _, d in outcomes)
    git = ('git', '--git-dir', str(remote))
    history = subprocess.check_output([*git, 'show', 'harbor-results:history.jsonl'], text=True)
    assert [json.loads(line)['variant'] for line in history.splitlines()] == ['full', 'minimal']
    assert subprocess.check_output([*git, 'rev-list', '--count', 'harbor-results'], text=True).strip() == '1'
