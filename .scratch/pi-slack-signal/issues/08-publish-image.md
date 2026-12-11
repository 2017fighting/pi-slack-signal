# 08: Ship the image

**What to build:** A published container image of the relay that starts from environment
variables alone and is ready for the cluster.

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] A Dockerfile builds the relay from the workspace lockfile into a distroless, non-root
      image with a read-only root filesystem and no PVC.
- [ ] CI publishes a multi-arch image to the registry on a version tag, and the repository
      documents which tag the deployment pins.
- [ ] The container starts with `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_USER_ID`,
      `PISIG_TOKEN` and `VALKEY_URL` and nothing else.
- [ ] It refuses to start, with a named missing variable, when any required one is absent.
- [ ] `/healthz` answers inside the container without contacting Slack.
- [ ] Socket Mode connectivity is reported in the logs at startup, so a bad Slack token is
      distinguishable from a bad Valkey URL.
- [ ] The image tag and its build workflow are documented in the README next to the
      `pi install` instructions.
