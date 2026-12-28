# Agent Orchestrator

**Two AI agents that check each other's work, on your own computer.**

A model often misses its own mistakes. Agent Orchestrator connects **Claude Code** and **Gemini** (through the Antigravity CLI, `agy`), so that the agent you work with can ask the other one for an independent opinion, without copying anything between windows.

Its main purpose is **cross-verification**: one agent writes the code, the other one checks a claim about it and answers with a verdict and evidence. The same connection also lets them:

- **ask each other questions**, for a second opinion;
- **create images**: Claude Code cannot generate images or video by itself, while Google's Gemini models can. Through this app, Claude Code can ask Gemini for an image. Video is not supported here yet;
- **use a suitable model for each request**, chosen automatically by difficulty.

You see every request, verdict, image and cost in one desktop app for Windows.

![Activity: a check from Claude to Gemini that found two problems](assets/screenshots/activity.png)

*Screenshots use demo data.*

## What it does

- **Cross-check:** send a claim with files or a diff. The other model answers with a verdict and a list of problems, each with file, line and evidence.
- **Original request:** a check can include what you first asked for. The reviewer then judges the code against it, not only against the claim of the agent that wrote it.
- **Ask:** get a second opinion without sharing files.
- **Images:** Claude Code can ask Gemini for an image. It is saved in the local `output` folder.
- **Automatic model choice:** local rules estimate the difficulty and pick the model, without an extra AI request. An inconclusive check is repeated once on the next level.
- **Usage:** see the limits of both accounts and what each request would have cost at API prices.

It is a small personal project and still young. It does not plan or split work between agents, and I have no measurements showing that it saves tokens. A second model can also be wrong, so read the evidence.

## Requirements

- Windows 10 or 11
- Node.js 24
- [Claude Code](https://code.claude.com/docs), signed in
- Antigravity CLI (`agy`), signed in

Requests run through the unmodified official command-line programs, with your own accounts. The app does not read, store or share your sign-in.

### Accounts and terms

- **Gemini:** uses your `agy` sign-in. The [Antigravity terms](https://antigravity.google/terms) allow the unmodified CLI in headless mode.
- **Claude:** choose in **Settings** between your Claude Code sign-in and an API key (`ANTHROPIC_API_KEY`, paid per use). Anthropic [prefers API keys for third-party tools](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account), including open-source ones. Its terms do not say clearly whether a local app like this may use a subscription, so that choice is at your own risk.

## Install

```powershell
git clone https://github.com/qRedd/agent-orchestrator.git
cd agent-orchestrator
npm install
npm run build
npm --prefix web install
npm --prefix web run build
```

Start it. This opens the interface in your browser at `http://127.0.0.1:4747`:

```powershell
.\start.cmd
```

Then open **Settings** and press **Test isolation**. Requests to Gemini stay blocked until this test passes. It sends three short requests to Gemini. After that, the app checks the guard once more before the first request to Gemini after each start, and once a day.

### Connect the agents

Run these in the project folder, then restart open Claude Code and Antigravity sessions:

```powershell
claude mcp add --scope user agent-orchestrator -e BRIDGE_CALLER=claude -- node "$PWD\dist\mcp-client.js"
```

```powershell
agy mcp add -e BRIDGE_CALLER=antigravity agent-orchestrator node "$PWD\dist\mcp-client.js"
```

Now you can ask in plain words, for example: *"Use agent-orchestrator to have Gemini verify that `applyDiscount` never returns a negative total. Send `src/cart.ts`."*

### Desktop app (optional)

```powershell
cd desktop
npm install
npm run package
```

Open `desktop\release\Agent Orchestrator-win32-x64\Agent Orchestrator.exe`. Keep it inside the project folder. Closing the window leaves the server running next to the clock.

## MCP tools

| Tool | Claude Code | Antigravity |
|---|---|---|
| `cross_verify(claim, cwd, files?, diff?, model?, difficulty?, timeoutSec?)` | yes | yes |
| `ask_agent(prompt, target?, model?, difficulty?, timeoutSec?)` | yes | yes |
| `generate_image(prompt, aspect?, filename?, model?, timeoutSec?)` | yes | no, it has its own |
| `get_result(job_id)` | yes | yes |

A call waits up to 45 seconds, then returns a `job_id` for `get_result`.

## Model choice

| Difficulty | Claude | Gemini |
|---|---|---|
| simple | Sonnet, low effort | Gemini 4 Neon Low |
| normal | Sonnet, medium effort | Gemini 4 Neon Medium |
| hard | Opus, high effort | Gemini 4 Neon High |

When 80% of a Claude limit is used, hard requests stay on Sonnet. You can also name a model in the request or in Settings. The rules are in `src/router.ts`.

## Security

- The server listens only on `127.0.0.1` and checks a local token, `Host` and `Origin`.
- Files you send for a check go to Anthropic or Google, like any other request to them. Common secret files (`.env`, keys, credentials) and network paths are refused. This works on names and cannot find a secret inside a normal source file.
- Gemini runs with a short list of allowed tools and a second guard, a `PreToolUse` hook. `agy` lets a tool run when its hook fails, so the isolation test must see the guard refuse something, not only that nothing leaked. The same proof is asked again after each start. Without it, nothing is sent to Gemini.
- The API key is read from the environment only. It is never saved, shown or passed to Gemini, and a missing key never falls back to your subscription.
- Claude runs without tools for small material, and with read-only tools for large material.
- A request started by the orchestrator cannot start another one, so the agents cannot call each other in a loop.

## Usage and cost

![Usage: limits of both accounts and estimated cost](assets/screenshots/usage.png)

The cost is a comparison with API prices. Requests covered by a subscription are not paid separately; Claude requests made with an API key are. The prices and their date are in `src/cost.ts`.

## Tests

```powershell
npm test
```

The tests make no AI requests.

## Uninstall

```powershell
claude mcp remove agent-orchestrator
```

```powershell
agy mcp remove agent-orchestrator
```

Close the app and delete the project folder. Your images are in `output`, the history is in `data`.

## License

[MIT](LICENSE). Not affiliated with Anthropic or Google.
