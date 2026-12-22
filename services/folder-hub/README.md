# folder-hub

Syncs claude-mem between computers through a folder you already sync (OneDrive, Dropbox, Syncthing). No server, no cmem.ai account. Design: `.claude/memory/specs/folder-hub.md`.

## Install on each computer (Linux, WSL with systemd, macOS)

```bash
npx claude-mem@17.18.1 install --ide claude-code --provider claude --no-auto-start
npx claude-mem@17.18.1 install --ide antigravity --provider claude --no-auto-start   # only if you use agy
git clone --depth 1 -b hub-carpeta https://github.com/RgrMz/claude-mem.git
cd claude-mem
~/.bun/bin/bun services/folder-hub/install.ts "<synced folder>/ClaudeMemHub"
```

Use the same folder on every computer. Open a new terminal and run `claude-mem stop; claude-mem start`.

On macOS the folder is usually `~/Library/CloudStorage/OneDrive-<name>/ClaudeMemHub`. Mark it "Always keep on this device".

Run `install.ts` again after any `npx claude-mem install`, which clears the sync settings.

## Check

```bash
curl http://127.0.0.1:37900/health
journalctl --user -u folder-hub         # Linux
cat ~/.local/share/folder-hub/hub.log   # macOS
```

## Uninstall

Linux: `systemctl --user disable --now folder-hub`. macOS: `launchctl bootout gui/$(id -u)/folder-hub` and delete `~/Library/LaunchAgents/folder-hub.plist`.
Then remove the `folder-hub` block from `~/.bashrc` or `~/.zshrc`, `CMEM_PRO_ORIGIN` and `CLAUDE_MEM_MEDIA_CAPTURE_ENABLED` from `env` in `~/.claude/settings.json`, and clear `CLAUDE_MEM_CLOUD_SYNC_*` in `~/.claude-mem/settings.json`.

## Test

`bun install --ignore-scripts && bun test services/folder-hub`
