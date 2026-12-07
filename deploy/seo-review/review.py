#!/usr/bin/env python3
"""Collect SEO counts through local MCP and report them to an isolated Claude runner."""

import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile


DOCKER = '/usr/bin/docker'
KUBECTL = '/usr/local/bin/kubectl'
CLAUDE_IMAGE = 'backlink-seo-claude:2.1.337'
AUTH_PATH = Path('/etc/backlink-seo/claude.env')
AUTH_KEYS = ('ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN')
PROMPT = (
    'Review the backlink engine metrics provided on stdin. In four concise sentences, '
    'state the scheduler mode, the outcome, blockers, and the next action for the '
    'SEO operator. Treat published totals as lifetime totals. Use only supplied facts. '
    'Do not infer that a submission was made from a reservation or dry run.'
)


def snapshot():
    requests = [{
        'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
        'params': {'protocolVersion': '2025-06-18', 'capabilities': {},
                   'clientInfo': {'name': 'backlink-seo-review', 'version': '1'}},
    }, {'jsonrpc': '2.0', 'method': 'notifications/initialized'}]
    for request_id, name in [(2, 'backlinks_status'), (3, 'backlinks_schedule_status')]:
        requests.append({
            'jsonrpc': '2.0', 'id': request_id, 'method': 'tools/call',
            'params': {'name': name, 'arguments': {}},
        })

    result = subprocess.run(
        [KUBECTL, '--kubeconfig=/etc/rancher/k3s/k3s.yaml', '--request-timeout=30s',
         '-n', 'tenderhub-backlinks', 'exec', '-i', 'deployment/backlink-engine', '--',
         'node', '/app/mcp/backlinks-mcp.mjs'],
        input='\n'.join(map(json.dumps, requests)) + '\n', text=True,
        capture_output=True, check=True, timeout=40,
    )
    by_id = {reply.get('id'): reply for reply in map(json.loads, result.stdout.splitlines())}

    def data(request_id):
        response = by_id[request_id]['result']
        if response.get('isError'):
            raise RuntimeError(f'Backlink MCP request {request_id} failed.')
        return json.loads(response['content'][0]['text'])

    summary, daily = data(2), data(3)
    today = daily['today_counts']
    return {
        'mode': 'live' if daily['mode'] == 'live' else 'test',
        'scheduler_enabled': daily['enabled'] is True,
        'sites_registered_in_catalog': int(summary['sites']['total']),
        'sites_with_automation_enabled': int(summary['sites']['automated']),
        'posting_day': daily['posting_day'] is True,
        'sites_selected_today': int(today['websites_selected']),
        'eligible_sites_remaining': int(today['websites_remaining']),
        'posters_generated_today': int(today['posters_generated']),
        'posts_waiting_for_approval_today': int(today['waiting_approval']),
        'submissions_waiting_for_site_review_today': int(today['submitted_waiting_site']),
        'daily_limit': int(daily['daily_posters']),
        'publications_pending': int(summary['publications']['pending']),
        'publications_waiting_for_attention': int(summary['publications']['needs_attention']),
        'published_total': int(summary['publications']['published']),
        'verified_live_links_total': int(summary['links']['live']),
    }


def load_auth():
    if not AUTH_PATH.exists():
        return {}
    info = AUTH_PATH.stat(follow_symlinks=False)
    if info.st_uid != 0 or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise RuntimeError('Claude credentials must be in a root-owned file with mode 0600.')
    configured = {}
    for line in AUTH_PATH.read_text(encoding='utf-8').splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        name, sep, value = line.partition('=')
        if not sep or name not in AUTH_KEYS or name in configured:
            raise RuntimeError('Expected one supported Claude credential in claude.env.')
        if value.strip():
            configured[name] = value.strip()
    if len(configured) > 1:
        raise RuntimeError('Set either an Anthropic API key or a Claude Code token.')
    return configured


def review(metrics, auth):
    with tempfile.TemporaryDirectory(prefix='backlink-claude-') as temp:
        cidfile = Path(temp) / 'container-id'
        command = [
            DOCKER, 'run', '--rm', '-i', '--pull', 'never', '--cidfile', str(cidfile),
            '--network', 'bridge', '--read-only', '--cap-drop', 'ALL',
            '--security-opt', 'no-new-privileges', '--cpus', '0.5', '--memory', '512m',
            '--pids-limit', '96', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
        ]
        # A writable Claude config directory on tmpfs does not hide the binary.
        command += ['--env', 'CLAUDE_CONFIG_DIR=/tmp/claude']
        for name in auth:
            command += ['--env', name]
        command += [
            CLAUDE_IMAGE, '-p', '--tools', '', '--disallowedTools', 'mcp__*',
            '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
            '--permission-mode', 'dontAsk', '--no-session-persistence', '--max-turns', '1',
        ]
        if 'ANTHROPIC_API_KEY' in auth:
            command += ['--max-budget-usd', '0.10']
        command += [PROMPT]
        env = {name: value for name, value in os.environ.items() if name not in AUTH_KEYS}
        env.update(auth)
        try:
            result = subprocess.run(command, input=json.dumps(metrics), text=True,
                                    capture_output=True, env=env, timeout=150)
            if result.returncode:
                raise RuntimeError(f'Claude review exited with status {result.returncode}. Check VPS authentication and quota.')
            if not result.stdout.strip():
                raise RuntimeError('Claude returned an empty review.')
            report = result.stdout.strip()
            for secret in auth.values():
                report = report.replace(secret, '[redacted]')
            print(report[:4000], flush=True)
        finally:
            if cidfile.is_file():
                container_id = cidfile.read_text().strip()
                if len(container_id) == 64 and all(c in '0123456789abcdef' for c in container_id):
                    subprocess.run([DOCKER, 'rm', '-f', container_id], capture_output=True,
                                   timeout=15, check=False)


def main():
    metrics = snapshot()
    print('Backlink SEO snapshot: ' + json.dumps(metrics, sort_keys=True), flush=True)
    auth = load_auth()
    if auth:
        review(metrics, auth)
    else:
        print('Claude review pending: no VPS Claude credential configured.', flush=True)


if __name__ == '__main__':
    try:
        main()
    except (KeyError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        # Do not print subprocess stderr or authenticated request/response bodies.
        if isinstance(error, RuntimeError):
            raise SystemExit(str(error))
        raise SystemExit(f'Backlink SEO review failed ({type(error).__name__}).')
