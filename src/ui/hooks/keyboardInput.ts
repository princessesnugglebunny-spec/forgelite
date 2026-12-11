/**
 * Keyboard input helpers: paste/image chip stores, input history and the
 * sanitizers that turn raw terminal chunks into editable text.
 *
 * Extracted from useKeyboard.ts (SRP: input parsing vs. key routing).
 * Vim state stays in the hook because its keys mutate it mid-callback.
 */
import { existsSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'
import type { Effort } from '../../config.js'

export const EFFORTS: Effort[] = ['low', 'medium', 'high']

// Rows moved per wheel notch — three matches what terminals scroll natively.
export const WHEEL_ROWS = 3
// A page is the visible transcript minus two rows of overlap, so you keep your
// place across a jump.
export const PAGE_ROWS = () => Math.max(1, (process.stdout.rows ?? 24) - 8)

// A paste collapses to a chip when it spans more than this many lines, or (for a
// single huge line) exceeds the char fallback. Words are a poor proxy — pasted
// code is often <20 words but hundreds of lines — so gate on lines/bytes.
export const PASTE_CHIP_LINES = 4
export const PASTE_CHIP_CHARS = 200

// Maps a chip placeholder (e.g. "[Pasted #1 · 34 lines]") to the real text it
// stands in for. Module-level so it survives re-renders; expanded at submit and
// wiped by clearPasteStore() on submit/clear/esc.
export const pasteStore = new Map<string, string>()
let pasteCounter = 0

// Maps an image chip placeholder (e.g. "[Image #1 · shot.png]") to the base64
// bytes of a pasted image file path. Collected at submit and sent as the user
// message's `images[]` for vision models. Wiped alongside pasteStore.
export const imageStore = new Map<string, string>()
let imageCounter = 0

// File-path paste → image: a pasted absolute path ending in one of these is read
// off disk, base64-encoded, and turned into an image chip.
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i

export function clearPasteStore() {
  pasteStore.clear()
  pasteCounter = 0
  imageStore.clear()
  imageCounter = 0
}

/**
 * If `cleaned` is a single existing image file path, read it, base64-encode it,
 * stash it in imageStore under a fresh chip, and return that chip. Otherwise
 * return null so the caller falls back to normal paste handling.
 *
 * Handles surrounding quotes, macOS drag-drop backslash-escaped spaces, and ~.
 */
export function tryImagePaste(cleaned: string): string | null {
  let p = cleaned.trim()
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1)
  }
  p = p.replace(/\\ /g, ' ')
  if (p.includes('\n') || !IMAGE_EXT_RE.test(p)) return null
  if (p.startsWith('~/')) p = join(homedir(), p.slice(2))
  if (!existsSync(p)) return null
  try {
    const b64 = readFileSync(p).toString('base64')
    const chip = `[Image #${++imageCounter} · ${basename(p)}]`
    imageStore.set(chip, b64)
    return chip
  } catch {
    return null
  }
}


/** Replace every chip placeholder in `text` with its stored content. */
export function expandPastes(text: string): string {
  let out = text
  for (const [chip, full] of pasteStore) out = out.split(chip).join(full)
  return out
}

/** Strip bracketed-paste markers and control bytes, preserving newlines. */
export function stripControls(chunk: string): string {
  return chunk
    // bracketed-paste start/end markers
    .replace(/\x1b\[20[01]~/g, '')
    // tabs -> space
    .replace(/\t/g, ' ')
    // C0/C1 control chars except \n (line count + chip storage need newlines)
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
}

/**
 * Turn a typed/pasted chunk into the text to insert into the input.
 *
 * Single chars (normal typing) pass straight through. A multi-char chunk is a
 * paste: a big one (> PASTE_CHIP_LINES lines or > PASTE_CHIP_CHARS chars) is
 * stashed in pasteStore — newlines intact, so the model gets the real block —
 * and replaced by a compact chip; a small one collapses newlines to spaces and
 * goes inline. expandPastes() restores chips at submit time.
 */
export function sanitizePaste(chunk: string): string {
  // Gate the paste machinery on length>1 — typing is the hot path.
  if (chunk.length <= 1) return chunk
  const cleaned = stripControls(chunk).replace(/\r/g, '')
  // A pasted image file path becomes an image chip (sent as images[] at submit).
  const imageChip = tryImagePaste(cleaned)
  if (imageChip) return imageChip
  const lines = cleaned.split('\n').length
  if (lines > PASTE_CHIP_LINES || cleaned.length > PASTE_CHIP_CHARS) {
    const chip = `[Pasted #${++pasteCounter} · ${lines} line${lines === 1 ? '' : 's'}]`
    pasteStore.set(chip, cleaned)
    return chip
  }
  return cleaned.replace(/\n/g, ' ')
}

/** Store a pasted image under a fresh chip and return the chip text. */
export function storeImageChip(label: string, base64: string): string {
  const chip = `[Image #${++imageCounter} · ${label}]`
  imageStore.set(chip, base64)
  return chip
}
