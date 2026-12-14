The standalone Backlink Engine runs the posting schedule configured in its
admin panel. The separate `backlink-seo-review.timer` collects a report at
09:15 Asia/Colombo every day, including days with no scheduled submission.

The review collects numeric status data through the container's
`tenderhub-backlinks` MCP server in the `tenderhub-backlinks` k3s namespace.
Claude receives that summary with tools
disabled. The review does not load website text, SSH keys, Docker access,
engine secrets, or TenderHub application configuration into Claude.

On the dedicated backlink VPS, build the Claude runner and install the review:

```bash
sudo docker build -t backlink-seo-claude:2.1.337 deploy/seo-review
sudo install -D -m 0644 deploy/seo-review/review.py /usr/local/lib/backlink-seo/review.py
sudo install -m 0644 deploy/seo-review/backlink-seo-review.{service,timer} /etc/systemd/system/
sudo install -d -m 0700 /etc/backlink-seo
sudo systemctl daemon-reload
sudo systemctl enable --now backlink-seo-review.timer
```

Authenticate the VPS runner by adding a single line to the root-owned
`/etc/backlink-seo/claude.env` file. Use `ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. Save the credential
directly on the VPS. The file must have mode 0600. The timer still
records engine status when Claude authentication is pending.

Run and check an immediate review on the VPS:

```bash
sudo systemctl start backlink-seo-review.service
sudo journalctl -u backlink-seo-review.service -n 20 --no-pager
systemctl list-timers backlink-seo-review.timer
```
