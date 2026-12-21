#!/usr/bin/env bash
# Run on the single k3s node after pre-import and the network-isolated migration rehearsal.
set -euo pipefail
umask 077
ns=tenderhub-backlinks
base=tenderhub-backlinks:2.0.6-dashboard-results-20261214
img=tenderhub-backlinks:2.1.0-growth-r1-20261216
k() { kubectl -n "$ns" "$@"; }
live=$(k get deploy backlink-engine -o jsonpath='{.spec.template.spec.containers[?(@.name=="engine")].image}')
test "$live" = "$base"
test "$(k get deploy backlink-engine -o jsonpath='{.spec.strategy.type}/{.spec.replicas}/{.status.readyReplicas}')" = Recreate/1/1
k3s ctr images ls -q | grep -Fx "docker.io/library/$img"
k3s ctr images ls -q | grep -Fx "docker.io/library/$base"
snapshot=$(mktemp -d /root/backlink-backups/growth-rollout-XXXXXXXX)
echo "$snapshot"
k get deploy backlink-engine -o yaml > "$snapshot/deployment.yaml"
k exec deploy/backlink-engine -c engine -- cat /app/storage/marketing_engine.db > "$snapshot/before.db"
(cd "$snapshot"; sha256sum before.db deployment.yaml > checksums; sha256sum -c checksums)
python3 - "$snapshot/before.db" <<'PY'
import sqlite3,sys
d=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True)
assert d.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
assert not d.execute('PRAGMA foreign_key_check').fetchall()
for table,condition in [
 ('backlink_publications',"status IN ('PUBLISHING','QUEUED','RETRY')"),
 ('backlink_bulk_runs',"status IN ('queued','running')"),
 ('backlink_discovery_runs',"status='running'"),
 ('backlink_autonomy_runs',"status='running'"),
 ('backlink_job_locks',"expires_at>CURRENT_TIMESTAMP")]:
 assert not d.execute("SELECT 1 FROM "+table+" WHERE "+condition+" LIMIT 1").fetchone(), 'Busy '+table
assert d.execute("SELECT 1 FROM backlink_autonomy WHERE enabled=1 AND emergency_stop=0 AND next_cycle_at>datetime('now','+75 seconds')").fetchone(), 'Wait for next quiet window'
print('Checked snapshot and idle window',d.execute("SELECT count(*) FROM backlink_links").fetchone()[0],'tracked')
PY
undo() {
  echo "Restoring previous engine image, keeping persistent storage"
  k set image deployment/backlink-engine engine="$base"
  k rollout status deployment/backlink-engine --timeout=180s
}
k set image deployment/backlink-engine engine="$img"
if ! k rollout status deployment/backlink-engine --timeout=180s; then undo; exit 1; fi
if ! k exec deploy/backlink-engine -c engine -- node -e '
 (async()=>{
   const assert=require("node:assert/strict");
   const base="http://127.0.0.1:4000";
   assert((await fetch(base+"/health")).ok);
   const url=base+"/api/v1/backlinks/growth";
   assert.equal((await fetch(url)).status,403);
   const r=await fetch(url,{headers:{"x-marketing-key":process.env.MARKETING_API_KEY}});
   assert(r.ok);
   const g=(await r.json()).data;
   assert(g.state.active && g.scheduled && g.links.tracked>=17 && g.registered>=351 && g.daily_limit===3);
   console.log(JSON.stringify({tracked:g.links.tracked,sites:g.registered,active:g.state.active,limit:g.daily_limit,next:g.state.next_cycle_at}));
 })().catch(()=>process.exit(1));'; then undo; exit 1; fi
k get pods
