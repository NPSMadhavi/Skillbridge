import React from 'react';

/**
 * LiveClassStage
 * The "live animated class" board: shows the lesson beat ARIA is teaching right now.
 * The headline slides in when a beat starts, bullets appear as the narration reaches them,
 * the tip pops in near the end, and the beat's check question takes over the board while
 * ARIA waits for the student's answer.
 *
 * Driven entirely by props from CoursePlayer (no timers of its own), so pausing the lecture,
 * answering a doubt and resuming all keep the board in step with the voice.
 */

const STAGE_STYLES = `
@keyframes lcs-slide-in { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: none; } }
@keyframes lcs-pop { 0% { opacity: 0; transform: scale(.94); } 70% { opacity: 1; transform: scale(1.02); } 100% { transform: none; } }
@keyframes lcs-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(255,140,33,.45); } 50% { box-shadow: 0 0 0 10px rgba(255,140,33,0); } }
@keyframes lcs-dots { 0%, 80%, 100% { opacity: .25; } 40% { opacity: 1; } }
.lcs-slide-in { animation: lcs-slide-in .55s cubic-bezier(.2,.7,.2,1) both; }
.lcs-pop { animation: lcs-pop .45s cubic-bezier(.2,.7,.2,1) both; }
.lcs-pulse { animation: lcs-pulse 1.8s ease-in-out infinite; }
.lcs-dot { animation: lcs-dots 1.2s infinite; }
@media (prefers-reduced-motion: reduce) {
  .lcs-slide-in, .lcs-pop, .lcs-pulse, .lcs-dot { animation: none !important; }
}
`;

function revealedBulletCount(bulletCount, posInBeat, beatSentenceCount, showAll) {
  if (bulletCount === 0) return 0;
  if (showAll) return bulletCount;
  const total = Math.max(1, beatSentenceCount);
  const progress = Math.min(1, (Math.max(0, posInBeat) + 1) / total);
  return Math.max(1, Math.min(bulletCount, Math.ceil(progress * bulletCount)));
}

export default function LiveClassStage({
  beats = [],
  beatIdx = 0,
  posInBeat = 0,
  beatSentenceCount = 1,
  isCheckSentence = false,
  checkState = null, // { question, answer, evaluating, feedback, correct }
  playing = false,
  tutorName = 'ARIA',
  courseTitle = '',
  lessonTitle = '',
  sourceSlide = null, // { image, label }
  onOpenSourceSlide,
  onSkipCheck,
}) {
  const beat = beats[beatIdx] || beats[0];
  if (!beat) return null;

  const slide = beat.slide_content || {};
  const headline = slide.headline || beat.topic_heading || lessonTitle;
  const bullets = Array.isArray(slide.bullets) ? slide.bullets.filter(Boolean) : [];
  const inCheck = Boolean(checkState) || isCheckSentence;
  const reachedEnd = posInBeat >= beatSentenceCount - 1;
  const shown = revealedBulletCount(bullets.length, posInBeat, beatSentenceCount, inCheck || reachedEnd);
  const showTip = Boolean(slide.callout_tip) && (inCheck || reachedEnd);
  const question = checkState?.question || beat.check_question;
  const beatProgress = inCheck ? 1 : Math.min(1, (posInBeat + 1) / (Math.max(1, beatSentenceCount) + 1));

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <style>{STAGE_STYLES}</style>
      <div className="flex-1 min-h-0 rounded-xl overflow-hidden border border-slate-700/80 bg-linear-to-br from-[#0c142c] via-[#101b3d] to-[#070d1e] shadow-xl relative flex flex-col p-4 sm:p-6 text-white">
        {/* Header: lesson, beat dots, live badge */}
        <div className="shrink-0 flex items-center justify-between gap-3 pb-3 border-b border-slate-700/60">
          <div className="min-w-0">
            <span className="text-[10px] font-bold text-[#ff8c21] uppercase tracking-wider block truncate">
              {courseTitle ? `${courseTitle} • ` : ''}Live class
            </span>
            <h3 className="text-sm sm:text-base font-bold text-white leading-tight truncate">{lessonTitle}</h3>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="flex items-center gap-1.5" aria-label={`Part ${beatIdx + 1} of ${beats.length}`}>
              {beats.map((_, i) => (
                <span
                  key={i}
                  className={`h-2 rounded-full transition-all duration-500 ${
                    i < beatIdx ? 'w-2 bg-[#ff8c21]/70' : i === beatIdx ? 'w-6 bg-[#ff8c21]' : 'w-2 bg-slate-600'
                  }`}
                />
              ))}
            </div>
            <span className={`flex items-center gap-1.5 text-[10px] font-bold px-2 py-0.5 rounded-full border ${
              playing ? 'text-red-300 border-red-400/40 bg-red-500/10' : 'text-slate-300 border-slate-600 bg-slate-800'
            }`}>
              <span className={`h-1.5 w-1.5 rounded-full ${playing ? 'bg-red-400 lcs-dot' : 'bg-slate-400'}`} />
              {playing ? 'LIVE' : inCheck ? 'YOUR TURN' : 'PAUSED'}
            </span>
          </div>
        </div>

        {/* Beat progress */}
        <div className="shrink-0 h-1 bg-slate-800 rounded-full overflow-hidden mt-3">
          <div className="h-full bg-[#ff8c21] transition-all duration-700 ease-out" style={{ width: `${Math.round(beatProgress * 100)}%` }} />
        </div>

        {/* Board */}
        <div className={`flex-1 min-h-0 overflow-y-auto no-scrollbar mt-4 pr-1 ${sourceSlide?.image ? 'pb-24 sm:pb-28' : ''}`}>
          <div key={`beat-${beatIdx}`} className="lcs-slide-in">
            <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
              Part {beatIdx + 1} of {beats.length}{beat.topic_heading && beat.topic_heading !== headline ? ` • ${beat.topic_heading}` : ''}
            </span>
            <h2 className="mt-1 text-xl sm:text-2xl lg:text-3xl font-extrabold leading-tight text-white">{headline}</h2>
            <div className="mt-3 h-1 w-16 rounded-full bg-[#ff8c21]" />
          </div>

          {!inCheck && (
            <ul className="mt-5 space-y-3">
              {bullets.slice(0, shown).map((text, i) => {
                const current = playing && i === shown - 1 && !reachedEnd;
                return (
                  <li
                    key={`${beatIdx}-${i}`}
                    className={`lcs-slide-in flex items-start gap-3 rounded-xl border px-3 py-2.5 transition-colors duration-500 ${
                      current ? 'border-[#ff8c21]/60 bg-[#ff8c21]/10' : 'border-slate-700/50 bg-slate-800/40'
                    }`}
                  >
                    <span className={`mt-0.5 h-5 w-5 shrink-0 rounded-full flex items-center justify-center text-[11px] font-bold ${
                      current ? 'bg-[#ff8c21] text-slate-900' : 'bg-slate-700 text-[#ff8c21]'
                    }`}>
                      {current ? '▸' : '✓'}
                    </span>
                    <span className="text-sm sm:text-base lg:text-lg text-slate-100 leading-snug">{text}</span>
                  </li>
                );
              })}
            </ul>
          )}

          {showTip && !inCheck && (
            <div key={`tip-${beatIdx}`} className="lcs-pop mt-5 flex items-start gap-3 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2.5">
              <span className="text-lg leading-none">💡</span>
              <p className="text-sm sm:text-base text-amber-100 leading-snug">{slide.callout_tip}</p>
            </div>
          )}

          {inCheck && question && (
            <div key={`check-${beatIdx}`} className="lcs-pop mt-6 rounded-2xl border-2 border-[#ff8c21]/60 bg-[#ff8c21]/10 p-4 sm:p-5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#ff8c21]">Quick check</span>
              <p className="mt-1 text-lg sm:text-xl font-bold text-white leading-snug">{question}</p>

              {checkState?.answer && (
                <p className="mt-3 text-sm text-slate-300">
                  <span className="font-semibold text-slate-200">Your answer:</span> {checkState.answer}
                </p>
              )}

              {checkState?.evaluating && (
                <p className="mt-3 text-sm text-slate-300 flex items-center gap-1">
                  {tutorName} is checking
                  <span className="lcs-dot">.</span><span className="lcs-dot" style={{ animationDelay: '.2s' }}>.</span><span className="lcs-dot" style={{ animationDelay: '.4s' }}>.</span>
                </p>
              )}

              {checkState?.feedback && (
                <div className={`lcs-pop mt-3 rounded-xl px-3 py-2 text-sm sm:text-base leading-snug border ${
                  checkState.correct === 'yes' ? 'border-emerald-400/50 bg-emerald-500/10 text-emerald-100'
                    : checkState.correct === 'partly' ? 'border-amber-400/50 bg-amber-500/10 text-amber-100'
                    : 'border-sky-400/50 bg-sky-500/10 text-sky-100'
                }`}>
                  {checkState.correct === 'yes' ? '✅ ' : checkState.correct === 'partly' ? '👍 ' : '💬 '}{checkState.feedback}
                </div>
              )}

              {checkState && !checkState.answer && (
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <span className="lcs-pulse inline-flex items-center gap-2 rounded-full bg-[#ff8c21] text-slate-900 text-xs font-bold px-3 py-1.5">
                    🎙️ Say your answer, or type it in the chat
                  </span>
                  {onSkipCheck && (
                    <button
                      type="button"
                      onClick={onSkipCheck}
                      className="text-xs font-semibold text-slate-300 hover:text-white underline underline-offset-4 cursor-pointer"
                    >
                      Skip and continue
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* The real page/slide from the uploaded document, for reference */}
        {sourceSlide?.image && (
          <button
            type="button"
            onClick={onOpenSourceSlide}
            className="absolute bottom-3 right-3 w-28 sm:w-36 rounded-lg overflow-hidden border border-slate-600 shadow-xl bg-slate-900 hover:border-[#ff8c21]/70 transition-colors cursor-zoom-in group"
            title="Open the original slide"
          >
            <img src={sourceSlide.image} alt={sourceSlide.label || 'Original slide'} className="w-full h-auto object-contain" />
            <span className="block text-[9px] text-slate-300 bg-slate-900/90 px-1.5 py-0.5 truncate group-hover:text-white">
              {sourceSlide.label || 'Original slide'}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Quick-check card shown over a paused lesson video while ARIA waits for the student's answer.
 */
export function VideoCheckOverlay({ checkState, tutorName = 'ARIA', onSkip, secondsLeft = null }) {
  if (!checkState) return null;
  return (
    <div className="absolute inset-x-3 bottom-14 z-20 flex justify-center pointer-events-none">
      <style>{STAGE_STYLES}</style>
      <div className="lcs-pop pointer-events-auto w-full max-w-2xl rounded-2xl border-2 border-[#ff8c21]/60 bg-slate-900/95 backdrop-blur-md p-4 shadow-2xl text-white">
        <span className="text-[11px] font-bold uppercase tracking-wider text-[#ff8c21]">Quick check</span>
        <p className="mt-1 text-base sm:text-lg font-bold leading-snug">{checkState.question}</p>
        {checkState.answer && (
          <p className="mt-2 text-sm text-slate-300"><span className="font-semibold text-slate-200">Your answer:</span> {checkState.answer}</p>
        )}
        {checkState.evaluating && (
          <p className="mt-2 text-sm text-slate-300">{tutorName} is checking<span className="lcs-dot">.</span><span className="lcs-dot" style={{ animationDelay: '.2s' }}>.</span><span className="lcs-dot" style={{ animationDelay: '.4s' }}>.</span></p>
        )}
        {checkState.feedback && (
          <div className={`lcs-pop mt-2 rounded-xl px-3 py-2 text-sm leading-snug border ${
            checkState.correct === 'yes' ? 'border-emerald-400/50 bg-emerald-500/10 text-emerald-100'
              : checkState.correct === 'partly' ? 'border-amber-400/50 bg-amber-500/10 text-amber-100'
              : 'border-sky-400/50 bg-sky-500/10 text-sky-100'
          }`}>
            {checkState.correct === 'yes' ? '✅ ' : checkState.correct === 'partly' ? '👍 ' : '💬 '}{checkState.feedback}
          </div>
        )}
        {!checkState.answer && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <span className="lcs-pulse inline-flex items-center gap-2 rounded-full bg-[#ff8c21] text-slate-900 text-xs font-bold px-3 py-1.5">
              🎙️ Say your answer, or type it in the chat
            </span>
            {onSkip && (
              <button type="button" onClick={onSkip} className="text-xs font-semibold text-slate-300 hover:text-white underline underline-offset-4 cursor-pointer">
                Skip and continue
              </button>
            )}
            {secondsLeft != null && (
              <span className="text-xs text-slate-400 tabular-nums">The video goes on in {secondsLeft}s</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
