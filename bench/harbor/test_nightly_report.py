"""Nightly record, regression and CLI tests; no Docker or credentials."""
import copy
import json
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

import pytest
from bench.harbor.nightly_report import build_record, append_history, regression, _sign_flip_p

SPEC = {"tasks": [f"task-{i}" for i in range(10)], "model": "fixed-model"}
META = dict(date="2026-01-01", sha="a" * 40, afk_version="5.359.0", run_id="1",
            run_url="https://github.com/test/actions/runs/1", event="schedule")


def trials(path, rewards=None, error=None):
    rewards = [1] * 10 if rewards is None else rewards
    for name, reward in zip(SPEC['tasks'], rewards):
        trial = path / name
        trial.mkdir(parents=True)
        (trial / 'result.json').write_text(json.dumps(dict(task_name=name,
            verifier_result={"rewards": {"reward": reward}},
            exception_info={"exception_type": error, "exception_message": "SECRET"} if error else None)))


def history(tmp_path, outcomes):
    records = []
    for i, rewards in enumerate(outcomes):
        path = tmp_path / str(i)
        trials(path, rewards)
        meta = {**META, 'date': str(date(2026, 1, 1) + timedelta(days=i)), 'run_id': str(i)}
        records.append(build_record(path, SPEC, meta))
    return records


def test_record(tmp_path):
    trials(tmp_path, [1] * 6 + [0] * 4, 'AgentTimeoutError')
    record = build_record(tmp_path, SPEC, META)
    assert record['mean'] == .6
    assert record['valid_for_comparison']
    assert record['tasks']['task-0'] == {'reward': 1., 'error': 'AgentTimeoutError'}
    assert 'SECRET' not in json.dumps(record)
    assert record['metadata']['sha'] == META['sha']
    assert record['spec']['model'] == SPEC['model']


@pytest.mark.parametrize('error', ['AgentSetupTimeoutError', 'AgentAuthenticationError',
    'NonZeroAgentExitCodeError', 'VerifierTimeoutError'])
def test_infra_not_comparable(tmp_path, error):
    trials(tmp_path, error=error)
    assert not build_record(tmp_path, SPEC, META)['valid_for_comparison']


def test_missing_trial_keeps_denominator(tmp_path):
    trials(tmp_path, [1] * 9)
    record = build_record(tmp_path, SPEC, META)
    assert record['mean'] == .9
    assert record['tasks']['task-9']['error'] == 'MissingTrial'
    assert not record['complete'] and not record['valid_for_comparison']


def test_missing_reward(tmp_path):
    trials(tmp_path, [None] + [1] * 9)
    record = build_record(tmp_path, SPEC, META)
    assert record['mean'] == .9
    assert record['tasks']['task-0']['error'] == 'MissingReward'
    assert not record['valid_for_comparison']


def test_malformed_result(tmp_path):
    trials(tmp_path)
    (tmp_path / 'task-0/result.json').write_text('{')
    assert build_record(tmp_path, SPEC, META)['tasks']['task-0']['error'] == 'MissingTrial'


@pytest.mark.parametrize('name', ['task-0', 'unexpected'])
def test_duplicate_unexpected_rejected(tmp_path, name):
    trials(tmp_path)
    other = tmp_path / 'other'
    other.mkdir()
    (other / 'result.json').write_text(json.dumps({'task_name': name}))
    with pytest.raises(ValueError):
        build_record(tmp_path, SPEC, META)


@pytest.mark.parametrize('reward', [float('nan'), float('inf'), .5, '1', True])
def test_invalid_reward(tmp_path, reward):
    trials(tmp_path, [reward] + [1] * 9)
    with pytest.raises(ValueError):
        build_record(tmp_path, SPEC, META)


def test_empty_warmup(tmp_path):
    assert not regression([])['alert']
    assert not regression(history(tmp_path, [[1] * 10] * 9))['alert']


def test_stable(tmp_path):
    assert not regression(history(tmp_path, [[1] * 6 + [0] * 4] * 10))['alert']


def test_sustained_drop(tmp_path):
    decision = regression(history(tmp_path, [[1] * 10] * 7 + [[0] * 10] * 3))
    assert decision['alert']
    assert decision['mean_drop'] == 1
    assert decision['p_value'] == 1 / 1024


def test_single_bad_night_not_enough(tmp_path):
    # Three task failures, one night: 10pp rolling drop, no alert.
    assert not regression(history(tmp_path, [[1] * 10] * 9 + [[0] * 3 + [1] * 7]))['alert']


def test_large_drop_on_few_tasks_not_significant(tmp_path):
    assert not regression(history(tmp_path, [[1] * 10] * 7 + [[0] * 4 + [1] * 6] * 3))['alert']


def test_protocol_dispatch_invalid_excluded(tmp_path):
    records = history(tmp_path, [[1] * 10] * 7 + [[0] * 10] * 3)
    for change in ({'spec_fingerprint': 'new'}, {'metadata': {**records[-1]['metadata'], 'event': 'workflow_dispatch'}},
                   {'valid_for_comparison': False}):
        modified = copy.deepcopy(records)
        modified[-1].update(change)
        assert not regression(modified)['alert']


def test_duplicate_date_not_extra_observation(tmp_path):
    records = history(tmp_path, [[1] * 10] * 9)
    duplicate = copy.deepcopy(records[-1])
    duplicate['metadata']['run_id'] = '99'
    assert not regression(records + [duplicate])['alert']


def test_append_history_different_spec_same_run_id(tmp_path):
    """Two arms sharing run_id but different spec_fingerprint must both be appended."""
    path = tmp_path / 'history.jsonl'
    job = tmp_path / 'job'
    trials(job)
    spec_a = {**SPEC, 'model': 'full-arm'}
    spec_b = {**SPEC, 'model': 'god-arm'}
    shared_meta = {**META, 'run_id': 'shared-run-1'}
    record_a = build_record(job, spec_a, shared_meta)
    record_b = build_record(job, spec_b, shared_meta)
    # Fingerprints must differ (different specs)
    assert record_a['spec_fingerprint'] != record_b['spec_fingerprint']
    # Both appends must succeed
    hist_a, appended_a = append_history(path, record_a)
    assert appended_a is True
    assert len(hist_a) == 1
    hist_b, appended_b = append_history(path, record_b)
    assert appended_b is True
    assert len(hist_b) == 2
    assert len(path.read_text().splitlines()) == 2
    # Re-publishing either must be a no-op
    _, dup_a = append_history(path, record_a)
    _, dup_b = append_history(path, record_b)
    assert dup_a is False
    assert dup_b is False
    assert len(path.read_text().splitlines()) == 2


def test_append_idempotent_corrupt_fails(tmp_path):
    records = history(tmp_path / 'trials', [[1] * 10])
    path = tmp_path / 'history.jsonl'
    append_history(path, records[0])
    append_history(path, records[0])
    assert len(path.read_text().splitlines()) == 1
    with path.open('a') as stream:
        stream.write('{invalid\n')
    with pytest.raises(ValueError):
        append_history(path, records[0])


def test_sign_flip():
    assert _sign_flip_p([1] * 10) == 1 / 1024
    assert _sign_flip_p([0] * 10) == 1
    assert _sign_flip_p([-1] * 10) == 1


def test_budget_cap_comparable(tmp_path):
    """AfkBudgetCapError is agent behaviour; valid_for_comparison must stay True."""
    trials(tmp_path, error='AfkBudgetCapError')
    record = build_record(tmp_path, SPEC, META)
    assert record['valid_for_comparison']
    assert record['tasks']['task-0']['error'] == 'AfkBudgetCapError'


def test_append_history_returns_appended_flag(tmp_path):
    """append_history returns (history, True) on first write, (history, False) on duplicate."""
    records = history(tmp_path / 'trials', [[1] * 10])
    path = tmp_path / 'history.jsonl'
    hist1, appended1 = append_history(path, records[0])
    assert appended1 is True
    assert len(hist1) == 1
    hist2, appended2 = append_history(path, records[0])
    assert appended2 is False
    assert len(hist2) == 1
    assert len(path.read_text().splitlines()) == 1


def test_duplicate_publish_no_regression(tmp_path):
    """Re-publishing the same run_id must never trigger a regression alert."""
    # Build 10 records: 7 all-pass, 3 all-fail (would alert on a fresh run)
    recs = history(tmp_path, [[1] * 10] * 7 + [[0] * 10] * 3)
    path = tmp_path / 'history.jsonl'
    # First publish: genuinely appended, regression fires
    for r in recs:
        append_history(path, r)
    full_history, _ = append_history(path, recs[-1])  # duplicate
    # Duplicate must not re-alert
    _, appended = append_history(path, recs[-1])
    assert appended is False


def test_cli(tmp_path):
    job = tmp_path / 'job'
    trials(job)
    spec, meta, record, hist, summary, decision = [tmp_path / x for x in
        ('spec.json', 'meta.json', 'record.json', 'history.jsonl', 'summary.md', 'decision.json')]
    spec.write_text(json.dumps(SPEC))
    meta.write_text(json.dumps(META))
    script = Path(__file__).with_name('nightly_report.py')
    subprocess.run([sys.executable, str(script), 'build', '--job-dir', str(job), '--spec', str(spec),
                    '--metadata', str(meta), '--output', str(record)], check=True)
    subprocess.run([sys.executable, str(script), 'publish-local', '--record', str(record), '--history', str(hist),
                    '--summary', str(summary), '--decision', str(decision)], check=True)
    assert '| task-0 | 1 |' in summary.read_text()
    assert '100.0%' in summary.read_text()
    assert not json.loads(decision.read_text())['alert']
