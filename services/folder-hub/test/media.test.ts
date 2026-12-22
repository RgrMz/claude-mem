/** The unmodified claude-mem media client and store against folder-hub, over real HTTP. */
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { MediaCloudClient, MediaCloudReplicaResolver, type CloudUploadManifest } from "../../../src/services/media/cloud.js";
import { convertMedia } from "../../../src/services/media/converter.js";
import { MEDIA_LIMITS } from "../../../src/shared/media-contract.js";
import { FolderHub } from "../src/hub";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

function computer(name: string) {
	const dir = mkdtempSync(join(tmpdir(), `folder-hub-media-${name}-`));
	const folder = join(dir, "onedrive");
	const hub = new FolderHub({ folder, statePath: join(dir, "hub.db"), userId: "me", token: "t" });
	const server = hub.serve();
	const baseUrl = `http://127.0.0.1:${server.port}`;
	cleanups.push(() => { server.stop(true); hub.close(); rmSync(dir, { recursive: true, force: true }); });
	return { folder, baseUrl, client: new MediaCloudClient({ baseUrl, token: "t" }) };
}

async function image(noise = false) {
	const [width, height] = noise ? [1500, 1000] : [320, 180];
	const pixels = Buffer.alloc(width * height * 3, 90);
	if (noise) for (let i = 0, x = 1; i < pixels.length; i++) { x = (x * 48271) % 2147483647; pixels[i] = x & 255; }
	const { viewer, encoderVersion } = await convertMedia(await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer(), "image/png");
	const { bytes, sha256, byteLength } = viewer;
	const manifest = {
		version: 1, id: randomUUID(), encoder: encoderVersion,
		provenance: { recipe: "screenshot-v1", session_id: "private-session" },
		canonical: { sha256, byteLength, width: viewer.width, height: viewer.height },
	} as unknown as CloudUploadManifest;
	return { manifest, bytes };
}

test("an image kept on one computer opens on the other", async () => {
	const [work, mac] = [computer("work"), computer("mac")];
	const { manifest, bytes } = await image(true);
	const first = await work.client.upload(manifest, bytes);
	expect(first.kind).toBe("ok");
	expect(await work.client.upload(manifest, bytes)).toEqual(first);
	expect(readFileSync(join(work.folder, "media", manifest.id, "descriptor.json"), "utf8")).not.toContain("private-session");

	const published: Array<{ viewer: { bytes: Buffer }; llm: { bytes: Buffer } }> = [];
	const resolver = new MediaCloudReplicaResolver({ isUnresolvedReplica: () => true, publishReplica: (_id, replica) => { published.push(replica); } }, mac.client);
	await expect(resolver.resolve(manifest.id)).rejects.toMatchObject({ code: "media_not_ready" });

	const [from, to] = [work, mac].map((pc) => join(pc.folder, "media", manifest.id)) as [string, string];
	cpSync(join(from, "descriptor.json"), join(to, "descriptor.json"));
	await expect(resolver.resolve(manifest.id)).rejects.toMatchObject({ code: "media_not_ready" });
	cpSync(from, to, { recursive: true });
	await resolver.resolve(manifest.id);
	expect(published[0]!.viewer.bytes.equals(bytes)).toBe(true);
	expect(published[0]!.llm.bytes.length).toBeLessThanOrEqual(MEDIA_LIMITS.maxDerivativeBytes);
}, 30_000);

test("a deleted image does not come back", async () => {
	const { client, folder } = computer("work");
	const { manifest, bytes } = await image();
	await client.upload(manifest, bytes);
	expect(await client.deleteAttachment(manifest.id)).toEqual({ kind: "ok", value: null });
	expect((await client.describe(manifest.id)).kind).toBe("final");
	expect((await client.upload(manifest, bytes)).kind).toBe("final");
	expect(readdirSync(join(folder, "media", manifest.id))).toEqual(["deleted"]);
}, 30_000);

test("refuses a wrong token, altered bytes and ids that are not UUIDs", async () => {
	const { client, folder, baseUrl } = computer("work");
	const { manifest, bytes } = await image();
	expect((await new MediaCloudClient({ baseUrl, token: "other" }).upload(manifest, bytes)).kind).toBe("pause");
	expect(await client.upload(manifest, Buffer.from(bytes).fill(0, 20, 40))).toEqual({ kind: "final", code: "checksum_mismatch" });
	expect(createHash("sha256").update(bytes).digest("hex")).toBe(manifest.canonical.sha256);
	for (const id of ["..%2f..%2fops", "%2e%2e"]) {
		const response = await fetch(`${baseUrl}/api/observation-media/${id}`, { method: "DELETE", headers: { Authorization: "Bearer t" } });
		expect([401, 404]).toContain(response.status);
	}
	expect(existsSync(join(folder, "media"))).toBe(false);
	expect(existsSync(join(folder, "ops"))).toBe(true);
}, 30_000);
