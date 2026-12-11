/**
 * Picker-screen key handling: provider picker, model selection, resume picker.
 *
 * Extracted from useKeyboard.ts's useInput callback. Takes the same options
 * object the hook received plus the locally-derived effort, and reports
 * whether it consumed the key (the original sections each returned
 * unconditionally for their state, reproduced here).
 */
import { setModel, setEffort } from '../../config.js'
import { deleteSession, listSessions, loadSession, toDisplayMessages } from '../../session/store.js'
import { clearCheckpoints } from '../../session/checkpoint.js'
import { estimateHistoryTokens } from '../../agent/compact.js'
import { resetScroll } from '../scroll.js'
import { setTerminalTitle } from '../terminalTitle.js'
import type { Effort } from '../../config.js'
import type { KeyboardOptions, Key } from './keyboardTypes.js'
import { EFFORTS } from './keyboardInput.js'

export function handlePickerKey(opts: KeyboardOptions, effort: Effort, char: string, key: Key): boolean {
  const {
    state, setState, models, cursor, setCursor, cfg, setCfg, ensureContext,
    providers, pickerQuery, setPickerQuery, switchProvider,
    sessions, setSessions, setSessionId, onResumeSession, setNotice,
    agent,
  } = opts
  const {
    setMessages, setAgentHistory, setStreamingContent, setActiveToolUses,
    setActiveToolResults, setError, setUsedTokens,
  } = agent

    // --- provider picker (opencode-style) ---
    if (state === 'providers') {
      if (key.upArrow) { setCursor((i) => Math.max(0, i - 1)); return true }
      if (key.downArrow) { setCursor((i) => Math.min(providers.length - 1, i + 1)); return true }
      if (key.escape) {
        setPickerQuery('')
        setCursor(() => 0)
        setState(cfg.model ? 'models' : 'select-model')
        return true
      }
      if (key.return && providers[cursor]) {
        const chosen = providers[cursor].name
        setNotice(`switched to ${chosen}`)
        // switchProvider reloads models and routes to the model picker (or back
        // here on error).
        switchProvider(chosen)
        return true
      }
      if (key.backspace || key.delete) { setPickerQuery(pickerQuery.slice(0, -1)); setCursor(() => 0); return true }
      if (char && !key.ctrl && !key.meta && char.length === 1 && char >= ' ') {
        setPickerQuery(pickerQuery + char)
        setCursor(() => 0)
      }
      return true
    }

    // --- model selection screen (initial pick or /models) ---
    if (state === 'select-model' || state === 'models') {
      if (key.upArrow) { setCursor((i) => Math.max(0, i - 1)); return true }
      if (key.downArrow) { setCursor((i) => Math.min(models.length - 1, i + 1)); return true }
      // The list already carries the typed text as its own row (see App), so
      // the highlighted entry is always the choice.
      if (key.return && models[cursor]) {
        const chosen = models[cursor]
        setModel(chosen)
        setCfg((c) => ({ ...c, model: chosen }))
        // Contexts are filled in lazily, so the picker can be fast enough to
        // beat them; ensureContext resolves this one on the spot if so.
        ensureContext(chosen)
        setPickerQuery('')
        setCursor(() => 0)
        setState('ready')
        return true
      }
      // tab opens the provider picker
      if (key.tab) {
        setPickerQuery('')
        setCursor(() => 0)
        setState('providers')
        return true
      }
      // effort adjustment with arrows
      if (key.rightArrow) {
        const next = EFFORTS[Math.min(EFFORTS.indexOf(effort) + 1, EFFORTS.length - 1)]
        setEffort(next)
        setCfg((c) => ({ ...c, effort: next }))
        return true
      }
      if (key.leftArrow) {
        const next = EFFORTS[Math.max(EFFORTS.indexOf(effort) - 1, 0)]
        setEffort(next)
        setCfg((c) => ({ ...c, effort: next }))
        return true
      }
      // esc closes /models (but not the forced initial pick)
      if (key.escape) {
        if (state === 'models') { setPickerQuery(''); setCursor(() => 0); setState('ready') }
        return true
      }
      // type to filter. Pastes are let through too — a model id is often
      // copied from the provider's docs, now that it can be used as typed.
      if (key.backspace || key.delete) { setPickerQuery(pickerQuery.slice(0, -1)); setCursor(() => 0); return true }
      const text = char?.replace(/\x1b\[20[01]~/g, '').trim()
      if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) {
        setPickerQuery(pickerQuery + text)
        setCursor(() => 0)
      }
      return true
    }

    // --- resume picker screen (/resume) ---
    if (state === 'sessions') {
      if (key.upArrow) { setCursor((i) => Math.max(0, i - 1)); return true }
      if (key.downArrow) { setCursor((i) => Math.min(sessions.length - 1, i + 1)); return true }
      if (key.escape) { setState('ready'); return true }
      // delete the highlighted session (d / x / delete / backspace)
      if ((char === 'd' || char === 'x' || key.delete || key.backspace) && sessions[cursor]) {
        const meta = sessions[cursor]
        deleteSession(meta.id)
        // The checkpoints are only meaningful against that session's history —
        // orphaned, they are a directory of file copies nothing can restore.
        clearCheckpoints(meta.id)
        const next = listSessions()
        setSessions(next)
        setCursor((i) => Math.max(0, Math.min(i, next.length - 1)))
        setNotice(`deleted · ${meta.title}`)
        return true
      }
      if (key.return && sessions[cursor]) {
        const meta = sessions[cursor]
        const history = loadSession(meta.id)
        setAgentHistory(history)
        setUsedTokens(estimateHistoryTokens(history))
        setMessages(toDisplayMessages(history))
        setStreamingContent('')
        setActiveToolUses([])
        setActiveToolResults([])
        setError(null)
        setSessionId(meta.id)
        // A resumed transcript opens at its tail, like the session never left.
        resetScroll()
        setTerminalTitle(meta.title)
        onResumeSession(meta.id)
        setNotice(`resumed · ${meta.title}`)
        setState('ready')
      }
      return true
    }


  return false
}
