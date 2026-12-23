import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'react-toastify'
import { api } from '../../services/api'

// Admin video dashboard for one course: the run in progress, every lesson x language video with
// its review state, a preview with the video's parts, and the lecture coverage report.

const RUN_DONE = ['NOT_STARTED', 'COMPLETED', 'FAILED', 'CANCELLED']

const fmtClock = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const fmtTime = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

// Review state shown on a video: what a learner sees follows from it.
const reviewOf = (v) => {
  if (!v) return null
  if (v.approvalStatus === 'REJECTED') return { label: 'Rejected', tone: 'danger', live: false }
  if (v.approvalStatus === 'PENDING') return { label: 'Needs review', tone: 'amber', live: false }
  if (!v.isPublished) return { label: 'Unpublished', tone: 'muted', live: false }
  return { label: 'Live', tone: 'emerald', live: true }
}

const TONE = {
  emerald: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400',
  amber: 'bg-amber-500/10 border-amber-500/30 text-amber-400',
  danger: 'bg-danger/10 border-danger/30 text-danger',
  sky: 'bg-sky/10 border-sky/30 text-sky',
  muted: 'bg-panel border-line text-muted',
}

const Chip = ({ tone = 'muted', children, title }) => (
  <span title={title} className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${TONE[tone]}`}>
    {children}
  </span>
)

const VideoDashboard = ({ courseId, onClose }) => {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [coverage, setCoverage] = useState(null)
  const [tab, setTab] = useState('videos') // videos | coverage
  const [filter, setFilter] = useState('all') // all | review | hidden
  const [selectedId, setSelectedId] = useState(null)
  const [busy, setBusy] = useState('')
  const [refreshMs, setRefreshMs] = useState(5000)
  const videoRef = useRef(null)

  const load = useCallback(async () => {
    try {
      const next = await api.getVideoDashboard(courseId)
      setData(next)
      setError('')
    } catch (err) {
      setError(err.message || 'Could not load the video dashboard.')
    }
  }, [courseId])

  useEffect(() => {
    load()
    api.getVideoGenerationOptions()
      .then((opts) => { if (Number(opts?.adminRefreshMs) > 0) setRefreshMs(Number(opts.adminRefreshMs)) })
      .catch(() => {})
  }, [load])

  // Coverage is computed from the lectures: loaded when its tab is first opened.
  useEffect(() => {
    if (tab !== 'coverage' || coverage) return
    api.getVideoCoverage(courseId).then(setCoverage).catch((err) => setCoverage({ error: err.message }))
  }, [tab, coverage, courseId])

  const live = data?.live || null
  const liveStatus = String(live?.status || 'NOT_STARTED').toUpperCase()
  const runActive = Boolean(live) && !RUN_DONE.includes(liveStatus) && Boolean(live.pending ?? live.active)

  // Refresh while a run is going; slowly otherwise (another admin may review meanwhile).
  useEffect(() => {
    const t = setTimeout(load, runActive ? refreshMs : refreshMs * 6)
    return () => clearTimeout(t)
  }, [data, runActive, refreshMs, load])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const languages = useMemo(() => {
    const set = new Set([...(data?.settings?.languages || [])])
    for (const v of data?.videos || []) set.add(String(v.languageCode).toLowerCase())
    return [...set]
  }, [data])

  const videoAt = useMemo(() => {
    const map = new Map()
    for (const v of data?.videos || []) map.set(`${v.lessonId}|${String(v.languageCode).toLowerCase()}`, v)
    return map
  }, [data])

  const taskAt = useMemo(() => {
    const map = new Map()
    for (const t of data?.run?.tasks || []) map.set(`${t.lessonId}|${String(t.languageCode).toLowerCase()}`, t)
    return map
  }, [data])

  const counts = useMemo(() => {
    const vids = data?.videos || []
    return {
      total: vids.length,
      live: vids.filter((v) => reviewOf(v).live).length,
      review: vids.filter((v) => v.approvalStatus === 'PENDING').length,
      hidden: vids.filter((v) => !reviewOf(v).live && v.approvalStatus !== 'PENDING').length,
      failed: (data?.run?.tasks || []).filter((t) => ['FAILED', 'CANCELLED'].includes(String(t.status).toUpperCase())).length,
    }
  }, [data])

  const lessonsShown = useMemo(() => {
    const lessons = data?.lessons || []
    if (filter === 'all') return lessons
    return lessons.filter((l) => languages.some((lang) => {
      const v = videoAt.get(`${l.id}|${lang}`)
      if (!v) return false
      return filter === 'review' ? v.approvalStatus === 'PENDING' : (!reviewOf(v).live && v.approvalStatus !== 'PENDING')
    }))
  }, [data, filter, languages, videoAt])

  const selected = selectedId ? (data?.videos || []).find((v) => v.id === selectedId) || null : null
  const selectedLesson = selected ? (data?.lessons || []).find((l) => String(l.id) === String(selected.lessonId)) : null

  const act = async (key, fn, success) => {
    setBusy(key)
    try {
      await fn()
      if (success) toast.success(success)
      await load()
    } catch (err) {
      toast.error(err.message || 'Something went wrong.')
    } finally {
      setBusy('')
    }
  }

  const review = (video, action) => {
    if (action === 'reject' && !window.confirm('Reject this video? Learners will no longer see it. You can make it again later.')) return
    const words = { approve: 'Video approved and live', reject: 'Video rejected', publish: 'Video is live again', unpublish: 'Video hidden from learners' }
    act(`${action}:${video.id}`, () => api.reviewVideo(video.id, action), words[action])
  }

  const approveAllPending = () => {
    const pending = (data?.videos || []).filter((v) => v.approvalStatus === 'PENDING')
    if (!pending.length) return
    if (!window.confirm(`Approve and publish all ${pending.length} video(s) waiting for review?`)) return
    act('approve-all', async () => {
      for (const v of pending) await api.reviewVideo(v.id, 'approve')
    }, `${pending.length} video(s) approved`)
  }

  const cancelRun = () => {
    if (!window.confirm('Stop making videos for this course? Videos already made are kept.')) return
    act('cancel', () => api.cancelVideoRun(courseId), 'Run stopped')
  }

  const retryFailed = () => act('retry', () => api.retryFailedVideos(courseId), 'Failed videos queued again')

  const generate = () => act('generate', () => api.generateCourseVideos(courseId, { languages: data?.settings?.languages }), 'Video generation started')

  const seek = (sec) => {
    const el = videoRef.current
    if (!el) return
    el.currentTime = Math.max(0, Number(sec) || 0)
    el.play().catch(() => {})
  }

  const s = data?.settings || {}

  return createPortal(
    <div className="fixed inset-0 z-[110] flex bg-navy/70 backdrop-blur-md p-2 sm:p-4" role="dialog" aria-modal="true" aria-label="Course videos">
      <div className="relative flex w-full flex-col overflow-hidden rounded-3xl border border-line bg-panel text-fg shadow-2xl animate-rise-in">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted">Course videos</p>
            <h2 className="truncate text-lg font-bold">{data?.title || 'Loading...'}</h2>
            {data && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <Chip title="Languages each lesson is made in">{(s.languages || []).map((l) => l.toUpperCase()).join(' · ')}</Chip>
                <Chip>{s.resolution} · {s.fps} fps</Chip>
                <Chip tone={s.avatar ? 'sky' : 'muted'} title="VIDEO_AVATAR_ENABLED">{s.avatar ? `Presenter: ${s.layout}` : 'No presenter'}</Chip>
                <Chip tone={s.requireApproval ? 'amber' : 'muted'} title="VIDEO_REQUIRE_APPROVAL">
                  {s.requireApproval ? 'New videos need approval' : 'New videos go live at once'}
                </Chip>
                <Chip title="LECTURE_STYLE">Lecture {s.lectureStyle}</Chip>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={load} className="cursor-pointer rounded-lg border border-line bg-ink px-3 py-1.5 text-xs font-semibold text-fg hover:border-orange/50 transition">
              Refresh
            </button>
            <button type="button" onClick={onClose} aria-label="Close" className="cursor-pointer rounded-lg border border-line bg-ink px-3 py-1.5 text-xs font-semibold text-muted hover:text-fg transition">
              Close
            </button>
          </div>
        </div>

        {error && !data && (
          <div className="m-5 rounded-xl border border-danger/30 bg-danger/10 p-4 text-sm text-danger">{error}</div>
        )}

        {data && (
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            {/* Left: run + grid / coverage */}
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5 space-y-4">
              {/* Run card */}
              <section className="rounded-2xl border border-line bg-ink p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={`h-2.5 w-2.5 rounded-full ${runActive ? 'bg-orange animate-pulse' : liveStatus === 'COMPLETED' ? 'bg-emerald-400' : liveStatus === 'FAILED' ? 'bg-danger' : 'bg-muted'}`} />
                    <h3 className="text-sm font-bold">
                      {runActive ? 'Making videos' : liveStatus === 'COMPLETED' ? 'Last run finished' : liveStatus === 'FAILED' ? 'Last run failed'
                        : liveStatus === 'CANCELLED' ? 'Last run stopped' : (live && !RUN_DONE.includes(liveStatus) ? 'Run interrupted' : 'No run yet')}
                    </h3>
                    {data.run?.trigger && <Chip>{data.run.trigger}</Chip>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {counts.failed > 0 && !runActive && (
                      <button type="button" disabled={Boolean(busy)} onClick={retryFailed}
                        className="cursor-pointer rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] font-semibold text-amber-400 hover:bg-amber-500/20 disabled:opacity-50 transition">
                        {busy === 'retry' ? 'Queuing...' : `Retry ${counts.failed} failed`}
                      </button>
                    )}
                    {runActive ? (
                      <button type="button" disabled={Boolean(busy)} onClick={cancelRun}
                        className="cursor-pointer rounded-lg border border-danger/30 bg-danger/10 px-3 py-1.5 text-[11px] font-semibold text-danger hover:bg-danger/20 disabled:opacity-50 transition">
                        {busy === 'cancel' ? 'Stopping...' : 'Stop run'}
                      </button>
                    ) : (
                      <button type="button" disabled={Boolean(busy)} onClick={generate}
                        className="cursor-pointer rounded-lg border-0 bg-orange px-3 py-1.5 text-[11px] font-semibold text-white hover:brightness-105 disabled:opacity-50 transition">
                        {busy === 'generate' ? 'Queuing...' : liveStatus === 'COMPLETED' ? 'Make all again' : 'Make videos'}
                      </button>
                    )}
                  </div>
                </div>
                {runActive && (
                  <div className="space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-panel">
                      <div className="h-full bg-orange transition-all duration-500" style={{ width: `${Math.max(6, Math.min(100, Number(live.progress) || 0))}%` }} />
                    </div>
                    <p className="text-[11px] text-muted">
                      {live.passesTotal > 1 ? `Step ${live.pass || 1} of ${live.passesTotal} · ` : ''}
                      {live.lessonsTotal ? `Lesson ${Math.min((live.lessonsDone || 0) + 1, live.lessonsTotal)} of ${live.lessonsTotal}` : ''}
                      {live.currentLessonTitle ? ` · ${live.currentLessonTitle}` : ''}
                      {live.status ? ` · ${String(live.status).replace(/_/g, ' ').toLowerCase()}` : ''}
                      {live.stageLanguage ? ` (${String(live.stageLanguage).toUpperCase()})` : ''}
                    </p>
                  </div>
                )}
                {!runActive && live?.error && <p className="text-[11px] text-danger">{live.error}</p>}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
                  {data.run?.startedAt && <span>Started {fmtTime(data.run.startedAt)}</span>}
                  {data.run?.finishedAt && <span>Finished {fmtTime(data.run.finishedAt)}</span>}
                  <span>{counts.live} live</span>
                  {counts.review > 0 && <span className="text-amber-400">{counts.review} waiting for review</span>}
                  {counts.hidden > 0 && <span>{counts.hidden} hidden</span>}
                </div>
              </section>

              {/* Tabs */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex rounded-xl border border-line bg-ink p-0.5">
                  {[['videos', 'Lesson videos'], ['coverage', 'Lecture coverage']].map(([key, label]) => (
                    <button key={key} type="button" onClick={() => setTab(key)}
                      className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition ${tab === key ? 'bg-orange text-white' : 'text-muted hover:text-fg'}`}>
                      {label}
                    </button>
                  ))}
                </div>
                {tab === 'videos' && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[['all', `All (${data.lessons.length})`], ['review', `Needs review (${counts.review})`], ['hidden', `Hidden (${counts.hidden})`]].map(([key, label]) => (
                      <button key={key} type="button" onClick={() => setFilter(key)}
                        className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] font-semibold transition ${filter === key ? 'border-orange bg-orange/15 text-orange' : 'border-line bg-ink text-muted hover:text-fg'}`}>
                        {label}
                      </button>
                    ))}
                    {counts.review > 0 && (
                      <button type="button" disabled={Boolean(busy)} onClick={approveAllPending}
                        className="cursor-pointer rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] font-semibold text-emerald-400 hover:bg-emerald-500/20 disabled:opacity-50 transition">
                        {busy === 'approve-all' ? 'Approving...' : 'Approve all'}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {tab === 'videos' && (
                <div className="overflow-x-auto rounded-2xl border border-line">
                  <table className="w-full min-w-[560px] text-left text-xs">
                    <thead className="bg-ink text-[10px] uppercase tracking-wider text-muted">
                      <tr>
                        <th className="px-3 py-2 font-semibold">Lesson</th>
                        {languages.map((lang) => <th key={lang} className="px-2 py-2 text-center font-semibold">{lang.toUpperCase()}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {lessonsShown.map((lesson) => (
                        <tr key={lesson.id} className="border-t border-line">
                          <td className="px-3 py-2">
                            <p className="font-medium text-fg">{lesson.number}. {lesson.title}</p>
                            {!lesson.hasLecture && <p className="text-[10px] text-muted">Lecture not written yet</p>}
                          </td>
                          {languages.map((lang) => {
                            const key = `${lesson.id}|${lang}`
                            const video = videoAt.get(key)
                            const task = taskAt.get(key)
                            const taskSt = String(task?.status || '').toUpperCase()
                            const isCurrent = runActive && String(live?.currentLessonId) === String(lesson.id)
                              && (!live?.stageLanguage || String(live.stageLanguage).toLowerCase() === lang)
                            const rv = reviewOf(video)
                            if (video) {
                              const active = selectedId === video.id
                              return (
                                <td key={lang} className="px-2 py-2 text-center">
                                  <button type="button" onClick={() => setSelectedId(video.id)} title={`${rv.label} · ${fmtClock(video.durationSec)}`}
                                    className={`cursor-pointer w-full rounded-lg border px-1.5 py-1 text-[10px] font-semibold transition ${TONE[rv.tone]} ${active ? 'ring-2 ring-orange' : 'hover:brightness-125'}`}>
                                    {rv.label}
                                    <span className="block font-mono text-[9px] opacity-80">{fmtClock(video.durationSec)}</span>
                                  </button>
                                </td>
                              )
                            }
                            const failed = ['FAILED', 'CANCELLED'].includes(taskSt)
                            return (
                              <td key={lang} className="px-2 py-2 text-center">
                                <span title={task?.error || ''}
                                  className={`block rounded-lg border px-1.5 py-1 text-[10px] font-semibold ${failed ? TONE.danger : isCurrent || taskSt === 'RUNNING' ? TONE.sky : TONE.muted}`}>
                                  {failed ? (taskSt === 'CANCELLED' ? 'Stopped' : 'Failed') : isCurrent || taskSt === 'RUNNING' ? 'Making...' : taskSt === 'QUEUED' ? 'Queued' : '—'}
                                </span>
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                      {!lessonsShown.length && (
                        <tr><td colSpan={languages.length + 1} className="px-3 py-6 text-center text-muted">Nothing here.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'coverage' && (
                <div className="space-y-3">
                  {!coverage && <p className="text-xs text-muted">Loading coverage...</p>}
                  {coverage?.error && <p className="text-xs text-danger">{coverage.error}</p>}
                  {coverage && !coverage.error && (
                    <>
                      <p className="text-[11px] text-muted">
                        How much of each slide the lecture ({String(coverage.language).toUpperCase()}) actually says: the share of the slide's
                        key words heard in it. Slides under {coverage.minPercent}% are flagged. It counts words, so treat it as a guide.
                      </p>
                      {coverage.unassignedSlides?.length > 0 && (
                        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-400">
                          Slides in no lesson: {coverage.unassignedSlides.map((u) => `${u.slide}${u.hasText ? '' : ' (no text)'}`).join(', ')}
                        </p>
                      )}
                      {coverage.lessons.map((l) => (
                        <div key={l.lessonId ?? l.order} className="rounded-xl border border-line bg-ink p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-xs font-semibold">{l.order}. {l.title}</p>
                            <div className="flex flex-wrap gap-1.5">
                              <Chip>{l.slides.length} slides</Chip>
                              <Chip>{l.beats ? `${l.beats} parts` : 'no lecture'}</Chip>
                              {l.taughtFrom && <Chip tone={l.taughtFrom.origin === 'lesson-slides' ? 'emerald' : 'amber'}>
                                {l.taughtFrom.origin === 'lesson-slides' ? 'from its slides' : l.taughtFrom.origin === 'search' ? 'from search' : 'translated'}
                              </Chip>}
                              {!l.taughtFrom && l.beats > 0 && <Chip tone="amber" title="Written before source tracking: regenerate to teach from the slides">older lecture</Chip>}
                              {l.lowSlides.length > 0 && <Chip tone="danger">{l.lowSlides.length} slide(s) barely covered</Chip>}
                            </div>
                          </div>
                          {l.coverage.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1">
                              {l.coverage.map((c) => (
                                <span key={c.slide} title={`Slide ${c.slide}: ${c.percent}% of ${c.keyWords} key words`}
                                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] border ${!l.beats ? TONE.muted : c.low ? TONE.danger : c.percent >= 60 ? TONE.emerald : TONE.amber}`}>
                                  S{c.slide} {l.beats ? `${c.percent}%` : ''}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Right: preview */}
            <aside className="flex min-h-0 w-full flex-col border-t border-line bg-ink/40 lg:w-[440px] lg:border-l lg:border-t-0">
              {!selected ? (
                <div className="flex flex-1 items-center justify-center p-8 text-center text-xs text-muted">
                  Pick a video in the table to watch it and review it.
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 space-y-3">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-muted">
                      Lesson {selected.lessonNumber ?? selectedLesson?.number ?? ''} · {String(selected.languageCode).toUpperCase()}
                    </p>
                    <h3 className="text-sm font-bold">{selectedLesson?.title || 'Lesson video'}</h3>
                  </div>
                  <div className="overflow-hidden rounded-xl border border-line bg-black aspect-video">
                    <video
                      key={selected.id}
                      ref={videoRef}
                      controls
                      preload="metadata"
                      className="h-full w-full"
                      src={api.getAuthenticatedMediaUrl(selected.videoUrl)}
                    >
                      {selected.subtitleUrl && (
                        <track kind="subtitles" srcLang={selected.languageCode} label={String(selected.languageCode).toUpperCase()}
                          src={api.getAuthenticatedMediaUrl(selected.subtitleUrl)} default />
                      )}
                    </video>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(() => { const rv = reviewOf(selected); return <Chip tone={rv.tone}>{rv.label}</Chip> })()}
                    <Chip>{fmtClock(selected.durationSec)}</Chip>
                    {selected.resolution && <Chip>{selected.resolution}</Chip>}
                    <Chip tone={selected.subtitleUrl ? 'emerald' : 'amber'}>{selected.subtitleUrl ? 'Subtitles' : 'No subtitles'}</Chip>
                    {selected.avatar && <Chip tone="sky">Presenter</Chip>}
                    {!selected.recorded && <Chip title="Made before review records existed; it gets one on the first action">older video</Chip>}
                  </div>
                  {selected.approvedAt && <p className="text-[10px] text-muted">Approved {fmtTime(selected.approvedAt)}</p>}

                  <div className="flex flex-wrap gap-2">
                    {selected.approvalStatus !== 'APPROVED' && (
                      <button type="button" disabled={Boolean(busy)} onClick={() => review(selected, 'approve')}
                        className="cursor-pointer rounded-lg border-0 bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:brightness-110 disabled:opacity-50 transition">
                        Approve and publish
                      </button>
                    )}
                    {selected.approvalStatus === 'APPROVED' && (selected.isPublished ? (
                      <button type="button" disabled={Boolean(busy)} onClick={() => review(selected, 'unpublish')}
                        className="cursor-pointer rounded-lg border border-line bg-panel px-3 py-1.5 text-[11px] font-semibold text-fg hover:border-orange/50 disabled:opacity-50 transition">
                        Hide from learners
                      </button>
                    ) : (
                      <button type="button" disabled={Boolean(busy)} onClick={() => review(selected, 'publish')}
                        className="cursor-pointer rounded-lg border-0 bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:brightness-110 disabled:opacity-50 transition">
                        Publish again
                      </button>
                    ))}
                    {selected.approvalStatus !== 'REJECTED' && (
                      <button type="button" disabled={Boolean(busy)} onClick={() => review(selected, 'reject')}
                        className="cursor-pointer rounded-lg border border-danger/30 bg-danger/10 px-3 py-1.5 text-[11px] font-semibold text-danger hover:bg-danger/20 disabled:opacity-50 transition">
                        Reject
                      </button>
                    )}
                  </div>

                  <div>
                    <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-muted">Parts of this video</p>
                    {(selected.scenes || []).length === 0 && <p className="text-[11px] text-muted">No part list for this video.</p>}
                    <ol className="space-y-1.5">
                      {(selected.scenes || []).map((sc, i) => (
                        <li key={i}>
                          <button type="button" onClick={() => seek(sc.start)}
                            className="cursor-pointer w-full rounded-lg border border-line bg-panel px-2.5 py-2 text-left hover:border-orange/50 transition">
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="text-xs font-semibold text-fg">{i + 1}. {sc.title || `Part ${i + 1}`}</span>
                              <span className="shrink-0 font-mono text-[10px] text-muted">{fmtClock(sc.start)}–{fmtClock(sc.end)}</span>
                            </div>
                            {sc.checkQuestion && <p className="mt-0.5 text-[11px] text-muted">Check: {sc.checkQuestion}</p>}
                          </button>
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>
              )}
            </aside>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

export default VideoDashboard
