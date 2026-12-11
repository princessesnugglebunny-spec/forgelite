/**
 * useKeyboard — wires all keyboard input for the App.
 *
 * Centralises key routing so App.tsx stays declarative.
 * Depends on refs/setters passed in from App state.
 */
import { existsSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'
import { useInput, useStdout } from 'ink'
import { readClipboardImage, writeClipboardText } from '../clipboard.js'
import { collectCopyText, describeSize, describeTarget, parseCopyTarget, type CopyTarget } from '../copy.js'
import { setModel, setEffort, resolveProvider, type NamedProvider, type Provider, type Effort } from '../../config.js'
import { addByName, removeByName } from '../../llm/manage.js'
import { filteredCommands } from '../CommandPalette.js'
import { invalidateFileCache, parseMention, searchFiles } from '../FilePicker.js'
import { toggleThinkingVisible } from '../ThinkingBlock.js'
import { isToolExpanded, toggleToolExpanded, toggleAllToolExpanded } from '../toolExpand.js'
import { toolBlockAtRow } from '../toolHit.js'
import { parseMouseEvents, toggleMouse } from '../mouse.js'
import { beginSelection, clearSelection, endSelection, extendSelection, isSelecting } from '../selection.js'
import { scrollBy, scrollToBottom, resetScroll, holdScroll } from '../scroll.js'
import { setTerminalTitle, resetTerminalTitle } from '../terminalTitle.js'
import {
  persistSession,
  listSessions,
  loadSession,
  deleteSession,
  toDisplayMessages,
  newSessionId,
  type SessionMeta,
} from '../../session/store.js'
import { estimateHistoryTokens } from '../../agent/compact.js'
import { loadScopedRules, MODE_HINT, MODE_LABEL, type PermissionMode } from '../../permissions/policy.js'
import { expandCommand, findCustomCommand, invalidateCustomCommands } from '../../commands/custom.js'
import { appendMemory, userContextPath, findContextFile, CONTEXT_FILENAME } from '../../prompt/context.js'
import { clearCheckpoints, listCheckpoints, restoreTo } from '../../session/checkpoint.js'
import { invalidateSettings, loadSettings } from '../../settings.js'
import { applyVimKey, type VimMode, type VimPending } from '../vim.js'
import {
  INIT_PROMPT, agentsReport, contextReport, costReport, exportTranscript, mcpReport,
  reviewPrompt, settingsReport,
} from '../reports.js'
import type { McpServerStatus } from '../../mcp/registry.js'
import type { useAgentRunner } from './useAgentRunner.js'
import {
  EFFORTS, WHEEL_ROWS, PAGE_ROWS, PASTE_CHIP_LINES, PASTE_CHIP_CHARS,
  pasteStore, imageStore, IMAGE_EXT_RE, clearPasteStore, tryImagePaste,
  storeImageChip, expandPastes, stripControls, sanitizePaste,
} from './keyboardInput.js'
import { handlePickerKey } from './usePickerKeys.js'
import { makeKeyboardActions } from './useKeyboardActions.js'
import type { KeyboardOptions, Key } from './keyboardTypes.js'
export type { KeyboardOptions } from './keyboardTypes.js'


// Submitted-input history for up/down recall (Claude Code-style). Module-level
// so it survives re-renders. `historyIndex` walks backwards from the end;
// -1 means "not browsing" (showing the live draft, stashed in `historyDraft`).
const inputHistory: string[] = []
let historyIndex = -1
let historyDraft = ''

/** Record a submitted line for recall, skipping empty/duplicate-of-last. */
function pushHistory(line: string) {
  if (!line) return
  if (inputHistory[inputHistory.length - 1] === line) return
  inputHistory.push(line)
}

/**
 * Vim state, module-level for the same reason the input history is: it has to
 * survive re-renders, and it is a property of the session rather than of any
 * component. Off unless the user asks — `vimMode` in settings.json, or `/vim`.
 */
let vimEnabled = loadSettings().vimMode === true
let vimMode: VimMode = 'insert'
let vimPending: VimPending = null

/** Current mode for the input bar's indicator; null when vim is off. */
export function vimIndicator(): VimMode | null {
  return vimEnabled ? vimMode : null
}

// Submitted-input history for up/down recall (Claude Code-style). Module-level

export function useKeyboard(opts: KeyboardOptions) {
  const {
    exit, state, setState,
    models, cursor, setCursor, cfg, setCfg, setActiveCtx, ensureContext,
    providers, pickerQuery, setPickerQuery,
    agent,
    input, setInput, caret, setCaret, paletteCursor, setPaletteCursor, filePickerCursor, setFilePickerCursor,
    sessionId, setSessionId, onResumeSession, sessions, setSessions, setNotice, setLogEpoch,
    switchProvider, mcpServers, activeCtx,
  } = opts

  const {
    pendingPermissionRef, permissionCursor, setPermissionCursor, resolvePermission, cancelPermission,
    busyRef, abortRef,
    sendMessage, takeQueue, compact, messages, agentHistory, setMessages, setAgentHistory, setStreamingContent,
    setActiveToolUses, setActiveToolResults, setError, setUsedTokens,
    setMode, cycleMode, modeRef, totals,
  } = agent

  const { write } = useStdout()
  const {
    report, hardClear, clearSession, copyToClipboard, customCommandFor,
    noticeMode, showPermissions, rewind,
  } = makeKeyboardActions(opts, write)

  const effort: Effort = cfg.effort ?? 'medium'


  useInput((char, key) => {
    // --- mouse ---
    // The transcript lives in ForgeLite's own viewport, so wheel notches scroll it
    // (the terminal's scrollback isn't in play). Every report is swallowed here
    // so an escape sequence can never land in the prompt — a spin of the wheel
    // packs several into one chunk, so they're drained as a batch and the wheel
    // rows summed into a single scroll. A left drag selects text and copies it
    // on release (selection.ts); a left click that never moved expands the one
    // tool block it landed on — ctrl+o is the everything-at-once version.
    const mouse = parseMouseEvents(char)
    if (mouse.consumed) {
      let rows = 0
      for (const ev of mouse.events) {
        if (ev.wheel) {
          if (!ev.press) continue
          clearSelection()
          rows += ev.up ? -WHEEL_ROWS : WHEEL_ROWS
          continue
        }
        if (ev.button !== 0 && ev.press) continue
        if (ev.press && ev.motion) { extendSelection(ev.x, ev.y); continue }
        if (ev.press) { beginSelection(ev.x, ev.y); continue }
        // Release. SGR reports it with the button that went up; only a left
        // press ever starts a selection, so anything else has nothing to end.
        if (!isSelecting()) continue
        const text = endSelection()
        if (text) {
          setNotice(
            writeClipboardText(text)
              ? `copied selection · ${describeSize(text)}`
              : 'no clipboard tool found — install pbcopy/wl-copy/xclip, or ctrl+s and drag to select',
          )
          continue
        }
        if (text === '') continue
        const id = toolBlockAtRow(ev.y, process.stdout.rows ?? 24)
        if (!id) continue
        // Opening a block while the view follows the tail would grow it
        // upward, off the top of the screen — hold the view still instead.
        if (!isToolExpanded(id)) holdScroll()
        toggleToolExpanded(id)
      }
      if (rows !== 0) scrollBy(rows)
      return
    }

    // --- scrolling ---
    if (key.pageUp) { scrollBy(-PAGE_ROWS()); return }
    if (key.pageDown) { scrollBy(PAGE_ROWS()); return }
    // shift+arrow nudges the view a line at a time, leaving the bare arrows to
    // the pickers and history.
    if (key.shift && key.upArrow) { scrollBy(-1); return }
    if (key.shift && key.downArrow) { scrollBy(1); return }

    // --- global shortcuts ---
    if (key.ctrl && char === 'c') { exit(); return }
    // Ctrl+T toggles thinking block content visibility
    if (key.ctrl && char === 't') { toggleThinkingVisible(); return }
    // Ctrl+O toggles full tool output (collapsed to a few lines by default)
    if (key.ctrl && char === 'o') { toggleAllToolExpanded(); return }
    // Ctrl+Y yanks the last reply to the clipboard — /copy for anything else.
    if (key.ctrl && char === 'y') { copyToClipboard('last'); return }
    // Ctrl+S hands the mouse back to the terminal — the fallback for a terminal
    // where ForgeLite's own drag selection misbehaves. The wheel stops scrolling the
    // transcript while it's off (pgup/pgdn still do), which is the trade the
    // notice spells out.
    if (key.ctrl && char === 's') {
      clearSelection()
      const on = toggleMouse()
      setNotice(
        on
          ? 'mouse on — wheel scrolls, drag selects and copies'
          : 'mouse off — drag to select and copy · ctrl+s to scroll again',
      )
      return
    }

    if (key.escape && busyRef.current && abortRef.current) {
      // Settle a permission prompt that's waiting on the user before aborting.
      // The agent loop is parked on that promise; aborting alone never wakes it,
      // so the turn would hang with the input locked. 'no' is the honest answer
      // — they cancelled rather than approved.
      cancelPermission()
      abortRef.current.abort()
      // Messages queued for this turn were meant for it; firing them into a
      // fresh turn after a cancel is the opposite of what esc asked for. They go
      // back into the input to be sent, edited or dropped.
      const unsent = takeQueue()
      if (unsent) {
        const next = input.trim() ? `${unsent}\n${input}` : unsent
        setInput(() => next)
        setCaret(() => next.length)
      }
      return
    }

    // --- picker screens (providers / models / resume) ---
    if (handlePickerKey(opts, effort, char, key)) return

    // --- permission prompt overlay ---
    if (state === 'ready' && pendingPermissionRef.current) {
      if (key.upArrow) { setPermissionCursor((i) => Math.max(0, i - 1)); return }
      if (key.downArrow) { setPermissionCursor((i) => Math.min(2, i + 1)); return }
      if (key.return) { resolvePermission(permissionCursor); return }
      return
    }

    // --- main chat input ---
    // Typing stays live while a turn runs: what's sent is queued and handed to
    // the agent at its next step (useAgentRunner.takeSteering).
    if (state === 'ready') {
      // shift+tab cycles the permission mode. Handled before the palette's tab
      // completion below, which matches on key.tab alone and would otherwise
      // swallow it whenever the input happens to start with '/'. Only while
      // idle: the running turn captured its mode when it started, so changing
      // it mid-run would show a mode the agent is not actually operating under.
      if (key.tab && key.shift) {
        if (busyRef.current) return
        noticeMode(cycleMode())
        return
      }

      // Ctrl+V — paste an image off the OS clipboard (Cmd+V only pastes text, so
      // a copied screenshot needs an explicit reader). Inserts an image chip.
      if (key.ctrl && char === 'v') {
        const b64 = readClipboardImage()
        if (!b64) { setNotice('no image in clipboard'); return }
        const chip = storeImageChip('clipboard', b64)
        historyIndex = -1
        setInput((s) => s.slice(0, caret) + chip + s.slice(caret))
        setCaret((i) => i + chip.length)
        return
      }

      const paletteOpen = input.startsWith('/')
      const matches = paletteOpen ? filteredCommands(input) : []
      // typing the '@' that opens a mention drops the file cache, so a picker
      // opened just after creating a file still lists it.
      if (char === '@') invalidateFileCache()
      // Same idea for '/': a command file written a moment ago should show up
      // in the palette that is about to open, not on the next launch.
      if (char === '/') invalidateCustomCommands()
      const mention = !paletteOpen ? parseMention(input) : null
      const fileMatches = mention ? searchFiles(process.cwd(), mention.query) : []
      const fileOpen = mention !== null && fileMatches.length > 0

      // command palette navigation (yields to history browsing once started, so a
      // recalled "/command" line still navigates history with up/down).
      if (paletteOpen && historyIndex === -1 && key.upArrow) { setPaletteCursor((i) => Math.max(0, i - 1)); return }
      if (paletteOpen && historyIndex === -1 && key.downArrow) { setPaletteCursor((i) => Math.min(matches.length - 1, i + 1)); return }
      if (paletteOpen && (key.tab || key.return) && matches[paletteCursor] && input !== matches[paletteCursor].name) {
        const name = matches[paletteCursor].name
        setInput(() => name)
        setCaret(() => name.length)
        setPaletteCursor(() => 0)
        return
      }
      if (paletteOpen && key.escape) { clearPasteStore(); setInput(() => ''); setCaret(() => 0); setPaletteCursor(() => 0); return }

      // file picker navigation
      if (fileOpen && historyIndex === -1 && key.upArrow) { setFilePickerCursor((i) => Math.max(0, i - 1)); return }
      if (fileOpen && historyIndex === -1 && key.downArrow) { setFilePickerCursor((i) => Math.min(fileMatches.length - 1, i + 1)); return }
      if (fileOpen && key.tab && fileMatches[filePickerCursor]) {
        const picked = fileMatches[filePickerCursor]
        setInput((s) => {
          const next = s.slice(0, mention!.start) + '@' + picked + ' '
          setCaret(() => next.length)
          return next
        })
        setFilePickerCursor(() => 0)
        return
      }
      if (fileOpen && key.escape) { setFilePickerCursor(() => 0); return }

      // --- input history recall (up = older, down = newer) ---
      // Only when no overlay is open; pickers consume arrows above.
      // Up enters/continues history; allowed when browsing (historyIndex !== -1)
      // even if the recalled line opens a palette/picker.
      if ((historyIndex !== -1 || (!paletteOpen && !fileOpen)) && key.upArrow) {
        if (inputHistory.length === 0) return
        if (historyIndex === -1) { historyDraft = input; historyIndex = inputHistory.length - 1 }
        else if (historyIndex > 0) historyIndex--
        const val = inputHistory[historyIndex]
        setInput(() => val); setCaret(() => val.length)
        return
      }
      if ((historyIndex !== -1 || (!paletteOpen && !fileOpen)) && key.downArrow) {
        if (historyIndex === -1) return
        if (historyIndex < inputHistory.length - 1) {
          historyIndex++
          const val = inputHistory[historyIndex]
          setInput(() => val); setCaret(() => val.length)
        } else {
          historyIndex = -1
          setInput(() => historyDraft); setCaret(() => historyDraft.length)
        }
        return
      }

      // submit / built-in commands
      if (key.return) {
        // Whatever you were reading, sending snaps the view back to the tail so
        // the reply is visible as it arrives.
        scrollToBottom()
        const trimmed = input.trim()
        // Resolved once, up front: the built-in chain below tests it as a
        // condition and then uses it, and looking it up twice re-reads the
        // command directory on every send.
        const custom = customCommandFor(trimmed)
        // Commands act on the session (switch model, clear, rewind), which a
        // running turn is in the middle of. Keep the line so it's one enter away.
        if (busyRef.current && trimmed.startsWith('/')) {
          setNotice(`${trimmed.split(/\s/)[0]} can run once this turn finishes — esc stops it now`)
          return
        }
        pushHistory(trimmed)
        historyIndex = -1
        historyDraft = ''
        if (trimmed === '/models') {
          setPickerQuery('')
          setCursor(() => Math.max(0, models.findIndex((m) => m === cfg.model)))
          setState('models')
        } else if (trimmed === '/provider' || trimmed === '/providers') {
          setPickerQuery('')
          setCursor(() => Math.max(0, providers.findIndex((p) => p.name === cfg.provider)))
          setState('providers')
        } else if (trimmed === '/copy' || trimmed.startsWith('/copy ')) {
          const arg = trimmed.slice('/copy'.length).trim()
          const target = parseCopyTarget(arg)
          if (target) copyToClipboard(target)
          else setNotice(`unknown /copy target "${arg}" — try last, code, tool or all`)
        } else if (trimmed === '/compact' || trimmed.startsWith('/compact ')) {
          // Summarise and carry on rather than starting over. The transcript is
          // left on screen; only the history sent to the model shrinks.
          const instructions = trimmed.slice('/compact'.length).trim()
          setNotice(null)
          void compact(instructions || undefined)
        } else if (trimmed === '/clear') {
          hardClear()
          clearSession()
        } else if (trimmed === '/new') {
          // Current session is already auto-saved with an LLM title; just start
          // a fresh session id and wipe the chat.
          if (agentHistory.length) setNotice('session saved')
          setSessionId(newSessionId())
          resetTerminalTitle()
          hardClear()
          clearSession()
        } else if (trimmed === '/sessions') {
          setSessions(listSessions())
          setCursor(() => 0)
          setState('sessions')
        } else if (trimmed === '/plan') {
          // Explicit way in, for people who haven't found shift+tab. Toggles,
          // so the same key gets you back out of a plan you no longer want.
          const next: PermissionMode = modeRef.current === 'plan' ? 'default' : 'plan'
          setMode(next)
          noticeMode(next)
        } else if (trimmed === '/permissions') {
          showPermissions()
        } else if (trimmed === '/settings') {
          invalidateSettings()
          report(`⚙ **settings**\n\n${settingsReport(process.cwd())}`)
        } else if (trimmed === '/context') {
          report(contextReport(agentHistory, modeRef.current, activeCtx, process.cwd()))
        } else if (trimmed === '/cost') {
          const active = providers.find((pr) => pr.name === resolveProvider().name)
          report(costReport(totals, cfg.model, active?.name ?? 'unknown', active?.kind === 'local'))
        } else if (trimmed === '/mcp') {
          report(mcpReport(mcpServers))
        } else if (trimmed === '/agents') {
          report(agentsReport(process.cwd()))
        } else if (trimmed === '/init') {
          setNotice(null)
          sendMessage(INIT_PROMPT)
        } else if (trimmed === '/review' || trimmed.startsWith('/review ')) {
          setNotice(null)
          sendMessage(reviewPrompt(trimmed.slice('/review'.length)))
        } else if (trimmed === '/export' || trimmed.startsWith('/export ')) {
          if (!messages.length) setNotice('nothing to export yet')
          else {
            try {
              const file = exportTranscript(messages, process.cwd(), trimmed.slice('/export'.length).trim())
              setNotice(`exported to ${file}`)
            } catch (err) {
              setNotice(`export failed — ${err instanceof Error ? err.message : String(err)}`)
            }
          }
        } else if (trimmed === '/memory') {
          const project = findContextFile(process.cwd())
          report(
            `🧠 **memory**\n\n` +
            `- project: ${project ? `\`${project}\`` : `none yet — \`#\` a line to create ${CONTEXT_FILENAME}`}\n` +
            `- yours everywhere: \`${userContextPath()}\`\n\n` +
            `Start a line with \`#\` to append to the project file, or \`##\` for your own.`,
          )
        } else if (trimmed === '/rewind' || trimmed.startsWith('/rewind ')) {
          rewind(trimmed.slice('/rewind'.length).trim())
        } else if (trimmed === '/vim') {
          vimEnabled = !vimEnabled
          vimMode = 'insert'
          vimPending = null
          setNotice(
            vimEnabled
              ? 'vim keys on — esc for normal mode · hjkl w b 0 $ x dd dw cw D C i a A o'
              : 'vim keys off',
          )
        } else if (trimmed === '/exit') {
          exit()
        } else if (trimmed.startsWith('/provider ')) {
          // One command, three jobs: `add`/`remove` manage the list, anything
          // else is a name to switch to.
          const argv = trimmed.slice('/provider '.length).trim().split(/\s+/)
          const [verb, ...rest] = argv
          if (verb === 'add') {
            const res = addByName(rest)
            setNotice(res.message)
            // A successful add also selects it, so refresh models for the new
            // backend the same way the picker does.
            if (res.ok) switchProvider(rest[0] as Provider)
          } else if (verb === 'remove' || verb === 'rm') {
            const res = removeByName(rest[0])
            setNotice(res.message)
            if (res.ok) switchProvider(resolveProvider().name as Provider)
          } else {
            const p = argv.join(' ') as Provider
            const names = providers.map((x) => x.name)
            if (names.includes(p)) {
              setNotice(`switched to ${p}`)
              switchProvider(p)
            } else {
              setNotice(
                `unknown provider "${p}" — configured: ${names.join(', ')}\n` +
                `add one with: /provider add <name> [apiKey]`,
              )
            }
          }
        } else if (custom) {
          // A Markdown file under .forgelite/commands. Its body becomes the prompt,
          // so from here on it is an ordinary turn — which is the point: a
          // custom command is a saved message, not a new kind of thing.
          setNotice(null)
          sendMessage(expandCommand(custom.command.body, custom.args))
        } else if (trimmed.startsWith('#')) {
          // `# fact` appends to the project's FORGELITE.md, `## fact` to yours. It is
          // a write, not a message: nothing is sent to the model, because the
          // point is that the next turn — and every turn after it — reads it.
          const user = trimmed.startsWith('##')
          const body = trimmed.replace(/^#+/, '').trim()
          if (!body) setNotice('nothing to remember — write `# the fact` after the #')
          else {
            try {
              const file = appendMemory(body, user ? 'user' : 'project', process.cwd())
              setNotice(`remembered in ${file}`)
            } catch (err) {
              setNotice(`couldn't write memory — ${err instanceof Error ? err.message : String(err)}`)
            }
          }
        } else if (trimmed) {
          setNotice(null)
          // Pull any image chips out of the text, gathering their base64 bytes
          // to send as the message's images[]. The chip text itself is removed.
          const images: string[] = []
          let textPart = trimmed
          for (const [chip, b64] of imageStore) {
            if (textPart.includes(chip)) {
              images.push(b64)
              textPart = textPart.split(chip).join('').trim()
            }
          }
          // Expand any paste chips back into their real text before sending.
          // The session title is generated after the first assistant reply
          // (see the auto-save effect in App.tsx), not from this raw message.
          const message = expandPastes(textPart) || 'Describe the attached image.'
          sendMessage(message, images.length ? images : undefined)
        }
        clearPasteStore()
        setInput(() => '')
        setCaret(() => 0)
        setPaletteCursor(() => 0)
        // A fresh prompt starts in insert mode — vim's own command line does the
        // same, and landing in normal mode after every send is a papercut.
        vimMode = 'insert'
        vimPending = null
        return
      }

      // --- vim keys ---
      // Placed after submit, history recall and the pickers so those keep their
      // keys: vim owns editing, not navigation. Everything it declines falls
      // straight through to the ordinary handling below.
      if (vimEnabled) {
        const before = { input, caret, mode: vimMode, pending: vimPending }
        const next = applyVimKey(before, char, key)
        if (next.handled) {
          vimMode = next.mode
          vimPending = next.pending
          if (next.input !== input) setInput(() => next.input)
          setCaret(() => next.caret)
          return
        }
      }

      // --- caret movement (left/right, home/end, ctrl+a/ctrl+e) ---
      if (key.leftArrow) { setCaret((i) => Math.max(0, i - 1)); return }
      if (key.rightArrow) { setCaret((i) => Math.min(input.length, i + 1)); return }
      if (key.ctrl && char === 'a') { setCaret(() => 0); return }
      if (key.ctrl && char === 'e') { setCaret(() => input.length); return }

      // text editing — any edit drops out of history browsing
      if (key.backspace || key.delete) {
        historyIndex = -1
        setPaletteCursor(() => 0); setFilePickerCursor(() => 0)
        if (caret <= 0) return
        const before = input.slice(0, caret)
        // If the text just left of the caret ends with a paste chip, delete it
        // whole (longest match wins so adjacent chips don't clip) and forget it.
        let match = ''
        for (const chip of pasteStore.keys()) {
          if (before.endsWith(chip) && chip.length > match.length) match = chip
        }
        for (const chip of imageStore.keys()) {
          if (before.endsWith(chip) && chip.length > match.length) match = chip
        }
        const cut = match ? match.length : 1
        if (match) { pasteStore.delete(match); imageStore.delete(match) }
        setInput((s) => s.slice(0, caret - cut) + s.slice(caret))
        setCaret((i) => Math.max(0, i - cut))
      } else if (char && !key.ctrl && !key.meta && !key.tab) {
        const text = sanitizePaste(char)
        if (text) {
          historyIndex = -1
          setPaletteCursor(() => 0); setFilePickerCursor(() => 0)
          setInput((s) => s.slice(0, caret) + text + s.slice(caret))
          setCaret((i) => i + text.length)
        }
      }
    }
  })
}
