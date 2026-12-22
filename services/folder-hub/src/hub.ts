/**
 * folder-hub (prototype): protocol-v2 sync hub without a server.
 *
 * Every computer runs its own copy on loopback and all copies share a folder
 * (OneDrive, Dropbox, Syncthing). A push becomes one write-once file under the
 * pushing device's own directory, so no file ever has two writers. The numbered
 * log the client pages through lives only in this computer's SQLite file: seq is
 * local, never shared, and can be rebuilt from the folder under a new epoch.
 */
import { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	compareCanonicalDecimals,
	CONTENT_KIND_NAMES,
	newEpoch,
	parseCanonicalOperation,
	type CanonicalWireOp,
} from "../../sync-api/src/canonical-content";
import { FolderMedia } from "./media";

const MAX_BODY_BYTES = 8_000_000;
const MAX_OPS = 500;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const DEVICE = /^[A-Za-z0-9_-]{1,128}$/;
const BATCH = /^(\d{10})\.json$/;

export interface FolderHubOptions {
	folder: string;
	statePath: string;
	userId: string;
	token: string;
	port?: number;
}

interface Batch { server_ts: string; ops: CanonicalWireOp[] }
interface Head { entity_rev: string; sha: string; seq: number }
class Refused extends Error {}

const json = (status: number, data: unknown) => Response.json(data, { status });
const digest = (value: string) => createHash("sha256").update(value).digest();

export class FolderHub {
	private readonly db: Database;
	private turn: Promise<unknown> = Promise.resolve();
	/** Batches that could not be read yet, for status: usually still downloading. */
	waiting: string[] = [];
	private readonly media: FolderMedia;

	constructor(private readonly options: FolderHubOptions) {
		this.media = new FolderMedia(options.folder);
		mkdirSync(join(options.folder, "ops"), { recursive: true });
		mkdirSync(dirname(options.statePath), { recursive: true });
		this.db = new Database(options.statePath, { create: true });
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS meta (epoch TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL,
				entity_rev TEXT NOT NULL, sha TEXT NOT NULL, body TEXT NOT NULL, server_ts TEXT NOT NULL,
				UNIQUE (entity_id, entity_rev));
			CREATE TABLE IF NOT EXISTS heads (entity_id TEXT PRIMARY KEY, entity_rev TEXT NOT NULL, sha TEXT NOT NULL, seq INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, last_batch INTEGER NOT NULL);
		`);
		if (!this.db.query("SELECT 1 FROM meta").get()) this.db.run("INSERT INTO meta VALUES (?)", [newEpoch()]);
	}

	close(): void { this.db.close(); }

	/** One push or import at a time: both read the heads and then append. */
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const next = this.turn.then(work, work);
		this.turn = next.catch(() => undefined);
		return next;
	}

	private epoch(): string { return (this.db.query("SELECT epoch FROM meta").get() as { epoch: string }).epoch; }
	private headSeq(): number { return (this.db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM log").get() as { n: number }).n; }
	private head(id: string): Head | null { return this.db.query("SELECT entity_rev, sha, seq FROM heads WHERE entity_id = ?").get(id) as Head | null; }
	private lastBatch(device: string): number {
		return (this.db.query("SELECT last_batch AS n FROM devices WHERE device_id = ?").get(device) as { n: number } | null)?.n ?? 0;
	}
	private batchPath(device: string, n: number): string {
		return join(this.options.folder, "ops", device, `${String(n).padStart(10, "0")}.json`);
	}

	private commit(device: string, n: number, batch: Batch, rows: Array<{ id: string; rev: string; op: CanonicalWireOp }>): void {
		this.db.transaction(() => {
			for (const { id, rev, op } of rows) {
				const head = this.head(id);
				// Only the origin device writes an entity and its files are read in
				// order, so an older or equal revision is always a repeat.
				if (head && compareCanonicalDecimals(rev, head.entity_rev) <= 0) continue;
				const [{ seq }] = this.db.query("INSERT INTO log (entity_id, entity_rev, sha, body, server_ts) VALUES (?, ?, ?, ?, ?) RETURNING seq")
					.all(id, rev, op.operation_sha256, op.body, batch.server_ts) as [{ seq: number }];
				this.db.run("INSERT OR REPLACE INTO heads VALUES (?, ?, ?, ?)", [id, rev, op.operation_sha256, seq]);
			}
			this.db.run("INSERT OR REPLACE INTO devices VALUES (?, ?)", [device, n]);
		})();
	}

	private async parse(device: string, ops: CanonicalWireOp[]) {
		return Promise.all(ops.map(async (op) => {
			const { body } = await parseCanonicalOperation(op);
			if (body.origin_device_id !== device) throw new Error("origin_device_id does not match the device");
			return { id: body.id, rev: body.entity_rev, kind: body.kind, localId: body.origin_local_id, op };
		}));
	}

	/** Import batches other computers wrote. A gap stops that device until the missing file arrives. */
	private async importFolder(): Promise<void> {
		const root = join(this.options.folder, "ops");
		const waiting: string[] = [];
		const next = new Map<string, Batch>();
		const read = (device: string): void => {
			next.delete(device);
			const path = this.batchPath(device, this.lastBatch(device) + 1);
			if (!existsSync(path)) return;
			try { next.set(device, JSON.parse(readFileSync(path, "utf8")) as Batch); } catch { waiting.push(path); }
		};
		const devices = readdirSync(root).filter((name) => DEVICE.test(name));
		for (const device of devices) {
			read(device);
			const last = Math.max(0, ...readdirSync(join(root, device)).map((name) => Number(BATCH.exec(name)?.[1] ?? 0)));
			if (!next.has(device) && last > this.lastBatch(device)) waiting.push(this.batchPath(device, this.lastBatch(device) + 1));
		}
		while (next.size > 0) {
			// Oldest first across devices: project remaps match rows already present.
			const [device, batch] = [...next].sort((a, b) => Number(a[1].server_ts) - Number(b[1].server_ts))[0]!;
			const n = this.lastBatch(device) + 1;
			try {
				this.commit(device, n, batch, await this.parse(device, batch.ops));
				read(device);
			} catch (error) {
				console.error(`folder-hub: ${this.batchPath(device, n)} refused:`, error instanceof Error ? error.message : error);
				waiting.push(this.batchPath(device, n));
				next.delete(device);
			}
		}
		this.waiting = [...new Set(waiting)];
	}

	push(device: string, ops: CanonicalWireOp[]) {
		return this.exclusive(async () => {
			await this.importFolder();
			// Our own older files are still downloading (state lost, folder not synced yet): writing now would reuse their numbers.
			if (this.waiting.some((path) => dirname(path) === join(this.options.folder, "ops", device))) throw new Error("own batches are still downloading");
			let rows;
			try { rows = await this.parse(device, ops); } catch (error) {
				throw new Refused(`invalid_ops: ${error instanceof Error ? error.message : String(error)}`);
			}
			const revs = new Map<string, { rev: string; sha: string }>();
			const fresh = rows.filter(({ id, rev, op }) => {
				const stored = this.head(id);
				const head = revs.get(id) ?? (stored && { rev: stored.entity_rev, sha: stored.sha });
				const order = head ? compareCanonicalDecimals(rev, head.rev) : 1;
				if (order < 0) throw new Refused(`invalid_ops: stale_revision:${id}:${rev}<${head!.rev}`);
				if (order === 0 && head!.sha !== op.operation_sha256) throw new Refused(`invalid_ops: revision_hash_conflict:${id}:${rev}`);
				revs.set(id, { rev, sha: op.operation_sha256 });
				return order > 0;
			});
			if (fresh.length > 0) {
				const n = this.lastBatch(device) + 1;
				const batch: Batch = { server_ts: String(Date.now()), ops: fresh.map(({ op }) => op) };
				const path = this.batchPath(device, n);
				mkdirSync(dirname(path), { recursive: true });
				// The shared file first: if we stop here, the next import reads it back.
				const temp = `${path}.${process.pid}.tmp`;
				writeFileSync(temp, JSON.stringify(batch));
				renameSync(temp, path);
				this.commit(device, n, batch, fresh);
			}
			const head_seq = String(this.headSeq());
			const seqOf = this.db.query("SELECT seq FROM log WHERE entity_id = ? AND entity_rev = ?");
			return {
				acked: rows.map(({ id, kind, localId, rev, op }) => ({
					id, kind, origin_local_id: localId, entity_rev: rev, operation_sha256: op.operation_sha256,
					seq: String((seqOf.get(id, rev) as { seq: number }).seq),
				})),
				head_seq,
				projected_seq: head_seq,
			};
		});
	}

	changes(since: string, limit: number) {
		return this.exclusive(async () => {
			await this.importFolder();
			const rows = this.db.query("SELECT CAST(seq AS TEXT) AS seq, body, sha AS operation_sha256, server_ts FROM log WHERE seq > ? ORDER BY log.seq LIMIT ?")
				.all(Number(since), limit + 1);
			return { protocol_version: 2, epoch: this.epoch(), ops: rows.slice(0, limit), head_seq: String(this.headSeq()), more: rows.length > limit };
		});
	}

	status() {
		const head = String(this.headSeq());
		return { protocol_version: 2, epoch: this.epoch(), head_seq: head, projected_seq: head, op_count: Number(head),
			device_count: (this.db.query("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n, content_kinds: CONTENT_KIND_NAMES, waiting: this.waiting };
	}

	async handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/health") return json(200, { ok: true });
		const authorized = timingSafeEqual(digest(request.headers.get("Authorization") ?? ""), digest(`Bearer ${this.options.token}`));
		// The media client sends only the token, without user or device headers.
		if (authorized && this.media.matches(url.pathname)) {
			try { return await this.media.handle(request, url.pathname); } catch (error) {
				console.error("folder-hub media:", error);
				return json(503, { error: "storage_unavailable" });
			}
		}
		if (!authorized || request.headers.get("X-User-Id") !== this.options.userId) return json(401, { code: "invalid_token", error: "invalid token" });
		const device = request.headers.get("X-Device-Id") ?? "";
		if (!DEVICE.test(device)) return json(400, { error: "missing or invalid X-Device-Id header" });
		try {
			switch (`${request.method} ${url.pathname}`) {
				case "GET /v1/sync/status": return json(200, this.status());
				case "GET /v1/sync/changes": {
					const since = url.searchParams.get("since") ?? "0";
					const limit = Number(url.searchParams.get("limit") ?? 500);
					if (!DECIMAL.test(since) || !Number.isInteger(limit) || limit < 1) return json(400, { error: "invalid since or limit" });
					return json(200, await this.changes(since, Math.min(limit, MAX_OPS)));
				}
				case "POST /v1/sync/ops": {
					const raw = await request.text();
					if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: "request body too large" });
					let body: { protocol_version?: unknown; ops?: unknown } | null;
					try { body = JSON.parse(raw); } catch { return json(400, { error: "request body is not valid JSON" }); }
					if (body?.protocol_version !== 2 || !Array.isArray(body.ops)) return json(400, { error: "expected {protocol_version: 2, ops: [...]}" });
					if (body.ops.length > MAX_OPS) return json(413, { error: "too many ops" });
					return json(200, await this.push(device, body.ops as CanonicalWireOp[]));
				}
				// realtime-token and repair answer 404: the client falls back to polling.
				default: return json(404, { error: "not found" });
			}
		} catch (error) {
			if (error instanceof Refused) return json(400, { error: error.message });
			console.error("folder-hub:", error);
			return json(503, { error: "folder_hub_unavailable", retryable: true });
		}
	}

	serve() { return Bun.serve({ hostname: "127.0.0.1", port: this.options.port ?? 0, idleTimeout: 120, fetch: (request) => this.handle(request) }); }
}

// Usage: hub.js <config.json>, written by install.ts with the FolderHubOptions fields.
if (import.meta.main) {
	const server = new FolderHub(JSON.parse(readFileSync(process.argv[2]!, "utf8")) as FolderHubOptions).serve();
	console.log(`folder-hub ready on ${server.url}`);
}
