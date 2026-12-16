<p align="center">
  <img src="apps/vscode/assets/icons/icon.png" width="76" alt="" />
</p>

<h1 align="center">OpenProvider</h1>

<p align="center">
  A VS Code coding agent for free-tier APIs.<br />
  <strong>When one provider hits a rate limit, continue the same task with another.</strong>
</p>

<p align="center">
  <a href="#install-from-source">Install</a> ·
  <a href="#set-up-your-providers">Choose providers</a> ·
  <a href="#when-a-provider-hits-a-limit">Rate limits</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="https://github.com/Albis0/OpenProvider/issues">Issues</a>
</p>

<p align="center">
  <img src="docs/fork/provider-switch.png" width="560" alt="Example chat notification showing a switch from Gemini to Groq with 90 seconds left until Gemini can be retried" />
</p>

Say you're fixing a failing test in `packages/web`. Gemini asks you to wait 90 seconds. With **Ask first**, you see the proposed Groq model before you approve the switch. Groq receives the conversation and picks up the task in `packages/web`. The countdown in chat tells you when to try Gemini again.

OpenProvider can inspect and edit files, run commands, use a browser and call MCP tools. You control tool approvals in VS Code and connect directly with your own provider credentials.

## Install from source

You'll need VS Code **1.106+** with the `code` command on your PATH, Node.js **22+**, [Bun 1.3.13](https://bun.com) and [Git LFS](https://git-lfs.com/).

```sh
git clone https://github.com/Albis0/OpenProvider.git
cd OpenProvider
bun install --frozen-lockfile
bun run build:sdk
cd apps/vscode
cp .env.example .env
bun run build:webview
bun esbuild.mjs --production
bunx vsce package --no-dependencies --out ../../openprovider.vsix
code --install-extension ../../openprovider.vsix --force
```

Reload VS Code and select **OpenProvider** in the Activity Bar. Chat opens in the right sidebar.

<details>
<summary>Prefer to run a development build?</summary>

After copying `.env.example` to `.env`, run `bun run protos` from `apps/vscode`. Open the repository root in VS Code, select **Run Extension (production)** and press **F5**. See the [development guide](CONTRIBUTING.md) for Windows notes and build details.

</details>

## Set up your providers

1. Choose **Bring my own API key** during setup. Add a key and select a model.
2. Configure another provider to use as a backup. Save the model you want to use there.
3. Open **Settings → Provider Priority**. Move your preferred backups to the top and check **Next available fallback** to see which one is ready.

**Get API keys** · [Gemini](https://aistudio.google.com/apikey) · [Cerebras](https://cloud.cerebras.ai) · [Groq](https://console.groq.com) · [OpenRouter](https://openrouter.ai/keys) · [NVIDIA Build](https://build.nvidia.com/)

Each provider sets its own quotas and pricing. Choose a free-tier model on each provider if you want to stay within free usage.

## When a provider hits a limit

| Provider Priority setting | What happens to your task |
| --- | --- |
| **Ask first** (default) | Review the proposed provider and model before sharing the conversation with it. |
| **Switch automatically** | Resume on the first ready backup using its saved model when available. |
| **Never switch** | Stay on the current provider and retry when you're ready. |

OpenProvider skips providers without credentials and those still cooling down. It tries each provider at most once per turn. Clearing the list disables backups until you add one or select **Restore default order**.

**All backups busy?** Chat shows the earliest retry time in your local time zone. Expand **Other backups** to compare countdowns. When several providers are ready, select **Retry with** beside the one you want. This switches the active provider and keeps your saved priority order. A countdown reaching zero never sends a request on its own.

Check the model shown beside each backup before retrying. **Model unknown** means OpenProvider could not determine the model in advance.

When you approve a switch or select **Retry with**, OpenProvider checks the displayed model against the settings and the new session. If the selection changed before you clicked, review the updated choice. If the new session reports a different model or cannot confirm a named model, **Retry paused** shows what differed. Select **Open API Configuration** to review your settings before trying again.

The countdown uses the provider's retry time or a two-minute fallback. It survives a window reload in the same workspace and clears after a successful turn.

**History unavailable?** If the chat has a conversation and OpenProvider can't load it for a switch, the current session stays open and chat shows an error.

## Project

OpenProvider is a fork of [Cline](https://github.com/cline/cline) that runs independently of Cline's hosted account, billing and telemetry services. Development focuses on the [VS Code extension](apps/vscode/) and [shared SDK](sdk/packages/). The [repository map](docs/fork/REPO-MAP.md) covers provider definitions, request handling and the sidebar UI.

Planned work includes showing remaining free quota in the sidebar and making it easier to find the same model across providers.

Licensed under [Apache 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.
