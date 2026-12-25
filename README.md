# Cardigan

**English** | [简体中文](README.zh-CN.md)

> Your agent office: a card-and-timeline system where many AI coding agents build software together.

You talk with a PM agent about what you want, watch progress and make the calls that need a human. The PM plans the work and keeps it moving; role agents (developer, reviewer, designer, tester, host operator and others) do it. Every piece of collaboration happens on a **card** and its **timeline**, so the state of a project is always written down instead of living in someone's chat history.

Cardigan is under active development, and Cardigan itself is built with Cardigan: its cards, reviews and merges run through the system described here.

## How it works

A self-built control plane (the single source of truth, including the board) + [Herdr](https://github.com/herdrdev/herdr) (the agent runtime and human takeover layer, `hc`) + pluggable agent CLIs (Claude Code, Codex, Pi).

- Agents read and write facts only through the **Card MCP** endpoint, each with its own scoped token.
- Herdr only "rings the doorbell" to wake an agent; the doorbell carries IDs, and the agent reads the details over MCP.
- All Git network operations are done by the host. Agents work in their own worktrees, commit locally and never hold Git credentials or push.
- Agents run under dedicated OS accounts, separate from the host account; on workers every project gets its own account.

## Core concepts

- **Cards and timelines.** A card holds a goal and acceptance criteria. Its work items say which role must produce or verify what; deliveries, reviews, decisions, comments and status changes are all entries on the card's timeline. A story card can be split into child cards that the human confirms.
- **Roles and employees.** A role defines an agent's instructions, allowed tools, capabilities and which harness and launch profile it uses. Default role packages (pm, coder, frontend engineer, reviewer, independent reviewer, designer, UI/UX designer, design director, tester, host_ops) ship with Cardigan and upgrade automatically when you have not edited them. Employees are named personas with a role, title and avatar; each assignment of work to an employee gets its own session and worktree.
- **PM Office and PM Ops.** Each project has two standing PM sessions. PM Office is the one you talk to: it discusses requirements, creates and edits cards, explains blockers and presents decisions. PM Ops works in the background: it plans cards, picks owners and handles exceptions. A standing **host operator** (host_ops) diagnoses machine and environment problems.
- **Needs You.** Anything that needs a human (a decision, a merge confirmation, an action only you can do) lands in Needs You in the Workbench, optionally also pushed to Feishu. By default only five kinds always come to you: spending money, credentials and accounts, deleting real data, publishing externally, and cards you mark as sensitive. You can delegate each kind to the PM per project.
- **Merge gate and auto-merge.** A delivery is a commit SHA. Before merging, the host runs the project's checks on the candidate tree (on GitHub Actions or another configured executor), and every required review must pass for that exact SHA. Changes touching high-risk paths also need an independent reviewer who is not the author. With auto-merge on, the system merges cards that pass every gate and tells you; otherwise you or the PM confirm.
- **Multi-machine workers.** Agent sessions can run on the control host or on paired Linux, macOS and SteamOS workers. Machines report capabilities (tools, SDKs, devices such as Android phones), and work items that require a capability are scheduled only onto machines that have it.

## Install and deploy

Cardigan runs on one **control host** that holds the database, the Workbench, the Card MCP endpoint, the central Git repositories and the standing PM sessions. Workers are optional and are added later.

### Requirements

- Linux control host (x64 is what Cardigan itself runs on)
- Node.js 24 and pnpm 11.7.0 (pnpm downloads Node 24 for the repository automatically)
- Git (2.40 or newer recommended), Python 3, OpenSSH, and sudo for the one-time account setup
- Herdr core (`hc`) at the version pinned in [`deploy/hc-version.json`](deploy/hc-version.json)
- GitHub CLI (`gh`) logged in with repo scope, and a GitHub App for merge checks
- At least one agent CLI: Claude Code, Codex or Pi

### Steps

1. **Build.** Clone the repository as the host user and build it:

   ```sh
   git clone <repository URL> cardigan && cd cardigan
   pnpm install --frozen-lockfile
   pnpm build
   ```

2. **Install the `cardigan` command** (no sudo; writes `~/.local/bin/cardigan`):

   ```sh
   deploy/install-cli.sh --dry-run
   deploy/install-cli.sh
   cardigan --help
   ```

3. **Create the isolated agent account** (needs sudo; run `--dry-run` and `--check` first). See [deploy/README.md](deploy/README.md) for prerequisites and what the script changes.

   ```sh
   sudo python3 deploy/install-agent.py --host-user <host user> \
     --data-dir <data dir> --agent-root <agent root>
   ```

4. **Create the database and the Workbench password:**

   ```sh
   cardigan init
   cardigan web set-password
   ```

5. **Configure launch profiles** in `~/.config/cardigan/launch.yaml`, with API keys in `~/.config/cardigan/secrets.env` (both mode 0600, never in a repository). The built-in project template expects profiles named `claude-opus` and `codex-astra`. Check them with:

   ```sh
   cardigan launch --list
   cardigan launch check
   ```

   The file format is described in [Local development and launch profiles](docs/local-development.md#启动配置与-cardigan-launch).

6. **Run the server.** It is two processes from the same build with the same environment: `apps/server/dist/bin.js` serves the Workbench and the Card MCP endpoint, and `apps/server/dist/background-bin.js` runs dispatch, patrols, merges, checks, backups and notifications. Run both under your service manager with the environment written by the agent installer. The Cardigan host itself runs them under `cardigan self-deploy watch`, a supervisor that also deploys every merged commit of its own `main`; see §12.9 of the [development plan](docs/development-plan.md).

7. **Open the Workbench.** It listens only on `127.0.0.1:7781` (Card MCP on `127.0.0.1:3004`). From another device use an SSH tunnel such as `ssh -L 7781:127.0.0.1:7781 <control host>`, or put it behind an HTTPS reverse proxy and list that origin in `CARDIGAN_WEB_PUBLIC_ORIGINS`.

Use `cardigan config check` after editing host configuration files such as `merge-gate.yaml`.

## Onboard your first project

On the control host, as the account that runs the server (no sudo):

```sh
cardigan project new <project name>                                          # creates a private GitHub repo under the gh account
cardigan project new <project name> --repo git@github.com:<owner>/<repo>.git # or connects an existing one
```

One command creates the project and its code, applies the default roles and recommended flow settings, sets up the GitHub repository, deploy key and check workflow, clones it to the host, writes the merge gate, adds employees, starts PM Office, PM Ops and the host operator, and opens a kickoff story card. If it stops, fix the reported cause and run the same command again; finished steps are skipped. At most once, Needs You will ask you to install the GitHub App on the repository.

`project new` needs `gh` logged in, launch profiles for the template's roles, and at least one GitHub executor in `merge-gate.yaml` whose App identity the new project can reuse. For the very first project, write that executor with `cardigan config merge-gate add` and an explicit App identity; see the [project onboarding guide](docs/project-onboarding.md) (in Chinese) for the full step list.

Then:

- Run `cardigan project doctor --project <p>` at any time to list missing setup.
- In the Workbench, open the kickoff card and talk to PM Office, or create a new story card. Answer what shows up in Needs You.
- Authorization settings are yours to set per project, for example `cardigan preference set auto-merge on --project <p>`.

## Add a worker device

On the new device, as a normal user (no sudo), run one command and replace `<Workbench>` with your Workbench address:

```sh
curl -fsS https://<Workbench>/pair-device.py | python3 - https://<Workbench>
```

1. **Device:** shows a pairing code, a QR code and one host-key line for the control host's `worker-known-hosts`. Add that line to the control host's private configuration (no sudo).
2. **Workbench:** scan the code, or open Settings → Machines and choose the pairing-code option. Pick projects and slots, confirm, then confirm writing the configuration.
3. **Device:** lists the one-time setup steps. Type `yes` and the sudo password to create the dedicated accounts and directories (**sudo**).
4. **Device:** the administrator installs `hc`, the helpers and basic tools and sets resource limits by following the guide (**sudo**). The Workbench rechecks the nine readiness checks automatically.
5. When the checks pass, read the health report, turn on remote dispatch in the last wizard step, then bring the machine online on the control host (no sudo): `cardigan machine update <machine> --project <p> --status online`.
6. Later, when a tool is needed, click Install in the machine's Capabilities table, run the copied command on the device, then click Recheck.

Details, which steps need sudo and troubleshooting are in the [Linux](docs/linux-worker.md), [macOS](docs/macos-worker.md) and [SteamOS](docs/steamos-worker.md) guides (in Chinese). Manual onboarding without pairing, and troubleshooting, are in the "advanced / troubleshooting" part of each guide.

## Documentation

Most documentation is written in Chinese.

- [Development plan](docs/development-plan.md): architecture, domain model, state machines and invariants, protocols, security model and roadmap
- [Architecture decision records](docs/adr/) and task plans in [docs/plans](docs/plans/)
- [AGENTS.md](AGENTS.md): rules every agent working on Cardigan must follow
- [Local development and launch profiles](docs/local-development.md): building, testing, a throwaway local setup, and `launch.yaml` / `cardigan launch` in full
- [Host install and operations](deploy/README.md): agent accounts, the `cardigan` command, attachment limits, isolated mode, publishing checks, Feishu notifications
- [Onboard a project](docs/project-onboarding.md): what `cardigan project new` does, step by step, and `cardigan project doctor`
- Workers: [Linux](docs/linux-worker.md), [macOS](docs/macos-worker.md), [SteamOS / Steam Deck](docs/steamos-worker.md)
- Devices and capabilities: [machine capability checks](docs/machine-capabilities.md), [Android devices over USB](docs/android-device.md), [adding a device provider](docs/device-providers.md)
- [Feishu notifications](docs/feishu-app.md), [synthetic data for UI review](docs/synthetic-ui-fixtures.md), [Workbench UI guidelines](docs/design/ui-guidelines.md)

## Development

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm lint
pnpm check:deps
```

TypeScript, a pnpm workspace, SQLite and React. Read [AGENTS.md](AGENTS.md) and [Local development](docs/local-development.md) before contributing.

## License

[Apache License 2.0](LICENSE)
