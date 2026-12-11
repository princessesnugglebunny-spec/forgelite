/**
 * Keyboard action helpers for useKeyboard: transcript reports, session
 * clearing, clipboard copy, custom commands, mode notices, saved-rule display
 * and /rewind.
 *
 * Extracted from useKeyboard.ts (SRP: actions vs. key routing). The factory
 * takes the same options object the hook received, so the moved bodies are
 * unchanged; callers destructure the returned functions under their
 * original names.
 */
import { writeClipboardText } from '../clipboard.js'
import { collectCopyText, describeSize, describeTarget, type CopyTarget } from '../copy.js'
import { findCustomCommand } from '../../commands/custom.js'
import { MODE_HINT, MODE_LABEL, loadScopedRules, type PermissionMode } from '../../permissions/policy.js'
import { listCheckpoints, restoreTo } from '../../session/checkpoint.js'
import { persistSession, toDisplayMessages } from '../../session/store.js'
import { estimateHistoryTokens } from '../../agent/compact.js'
import { resetScroll } from '../scroll.js'
import { clearPasteStore } from './keyboardInput.js'
import type { KeyboardOptions } from './keyboardTypes.js'

export function makeKeyboardActions(opts: KeyboardOptions, write: (s: string) => void) {
  const { setNotice, setLogEpoch, sessionId } = opts
  const {
    messages, agentHistory, setMessages, setAgentHistory, setStreamingContent,
    setActiveToolUses, setActiveToolResults, setError, setUsedTokens, busyRef,
  } = opts.agent

  /** Drop a Markdown block into the transcript — how the report commands answer. */
  function report(content: string) {
    setMessages((prev) => [...prev, { role: 'assistant', content }])
  }

  /**
   * Hard-clear the terminal: erase the screen AND the scrollback buffer, then
   * home the cursor (\x1b[2J = screen, \x1b[3J = scrollback, \x1b[H = home).
   * The transcript itself is state (cleared alongside this), so this is only
   * about the terminal's own buffer: anything printed before ForgeLite started, and
   * whatever Ink last painted, so the fresh session opens on a clean screen.
   */
  function hardClear() {
    write('\x1b[2J\x1b[3J\x1b[H')
  }

  /** Wipe all chat/streaming state back to an empty session. */
  function clearSession() {
    setMessages(() => [])
    setAgentHistory([])
    setUsedTokens(0)
    setStreamingContent('')
    setActiveToolUses([])
    setActiveToolResults([])
    setError(null)
    setNotice(null)
    clearPasteStore()
    resetScroll()
    // Remount the transcript so its measured height restarts from the empty log
    // instead of the heights Ink last laid out.
    setLogEpoch((n) => n + 1)
  }

  /**
   * Put part of the transcript on the system clipboard and report what happened.
   * Reads the message log rather than the screen, so the copy is the real text —
   * no wrapping, no gutter, no truncated tool output.
   */
  function copyToClipboard(target: CopyTarget) {
    const text = collectCopyText(messages, target)
    if (!text) {
      setNotice(`nothing to copy — no ${describeTarget(target)} yet`)
      return
    }
    setNotice(
      writeClipboardText(text)
        ? `copied ${describeTarget(target)} · ${describeSize(text)}`
        : 'no clipboard tool found — install pbcopy/wl-copy/xclip, or ctrl+s to select with the mouse',
    )
  }

  /**
   * Resolve a submitted line to a custom command plus its argument string.
   * Returns null for anything that isn't one, so the caller can fall through to
   * treating the line as an ordinary message.
   */
  function customCommandFor(line: string) {
    if (!line.startsWith('/')) return null
    const name = line.split(/\s/)[0]
    const command = findCustomCommand(name)
    return command ? { command, args: line.slice(name.length) } : null
  }

  /** Announce a mode the user just moved to. */
  function noticeMode(mode: PermissionMode) {
    setNotice(`${MODE_LABEL[mode]} — ${MODE_HINT[mode]}`)
  }

  /**
   * Print the saved approval rules into the transcript, grouped by where they
   * live. Answers the question the permission prompt raises and never closes:
   * what have I already agreed to, and does it follow me to my next project?
   */
  function showPermissions() {
    const sections = (['project', 'user'] as const).map((scope) => {
      const rules = loadScopedRules(scope)
      const where = scope === 'project' ? '`.forgelite/permissions.json` (this project)' : '`~/.forgelite/permissions.json` (every project)'
      if (!rules.length) return `**${scope}** — ${where}\n\nnothing saved yet.`
      const lines = rules.map((r) => `- \`${r.tool}\` → \`${r.pattern}\``).join('\n')
      return `**${scope}** — ${where}\n\n${lines}`
    })
    setMessages((prev) => [
      ...prev,
      {
        role: 'assistant',
        content:
          `⚖ **approval rules**\n\n${sections.join('\n\n')}\n\n` +
          'Delete a rule by editing the file. "Yes, don\'t ask again" writes to the project file.',
      },
    ])
  }

  /**
   * Undo the agent's file changes, and the conversation along with them.
   *
   * Both halves matter. Restoring only the files leaves the model certain it
   * made edits that are no longer there, and it will build its next turn on
   * that; restoring only the transcript leaves the edits in place. So the
   * history is truncated to the same turn the files are rolled back to, and the
   * session on disk is rewritten to match.
   */
  function rewind(arg: string) {
    const points = listCheckpoints(sessionId)
    if (!points.length) {
      setNotice('nothing to rewind — no files have been changed this session')
      return
    }
    if (!arg) {
      const lines = points.map((p) => {
        const shown = p.files.slice(0, 3).join(', ')
        const more = p.files.length > 3 ? ` +${p.files.length - 3} more` : ''
        return `- \`${p.turn}\` · ${new Date(p.ts).toLocaleTimeString()} · ${shown}${more}`
      })
      report(
        `⟲ **rewind**\n\n${lines.join('\n')}\n\n` +
        '`/rewind <n>` puts those files back as they were before that point and drops the ' +
        'conversation back to it. `/rewind last` takes the most recent.',
      )
      return
    }
    if (busyRef.current) {
      setNotice('finish or stop the current turn before rewinding')
      return
    }
    const turn = arg === 'last' ? points[points.length - 1].turn : Number(arg)
    if (!Number.isFinite(turn) || !points.some((p) => p.turn === turn)) {
      setNotice(`no checkpoint "${arg}" — /rewind on its own lists them`)
      return
    }

    const result = restoreTo(sessionId, turn)
    const history = agentHistory.slice(0, turn)
    setAgentHistory(history)
    setMessages(() => toDisplayMessages(history))
    setUsedTokens(estimateHistoryTokens(history))
    setStreamingContent('')
    setActiveToolUses([])
    setActiveToolResults([])
    setError(null)
    setLogEpoch((n) => n + 1)
    if (history.length) persistSession(sessionId, history)

    const parts = [
      result.restored.length ? `${result.restored.length} file(s) restored` : '',
      result.removed.length ? `${result.removed.length} removed` : '',
      result.failed.length ? `${result.failed.length} failed` : '',
    ].filter(Boolean)
    setNotice(`rewound to turn ${turn} — ${parts.join(', ') || 'no files to change'}`)
  }

  return { report, hardClear, clearSession, copyToClipboard, customCommandFor, noticeMode, showPermissions, rewind }
}
