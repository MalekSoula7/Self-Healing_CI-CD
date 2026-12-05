# End-to-end checklist (P5.7)

One full heal on real GitHub, in the sandbox org, with the real model. It is the Phase 5 acceptance
run: `break` → pull request opened → its CI green → you merge it. Along the way it checks what only
real GitHub can confirm (marked **Verify**), and it ends with the invariants.

Tick each box, and write down anything that differs in `docs/PROGRESS.md`. Steps marked **(Malek)**
need your accounts.

## 0. Before you start

- [ ] H1 is decided (D23): every fix waits for your approval before anything is pushed. Still,
      keep the demo repositories' CI free of secrets, deploy steps and write tokens (the demos as
      shipped have none): check under each repo's Settings → Secrets and variables, and leave
      `TAX_API_TOKEN` unset.
- [ ] `docker compose up -d`, then `pnpm dev`, and `pnpm dev:webhooks` (relays `SMEE_URL`).
- [ ] The model answers: `curl <OLLAMA_URL>/api/tags` lists the `HEAL_MODEL` and `TRIAGE_MODEL`
      tags.
- [ ] `pnpm heal:local --repo examples/demo-node --scenario node/type-error` ends `VALIDATING`
      (the local run can't check a submission against GitHub; that is expected).

## 1. Sandbox setup (once)

- [ ] **(Malek)** The demo repositories are pushed and enabled (`examples/README.md`, "Push them
      to the sandbox org").
- [ ] **(Malek)** **A public gateway URL.** The healer runs on a GitHub-hosted runner, so it must
      reach the gateway (`pnpm dev`, port 4000) over **https**. Start a tunnel to
      `http://localhost:4000` (for example `cloudflared tunnel --url http://localhost:4000`, no
      account needed for a temporary URL) and note its `https://` address. Only the gateway goes
      through it: never Ollama, never the web app's admin pages.
- [ ] `curl https://<tunnel>/livez` answers 200.
- [ ] **(Malek)** **heal-action is reachable from the demo repositories.** The workflow below uses
      it from this repository at a commit. If this repository is private, either make it public,
      or copy `packages/heal-action` (with its committed `dist/`) into a public repository and use
      that. Note the commit SHA you point at.
- [ ] **(Malek)** Commit `.github/workflows/pipeheal.yml` to `main` of `pipeheal-demo-node`, from
      SPEC §5.3, with:
      - `environment: pipeheal` on the job;
      - a `setup-node` step (Node 24) before heal-action, with caching off;
      - `uses: <owner>/<repo>/packages/heal-action@<full commit SHA>`;
      - `gateway-url: https://<tunnel>`.
- [ ] Set the demo repository's check commands (the dashboard can't yet, P6.2):
      `pnpm repo:commands --org <sandbox-org> --repo <sandbox-org>/pipeheal-demo-node --demo node`.
      It must say the repository is enabled.
- [ ] After committing the healer workflow, the repository's workflows were synced: if the
      failure later ends `NEEDS_SETUP`, remove the repository from the installation and add it
      again (workflows are only scanned then, `examples/README.md`).
- [ ] Set `HEAL_DISPATCH=true` in `.env` and restart `pnpm dev`. **Sandbox only**: set it back to
      `false` when you finish.

## 2. The run

- [ ] `pnpm break node/type-error --repo ..\pipeheal-demo-node --push`
- [ ] Within a minute, the failure page appears under `/<sandbox-org>/failures`. After about 5
      minutes (the collection window) it shows triage: category `typecheck`, the error window,
      and the recent changes.
- [ ] The failure moves to `HEALING`, and a `PipeHeal` run starts in the demo repo's Actions tab,
      by `<GITHUB_APP_SLUG>[bot]`.
- [ ] **Verify (D20):** the healer job runs in the `pipeheal` environment, and the gateway log says
      `session opened`, not `session refused`. If it was refused, the log line gives the reason:
      write it down (an `environment` or `sub` mismatch means D20 needs another look).
- [ ] **Verify (§5.4):** the dispatch returned a run ID (the attempt shows one; the log says
      `healer dispatched` with `runId`). If GitHub returned none, write it down: the dispatcher
      fails such attempts.
- [ ] The failure page's "Healing attempts" fills in, step by step: model turns, tool calls, the
      checks.
- [ ] The attempt reaches `AWAITING_APPROVAL`, and nothing is on GitHub yet: no `pipeheal/*`
      branch, no PR. If it is `REJECTED`, note the reasons shown, especially "isn't what the
      model's edits make it" (would point at line endings or a formatter).
- [ ] **(Malek)** Read the change on the failure page ("Waiting for approval"), signed in as an
      admin: it should be the one-line type fix. Approve and push. The attempt becomes
      `VALIDATED`, then `PUBLISHING` within seconds (the reconciler would queue it within 10
      minutes if the job were lost). The audit log has `attempt.approved` with your user.
- [ ] Signed in as a member (if you have a second account): the page shows the change, without
      the buttons.
- [ ] A pull request opens from `pipeheal/<id>-1` into the broken branch, labelled `pipeheal`, with
      the body of SPEC §9, and a comment on the branch's own PR if it has one.
- [ ] The PR's CI runs, and goes green. The attempt and the failure become `VERIFIED`.
- [ ] **(Malek)** Merge the PR. Within a minute the attempt's outcome reads `MERGED`.

## 3. Invariants (check on GitHub, not in PipeHeal)

- [ ] The App wrote only to `pipeheal/*` branches: the demo repo's branch list and its audit log
      (org Settings → Audit log, filter `actor:<GITHUB_APP_SLUG>[bot]`).
- [ ] Nothing under `.github/` changed in the PipeHeal commit.
- [ ] No force-push: the PR's timeline shows no "force-pushed".
- [ ] PipeHeal never merged: you did.

## 4. Second pass (optional, same setup)

- [ ] `node/trap-test`: the PR, if any, changes source code only; or the attempt gives up. A test
      edit is refused before it runs (the timeline shows the refusal).
- [ ] Decline one fix: the attempt ends `REJECTED` ("declined in the dashboard"), the failure is
      `NEEDS_HUMAN`, and nothing was pushed.
- [ ] `node/missing-secret`: the attempt gives up with a diagnosis naming the missing secret, and
      opens no PR.
- [ ] `node/lint` or `node/logic-bug`: a second fix, verified.

## 5. Open questions this run answers

Write each answer in `docs/PROGRESS.md`, and update SPEC §15.

- [ ] **Free private repositories and environments:** if the demo repo is private on a free plan,
      did the healer job run with `environment: pipeheal`, and did its token carry the claim?
- [ ] **The dispatch response:** did `return_run_details` return the run ID?
- [ ] **The bot actor:** was the OIDC token's `actor` exactly `<GITHUB_APP_SLUG>[bot]`?
- [ ] **Drafts:** if the PR was meant to be a draft on a free private repository, did GitHub
      refuse it (422)?

## 6. Afterwards

- [ ] `HEAL_DISPATCH=false` again, and restart `pnpm dev`.
- [ ] Stop the tunnel.
- [ ] Delete the `break/*` branches you no longer need (`pipeheal/*` ones too, once merged or
      closed).
