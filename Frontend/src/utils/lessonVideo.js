// Helpers for playing lesson videos: when to ask a part's question, and telling the video's own
// voice (picked up by the microphone) from the student's.

// A question is asked this long before its part ends: the last word is out, the next part is not in.
const PART_END_MARGIN = 0.06
const LOOK_AHEAD = 0.6
const LATE_LIMIT = 1

const wordsOf = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2)

/**
 * The part whose question is due now or in a moment: { index, wait } with `wait` in seconds of
 * video time, or null.
 */
export function nextPartQuestion(scenes, currentTime, isAsked) {
  for (let index = 0; index < scenes.length; index++) {
    const end = Number(scenes[index].end)
    if (!Number.isFinite(end) || isAsked(index)) continue
    const wait = end - PART_END_MARGIN - currentTime
    if (wait <= LOOK_AHEAD && wait > -LATE_LIMIT) return { index, wait: Math.max(0, wait) }
  }
  return null
}

/** True when most of what was heard is also in `spoken`, i.e. the microphone caught a loudspeaker. */
export function soundsLike(heard, spoken, share = 0.75) {
  const heardWords = wordsOf(heard)
  if (heardWords.length < 4) return false
  const spokenWords = new Set(wordsOf(spoken))
  return heardWords.filter((w) => spokenWords.has(w)).length / heardWords.length >= share
}
