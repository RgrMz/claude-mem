/**
 * Runs folder-hub at login and points an installed claude-mem at it.
 *   bun services/folder-hub/install.ts "<synced folder>/ClaudeMemHub"
 * Safe to run again: it keeps the token and replaces its own service and blocks.
 */
import { $ } from "bun";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import packageJson from "../../package.json";

const PORT = 37900;
const LABEL = "folder-hub";
const HUB_URL = `http://127.0.0.1:${PORT}`;
const home = homedir();
const mac = process.platform === "darwin";
const folder = process.argv[2] ? resolve(process.argv[2]) : "";
const claudeMemSettings = join(home, ".claude-mem", "settings.json");
const appDir = join(home, ".local", "share", LABEL);
const configPath = join(home, ".config", LABEL, "config.json");

const stop = (message: string): never => { console.error(message); process.exit(1); };
if (!folder) stop('Usage: bun services/folder-hub/install.ts "<synced folder>/ClaudeMemHub"');
// The parent must exist: a mistyped path would silently create a folder nobody syncs.
if (!existsSync(dirname(folder))) stop(`${dirname(folder)} does not exist`);
if (!existsSync(claudeMemSettings)) stop("Install claude-mem first: npx claude-mem install --provider claude --no-auto-start");

const readJson = (path: string): any => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
function writePrivate(path: string, data: string): void {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) copyFileSync(path, `${path}.${LABEL}-bak`);
	writeFileSync(path, data, { mode: 0o600 });
}

// 1. The program: one bundled file plus sharp, which is a native module.
mkdirSync(appDir, { recursive: true });
await $`${process.execPath} build ${join(import.meta.dir, "src/hub.ts")} --target=bun --external sharp --outfile ${join(appDir, "hub.js")}`.quiet();
writeFileSync(join(appDir, "package.json"), JSON.stringify({ private: true, dependencies: { sharp: packageJson.dependencies.sharp } }));
await $`${process.execPath} install`.cwd(appDir).quiet();

// 2. Its configuration. The state is a SQLite file, so it stays out of the synced folder.
const token = readJson(configPath).token ?? randomBytes(32).toString("hex");
const userId = LABEL;
writePrivate(configPath, JSON.stringify({ folder, statePath: join(appDir, "state.db"), userId, token, port: PORT }, null, 2));

// 3. claude-mem. Image capture is off in the file and on only through the
// environment that also redirects uploads: a worker started without it keeps
// no images, instead of sending them to cmem.ai.
writePrivate(claudeMemSettings, JSON.stringify({
	...readJson(claudeMemSettings),
	CLAUDE_MEM_CLOUD_SYNC_HUB_URL: HUB_URL,
	CLAUDE_MEM_CLOUD_SYNC_TOKEN: token,
	CLAUDE_MEM_CLOUD_SYNC_USER_ID: userId,
	CLAUDE_MEM_CLOUD_SYNC_DEVICE_NAME: hostname(),
	CLAUDE_MEM_CLOUD_SYNC_WS: "false",
	CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "false",
	CLAUDE_MEM_PROJECT_NAME_SOURCE: "git-remote",
	CLAUDE_MEM_REDACT_ENABLED: "true",
	CLAUDE_MEM_REDACT_GENERIC_ENABLED: "true",
	CLAUDE_MEM_AUTO_UPDATE: "false",
	CLAUDE_MEM_WORK_VIEW_AUTO_REFRESH: "false",
	CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS: "2000",
	CLAUDE_MEM_QUOTA_THRESHOLD_FIVE_HOUR: "0.80",
}, null, 2));
writeFileSync(join(home, ".claude-mem", ".settings.json.media-capture-default-on-v1"), new Date().toISOString());

const telemetry = join(home, ".claude-mem", "telemetry.json");
writeFileSync(telemetry, JSON.stringify({ installId: randomUUID(), ...readJson(telemetry), enabled: false, decidedAt: new Date().toISOString() }, null, 2));

const environment = { CMEM_PRO_ORIGIN: HUB_URL, CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "true" };
const claudeSettings = join(home, ".claude", "settings.json");
const claude = readJson(claudeSettings);
writePrivate(claudeSettings, `${JSON.stringify({ ...claude, env: { ...claude.env, ...environment } }, null, 2)}\n`);
const rc = join(home, mac ? ".zshrc" : ".bashrc");
const [open, close] = [`# >>> ${LABEL} >>>`, `# <<< ${LABEL} <<<`];
const old = existsSync(rc) ? readFileSync(rc, "utf8") : "";
const start = old.indexOf(open);
const rest = start < 0 ? old : old.slice(0, start) + old.slice(old.indexOf(close) + close.length + 1);
const block = [open, ...Object.entries(environment).map(([key, value]) => `export ${key}=${value}`), close].join("\n");
if (old) copyFileSync(rc, `${rc}.${LABEL}-bak`);
writeFileSync(rc, `${rest}${rest && !rest.endsWith("\n") ? "\n" : ""}${block}\n`);

// 4. Start at login, and now.
const command = [process.execPath, join(appDir, "hub.js"), configPath];
if (mac) {
	const plist = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
	const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
	const log = xml(join(appDir, "hub.log"));
	mkdirSync(dirname(plist), { recursive: true });
	writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${command.map((part) => `<string>${xml(part)}</string>`).join("")}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`);
	const domain = `gui/${process.getuid!()}`;
	await $`launchctl bootout ${domain}/${LABEL}`.quiet().nothrow();
	await $`launchctl bootstrap ${domain} ${plist}`;
} else {
	const unit = join(home, ".config", "systemd", "user", `${LABEL}.service`);
	mkdirSync(dirname(unit), { recursive: true });
	writeFileSync(unit, `[Unit]
Description=claude-mem sync through a shared folder

[Service]
ExecStart=${command.map((part) => `"${part}"`).join(" ")}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`);
	await $`systemctl --user daemon-reload`;
	await $`systemctl --user enable ${LABEL}`.quiet();
	await $`systemctl --user restart ${LABEL}`;
}

for (let i = 0; i < 40; i++) {
	if (await fetch(`${HUB_URL}/health`).then((response) => response.ok, () => false)) {
		console.log(`folder-hub is running and writes to ${folder}\nOpen a new terminal, then run: claude-mem stop; claude-mem start\n("restart" keeps the old environment, so images would stay off)`);
		process.exit(0);
	}
	await Bun.sleep(250);
}
stop(`folder-hub did not start. Log: ${mac ? join(appDir, "hub.log") : `journalctl --user -u ${LABEL}`}`);
