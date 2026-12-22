/**
 * folder-hub images: the media API that the client normally finds on cmem.ai
 * (src/services/media/cloud.ts), stored as files in the shared folder.
 *
 * Each image is a write-once directory, media/<id>/. descriptor.json is written
 * last here, but a sync tool may deliver the files in any order, so every read
 * checks length and SHA-256 and answers "not yet" (503) until they match.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCloudDescriptor, type CloudMediaDescriptor, type CloudUploadManifest } from "../../../src/services/media/cloud";
import { convertMedia } from "../../../src/services/media/converter";
import { MEDIA_LIMITS, MediaError } from "../../../src/shared/media-contract";

const PREFIX = "/api/observation-media";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const fail = (status: number, error: string) => Response.json({ error }, { status });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export class FolderMedia {
	constructor(private readonly folder: string) {}

	matches(pathname: string): boolean { return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`); }

	async handle(request: Request, pathname: string): Promise<Response> {
		if (pathname === PREFIX) return request.method === "POST" ? this.upload(request) : fail(404, "media_not_found");
		const [id = "", variant, ...rest] = pathname.slice(PREFIX.length + 1).split("/");
		if (!UUID_V4.test(id) || rest.length > 0) return fail(404, "media_not_found");
		const dir = join(this.folder, "media", id);
		if (request.method === "DELETE" && variant === undefined) return this.remove(dir);
		if (request.method !== "GET" || !existsSync(join(dir, "descriptor.json")) || existsSync(join(dir, "deleted"))) return fail(404, "media_not_found");
		let descriptor: CloudMediaDescriptor;
		try { descriptor = this.descriptor(dir, id); } catch { return fail(503, "media_not_ready"); }
		if (variant === undefined) return Response.json(descriptor);
		if (variant !== "viewer" && variant !== "llm") return fail(404, "media_not_found");
		try {
			const bytes = readFileSync(join(dir, `${variant}.webp`));
			if (sha256(bytes) !== descriptor[variant].sha256) return fail(503, "media_not_ready");
			return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/webp" } });
		} catch { return fail(503, "media_not_ready"); }
	}

	private descriptor(dir: string, id: string): CloudMediaDescriptor {
		return parseCloudDescriptor(JSON.parse(readFileSync(join(dir, "descriptor.json"), "utf8")), id);
	}

	private async upload(request: Request): Promise<Response> {
		const body = await request.arrayBuffer();
		if (body.byteLength > MEDIA_LIMITS.maxUploadBodyBytes) return fail(413, "upload_body_too_large");
		let manifest: CloudUploadManifest;
		let canonical: Buffer;
		try {
			const form = await new Response(body, { headers: { "Content-Type": request.headers.get("Content-Type") ?? "" } }).formData();
			manifest = JSON.parse(String(form.get("manifest")));
			canonical = Buffer.from(await (form.get("canonical") as unknown as Blob).arrayBuffer());
		} catch { return fail(400, "invalid_manifest"); }
		if (manifest?.version !== 1 || typeof manifest.id !== "string" || !UUID_V4.test(manifest.id)) return fail(400, "invalid_manifest");
		if (canonical.length !== manifest.canonical?.byteLength || sha256(canonical) !== manifest.canonical.sha256) return fail(409, "checksum_mismatch");

		const dir = join(this.folder, "media", manifest.id);
		if (existsSync(join(dir, "deleted"))) return fail(404, "media_not_found");
		if (existsSync(join(dir, "descriptor.json"))) {
			const stored = this.descriptor(dir, manifest.id);
			return stored.viewer.sha256 === manifest.canonical.sha256 ? Response.json(stored) : fail(409, "checksum_mismatch");
		}
		let descriptor: CloudMediaDescriptor;
		let llmBytes: Buffer;
		try {
			const { width, height, byteLength } = manifest.canonical;
			const { bytes, ...llm } = (await convertMedia(canonical, "image/webp", manifest.provenance?.recipe)).llm;
			llmBytes = bytes;
			descriptor = parseCloudDescriptor({
				id: manifest.id, state: "ready", recipe: manifest.provenance.recipe, encoder: manifest.encoder,
				viewer: { sha256: manifest.canonical.sha256, width, height, byteLength, mimeType: "image/webp" }, llm,
			}, manifest.id);
		} catch (error) {
			if (!(error instanceof MediaError)) throw error;
			const retry = ["conversion_busy", "conversion_timeout", "decoder_unavailable"].includes(error.code);
			return fail(retry ? 503 : 400, error.code);
		}
		mkdirSync(dir, { recursive: true });
		this.write(join(dir, "viewer.webp"), canonical);
		this.write(join(dir, "llm.webp"), llmBytes);
		// The rest of the manifest (session and tool ids) stays out of the folder.
		this.write(join(dir, "descriptor.json"), JSON.stringify(descriptor));
		return Response.json(descriptor);
	}

	/** The marker stays, so a late upload or a slow computer cannot bring the image back. */
	private remove(dir: string): Response {
		if (!existsSync(dir)) return fail(404, "media_not_found");
		writeFileSync(join(dir, "deleted"), "");
		for (const name of ["descriptor.json", "viewer.webp", "llm.webp"]) rmSync(join(dir, name), { force: true });
		return new Response(null, { status: 204 });
	}

	private write(path: string, data: string | Buffer): void {
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, data);
		renameSync(temp, path);
	}
}
