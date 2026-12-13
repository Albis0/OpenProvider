<p align="center">
  <img src="apps/vscode/assets/icons/icon.png" width="80" alt="OpenProvider" />
</p>

<h1 align="center">OpenProvider</h1>

<p align="center">
one agent. every provider. free.
</p>

<div align="center">
<table>
<tbody>
<td align="center">
<a href="https://github.com/Albis0/OpenProvider" target="_blank"><strong>Repository</strong></a>
</td>
<td align="center">
<a href="https://github.com/Albis0/OpenProvider/issues" target="_blank"><strong>Issues</strong></a>
</td>
</tbody>
</table>
</div>

---

## What this is

OpenProvider is a fork of [Cline](https://github.com/cline/cline), a VS Code coding agent, focused on **free API providers**: NVIDIA Build, Groq, Cerebras, Gemini, and OpenRouter. It creates and edits files, runs terminal commands, uses the browser, and extends itself through MCP — all with your approval before anything changes in your workspace.

This fork removes the parts of Cline that depend on Cline's own hosted account, billing, and telemetry backend, since this project doesn't run that infrastructure.

## Why

Most coding agents assume a single paid API in the background. OpenProvider is built around free-tier providers. In **Settings → Provider Priority**, you can choose whether to ask before switching providers, switch automatically, or stay on the active provider after a rate limit. Fallback prefers the model saved for the destination provider. **Ask first** shows the destination model before you approve, and the chat records it after a switch. The list marks the current provider and the next available backup for the active mode. Each provider gets one slot and shows whether OpenProvider found credentials for it. An empty fallback order stays empty across restarts. Use **Restore default order** to bring back the built-in list.

Providers that hit a rate limit show a live countdown and local retry time in **Provider Priority**, including providers outside the fallback list. The chat also shows the active provider's countdown above **Retry**. Cooldowns survive window reloads in the same workspace. A successful turn clears that provider's cooldown. OpenProvider uses the provider's retry time when supplied and a two-minute cooldown otherwise. If all available backups are cooling down, the chat shows when the first backup can be retried. Once a backup is ready, **Retry with** switches to it and resumes the same task.

The roadmap includes:

- **Live quota visibility** — see how much of a provider's free quota is left, right in the sidebar.
- **Same model, different provider** — a clear UI distinction between switching models and switching who's hosting the same model.

## Getting started

Not on the VS Code Marketplace yet. Build the extension and install it locally:

```bash
bun install
bun run build:sdk

cd apps/vscode
cp .env.example .env
bun run protos
bun run build:webview
bun esbuild.mjs
bunx vsce package --no-dependencies --out ../../openprovider.vsix

code --install-extension ../../openprovider.vsix --force
```

Reload the window, then click the OpenProvider icon in the activity bar — the chat opens in the secondary (right) side bar.

Pick **Bring my own API key** during onboarding and paste in your key. The supported free-tier providers include NVIDIA Build, Groq, Cerebras, Gemini, and OpenRouter. [NVIDIA Build](https://build.nvidia.com/) · [Groq](https://console.groq.com) · [Cerebras](https://cloud.cerebras.ai) · [Gemini](https://aistudio.google.com/apikey) · [OpenRouter](https://openrouter.ai/keys)

Requires VS Code 1.106 or newer.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, and [`docs/fork/REPO-MAP.md`](docs/fork/REPO-MAP.md) for a map of the codebase: where providers are defined, what to touch to add one, and where the sidebar UI lives.

## License

[Apache 2.0](./LICENSE). See [NOTICE](./NOTICE) — this project is derived from [Cline](https://github.com/cline/cline) (Apache-2.0) and has been modified.
