# TenderHub Backlinks: Claude plugin guide

The plugin gives Claude the backlink engine's tools: the weekly ad schedule, site form mapping, test runs with screenshots, posters, account sign-in and Gmail verification. It also adds two skills: **weekly-backlink-ads** and **map-site-form**.

```
tenderhub-backlinks-plugin.zip      ← upload this
tenderhub-backlinks/
  .claude-plugin/plugin.json
  .mcp.json                         ← starts server/backlinks-mcp.mjs with BACKLINK_SSH_HOST=root@51.79.164.56
  server/backlinks-mcp.mjs          ← no dependencies; opens its own SSH tunnel to the engine
  skills/weekly-backlink-ads/SKILL.md
  skills/map-site-form/SKILL.md
```

## How it fits together

| Part | Runs where | When |
|---|---|---|
| Weekly schedule (makes and publishes the ads) | Engine on the VPS (k3s) | 24/7, checks every 10 minutes; Claude doesn't need to be open |
| Form mapping, test-run review, reports | Claude with this plugin | When you ask, or from a weekly Claude scheduled task |
| Approving ads, allowing publishing on a site, passwords, Gmail | Admin panel | Staff only |

## 1. Install the plugin in Claude

You need:
- **Node.js** and **OpenSSH** on this PC (both are already installed);
- the key at `%USERPROFILE%\.ssh\tenderhub_vps` (already set up).

1. In Claude, open **Customize → Plugins**.
2. Click **Add → Upload plugin**.
3. Choose `claude-plugin\tenderhub-backlinks-plugin.zip` and enable the plugin.
4. Start a new chat or Code session and ask: *"Show the backlink schedule status."* The first call opens the SSH tunnel, which takes a few seconds.

If the upload is refused, try uploading the `tenderhub-backlinks` folder zipped as a folder.

**Not "Add custom connector":** that option is for MCP servers on a public HTTPS address. The engine is deliberately not exposed to the internet. The plugin reaches it over SSH instead.

## 2. Turn the weekly schedule on (admin panel)

1. Open a tunnel and go to `http://127.0.0.1:14001/backlinks-admin` (see `deploy/README.md`).
2. **Weekly ad schedule**:
   - ads per week **5**;
   - ads per site per week **1**;
   - days Mon–Fri, hour 10 (Sri Lanka time);
   - tick **Schedule on**, then **Save schedule**.
3. Optional: **Auto-approve scheduled ads**. This is recorded with your name. Without it, each ad waits in **Backlink posts** until you approve it.
4. **Published posters** lists every run: poster, status and live listing URL. Use **Record live URL** when a site publishes after review.

**Ads per site:** most directories allow one listing per business and treat repeats as spam. The default is 1 ad per site per week, and a site whose form creates an account gets one listing ever. Raise the per-site limit (maximum 5) only for sites whose rules allow several posts.

**Test or live:** in test mode (the default) every ad fills the real form and takes a screenshot, but never submits. Going live means changing `BACKLINK_MODE` in the ConfigMap.

## 3. Let Claude do the form work

Ask Claude: *"Map the form for site 12"* or *"Run this week's backlink ads"*. Claude then:
1. inspects the site's form from the VPS (`backlinks_inspect_form`);
2. writes the field mapping (`backlinks_set_form_mapping`):
   - business details are mapped to `profile.*` keys, never invented;
   - a password is only typed into password fields;
3. runs a test fill and checks the screenshot (`backlinks_view_run_screenshot`);
4. tells you when the site is ready. You then click **Allow publishing** on that site in the panel.

Business details such as phone, district and address come from the account profile. Set them by running `scripts\set-account.ps1`. It asks for them after the password, and you can press Enter to skip the Gmail App Password.

## 4. Optional: a weekly Claude check-in

In Claude, open **Scheduled tasks** and create a weekly task, for example Monday 09:00, with this prompt:

> Use the weekly-backlink-ads skill: check the TenderHub backlink schedule, map forms for any sites without a mapping, review this week's test screenshots and report published listing URLs and anything waiting for me.

A desktop scheduled task runs only while this PC is on and Claude is open. The posting itself does not depend on it: the engine's schedule runs on the VPS around the clock.

## Security notes

- The plugin holds no secrets. The engine key is read over SSH from the Kubernetes secret, kept only in memory, and never logged.
- CAPTCHA, Cloudflare and 2FA always stop and wait for a person.
- Claude cannot approve content, allow automation, set passwords, delete sites or publish live. Those stay with staff in the panel.
