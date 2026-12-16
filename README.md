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
3. Open **Settings → Provider Priority**. If you have an empty slot, **Ready to add** suggests configured backups and shows their models. Use **Add a provider** to browse the full list.
4. Move your preferred backups to the top and check the model beside **Next available fallback**. Use **Undo** to reverse the last saved list change while the panel is open.

**All five slots full?** Select **Replace** on a row, choose a provider and check its model and cooldown. The preview shows which backup would be next. **Save replacement** keeps the same position. **Cancel** leaves the list untouched.

**Backups in Plan** or **Backups in Act** counts the providers available for that mode, excluding your current provider. For example, if Groq is cooling down and Gemini has a key, you’ll see **1 ready · 1 on cooldown**. Switch modes to compare the saved models.

The preview checks local credentials and known cooldowns. It sends no test requests, so a ready provider may still have a quota or connection issue. If the check is incomplete, select **Check again**.

**Get API keys** · [Gemini](https://aistudio.google.com/apikey) · [Cerebras](https://cloud.cerebras.ai) · [Groq](https://console.groq.com) · [OpenRouter](https://openrouter.ai/keys) · [NVIDIA Build](https://build.nvidia.com/)

Each provider sets its own quotas and pricing. Choose a free-tier model on each provider if you want to stay within free usage.

## When a provider hits a limit

| Provider Priority setting | What happens to your task |
| --- | --- |
| **Ask first** (default) | Review the proposed provider and model before sharing the conversation with it. |
| **Switch automatically** | Resume on the first ready backup using its saved model when available. |
| **Never switch** | Stay on the current provider and retry when you're ready. |

OpenProvider skips providers without credentials and those still cooling down. It tries each provider at most once per turn. Clearing the list disables backups until you add one or select **Restore default order**.

### Picking up a paused task

Suppose you approve Groq just as another request uses up its quota. Chat explains why the switch stopped. If Gemini is ready, check its model and select **Retry with gemini** to continue. Your approval for Groq never sends the conversation to Gemini.

| What you see in chat | What you can do |
| --- | --- |
| **Earliest fallback** | Check the local retry time. Expand **Other backups** to compare countdowns and models. |
| **Retry with** | Choose a ready provider without changing the saved order. **Model unknown** means the model could not be identified in advance. |
| **Switching to** | Check which provider and model you selected. Retry buttons stay disabled while the session starts. |
| **Provider switch unavailable** | Follow the link to **API Configuration** for missing credentials or **Provider Priority** to review your fallback list. |
| **Retry paused** | Compare the selected provider with the one running in the session, or check which model changed. Open **API Configuration** to review your settings. |

If a retry fails, the reason stays visible even when the provider moves into **Other backups**. A new rate limit shows the local retry time. A model change shows the old and new selections.

When you approve a switch or select **Retry with**, OpenProvider checks the new session before continuing. If it still uses NVIDIA after you chose Groq, **Retry paused** shows both names. The request also stays paused if the session can't confirm your chosen model.

The countdown uses the provider's retry time or a two-minute fallback. It survives a window reload in the same workspace and clears after a successful turn. Reaching zero never sends a request on its own.

**History unavailable?** If the chat has a conversation and OpenProvider can't load it for a switch, the current session stays open and chat shows an error.

## Project

OpenProvider is a fork of [Cline](https://github.com/cline/cline) that runs independently of Cline's hosted account, billing and telemetry services. Development focuses on the [VS Code extension](apps/vscode/) and [shared SDK](sdk/packages/). The [repository map](docs/fork/REPO-MAP.md) covers provider definitions, request handling and the sidebar UI.

Planned work includes showing remaining free quota in the sidebar and making it easier to find the same model across providers.

Licensed under [Apache 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.
