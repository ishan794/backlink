# Deploying the backlink engine (Docker + Kubernetes)

| Path | Purpose |
|---|---|
| `docker/Dockerfile` | Multi-stage image: Node 22 Alpine, Chromium, non-root uid 10001, `tini` as PID 1. Build context: `marketing-engine/`. |
| `k8s/base/` | Namespace (Pod Security `restricted`), ServiceAccount (no token), ConfigMap, 10Gi PVC, Deployment (1 replica, `Recreate`, read-only root filesystem), ClusterIP Service and NetworkPolicies. |
| `k8s/overlays/vps/` | Single-node k3s: image imported locally (`imagePullPolicy: Never`), a 5Gi PVC, and the VPS public IP as the expected egress IP. |

## Build and deploy on the k3s node

```bash
cd /root/backlink
docker build -f deploy/docker/Dockerfile -t tenderhub-backlinks:1.0.0 marketing-engine
docker save tenderhub-backlinks:1.0.0 | k3s ctr images import -

kubectl apply -f deploy/k8s/base/namespace.yaml
# Once only: random keys generated on the server; never commit or print them.
kubectl -n tenderhub-backlinks create secret generic backlink-engine-secrets \
  --from-literal=MARKETING_API_KEY="$(openssl rand -hex 32)" \
  --from-literal=BACKLINK_CREDENTIAL_KEY="$(openssl rand -hex 32)"

kubectl apply -k deploy/k8s/overlays/vps
kubectl -n tenderhub-backlinks rollout status deploy/backlink-engine
```

To roll out a new version, give the image a new tag, import it, update `newTag` in the overlay, and apply.

**Never rotate `BACKLINK_CREDENTIAL_KEY` without re-entering the credentials.** The sealed credentials and sessions can't be opened with a new key.

## Use it

The service isn't exposed: it has no Ingress and no LoadBalancer. To reach it from the node, use a port-forward:

```bash
kubectl -n tenderhub-backlinks port-forward svc/backlink-engine 14000:4000
KEY=$(kubectl -n tenderhub-backlinks get secret backlink-engine-secrets -o jsonpath='{.data.MARKETING_API_KEY}' | base64 -d)
curl -H "x-marketing-key: $KEY" http://127.0.0.1:14000/api/v1/backlinks/summary
```

To reach it from your PC, open an SSH tunnel to that port-forward (`ssh -L 14000:127.0.0.1:14000 root@<vps>`). Then point the MCP server at it with `BACKLINK_ENGINE_URL=http://127.0.0.1:14000`. The admin panel for account emails, passwords and Gmail is at `http://127.0.0.1:14000/backlinks-admin` through the same tunnel. See docs/backlink-engine.md.

## Network rules

- **Inbound:** the NetworkPolicies deny everything by default. Only pods in a namespace labelled `tenderhub.lk/role: admin-web` may call port 4000. `kubectl port-forward` still works for operators.
- **Outbound:** the engine may reach DNS, plus ports 80, 443 and 993 (Gmail IMAP, for verification emails) on public addresses. Private ranges and the cloud metadata address are blocked, so a hostile page loaded in Chromium can't reach other cluster services.

## Notes

- The engine runs in `BACKLINK_MODE=test`, which probes, logs in and monitors for real but never submits anything. Switch to `live` in the ConfigMap only when the content is approved and the sites' terms allow it.
- The "Human sign-in" step opens a visible browser window, which needs a desktop. It can't run inside the cluster. Do human sign-ins from a workstation instead.
