/**
 * opencode-auto-ocr-image
 *
 * Intercepts pasted images and intelligently handles them based on model capability:
 * - Multimodal models: keep the image FilePart for native vision
 * - Text-only models: OCR the image via tesseract.js and replace with extracted text
 *
 * The first OCR call automatically downloads the language model from CDN (cached thereafter).
 * No system dependencies — pure JS/WASM.
 */

import { type Plugin } from "@opencode-ai/plugin"
import { createWorker, type Worker } from "tesseract.js"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TMP_DIR = path.join(os.tmpdir(), "opencode", "ocr-data")
const LOG_PATH = path.join(os.tmpdir(), "opencode", "auto-ocr-image.log")
const LOG_MAX_BYTES = 50_000
const OCR_TIMEOUT_MS = 120_000

// Default OCR languages (use env var to override)
const OCR_LANG = process.env.OCR_LANG ?? "chi_sim+eng"

// ---------------------------------------------------------------------------
// Logging (file-only, no spam to console)
// ---------------------------------------------------------------------------

function trimLog() {
	try {
		const st = fs.statSync(LOG_PATH)
		if (st.size <= LOG_MAX_BYTES) return
		const content = fs.readFileSync(LOG_PATH, "utf-8")
		const lines = content.split("\n")
		fs.writeFileSync(LOG_PATH, lines.slice(-200).join("\n"))
	} catch { /* ignore */ }
}

function log(...args: unknown[]) {
	try {
		const msg = `[${new Date().toISOString().slice(11, 19)}] [auto-ocr] ${args.map(a =>
			typeof a === "string" ? a : JSON.stringify(a),
		).join(" ")}\n`
		fs.appendFileSync(LOG_PATH, msg)
	} catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Model capability cache
// ---------------------------------------------------------------------------

interface ModelCaps {
	image: boolean
	pdf: boolean
}

let _modelsCache: Record<string, ModelCaps> | null = null
let _modelsPromise: Promise<void> | null = null

// Known multimodal model IDs (fallback when provider API doesn't report caps)
const KNOWN_MULTIMODAL = new Set([
	"qwen3.6-plus", "qwen3.6-plus-free",
	"kimi-k2.5", "kimi-k2.6",
	"minimax-m2.5", "minimax-m2.7", "minimax-m2.5-free",
	"glm-5", "glm-5.1",
	"gpt-5", "gpt-5-codex", "gpt-5.1-codex", "gpt-5.2-codex", "gpt-5.3-codex",
	"gpt-5.1-codex-max", "gpt-5.1-codex-mini",
	"gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano",
	"gpt-5.5", "gpt-5.5-pro", "gpt-5.2", "gpt-5.1",
	"claude-sonnet-4", "claude-sonnet-4-5", "claude-sonnet-4-6",
	"claude-opus-4", "claude-opus-4-1", "claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7",
	"claude-haiku-4-5",
	"gemini-3-flash", "gemini-3.1-pro",
	"mimo-v2.5", "mimo-v2.5-pro",
])

async function ensureModels(client: { config: { providers: () => Promise<unknown> } }) {
	if (_modelsCache) return
	if (_modelsPromise) return _modelsPromise

	_modelsPromise = (async () => {
		try {
			const res = await client.config.providers()
			const providers = (res as { data?: { providers?: Array<{ models?: Record<string, { capabilities?: { input?: Record<string, boolean> } }> }> } })?.data?.providers ?? []
			const cache: Record<string, ModelCaps> = {}
			for (const p of providers) {
				for (const [id, m] of Object.entries(p.models ?? {})) {
					const cap = m?.capabilities?.input
					cache[id] = { image: cap?.image === true, pdf: cap?.pdf === true }
				}
			}
			// Override: force-known multimodal models
			for (const id of Object.keys(cache)) {
				const baseId = id.split("/").pop() || id
				if (KNOWN_MULTIMODAL.has(baseId) && !cache[id].image) {
					cache[id] = { image: true, pdf: cache[id].pdf }
				}
			}
			_modelsCache = cache
		} catch {
			_modelsCache = {}
			log("failed to load models from provider API — using hardcoded fallback only")
		}
	})()

	return _modelsPromise
}

function lookupModel(modelId: string): ModelCaps {
	const cached = _modelsCache?.[modelId]
	if (cached) return cached
	const baseId = modelId.split("/").pop() || modelId
	if (baseId !== modelId) {
		const baseCached = _modelsCache?.[baseId]
		if (baseCached) return baseCached
	}
	// Hardcoded fallback: check the known list
	return { image: KNOWN_MULTIMODAL.has(baseId), pdf: false }
}

// ---------------------------------------------------------------------------
// OCR engine (tesseract.js — auto-downloads model on first call)
// ---------------------------------------------------------------------------

let _worker: Worker | null = null
let _workerPromise: Promise<void> | null = null
let _ocrStatus: "idle" | "downloading" | "ready" | "error" = "idle"

async function ensureWorker(): Promise<void> {
	if (_worker) return
	if (_workerPromise) return _workerPromise

	_ocrStatus = "downloading"

	_workerPromise = (async () => {
		try {
			log(`initializing tesseract.js worker (lang=${OCR_LANG}) — may download model on first run`)
			_worker = await createWorker(OCR_LANG, 1, {
				logger: (m) => {
					if (m.status === "loading tesseract core" || m.status === "initializing tesseract" || m.status?.includes("loading")) {
						log(`tesseract: ${m.status} ${m.progress ? `${Math.round(m.progress * 100)}%` : ""}`)
					}
				},
			})
			_ocrStatus = "ready"
			log("tesseract.js worker ready")
		} catch (err) {
			_ocrStatus = "error"
			log(`tesseract.js init failed: ${err}`)
			throw err
		}
	})()

	return _workerPromise
}

async function ocrImage(filePath: string): Promise<string> {
	await ensureWorker()
	if (!_worker) throw new Error("OCR worker not available")

	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), OCR_TIMEOUT_MS)

	try {
		const { data } = await _worker.recognize(filePath, {}, { signal: controller.signal })
		return data.text || ""
	} finally {
		clearTimeout(timer)
	}
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function resolvePath(url: string, mime: string): string | null {
	if (!url) return null
	if (url.startsWith("file://")) return decodeURIComponent(url.slice(url.startsWith("file:///") ? 8 : 7))
	if (url.startsWith("data:")) return saveDataUrl(url, mime)
	if (url.match(/^[A-Za-z]:\\/) || url.startsWith("/")) return url
	return null
}

function saveDataUrl(dataUrl: string, mime: string): string {
	const ext =
		mime === "application/pdf" ? "pdf" :
		({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/tiff": "tiff" }[mime]) || "bin"
	const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
	const out = path.join(TMP_DIR, `pasted_${stamp}.${ext}`)
	const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1).replace(/\s/g, "")
	fs.writeFileSync(out, Buffer.from(b64, "base64"))
	return out
}

function fileToDataUrl(filePath: string): { mime: string; url: string } {
	const ext = filePath.split(".").pop()?.toLowerCase() || ""
	const mimeMap: Record<string, string> = {
		png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
		gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
		tiff: "image/tiff", pdf: "application/pdf",
	}
	const buf = fs.readFileSync(filePath)
	return { mime: mimeMap[ext] || "application/octet-stream", url: `data:${mimeMap[ext] || "application/octet-stream"};base64,${buf.toString("base64")}` }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

const AutoOcrImagePlugin: Plugin = async ({ client }) => {
	fs.mkdirSync(TMP_DIR, { recursive: true })
	ensureModels(client)
	trimLog()
	log("plugin initialized")

	let currentModelId = ""
	let lastSavedFile: { path: string; mime: string } | null = null

	return {
		// ── Layer 1: On message receipt, replace images with text or keep FilePart ──
		"chat.message": async (_input, output) => {
			const parts = output.parts as unknown[]
			if (!parts || parts.length === 0) return

			// !test-ocr diagnostic command
			const firstText = parts[0]?.type === "text" ? (parts[0].text || "").trim() : ""
			if (firstText === "!test-ocr") {
				const caps = lookupModel(currentModelId)
				const lines = [
					"=== [auto-ocr-image diagnostic] ===",
					`Model: ${currentModelId || "(none)"}`,
					`Capabilities: image=${caps.image}, pdf=${caps.pdf}`,
					`OCR engine: tesseract.js (${OCR_LANG})`,
					`OCR status: ${_ocrStatus}`,
					`Cached models: ${_modelsCache ? Object.keys(_modelsCache).length : "loading..."}`,
					`Temp dir: ${TMP_DIR}`,
					"=== done ===",
				]
				const tp = parts.find((p: any) => p.type === "text")
				if (tp) tp.text = lines.join("\n")
				log("diagnostic issued")
				return
			}

			const modelId = (_input as any)?.model?.modelID || ""
			if (modelId) currentModelId = modelId

			await ensureModels(client)
			const caps = lookupModel(modelId)

			const todo: Array<{ index: number; url: string; mime: string }> = []
			for (let i = 0; i < parts.length; i++) {
				const p = parts[i] as any
				if (p?.type !== "file") continue
				const mime = (p.mime || "") as string
				if (mime.startsWith("image/") || mime === "application/pdf") {
					todo.push({ index: i, url: p.url || "", mime })
				}
			}
			if (todo.length === 0) return

			const blocks: string[] = []
			const toRemove: number[] = []
			let imgIdx = 0

			for (const item of todo) {
				const fp = resolvePath(item.url, item.mime)
				if (!fp) {
					blocks.push("[File: save failed]")
					toRemove.push(item.index)
					continue
				}

				if (item.mime === "application/pdf") {
					if (caps.pdf) {
						lastSavedFile = { path: fp, mime: item.mime }
					} else {
						blocks.push(fp)
						toRemove.push(item.index)
					}
				} else if (caps.image) {
					// Multimodal model — keep the image FilePart, just save to temp
					lastSavedFile = { path: fp, mime: item.mime }
				} else {
					// Text-only model — OCR the image
					imgIdx++
					const text = await ocrImage(fp).catch((err) => {
						log(`OCR failed for ${fp}: ${err}`)
						return ""
					})
					blocks.push(`[Image ${imgIdx} OCR result]\n${text}`)
					toRemove.push(item.index)
					lastSavedFile = { path: fp, mime: item.mime }
				}
			}

			if (blocks.length > 0) {
				const block = blocks.join("\n\n")
				const tp = parts.find((p: any) => p.type === "text")
				if (tp) tp.text = block + "\n\n" + (tp.text || "")
			}

			for (const idx of [...toRemove].sort((a, b) => b - a)) {
				parts.splice(idx, 1)
			}
		},

		// ── Layer 2: Before sending to LLM, inject FileParts for multimodal models ──
		"experimental.chat.messages.transform": async (_input, output) => {
			const callModelId = (_input as any)?.model?.modelID || currentModelId
			const caps = lookupModel(callModelId)

			for (const msg of output.messages) {
				const parts = msg.parts as unknown[]
				if (!parts || parts.length === 0) continue

				// Clean stray FileParts for text-only models
				if (!caps.image) {
					for (let i = parts.length - 1; i >= 0; i--) {
						const p = parts[i] as any
						if (p?.type === "file" && (p.mime?.startsWith("image/") || p.mime === "application/pdf")) {
							parts.splice(i, 1)
						}
					}
				}

				for (let i = 0; i < parts.length; i++) {
					const p = parts[i] as any
					if (p?.type !== "text") continue
					let text: string = p.text || ""

					// [Image: path] → inject FilePart for multimodal
					const imgMatch = text.match(/\[Image: ([^\]]+)\]/)
					if (imgMatch && caps.image) {
						try {
							const d = fileToDataUrl(imgMatch[1])
							parts.splice(i, 0, { type: "file", mime: d.mime, url: d.url })
							i++
						} catch (e) {
							log(`failed to inject FilePart: ${e}`)
						}
						text = text.replace(/\[Image: [^\]]+\]\n?/g, "")
					}

					// [PDF: path] → inject FilePart
					const pdfMatch = text.match(/\[PDF: ([^\]]+)\]/)
					if (pdfMatch && caps.pdf) {
						try {
							const d = fileToDataUrl(pdfMatch[1])
							parts.splice(i, 0, { type: "file", mime: d.mime, url: d.url })
							i++
						} catch (e) {
							log(`failed to inject PDF FilePart: ${e}`)
						}
					}

					p.text = text
				}
			}
		},
	}
}

export default AutoOcrImagePlugin
