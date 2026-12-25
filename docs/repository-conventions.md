# Repository conventions

Comparison refreshed on 2026-11-07. Fumi follows the same tooling and delivery
conventions as the owner's other repositories, scaled to one Email Worker.

## Issue labels

Recorded 2026-12-20 at 17:36 UTC. Apply the
[issue rules](../AGENTS.md#issue-labels) and choose the affected area.

- Use `area: mail` for message handling, delivery, storage and attachments.
- Use `area: routing` for rules, plugins, triage and notifications.
- Use `area: web` for the browser interface and `area: mcp` for client tools.
- Use `area: ci` for build and release workflows and `area: dependencies` for
  dependency updates.

## CI and deployment

- CI runs linting, type checking and the build in one job, and splits the Vitest
  files over 6 runners (`--shard`), because the tests took nearly all of the 5
  to 9 minutes a single job needed (2026-12-24). Each runner still runs one file
  at a time: with 4 at a time, a run on a GitHub runner took 195 seconds and
  [two cases failed](https://github.com/risu729/fumi/actions/runs/51576512884),
  one of them past its 5-second deadline. `CI Check`, the required check, passes
  only when that job and every shard succeed. A PR into `main` that changes only
  `docs/` or Markdown files skips the tests, but not the other checks; runs on
  `main` always run them.
- The optional `Audit mise tools` job runs on PRs that change mise TOML
  files, `mise.lock` or the audit workflow, on every push to `main`, daily
  and on manual dispatch. It checks supported project tools against
  OSV. Review warnings and code scanning alerts when adding or updating
  tools. Findings do not block merging. An incomplete audit fails the job.
- The shared
  [deploy action v4](https://github.com/risu729/wrangler-deploy-action/tree/52b0bb0f6c0969897cb84b47f4d5ebc3650f2d0c)
  uses the caller's pinned `cf` package despite its historical repository name,
  and reads Build Output v1 (`.cloudflare/output/v1`), which `cf` writes from
  1.0.0-rc.0. Fumi uses it for credential-free CI validation and production
  publishing, matching
  [github-notification-cleanup](https://github.com/risu729/github-notification-cleanup/blob/5ca3542b39ffb8df563773c54b181a18073f849a/.github/workflows/worker-deploy.yml).
- Every main push or manual CI run on main whose checks and CodeQL pass deploys
  that commit, as in
  [Pateat's CI](https://github.com/risu729/pateat/blob/200756fda7054e4a7403311402b0ebf2e22dbe33/.github/workflows/ci.yml)
  ([ADR 0002](adr/0002-continuous-deployment.md)). Main runs are serialized and
  never cancelled once running. The deploy job skips a commit that is no longer
  the main head, verifies the catalog database, records pending migrations and a
  Time Travel bookmark, applies them and requires none to remain. One
  `cf deploy --no-provision` then sets the [Worker secrets](#worker-secrets)
  that the `production` environment has, keeps the others, applies Durable
  Object classes and synchronizes the configured triggers (Cron, Workflows
  and queue consumer), as ADR 0002 was amended on 2026-12-23, and
  the shared action verifies the version at 100 percent traffic.
  Version/deployment IDs, commit SHA and run URL appear in the job summaries.
- [Pateat's CodeQL setup](https://github.com/risu729/pateat/blob/cf2be052bb580a65b92379f268252129bd8637c3/.github/workflows/codeql.yml)
  supplies the JavaScript/TypeScript and Actions analyses with extended security
  queries, no dependency or TRAP cache, and SHA-pinned actions. Fumi runs them
  on PRs, main pushes, a weekly schedule, manual requests and before deployment.
  Successful analysis means the scan completed; review code-scanning findings
  separately, since completion alone does not mean there are no findings.
- [Kogane CI](https://github.com/risu729/kogane/blob/5342db6a832c3f3a3f6596fcb8386e69e47489d8/.github/workflows/ci.yml)
  and github-notification-cleanup supply the Actions Timeline convention. Local
  checks stay in mise and hk; workflow permissions, credentials and publication
  stay in GitHub Actions. Action references use
  release tags, and `.github/workflows/actions.lock` records the commit of each.

## Worker secrets

The GitHub `production` environment is the source of the Worker's secrets, as in
the
[handbook](https://github.com/risu729/handbook/blob/main/development/worker-settings.md)
(owner, 2026-12-25 03:16 UTC). The deploy job's `Collect the Worker secrets`
step in [`ci.yml`](../.github/workflows/ci.yml) lists the names, and every
deploy overwrites the Worker's values with the ones set there.

A name that the environment does not have is left out, and the Worker keeps its
value. No value was copied when this started, because Cloudflare never shows a
stored secret again (owner, 2026-12-25 05:25 UTC). Until a value is next
replaced, the Worker may hold its only copy.

- **Set or change:**
  `gh secret set <NAME> --repo risu729/fumi --env production`, then run the CI
  workflow on `main`, or let the next merge deploy it.
- **Remove:** delete it in GitHub first, then on the Worker with the Cloudflare
  API. Leaving a name out never deletes it from the Worker.
- **Never use the Cloudflare dashboard.** An edit there marks the Worker as
  deployed from the dashboard, and `cf` can refuse the next deploy in CI.

The step does not send these. Set them with the Cloudflare API:

- `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, `API_ORIGIN` and `WEBHOOK_ORIGINS` are not
  secret. The handbook makes GitHub Actions variables their source; that move is
  not done yet.
- `GMAIL_IMPORT_ACCESS_TOKEN` is short-lived, so a stored copy would overwrite a
  newer one. Set it for one import.

## GitHub Actions variables

[risu729/infra](https://github.com/risu729/infra) manages this repository's
Actions variables, both the repository's own and those of the `production`
environment, in
[`github/actions-variables.tf`](https://github.com/risu729/infra/blob/main/github/actions-variables.tf).
Change a value there, not in this repository's settings: the next infra apply
puts a value edited on GitHub back without a word here. It did so on 2026-12-25,
when an entry added to `FUMI_ROUTING_RPC_OWNERS` at 10:54 UTC was gone by
11:10 UTC.

1. Merge the infra PR and wait for its apply.
2. Check the value under Settings, Secrets and variables, Actions.
3. Deploy `main` in a CI run started after that. A run created before the change
   can keep the old value, even in a deploy job that starts later.

## Local tooling and dependencies

The shared `repo-checks` preset and `@risu729/tsconfigs/bundler` remain the
source of common policy. Fumi uses TypeScript, import and promise lint plugins
with correctness, suspicious and performance findings treated as errors. The
sequential streaming read has a narrow documented exception because the next
chunk depends on the previous read.

Markdown is checked and formatted by rumdl; Python (the Outlook PST tool) is
checked and formatted by Ruff, targeting Python 3.10 for Ubuntu jammy's
`python3-pypff`; Pkl configuration is validated and formatted; mise
configuration is validated. Oxfmt leaves Markdown, YAML, TOML
and generated lockfiles to their dedicated tools. Existing hygiene,
secret scanning and workflow security checks remain enabled. Windows overrides
only replace POSIX wrappers with equivalent direct tool invocations.

Bun records exact dependency versions and uses the frozen isolated lockfile.
When it resolves a new version (`bun install` after a `package.json` edit,
Renovate's lock updates), `bunfig.toml` limits it to versions published at least
a day ago (`minimumReleaseAge`, transitive dependencies included), except
`@risu729/tsconfigs`, which the shared Renovate preset updates right after a
release. Renovate follows the shared configuration, groups Cloudflare
runtime/build/test dependencies and TypeScript dependencies. It followed the
Vite plugin's beta tag until `cf` 1.0.0, which requires the stable
`@cloudflare/vite-plugin` 2.x (2026-12-09).

The tool lock covers Linux (x64 and arm64, glibc and musl), Apple silicon macOS
and Windows (owner decision, 2026-12-18). mise installs Oxfmt as a standalone
binary via Aqua. It installs Oxlint via its embedded aube: its dependency graph
is locked under `.mise/locks/`, and each install must show npm provenance from
the repository `mise.lock` records for it. LF line endings (`.gitattributes`),
private mail exclusions and generated Cloudflare type exclusions are retained.
There is no `.editorconfig`; formatting follows each tool's default
([repo-checks ADR 0002](https://github.com/risu729/repo-checks/blob/main/docs/adr/0002-no-editorconfig.md)).

## Intentional differences

PRs only validate locally: there is no preview mailbox or production-data
binding exposed to a preview.

The catalog migrations are exercised against local D1 in CI and applied to
production by the deploy job before upload
([ADR 0002](adr/0002-continuous-deployment.md)). Provisioning the database stays
a separate step in the [catalog runbook](archive-catalog.md). There is no
Container rollout, multi-Worker release ledger, extension packaging, browser
suite, package release or release attestation in this single-Worker slice. Those
checks belong to the corresponding products in Pateat, Kogane or Kuebiko. The
deploy job does not reuse an artifact from the `Lint and build` job: it checks
out the same commit after `CI Check` passes and rebuilds it for publication.

Branch protection is separate GitHub repository configuration, not a workflow
file. The aligned default-branch ruleset requires pull requests, the GitHub
Actions `CI Check`, signed commits, linear history, and CodeQL analysis that
blocks every new alert a pull request introduces, whatever its severity or
level. A push dismisses earlier approvals. It prevents deletion and
force-pushes, with the same repository-administrator bypass as Pateat and
Kogane, which works only through a pull request. As in the reference
repositories, it does not require an approval count or strict up-to-date status
checks. Contributors must still obtain the independent review that AGENTS.md
requires for implementation and test changes; a zero approval-count policy does
not waive it.

Mail route acceptance, Gmail inbox placement and original-byte archival are
verified independently of CI and deployment. See the
[ingress runbook](ingress.md).
