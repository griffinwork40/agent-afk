"""Publish sanitized history to harbor-results (never main) and one tracking issue."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

from bench.harbor.nightly_report import append_history, regression, summary

BRANCH = 'harbor-results'
LABEL = 'nightly-eval-regression'
TITLE = 'ci: nightly Terminal-Bench regression'


def command(*args, cwd=None):
    return subprocess.run(args, cwd=cwd, check=True, text=True, stdout=subprocess.PIPE).stdout.strip()


def publish(record: dict, remote: str, work: Path) -> tuple[str, dict]:
    """Use a separate repository; no checkout, merge or push to main is possible."""
    return publish_records([record], remote, work)[0]


def publish_records(records: list[dict], remote: str, work: Path) -> list[tuple[str, dict]]:
    """Append both arms in a single fast-forward push before reporting alerts."""
    command('git', 'init', '--initial-branch', BRANCH, str(work))
    command('git', 'remote', 'add', 'origin', remote, cwd=work)
    exists = command('git', 'ls-remote', '--heads', 'origin', f'refs/heads/{BRANCH}', cwd=work)
    if exists:
        command('git', 'fetch', '--depth=1', 'origin', f'refs/heads/{BRANCH}', cwd=work)
        command('git', 'checkout', '--detach', 'FETCH_HEAD', cwd=work)
    reports = []
    changed = False
    for record in records:
        history, appended = append_history(work / 'history.jsonl', record)
        changed |= appended
        decision = regression(history) if appended else dict(alert=False, reason='Already recorded')
        reports.append((summary(record, decision), decision))
    if changed:
        command('git', 'config', 'user.name', 'AFK Agent', cwd=work)
        command('git', 'config', 'user.email', 'agent@agentafk.com', cwd=work)
        command('git', 'add', 'history.jsonl', cwd=work)
        meta = records[0]['metadata']
        subprocess.run(['git', 'commit', '-F', '-'], cwd=work,
                       input=f"eval: {meta['date']} {meta['run_id']}\n", text=True, check=True)
        # Fast-forward only. Any concurrent writer fails visibly, never overwrites history.
        command('git', 'push', 'origin', f'HEAD:refs/heads/{BRANCH}', cwd=work)
    return reports


def report_issue(text: str, repo: str, body: Path):
    command('gh', 'label', 'create', LABEL, '--repo', repo, '--description',
            'Meaningful rolling nightly behaviour regression', '--color', 'B60205', '--force')
    issues = json.loads(command('gh', 'issue', 'list', '--repo', repo, '--label', LABEL,
                                '--state', 'all', '--limit', '100', '--json', 'number,state'))
    body.write_text(text)
    if issues:
        issue = issues[0]  # gh returns newest first; reuse even if a human closed it
        if issue['state'] == 'CLOSED':
            command('gh', 'issue', 'reopen', str(issue['number']), '--repo', repo)
        command('gh', 'issue', 'comment', str(issue['number']), '--repo', repo, '--body-file', str(body))
    else:
        command('gh', 'issue', 'create', '--repo', repo, '--title', TITLE,
                '--label', LABEL, '--body-file', str(body))


def main():
    parser = argparse.ArgumentParser(__doc__)
    parser.add_argument('--record', type=Path, action='append', required=True)
    args = parser.parse_args()
    records = [json.loads(path.read_text()) for path in args.record]
    repo = os.environ['GITHUB_REPOSITORY']
    remote = f"https://github.com/{repo}.git"
    # gh configures git authentication from GH_TOKEN; no secret in URL/argv/history.
    command('gh', 'auth', 'setup-git')
    with tempfile.TemporaryDirectory() as directory:
        reports = publish_records(records, remote, Path(directory) / 'results')
        with Path(os.environ['GITHUB_STEP_SUMMARY']).open('a') as stream:
            stream.writelines(text + '\n' for text, _ in reports)
        alerts = [text for text, decision in reports if decision['alert']]
        if alerts:
            report_issue('\n'.join(alerts), repo, Path(directory) / 'issue.md')
            raise SystemExit('Nightly behaviour regression: tracking issue updated')


if __name__ == '__main__':
    main()
