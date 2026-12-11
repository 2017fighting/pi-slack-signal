# 09: Cluster onboarding (home-ops)

**What to build:** The relay running in the homelab cluster, reachable by the laptop's plugin
over a single token-guarded machine hop, deployed the way every other app there is.

**Blocked by:** 08.

**Status:** ready-for-agent
**Repository:** the work happens in `home-ops`, not in this repository.

- [ ] `apps/pi-slack-signal/` holds a HelmRelease, a ConfigMap (Valkey URL with db 4 and the
      `pisig:` prefix, log level), a SOPS-encrypted secret and an HTTPRoute.
- [ ] The app-registry row declares the name `edge: gated` with `machinePaths: ['/ws']`, and the
      policy table carries exactly one path-scoped bypass for that literal path — the shape
      ADR-0061 established — with the cluster's lint/gate model passing on both halves.
- [ ] The deployment has no PVC, runs non-root with a read-only root filesystem, and passes its
      startup, readiness and liveness probes against `/healthz`.
- [ ] The laptop dials `wss://<host>/ws` with `PISIG_TOKEN` and the walking-skeleton behaviour
      (ticket 01) works end to end from outside the cluster.
- [ ] Slack needs no route into the cluster: the only outbound dependency is Slack over Socket
      Mode.
- [ ] Destroying the pod loses no pending decision and posts no duplicate on restart.
- [ ] The home-ops documentation names this app where the retired piswitch app used to be, and
      records that the Slack destination in pi-notify was removed in the same change.
