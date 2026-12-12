# Publishing the image

The relay image is published by `publish-image.workflow.yml` in this directory. That is a
complete GitHub Actions workflow, byte for byte what `.github/workflows/image.yml` must
contain — it lives here, not there, because the swarm's GitHub App that pushes this
repository has no `workflows` permission, and GitHub refuses any push that creates or edits
a file under `.github/workflows/`.

## Install it once

A repository admin (or anyone with a token that has the `workflows` permission) moves the
file into place, with no edit:

```sh
mkdir -p .github/workflows
git mv docs/ci/publish-image.workflow.yml .github/workflows/image.yml
git commit -m "ci(image): publish the relay image on a version tag"
git push
```

After that, pushing a version tag publishes the image; nothing else does.

```sh
git tag v0.1.0
git push origin v0.1.0
# → ghcr.io/<owner>/pi-slack-signal:0.1.0 and :latest, linux/amd64 + linux/arm64
```

## What it publishes

| Tag | Use |
| --- | --- |
| `<version>` (`0.1.0`) | **what the deployment pins** — one named build, so a rollback is one tag |
| `latest` | for looking around, never for a deployment |

One manifest covers both `linux/amd64` and `linux/arm64`, so the same tag runs on a laptop
and on the homelab node. The workflow needs no repository secret: it authenticates to
`ghcr.io` with its own `GITHUB_TOKEN` and the `packages: write` permission it declares.

## Until it is installed

Nothing publishes, and the image is built locally instead:

```sh
docker buildx build --platform linux/amd64,linux/arm64 -t pi-slack-signal .
```

The Dockerfile is in the repository root and does not depend on this directory. The start
contract it has to satisfy is verified without a container by
[`test/image-contract.test.ts`](../../test/image-contract.test.ts), which builds the same
binary and starts it with only the five environment variables.
