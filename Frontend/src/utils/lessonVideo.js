// Tells the lesson video's own voice (picked up by the microphone) from the student's.

const wordsOf = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2)

/** True when most of what was heard is also in `spoken`, i.e. the microphone caught a loudspeaker. */
export function soundsLike(heard, spoken, share = 0.75) {
  const heardWords = wordsOf(heard)
  if (heardWords.length < 4) return false
  const spokenWords = new Set(wordsOf(spoken))
  return heardWords.filter((w) => spokenWords.has(w)).length / heardWords.length >= share
}
