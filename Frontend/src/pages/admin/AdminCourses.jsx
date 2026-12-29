import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'react-toastify'
import { api } from '../../services/api'
import { courseNews, courseState } from '../../utils/courseNews'
import VideoDashboard from '../../components/admin/VideoDashboard'

const VIDEO_STATUS_LABELS = {
  NOT_STARTED: 'Not started',
  QUEUED: 'Waiting',
  PROCESSING: 'Making videos',
  COMPLETED: 'Ready',
  FAILED: 'Failed',
  CANCELLED: 'Stopped',
}

// True while the server is still turning the uploaded document into lessons.
const isCourseProcessing = (course) => {
  try {
    const curr = typeof course?.curriculum === 'string' ? JSON.parse(course.curriculum || '{}') : (course?.curriculum || {})
    return Boolean(course?.isAiGenerating || curr.isAiGenerating || course?.processingStatus === 'PROCESSING' || curr.processingStatus === 'PROCESSING')
  } catch (_) {
    return false
  }
}

const AdminCourses = () => {
  const [coursesList, setCoursesList] = useState([])
  const [loading, setLoading] = useState(false)

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(6)

  // Creation modal state
  const [showModal, setShowModal] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [selectedFile, setSelectedFile] = useState(null)

  // Generation loader state
  const [isGenerating, setIsGenerating] = useState(false)
  const [stage, setStage] = useState('') // uploading | parsing | structuring | finalizing
  const [errorMsg, setErrorMsg] = useState('')

  // Edit modal state
  const [editingCourse, setEditingCourse] = useState(null)
  const [editTitle, setEditTitle] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editFile, setEditFile] = useState(null)
  const [isUpdating, setIsUpdating] = useState(false)
  const [editErrorMsg, setEditErrorMsg] = useState('')

  // View details modal state
  const [viewingCourse, setViewingCourse] = useState(null)
  const [viewDetailsLoading, setViewDetailsLoading] = useState(false)

  // Lesson video generation state (one slides + voice video per lesson)
  const [videoStatus, setVideoStatus] = useState(null)
  // Full-screen video dashboard (run, review, preview, coverage) for this course id.
  const [videoDashboardCourseId, setVideoDashboardCourseId] = useState(null)
  const [videoGenerating, setVideoGenerating] = useState(false)
  // Languages come from the backend (VIDEO_LANGUAGES + what the video engine supports).
  const [availableVideoLanguages, setAvailableVideoLanguages] = useState([])
  const [videoLanguages, setVideoLanguages] = useState([])
  const [videoRefreshMs, setVideoRefreshMs] = useState(0)

  useEffect(() => {
    let active = true
    api.getVideoGenerationOptions()
      .then((opts) => {
        if (!active) return
        setAvailableVideoLanguages(opts.languages || [])
        setVideoLanguages(opts.defaultLanguages || opts.languages || [])
        setVideoRefreshMs(Number(opts.adminRefreshMs) || 0)
      })
      .catch(() => {})
    return () => { active = false }
  }, [])


  const totalPages = Math.max(1, Math.ceil(coursesList.length / pageSize))

  const paginatedCourses = useMemo(() => {
    const start = (currentPage - 1) * pageSize
    return coursesList.slice(start, start + pageSize)
  }, [coursesList, currentPage, pageSize])

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages)
    }
  }, [totalPages, currentPage])

  const fetchCourses = async () => {
    try {
      setLoading(true)
      const coursesData = await api.getCourses()
      setCoursesList(coursesData || [])
    } catch (err) {
      console.error('Failed to load courses:', err)
      toast.error('Failed to load courses list.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchCourses()
  }, [])

  // Say so when a course's lessons or videos have been finished.
  const seenRef = useRef(new Map())
  useEffect(() => {
    courseNews(seenRef.current, coursesList).forEach(({ type, text }) => toast[type](text, { autoClose: 10000 }))
    coursesList.forEach((c) => seenRef.current.set(c.id, courseState(c)))
  }, [coursesList])

  // Read the list again: often while a document is being processed, else now and then for the videos.
  useEffect(() => {
    const timer = setInterval(async () => {
      const latest = await api.getCourses().catch(() => [])
      // getCourses answers [] when the server is busy: keep the list and ask again.
      if (latest?.length) setCoursesList(latest)
    }, coursesList.some(isCourseProcessing) ? 3000 : 20000)
    return () => clearInterval(timer)
  }, [coursesList])

  const handleOpenView = async (course) => {
    setViewingCourse(course)
    setVideoStatus(course?.curriculum?.videoGeneration || null)
    setViewDetailsLoading(true)
    try {
      const detailed = await api.getCourseDetail(course.id)
      if (detailed) {
        // The window may have been closed, or show another course, by now.
        setViewingCourse((open) => (open?.id === detailed.id ? detailed : open))
        setVideoStatus(detailed?.curriculumData?.videoGeneration || detailed?.curriculum?.videoGeneration || null)
      }
      const vRes = await api.getCourseVideos(course.id).catch(() => null)
      if (vRes?.videoGeneration) {
        setVideoStatus({
          ...vRes.videoGeneration,
          outputs: vRes.videos || vRes.videoGeneration.outputs || [],
        })
      }
    } catch (err) {
      console.warn('[AdminCourses] Detailed view fetch notice:', err.message)
    } finally {
      setViewDetailsLoading(false)
    }
  }

  // The open details window loads its lessons once the list shows that they are written.
  useEffect(() => {
    if (!isCourseProcessing(viewingCourse)) return
    const latest = coursesList.find((c) => c.id === viewingCourse.id)
    if (latest && !isCourseProcessing(latest)) handleOpenView(latest)
  }, [coursesList, viewingCourse])

  useEffect(() => {
    if (!viewingCourse?.id) return
    if (!videoStatus?.active || !videoRefreshMs) return

    const timer = setInterval(async () => {
      try {
        const res = await api.getCourseVideos(viewingCourse.id)
        if (res?.videoGeneration) {
          setVideoStatus({
            ...res.videoGeneration,
            outputs: res.videos || res.videoGeneration.outputs || [],
          })
          const nextSt = String(res.videoGeneration.status || '').toUpperCase()
          if (nextSt === 'COMPLETED' || nextSt === 'FAILED') fetchCourses() // shows the message
        }
      } catch (_) {}
    }, videoRefreshMs)

    return () => clearInterval(timer)
  }, [viewingCourse?.id, videoStatus?.active, videoRefreshMs])

  const handleGenerateVideos = async () => {
    if (!viewingCourse?.id) return
    if (!videoLanguages.length) {
      toast.warning('Select at least one language for video generation.')
      return
    }
    setVideoGenerating(true)
    try {
      const res = await api.generateCourseVideos(viewingCourse.id, {
        languages: videoLanguages,
      })
      setVideoStatus({
        status: res.status || 'QUEUED',
        progress: 5,
        languages: res.languages || videoLanguages,
        active: true,
      })
      toast.info('Lesson video generation started in the background.')
    } catch (err) {
      toast.error(err.message || 'Failed to start video generation.')
    } finally {
      setVideoGenerating(false)
    }
  }

  const handleDeleteVideos = async () => {
    if (!viewingCourse?.id) return
    if (!window.confirm('Delete all generated AI videos for this course?')) return
    try {
      await api.deleteCourseVideos(viewingCourse.id)
      setVideoStatus({ status: 'NOT_STARTED', progress: 0, videos: {} })
      toast.success('Generated course videos removed.')
      fetchCourses()
    } catch (err) {
      toast.error(err.message || 'Failed to delete course videos.')
    }
  }

  const toggleVideoLanguage = (code) => {
    setVideoLanguages((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    )
  }


  const handleFileChange = (e) => {
    const file = e.target.files[0]
    if (file) {
      setErrorMsg('')
      setSelectedFile(file)
    }
  }

  const handlePublish = async (e) => {
    e.preventDefault()
    if (!title.trim() || !description.trim()) {
      const msg = 'Course title and description are required.'
      setErrorMsg(msg)
      toast.warn(msg)
      return
    }

    if (!selectedFile) {
      const msg = 'Please select a course document to upload.'
      setErrorMsg(msg)
      toast.warn(msg)
      return
    }

    setIsGenerating(true)
    setErrorMsg('')

    setStage('uploading')
    const t1 = setTimeout(() => setStage('parsing'), 1800)
    const t2 = setTimeout(() => setStage('structuring'), 4200)
    const t3 = setTimeout(() => setStage('finalizing'), 7500)

    try {
      await api.adminUploadCourse(title.trim(), description.trim(), selectedFile)
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
      setIsGenerating(false)
      setShowModal(false)
      resetCreateForm()
      toast.success('Course uploaded. Its lessons are being written now.')
      fetchCourses()
    } catch (err) {
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
      console.error('Course publish error:', err)
      const msg = err.message || 'An error occurred during course generation.'
      setErrorMsg(msg)
      toast.error(msg)
      setIsGenerating(false)
    }
  }

  const resetCreateForm = () => {
    setTitle('')
    setDescription('')
    setSelectedFile(null)
    setErrorMsg('')
  }

  const handleOpenEdit = (course) => {
    setEditingCourse(course)
    setEditTitle(course.title)
    setEditDescription(course.description)
    setEditFile(null)
    setEditErrorMsg('')
  }

  const handleEditFileChange = (e) => {
    const file = e.target.files[0]
    if (file) {
      setEditErrorMsg('')
      setEditFile(file)
    }
  }

  const handleSaveEdit = async (e) => {
    e.preventDefault()
    if (!editTitle.trim() || !editDescription.trim()) {
      const msg = 'Title and description cannot be empty.'
      setEditErrorMsg(msg)
      toast.warn(msg)
      return
    }

    setIsUpdating(true)
    setEditErrorMsg('')
    try {
      if (editFile) {
        const formData = new FormData()
        formData.append('title', editTitle.trim())
        formData.append('description', editDescription.trim())
        formData.append('file', editFile)
        await api.adminUpdateCourse(editingCourse.id, formData)
      } else {
        await api.adminUpdateCourse(editingCourse.id, {
          title: editTitle.trim(),
          description: editDescription.trim(),
        })
      }
      setEditingCourse(null)
      setEditFile(null)
      toast.success('Course updated successfully!')
      fetchCourses()
    } catch (err) {
      console.error('Update course error:', err)
      const msg = err.message || 'Failed to update course.'
      setEditErrorMsg(msg)
      toast.error(msg)
    } finally {
      setIsUpdating(false)
    }
  }

  const handleDelete = async (courseId) => {
    if (!window.confirm('Delete this course? This cannot be undone.')) {
      return
    }
    try {
      await api.adminDeleteCourse(courseId)
      toast.success('Course deleted successfully.')
      fetchCourses()
    } catch (err) {
      console.error('Delete course error:', err)
      toast.error(err.message || 'Failed to delete course.')
    }
  }

  return (
    <div className="animate-rise-in space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-fg sm:text-3xl">
            Courses
          </h1>
          <p className="mt-1 text-sm text-muted">Upload a document and it becomes a course.</p>
        </div>
        <button
          type="button"
          onClick={() => {
            resetCreateForm()
            setShowModal(true)
          }}
          className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-orange px-4.5 py-2.5 text-sm font-semibold text-navy transition hover:brightness-105 border-0"
        >
          + Create course
        </button>
      </div>

      {/* Catalog Grid */}
      {coursesList.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center shadow-sm">
          <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-orange/10 text-orange-700">
            <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
            </svg>
          </div>
          <h3 className="mt-4 font-display text-lg font-bold text-fg">No courses published</h3>
          <p className="mt-1 text-sm text-muted max-w-md mx-auto">
            Get started by uploading a course document (PDF, Word, TXT, etc.) to automatically generate a course module.
          </p>
          <button
            type="button"
            onClick={() => {
              resetCreateForm()
              setShowModal(true)
            }}
            className="mt-5 inline-flex cursor-pointer items-center justify-center rounded-xl bg-orange px-4 py-2.5 text-xs font-bold text-navy border-0 hover:brightness-105"
          >
            Create your first course
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {paginatedCourses.map((course) => {
              const curriculumData = typeof course.curriculum === 'string'
                ? JSON.parse(course.curriculum)
                : (course.curriculum || {})
              const lessons = (Array.isArray(course.lessons) && course.lessons.length > 0)
                ? course.lessons
                : (Array.isArray(curriculumData.lessons) ? curriculumData.lessons : [])
              const modules = Array.isArray(curriculumData.curriculum) ? curriculumData.curriculum : []
              const rawChunkCount = course.chunksCount ?? course._count?.chunks ?? (Array.isArray(course.chunks) ? course.chunks.length : 0)
              const displayCount = modules.length || lessons.length || rawChunkCount || course.slides?.length || 0
              const isProcessing = course.isAiGenerating || curriculumData.isAiGenerating || course.processingStatus === 'PROCESSING' || curriculumData.processingStatus === 'PROCESSING' || (displayCount === 0 && (!lessons || lessons.length === 0) && curriculumData.processingStatus !== 'FAILED' && course.processingStatus !== 'FAILED')
              const isFailed = course.processingStatus === 'FAILED' || curriculumData.processingStatus === 'FAILED'

              return (
                <article
                  key={course.id}
                  className="flex flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-sm"
                >
                  <div className="h-32 bg-navy relative p-5 flex flex-col justify-end text-white">
                    <div className="absolute top-4 right-4 flex items-center gap-1.5">
                      {isProcessing ? (
                        <span className="rounded-full bg-amber-500/30 text-amber-200 border border-amber-400/40 px-2.5 py-0.5 text-xs font-bold flex items-center gap-1.5 animate-pulse">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping"></span>
                          Writing lessons…
                        </span>
                      ) : isFailed ? (
                        <span className="rounded-full bg-rose-500/30 text-rose-200 border border-rose-400/40 px-2.5 py-0.5 text-xs font-bold" title={curriculumData.processingError || 'Document processing failed'}>
                          Failed
                        </span>
                      ) : (
                        <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-xs font-bold">
                          {lessons.length} {lessons.length === 1 ? 'lesson' : 'lessons'}
                        </span>
                      )}
                    </div>
                    <h3 className="font-display text-base font-bold truncate">{course.title}</h3>
                  </div>
                  <div className="p-5 flex flex-col flex-1">
                    <p className="text-xs text-muted leading-relaxed flex-1 line-clamp-3">
                      {course.description}
                    </p>
                    {course.curriculum?.videoGeneration?.status === 'COMPLETED' && (
                      <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-0.5 text-xs font-semibold text-ok w-fit">
                        <span>Lesson videos ready</span>
                      </div>
                    )}
                    <div className="mt-4 border-t border-line pt-4 flex items-center justify-end text-xs">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenView(course)}
                          className="cursor-pointer rounded-lg bg-ink px-2.5 py-1 text-xs font-semibold text-sky hover:border-sky/40 border border-line transition"
                          title="View curriculum details"
                        >
                          View
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenEdit(course)}
                          className="cursor-pointer rounded-lg bg-ink px-2.5 py-1 text-xs font-semibold text-fg hover:border-sky/40 border border-line transition"
                          title="Edit course title & description"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(course.id)}
                          className="cursor-pointer font-bold text-danger hover:underline border-0 bg-transparent p-0 text-xs ml-1"
                          title="Delete course"
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>

          {coursesList.length > 0 && (
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 rounded-2xl border border-line bg-panel px-4 py-3 sm:px-5 text-xs text-muted shadow-xs">
              <div className="flex items-center gap-2 flex-wrap">
                <span>Courses per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="rounded-lg border border-line bg-ink px-2 py-1 text-xs text-fg font-medium outline-none focus:border-sky cursor-pointer"
                >
                  <option value={6}>6</option>
                  <option value={9}>9</option>
                  <option value={12}>12</option>
                  <option value={24}>24</option>
                </select>
                <span className="hidden sm:inline text-muted/60">|</span>
                <span>
                  Showing <span className="font-semibold text-fg">{coursesList.length > 0 ? (currentPage - 1) * pageSize + 1 : 0}</span> to{' '}
                  <span className="font-semibold text-fg">{Math.min(currentPage * pageSize, coursesList.length)}</span> of{' '}
                  <span className="font-semibold text-fg">{coursesList.length}</span> course{coursesList.length === 1 ? '' : 's'}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-line bg-ink text-xs font-semibold text-fg hover:border-sky/40 hover:text-sky transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  Prev
                </button>

                <div className="flex items-center gap-1">
                  {Array.from({ length: totalPages }, (_, i) => i + 1)
                    .filter((p) => p === 1 || p === totalPages || Math.abs(p - currentPage) <= 1)
                    .map((p, idx, arr) => {
                      const prev = arr[idx - 1]
                      const showEllipsis = prev && p - prev > 1

                      return (
                        <span key={p} className="flex items-center">
                          {showEllipsis && <span className="px-1 text-muted">…</span>}
                          <button
                            type="button"
                            onClick={() => setCurrentPage(p)}
                            className={`h-7 min-w-7 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                              currentPage === p
                                ? 'bg-navy text-white shadow-xs font-bold'
                                : 'border border-line bg-ink text-muted hover:text-fg hover:border-sky/30'
                            }`}
                          >
                            {p}
                          </button>
                        </span>
                      )
                    })}
                </div>

                <button
                  type="button"
                  disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-line bg-ink text-xs font-semibold text-fg hover:border-sky/40 hover:text-sky transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}


      {/* Creation Modal */}
      {showModal && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 overflow-y-auto">
          <div className="relative w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-3xl border border-line bg-panel p-6 shadow-2xl text-fg my-auto">
            {!isGenerating ? (
              <form onSubmit={handlePublish} className="space-y-4">
                <div className="flex items-center justify-between border-b border-line pb-3">
                  <h2 className="font-display text-lg font-bold text-fg">Create course</h2>
                  <button
                    type="button"
                    onClick={() => setShowModal(false)}
                    className="cursor-pointer text-muted hover:text-fg border-0 bg-transparent text-lg font-semibold"
                  >
                    ×
                  </button>
                </div>

                <div className="space-y-1">
                  <label htmlFor="course-title" className="text-xs font-semibold text-muted">Course name</label>
                  <input
                    id="course-title"
                    type="text"
                    placeholder="e.g. Workplace Safety & Operational Standards"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full rounded-lg border border-line bg-ink px-3.5 py-2.5 text-sm text-fg placeholder-muted focus:border-orange focus:outline-none"
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="course-desc" className="text-xs font-semibold text-muted">Course description</label>
                  <textarea
                    id="course-desc"
                    placeholder="Summarize what this course teaches learners..."
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    rows="3"
                    className="w-full rounded-lg border border-line bg-ink px-3.5 py-2.5 text-sm text-fg placeholder-muted focus:border-orange focus:outline-none resize-none"
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-semibold text-muted">Course document</label>
                  <label className={`group flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed transition p-6 text-center ${
                    selectedFile
                      ? 'border-orange bg-orange/5'
                      : 'border-line bg-ink/50 hover:border-orange/50 hover:bg-ink'
                  }`}>
                    <input
                      type="file"
                      accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp,.bmp,.tiff,.txt,.text,.md,.markdown,.rtf,.html,.htm,.csv,.pptx,.ppt,.json,.mp3,.wav,.m4a,.aac,.ogg,.flac,.webm,.mp4"
                      onChange={handleFileChange}
                      className="hidden"
                    />
                    <div className="grid h-10 w-10 place-items-center rounded-xl bg-orange/10 text-orange-700">
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                      </svg>
                    </div>
                    <span className="mt-2 text-xs font-bold text-fg break-all max-w-full px-2">
                      {selectedFile ? selectedFile.name : 'Upload Training Document, Slide, or Image'}
                    </span>
                    <span className="text-xs text-muted mt-0.5">
                      {selectedFile
                        ? `${(selectedFile.size / (1024 * 1024)).toFixed(2)} MB • Click to change document`
                        : 'PDF, PPTX, PPT, Word (DOCX/DOC), Images (PNG/JPG/WEBP), Audio'}
                    </span>
                  </label>
                </div>

                {errorMsg && (
                  <div className="rounded-lg border border-danger/20 bg-danger/5 p-3 text-xs font-semibold text-danger flex items-center gap-2">
                    <svg className="w-4 h-4 text-danger shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                    <span>{errorMsg}</span>
                  </div>
                )}

                <div className="flex gap-3 justify-end border-t border-line pt-4">
                  <button
                    type="button"
                    onClick={() => setShowModal(false)}
                    className="cursor-pointer rounded-lg border border-line bg-panel px-4 py-2 text-xs font-semibold text-muted hover:text-fg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="cursor-pointer rounded-lg bg-orange px-5 py-2 text-xs font-bold text-navy border-0 hover:brightness-105 shadow-md"
                  >
                    Publish course
                  </button>
                </div>
              </form>
            ) : (
              /* Loader Screen */
              <div className="py-8 text-center">
                <div className="relative mx-auto h-12 w-12 mb-4 flex items-center justify-center">
                  <div className="absolute inset-0 animate-spin rounded-full border-4 border-orange/20 border-t-orange" />
                </div>
                <h3 className="font-display font-bold text-fg text-sm">
                  {stage === 'uploading' && 'Uploading Document...'}
                  {stage === 'parsing' && 'Reading the document...'}
                  {stage === 'structuring' && 'Planning the lessons...'}
                  {stage === 'finalizing' && 'Writing the lessons...'}
                  {!stage && 'Creating the course...'}
                </h3>
                <p className="mt-2 text-xs text-muted max-w-[260px] mx-auto leading-relaxed">
                  Structuring course curriculum, lessons, and assessment questions...
                </p>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Edit Course Modal */}
      {editingCourse && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 overflow-y-auto">
          <div className="relative w-full max-w-md rounded-3xl border border-line bg-panel p-6 shadow-2xl text-fg my-auto">
            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div className="flex items-center justify-between border-b border-line pb-3">
                <h2 className="font-display text-lg font-bold text-fg">Edit course details</h2>
                <button
                  type="button"
                  onClick={() => setEditingCourse(null)}
                  className="cursor-pointer text-muted hover:text-fg border-0 bg-transparent text-lg font-semibold"
                >
                  ×
                </button>
              </div>

              <div className="space-y-1">
                <label htmlFor="edit-course-title" className="text-xs font-semibold text-muted">Course name</label>
                <input
                  id="edit-course-title"
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full rounded-lg border border-line bg-ink px-3.5 py-2.5 text-sm text-fg placeholder-muted focus:border-orange focus:outline-none"
                  required
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="edit-course-desc" className="text-xs font-semibold text-muted">Course description</label>
                <textarea
                  id="edit-course-desc"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  rows="3"
                  className="w-full rounded-lg border border-line bg-ink px-3.5 py-2.5 text-sm text-fg placeholder-muted focus:border-orange focus:outline-none resize-none"
                  required
                />
              </div>

              {/* Replace Document Section */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-muted">Course document</span>
                  <span className="text-xs text-muted font-mono truncate max-w-[200px] inline-flex items-center gap-1" title={editingCourse.fileName}>
                    <svg className="w-3 h-3 text-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                    </svg>
                    <span className="truncate">{editingCourse.fileName}</span>
                  </span>
                </div>

                <label className={`group flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed transition p-4 text-center ${
                  editFile ? 'border-orange bg-orange/5' : 'border-line bg-ink/40 hover:border-orange/50 hover:bg-ink'
                }`}>
                  <input
                    type="file"
                    accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp,.bmp,.tiff,.txt,.text,.md,.markdown,.rtf,.html,.htm,.csv,.pptx,.ppt,.json,.mp3,.wav,.m4a,.aac,.ogg,.flac,.webm,.mp4"
                    onChange={handleEditFileChange}
                    className="hidden"
                  />
                  <div className="grid h-9 w-9 place-items-center rounded-lg bg-orange/10 text-orange-700">
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                  </div>
                  <span className="mt-1.5 text-xs font-bold text-fg break-all max-w-full px-2">
                    {editFile ? editFile.name : 'Upload New Document to Replace (Optional)'}
                  </span>
                  <span className="text-xs text-muted mt-0.5">
                    {editFile
                      ? `${(editFile.size / (1024 * 1024)).toFixed(2)} MB • Click to change document`
                      : 'PDF, PPTX, PPT, Word (DOCX/DOC), Images (PNG/JPG/WEBP), Audio'}
                  </span>
                  {editFile && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.preventDefault()
                        ev.stopPropagation()
                        setEditFile(null)
                      }}
                      className="mt-2 text-xs text-danger hover:underline cursor-pointer bg-transparent border-0 font-semibold"
                    >
                      ✕ Keep current document
                    </button>
                  )}
                </label>
              </div>

              {editErrorMsg && (
                <div className="rounded-lg border border-danger/20 bg-danger/5 p-3 text-xs font-semibold text-danger flex items-center gap-2">
                  <svg className="w-4 h-4 text-danger shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                  <span>{editErrorMsg}</span>
                </div>
              )}

              <div className="flex gap-3 justify-end border-t border-line pt-4">
                <button
                  type="button"
                  onClick={() => setEditingCourse(null)}
                  className="cursor-pointer rounded-lg border border-line bg-panel px-4 py-2 text-xs font-semibold text-muted hover:text-fg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUpdating}
                  className="cursor-pointer rounded-lg bg-orange px-5 py-2 text-xs font-bold text-navy border-0 hover:brightness-105 shadow-md disabled:opacity-60"
                >
                  {isUpdating ? (editFile ? 'Reprocessing & Saving...' : 'Saving...') : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* View Curriculum / Details Modal */}
      {viewingCourse && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 overflow-y-auto">
          <div className="relative w-full max-w-xl max-h-[85vh] overflow-y-auto rounded-3xl border border-line bg-panel p-6 shadow-2xl text-fg my-auto space-y-4">
            <div className="flex items-center justify-between border-b border-line pb-3">
              <div>
                <h2 className="font-display text-lg font-bold text-fg">{viewingCourse.title}</h2>
                <p className="text-xs text-muted mt-0.5 inline-flex items-center gap-1.5">
                  <span>Reference Document:</span>
                  <span className="font-mono text-fg">{viewingCourse.fileName}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setViewingCourse(null)}
                className="cursor-pointer text-muted hover:text-fg border-0 bg-transparent text-lg font-semibold"
              >
                ×
              </button>
            </div>

            <div>
              <h4 className="text-xs font-bold text-muted mb-1">Description</h4>
              <p className="text-xs text-fg leading-relaxed bg-ink p-3 rounded-xl border border-line">
                {viewingCourse.description}
              </p>
            </div>

            <div>
              <h4 className="text-xs font-bold text-muted mb-2">Curriculum lessons</h4>
              {(() => {
                const curriculumData = typeof viewingCourse.curriculum === 'string'
                  ? JSON.parse(viewingCourse.curriculum)
                  : (viewingCourse.curriculum || {})
                const lessons = (Array.isArray(viewingCourse.lessons) && viewingCourse.lessons.length > 0)
                  ? viewingCourse.lessons
                  : (Array.isArray(curriculumData.lessons) ? curriculumData.lessons : [])
                const modules = Array.isArray(curriculumData.curriculum) ? curriculumData.curriculum : []
                const slides = (Array.isArray(viewingCourse.slides) && viewingCourse.slides.length > 0)
                  ? viewingCourse.slides
                  : (Array.isArray(curriculumData.slides) ? curriculumData.slides : [])
                const chunks = Array.isArray(viewingCourse.chunks) ? viewingCourse.chunks : []
                const rawChunkCount = viewingCourse.chunksCount ?? viewingCourse._count?.chunks ?? chunks.length ?? 0
                const isProcessing = curriculumData.processingStatus === 'PROCESSING' || curriculumData.isAiGenerating || viewingCourse.isAiGenerating


                if (viewDetailsLoading && lessons.length === 0) {
                  return (
                    <div className="p-4 rounded-xl bg-ink border border-line text-xs text-muted flex items-center gap-2.5">
                      <div className="w-3.5 h-3.5 border-2 border-sky border-t-transparent rounded-full animate-spin"></div>
                      <span>Loading curriculum lessons and knowledge assets...</span>
                    </div>
                  )
                }

                if (isProcessing && lessons.length === 0) {
                  return (
                    <div className="p-4 rounded-xl bg-sky/10 border border-sky/30 text-xs text-sky flex items-center gap-2.5">
                      <div className="w-4 h-4 border-2 border-sky border-t-transparent rounded-full animate-spin shrink-0"></div>
                      <div>
                        <p className="font-bold">Writing the lessons</p>
                        <p className="text-xs text-muted mt-0.5">We are reading the document and turning it into lessons.</p>
                      </div>
                    </div>
                  )
                }

                return (
                  <div className="space-y-4">
                    {/* Lesson video generation panel */}
                    <div className="rounded-xl border border-line bg-ink/60 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-bold text-fg flex items-center gap-1.5">
                            <span>Lesson videos</span>
                          </p>
                          <p className="text-xs text-muted">
                            One animated explainer per lesson: line drawings that draw themselves on as the teacher explains, with voice and subtitles
                          </p>
                        </div>
                        <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                          videoStatus?.status === 'COMPLETED'
                            ? 'bg-emerald-500/15 text-ok border border-emerald-500/30'
                            : videoStatus?.status === 'FAILED'
                            ? 'bg-danger/15 text-danger border border-danger/30'
                            : videoStatus?.active
                            ? 'bg-sky/15 text-sky border border-sky/30'
                            : 'bg-panel text-muted border border-line'
                        }`}>
                          {VIDEO_STATUS_LABELS[videoStatus?.status || 'NOT_STARTED'] || VIDEO_STATUS_LABELS.PROCESSING}
                        </span>
                      </div>

                      {(() => {
                        const st = String(videoStatus?.status || '').toUpperCase()
                        const isActive = st && st !== 'NOT_STARTED' && st !== 'COMPLETED' && st !== 'FAILED' && st !== 'CANCELLED'
                        if (!isActive) return null
                        if (videoStatus?.running === false) {
                          return (
                            <p className="text-xs text-orange-800 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
                              This run was interrupted (the server restarted). It resumes automatically shortly after the
                              server starts, or click Generate to continue now. Finished lessons are kept.
                            </p>
                          )
                        }
                        return (
                          <div className="space-y-1">
                            <div className="h-1.5 w-full rounded-full bg-panel overflow-hidden">
                              <div
                                className="h-full bg-orange transition-all duration-300"
                                style={{ width: `${Math.max(8, Math.min(100, Number(videoStatus?.progress || 10)))}%` }}
                              />
                            </div>
                            <p className="text-xs text-muted">
                              {videoStatus?.lessonsTotal
                                ? (videoStatus.passesTotal > 1 ? `Step ${videoStatus.pass || 1} of ${videoStatus.passesTotal} (${(videoStatus.passLanguages || []).map((l) => String(l).toUpperCase()).join(', ')}) · ` : '')
                                  + `Lesson ${Math.min((videoStatus.lessonsDone || 0) + 1, videoStatus.lessonsTotal)} of ${videoStatus.lessonsTotal}`
                                  + (videoStatus.currentLessonTitle ? ` · ${videoStatus.currentLessonTitle}` : '')
                                  + ` · ${st.replace(/_/g, ' ').toLowerCase()}`
                                  + (videoStatus.stageLanguage ? ` (${String(videoStatus.stageLanguage).toUpperCase()})` : '')
                                : `${st.replace(/_/g, ' ')} (${videoStatus?.progress || 0}%)...`}
                            </p>
                          </div>
                        )
                      })()}

                      {videoStatus?.error && (
                        <p className="text-xs text-danger bg-danger/10 border border-danger/20 rounded-lg px-2.5 py-1.5">
                          {videoStatus.error}
                        </p>
                      )}

                      {Array.isArray(videoStatus?.failedLessons) && videoStatus.failedLessons.length > 0 && (
                        <p className="text-xs text-orange-800 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
                          {videoStatus.failedLessons.length} lesson video(s) failed. Generate again to retry them.
                        </p>
                      )}

                      {(() => {
                        const outputs = (Array.isArray(videoStatus?.outputs) ? videoStatus.outputs : [])
                          .filter((o) => o && o.lessonId != null)
                        if (!outputs.length) return null
                        const byLang = outputs.reduce((acc, o) => {
                          const code = String(o.languageCode || 'en').toLowerCase()
                          acc[code] = acc[code] || { count: 0, seconds: 0 }
                          acc[code].count += 1
                          acc[code].seconds += Number(o.durationSec || 0)
                          return acc
                        }, {})
                        return (
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(byLang).map(([code, info]) => (
                              <span
                                key={code}
                                className="rounded-md bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 text-xs font-bold text-ok"
                              >
                                {code}: {info.count} lesson{info.count === 1 ? '' : 's'}
                                {info.seconds > 0 ? ` · ${Math.round(info.seconds / 60)} min` : ''} ✓
                              </span>
                            ))}
                          </div>
                        )
                      })()}

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap gap-1.5">
                          {availableVideoLanguages.map((code) => {
                            const active = videoLanguages.includes(code)
                            return (
                              <button
                                key={code}
                                type="button"
                                onClick={() => toggleVideoLanguage(code)}
                                className={`cursor-pointer rounded-md px-2 py-0.5 text-xs font-bold border transition ${
                                  active
                                    ? 'bg-orange/15 border-orange text-orange-700'
                                    : 'bg-panel border-line text-muted'
                                }`}
                              >
                                {code.toUpperCase()}
                              </button>
                            )
                          })}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setVideoDashboardCourseId(viewingCourse.id)}
                            className="cursor-pointer rounded-lg border border-line bg-ink px-2.5 py-1 text-xs font-semibold text-fg hover:border-orange/50 transition"
                          >
                            Manage videos
                          </button>
                          {videoStatus?.status && videoStatus.status !== 'NOT_STARTED' && (
                            <button
                              type="button"
                              onClick={handleDeleteVideos}
                              className="cursor-pointer rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1 text-xs font-semibold text-danger hover:bg-danger/20 transition"
                            >
                              {videoStatus?.status === 'COMPLETED' ? 'Delete Videos' : 'Reset'}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={videoGenerating || Boolean(videoStatus?.active)}
                            onClick={handleGenerateVideos}
                            className="cursor-pointer rounded-lg bg-orange px-3 py-1.5 text-xs font-semibold text-navy hover:brightness-105 disabled:opacity-50 transition border-0"
                          >
                            {videoGenerating
                              ? 'Queuing...'
                              : (videoStatus?.status === 'COMPLETED' ? 'Regenerate lesson videos' : 'Generate lesson videos')}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-3 max-h-[260px] overflow-y-auto pr-1">
                    {lessons.length > 0 ? (
                      <div className="space-y-1.5">
                        {lessons.map((l, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-ink border border-line text-xs">
                            <span className="font-medium text-fg break-words min-w-0 flex-1">{idx + 1}. {l.title}</span>
                          </div>
                        ))}
                      </div>
                    ) : modules.length > 0 ? (
                      <div className="space-y-2">
                        {modules.map((m, idx) => (
                          <div key={idx} className="p-3 rounded-lg bg-ink border border-line text-xs space-y-1">
                            <div className="flex justify-between font-bold text-fg">
                              <span className="break-words min-w-0 flex-1">Module {idx + 1}: {m.title}</span>
                              <span className="text-muted text-xs shrink-0 whitespace-nowrap">{m.lessons ? `${m.lessons} lessons` : ''}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : slides.length > 0 ? (
                      <div className="space-y-1.5">
                        {slides.map((s, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-ink border border-line text-xs">
                            <span className="font-medium text-fg break-words min-w-0 flex-1">Slide {s.slideNumber || idx + 1}: {s.title || `Lesson ${idx + 1}`}</span>
                          </div>
                        ))}
                      </div>
                    ) : chunks.length > 0 ? (
                      <div className="space-y-1.5">
                        {chunks.map((c, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-ink border border-line text-xs">
                            <span className="font-medium text-fg break-words min-w-0 flex-1">{idx + 1}. {c.concept || c.topic || `Topic ${idx + 1}`}</span>
                          </div>
                        ))}
                      </div>
                    ) : rawChunkCount > 0 ? (
                      <div className="p-3 rounded-lg bg-ink border border-line text-xs space-y-1">
                        <div className="flex justify-between font-bold text-fg">
                          <span>Document read</span>
                          <span className="text-muted text-xs">{rawChunkCount} sections</span>
                        </div>
                        <p className="text-xs text-muted">The document is ready.</p>
                      </div>
                    ) : (
                      <p className="text-xs text-muted italic">The lessons will appear here when the document has been read.</p>
                    )}
                    </div>
                  </div>
                )
              })()}
            </div>

            <div className="flex justify-end border-t border-line pt-3">
              <button
                type="button"
                onClick={() => setViewingCourse(null)}
                className="cursor-pointer rounded-lg border border-line bg-ink px-4 py-2 text-xs font-semibold text-fg hover:border-sky/40"
              >
                Close
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {videoDashboardCourseId && (
        <VideoDashboard courseId={videoDashboardCourseId} onClose={() => setVideoDashboardCourseId(null)} />
      )}
    </div>
  )
}

export default AdminCourses

