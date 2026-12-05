# `@pwshmcp/dsh-pwshmcp-permission`

[中文文档](README.zh.md)

A self-contained DeepSeek Harness (DSH) Cordis plugin bundle that adds the `pwshmcp-workspace` permission preset and allows setting it as the default permission mode.

## Behavior

| Operation | Path | Approval |
| --- | --- | --- |
| Read & write inside workspace (or temp / extra roots) | Native DSH `workspace-write` sandbox | None |
| Read outside workspace | Native DSH `workspace-write` sandbox | None |
| Write / delete outside workspace (`pwsh`, `bash`, `write`, `edit`) | Transparently routed to PwshMCP (`privilege: "elevated"`) | PwshMCP Tray |
| Other tools (`read`, `web_*`, `todo`, `skill`, MCP tools, etc.) | Passed through untouched | Unchanged |

## Transparency Guarantees

1. **PwshMCP Server**: The plugin speaks standard MCP over stdio (`initialize` -> `tools/call` `run` / `status` / `output` / `cancel`) to `PwshMcp.Host.exe mcp`. PwshMCP Server, Broker, and Tray require zero changes and see standard MCP requests.
2. **DSH Session**: The `pwshmcp-workspace` preset uses `{ sandbox: 'workspace-write', approval: 'ask' }` and intercepts at the `tools/execute` around-dispatch waterfall, returning DSH's exact canonical tool output shapes (`PwshForegroundResult`, `write`, `edit`). System prompts, tool schemas, terminal cards, diff cards, `NO_COLOR`/`PAGER`/`GIT_PAGER` env overrides, and `ctx.shell` timeout ceilings remain aligned with native `dsh-pwsh-sandbox` / `dsh-pwsh-local`.
3. **Other Tools**: Non-shell, non-mutating tools are never intercepted.

> **PowerShell Engine & UTF-8 Note**: PwshMCP already pins UTF-8 (no BOM) output encoding in its executor wrapper and launches a fresh `-NoProfile -NonInteractive` process per command. For trusted elevation, PwshMCP probes `Program Files\PowerShell\7\pwsh.exe` then Windows PowerShell 5.1 (skipping Microsoft Store/PATH `pwsh.exe`), while DSH local sandboxes may use a Store `pwsh.exe` if present. Both emit clean UTF-8.

## Installation in DSH

Add the bundle to your DSH profile (e.g. `%USERPROFILE%\.dsh\profiles\desktop\package.json`):

```json
{
  "dependencies": {
    "@pwshmcp/dsh-pwshmcp-permission": "link:H:/Documents/AgentAbility/PwshMCP/plugins/dsh-pwshmcp-permission"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@pwshmcp/dsh-pwshmcp-permission"
      ]
    }
  }
}
```

`cordis.patch.yml` registers `pwshmcp-workspace` and sets `defaultPreset: pwshmcp-workspace`. You can also switch the default permission mode at any time in DSH **Settings -> Permission**, or per session via `/permission pwshmcp-workspace`.

## Configuration

Override any field under the `pwshmcp-permission` row in your profile's `cordis.patch.yml`:

| Option | Default | Description |
| --- | --- | --- |
| `preset` | `pwshmcp-workspace` | Preset name that activates interception |
| `command` | `C:/Program Files/PwshMCP/PwshMcp.Host.exe` | Path to `PwshMcp.Host.exe` |
| `client` | `dsh` | `--client` key passed to PwshMCP |
| `displayName` | `DeepSeek Harness` | `--display-name` shown in PwshMCP Tray |
| `pollIntervalMs` | `200` | Status polling interval in milliseconds |
| `rpcTimeoutMs` | `30000` | Per-RPC timeout in milliseconds |

## Testing

```powershell
cd plugins/dsh-pwshmcp-permission
npm test
```
