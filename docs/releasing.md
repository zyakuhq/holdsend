# Releasing

All four packages share one version and are published together by the Release workflow ([.github/workflows/release.yml](../.github/workflows/release.yml)), with npm provenance.

1. Update every status line that says "unreleased" or "nothing published yet" (README, package READMEs, SECURITY, protocol), and move the "unreleased" section of [CHANGELOG.md](../CHANGELOG.md) under the version and date.
2. Set the same version in every `packages/*/package.json`, and in their `@holdsend/core` dependency. `npm run check` fails if they disagree, if a package would publish anything but its build output, README, LICENSE and NOTICE, or if a package cannot be loaded with import and require.
3. Run `npm run build && npm run smoke:packed && npm run types:packed`. It packs the four packages, installs the tarballs in an empty folder outside the repository and runs `scripts/smoke-node.mjs` there, so it tests what npm would serve before anything is published; it fails if a package pulls a second `@holdsend/core` (CI's oldest-Node job runs it too, on Node 22 and 20.0.0; [decision 0020](decisions/0020-smoke-test-the-tarballs.md)).
4. Run the Release workflow by hand. A manual run always dry-runs; read what it would publish.
5. Merge, then push a tag `v<version>` on that commit. The workflow builds and checks without any secret, then waits for a reviewer of the `npm-release` environment (the project lead) to approve publishing. It publishes core first and then the rest, skipping any version already on npm (so a re-run finishes a half-done release), and creates the GitHub release.
6. After the npm approvals, copy `scripts/smoke-node.mjs` into an empty folder, run `npm i @holdsend/core@<version> @holdsend/server@<version> @holdsend/web@<version> @holdsend/react-native@<version> fake-indexeddb` there, and run `node smoke-node.mjs` on Node 20.0.0 and on the current Node. Run it from a copy: run in place, Node finds the repository's own packages instead of the installed ones. It loads every subpath (`./emergency`, `./drafts`) as npm serves it.
7. If people may upgrade from this release, add its packages as aliased dev dependencies and run the upgrade tests against them too ([decision 0043](decisions/0043-upgrade-tests-against-the-released-packages.md)). Remove the note in the README that says the version is not on npm yet.

A version with a dash (for example `0.2.0-rc.1`) is published under the `next` tag, never `latest`.

Publishing uses npm trusted publishing: each package on npm trusts this repository's `release.yml` in the `npm-release` environment, and the workflow proves who it is with a short-lived GitHub identity. There is no npm token, so there is nothing to leak or rotate.

The trusted publishers allow staging only (`npm stage publish`, npm 11.15.0 or later). A release therefore needs two approvals from the project lead:

1. In GitHub, approve the publish job in the `npm-release` environment.
2. On npmjs.com, approve each staged package with 2FA, `@holdsend/core` first. Until then nobody can install the new version, and `npm view` does not show it.

The GitHub release is created when the workflow finishes, which can be before the npm approvals.

A newly added trusted publisher stays "pending validation" until the first publish through it. npm sets a deadline for that; if it passes, add the publisher again.
