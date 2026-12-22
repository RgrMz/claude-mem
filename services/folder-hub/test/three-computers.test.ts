/** Unmodified claude-mem client classes on separate databases, joined only by copying folder files. */
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionStore } from "../../../src/services/sqlite/SessionStore.js";
import { CloudSync } from "../../../src/services/sync/CloudSync.js";
import { SyncApply } from "../../../src/services/sync/SyncApply.js";
import { SyncClient } from "../../../src/services/sync/SyncClient.js";
import { FolderHub } from "../src/hub";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

function computer(name: string) {
	const dir = mkdtempSync(join(tmpdir(), `folder-hub-${name}-`));
	const folder = join(dir, "onedrive");
	const settings = { CLAUDE_MEM_CLOUD_SYNC_TOKEN: "t", CLAUDE_MEM_CLOUD_SYNC_USER_ID: "me", CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: `pc-${name}`, CLAUDE_MEM_CLOUD_SYNC_DEVICE_NAME: name };
	const store = new SessionStore(join(dir, "mem.db"));
	const startHub = (state: string) => {
		const hub = new FolderHub({ folder, statePath: join(dir, state), userId: "me", token: "t" });
		const server = hub.serve();
		const hubUrl = `http://127.0.0.1:${server.port}`;
		const push = new CloudSync(store.db, { ...settings, CLAUDE_MEM_CLOUD_SYNC_HUB_URL: hubUrl }, { settingsPath: join(dir, "settings.json"), backoffInitialMs: 60_000 });
		const pull = new SyncClient(new SyncApply(store.db, { deviceId: `pc-${name}` }), { hubUrl, token: "t", userId: "me", deviceId: `pc-${name}`, minPullGapMs: 0, wsEnabled: false, pageLimit: 2, isSessionActive: () => true });
		cleanups.push(() => { push.stop(); pull.stop(); server.stop(true); hub.close(); });
		return { hub, push, pull };
	};
	cleanups.push(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
	let live = startHub("hub.db");
	return {
		folder, store,
		get hub() { return live.hub; },
		rebuildHub: () => { live = startHub("hub-rebuilt.db"); },
		remember(title: string) {
			const session = store.createSDKSession(`content-${title}`, "demo", `prompt ${title}`);
			store.updateMemorySessionId(session, `memory-${title}`);
			store.saveUserPrompt(`content-${title}`, 1, `prompt ${title}`, session);
			store.storeObservation(`memory-${title}`, "demo", { type: "discovery", title, subtitle: null, facts: [], narrative: `about ${title}`, concepts: [], files_read: [], files_modified: [] }, 1, 0);
		},
		async flush() { await live.push.flush(); expect(live.push.status().lastError).toBeNull(); },
		async pull() { await live.pull.pullOnce({ timeoutMs: 10_000, force: true }); expect(live.pull.status().lastError).toBeNull(); },
		titles: () => (store.db.query("SELECT title FROM observations ORDER BY title").all() as Array<{ title: string }>).map((row) => row.title),
		prompts: () => (store.db.query("SELECT COUNT(*) AS n FROM user_prompts").get() as { n: number }).n,
	};
}
type Computer = ReturnType<typeof computer>;

/** What OneDrive does: copies files, in any order. */
function files(pc: Computer): string[] {
	return (readdirSync(join(pc.folder, "ops"), { recursive: true }) as string[]).filter((name) => name.endsWith(".json")).sort();
}
function copy(from: Computer, to: Computer, only = files(from)): void {
	for (const name of only) {
		const target = join(to.folder, "ops", name);
		if (existsSync(target)) continue;
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(from.folder, "ops", name), target);
	}
}

test("two computers converge, also after writing offline at the same time", async () => {
	const [work, mac] = [computer("work"), computer("mac")];
	work.remember("from-work");
	mac.remember("from-mac");
	await work.flush(); await mac.flush();
	copy(work, mac); copy(mac, work);
	await work.pull(); await mac.pull();
	expect(work.titles()).toEqual(["from-mac", "from-work"]);
	expect(mac.titles()).toEqual(work.titles());
	expect([work.prompts(), mac.prompts()]).toEqual([2, 2]);
	const before = files(work).length;
	await work.flush(); await mac.flush();
	copy(mac, work);
	expect(files(work).length).toBe(before);
}, 30_000);

test("a file that arrives before an older one waits, and nothing is lost", async () => {
	const [work, mac] = [computer("work"), computer("mac")];
	work.remember("one"); await work.flush();
	const first = files(work);
	work.remember("two"); await work.flush();
	copy(work, mac, files(work).filter((name) => !first.includes(name)));
	await mac.pull();
	expect(mac.titles()).toEqual([]);
	expect(mac.hub.waiting.length).toBe(1);
	copy(work, mac); await mac.pull();
	expect(mac.titles()).toEqual(["one", "two"]);
	expect(mac.hub.waiting).toEqual([]);
}, 30_000);

test("losing the local hub state rebuilds from the folder without duplicates; a new computer gets everything", async () => {
	const [work, mac] = [computer("work"), computer("mac")];
	work.remember("one"); await work.flush(); copy(work, mac); await mac.pull();
	mac.rebuildHub();
	await mac.pull();
	expect(mac.titles()).toEqual(["one"]);
	mac.remember("two"); await mac.flush();
	const third = computer("third");
	copy(mac, third); await third.pull();
	expect(third.titles()).toEqual(["one", "two"]);
	expect(third.prompts()).toBe(2);
}, 30_000);

test("does not write over its own batches while they are still downloading", async () => {
	const [work, reinstalled] = [computer("work"), computer("work")];
	work.remember("one"); await work.flush();
	work.remember("two"); await work.flush();
	copy(work, reinstalled, files(work).slice(-1));
	reinstalled.remember("three");
	const before = files(reinstalled);
	await expect(reinstalled.flush()).rejects.toThrow();
	expect(files(reinstalled)).toEqual(before);
}, 30_000);

test("rejects a wrong token", async () => {
	const pc = computer("work");
	const response = await pc.hub.handle(new Request("http://127.0.0.1/v1/sync/status", { headers: { Authorization: "Bearer no", "X-User-Id": "me", "X-Device-Id": "x" } }));
	expect(response.status).toBe(401);
});
