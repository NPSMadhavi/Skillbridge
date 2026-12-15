import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'react-toastify'
import { api } from '../../services/api'
import VideoDashboard from '../../components/admin/VideoDashboard'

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

  // Auto-poll courses list while any course is being processed by the AI service
  useEffect(() => {
    const hasProcessing = coursesList.some((c) => {
      try {
        const curr = typeof c.curriculum === 'string' ? JSON.parse(c.curriculum || '{}') : (c.curriculum || {})
        return c.isAiGenerating || curr.isAiGenerating || c.processingStatus === 'PROCESSING' || curr.processingStatus === 'PROCESSING'
      } catch (_) {
        return false
      }
    })
    if (!hasProcessing) return

    const timer = setInterval(() => {
      fetchCourses()
    }, 3000)
    return () => clearInterval(timer)
  }, [coursesList])

  const handleOpenView = async (course) => {
    setViewingCourse(course)
    setVideoStatus(course?.curriculum?.videoGeneration || null)
    setViewDetailsLoading(true)
    try {
      const detailed = await api.getCourseDetail(course.id)
      if (detailed) {
        setViewingCourse(detailed)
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
          if (nextSt === 'COMPLETED') {
            toast.success('Lesson videos are ready!')
            fetchCourses()
          } else if (nextSt === 'FAILED') {
            toast.error(res.videoGeneration.error || 'Video generation failed.')
          }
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
      toast.success('Course uploaded! AI curriculum and knowledge chunks are being processed...')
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
    if (!window.confirm('Are you sure you want to delete this course module? This action cannot be undone.')) {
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
            Course Manager
          </h1>
          <p className="mt-1 text-sm text-muted">Create, view, update, and delete course modules.</p>
        </div>
        <button
          type="button"
          onClick={() => {
            resetCreateForm()
            setShowModal(true)
          }}
          className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-orange px-4.5 py-2.5 text-sm font-semibold text-white shadow-[0_10px_24px_rgba(240,106,0,0.22)] transition hover:brightness-105 border-0"
        >
          + Create New Course
        </button>
      </div>

      {/* Catalog Grid */}
      {coursesList.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center shadow-sm">
          <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-orange/10 text-orange">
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
            className="mt-5 inline-flex cursor-pointer items-center justify-center rounded-xl bg-orange px-4 py-2.5 text-xs font-bold text-white border-0 hover:brightness-105"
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
              const moduleCount = course.modulesCount || modules.length || (lessons.length > 0 ? Math.ceil(lessons.length / 4) : 0) || rawChunkCount || (course.slides?.length) || 0
              const displayCount = moduleCount || lessons.length || rawChunkCount || 0
              const isProcessing = course.isAiGenerating || curriculumData.isAiGenerating || course.processingStatus === 'PROCESSING' || curriculumData.processingStatus === 'PROCESSING' || (displayCount === 0 && (!lessons || lessons.length === 0) && curriculumData.processingStatus !== 'FAILED' && course.processingStatus !== 'FAILED')
              const isFailed = course.processingStatus === 'FAILED' || curriculumData.processingStatus === 'FAILED'

              return (
                <article
                  key={course.id}
                  className="flex flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-sm transition hover:shadow-md"
                >
                  <div className="h-32 bg-gradient-to-br from-navy to-sky relative p-5 flex flex-col justify-end text-white">
                    <div className="absolute top-4 right-4 flex items-center gap-1.5">
                      {isProcessing ? (
                        <span className="rounded-full bg-amber-500/30 text-amber-200 border border-amber-400/40 backdrop-blur-md px-2.5 py-0.5 text-[10px] font-bold tracking-wide flex items-center gap-1.5 animate-pulse">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-ping"></span>
                          Processing AI...
                        </span>
                      ) : isFailed ? (
                        <span className="rounded-full bg-rose-500/30 text-rose-200 border border-rose-400/40 backdrop-blur-md px-2.5 py-0.5 text-[10px] font-bold tracking-wide" title={curriculumData.processingError || 'Document processing failed'}>
                          Failed
                        </span>
                      ) : (
                        <span className="rounded-full bg-white/15 backdrop-blur-md px-2.5 py-0.5 text-[10px] font-bold tracking-wide">
                          {displayCount} {displayCount === 1 ? 'Module' : 'Modules'}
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
                      <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-500 w-fit">
                        <span>🎬</span>
                        <span>AI Video Ready ({Object.keys(course.curriculum.videoGeneration.videos || {}).length} langs)</span>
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
                  ← Prev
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
                                ? 'bg-sky text-white shadow-xs font-bold'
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
                  Next →
                </button>
              </div>
            </div>
          )}
        </div>
      )}


      {/* Creation Modal */}
      {showModal && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 backdrop-blur-md overflow-y-auto">
          <div className="relative w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-3xl border border-line bg-panel p-6 shadow-2xl animate-rise-in text-fg my-auto">
            {!isGenerating ? (
              <form onSubmit={handlePublish} className="space-y-4">
                <div className="flex items-center justify-between border-b border-line pb-3">
                  <h2 className="font-display text-lg font-bold text-fg">Create New Course</h2>
                  <button
                    type="button"
                    onClick={() => setShowModal(false)}
                    className="cursor-pointer text-muted hover:text-fg border-0 bg-transparent text-lg font-semibold"
                  >
                    ×
                  </button>
                </div>

                <div className="space-y-1">
                  <label htmlFor="course-title" className="text-xs font-semibold text-muted">Course Name</label>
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
                  <label htmlFor="course-desc" className="text-xs font-semibold text-muted">Course Description</label>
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
                  <label className="text-xs font-semibold text-muted">Course Document</label>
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
                    <div className="grid h-10 w-10 place-items-center rounded-xl bg-orange/10 text-orange">
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                      </svg>
                    </div>
                    <span className="mt-2 text-xs font-bold text-fg break-all max-w-full px-2">
                      {selectedFile ? selectedFile.name : 'Upload Training Document, Slide, or Image'}
                    </span>
                    <span className="text-[11px] text-muted mt-0.5">
                      {selectedFile
                        ? `${(selectedFile.size / (1024 * 1024)).toFixed(2)} MB • Click to change document`
                        : 'PDF, PPTX, PPT, Word (DOCX/DOC), Images (PNG/JPG/WEBP), Audio • Qwen AI Tutor Powered'}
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
                    className="cursor-pointer rounded-lg bg-orange px-5 py-2 text-xs font-bold text-white border-0 hover:brightness-105 shadow-md"
                  >
                    Publish Course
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
                  {stage === 'parsing' && 'Parsing Text Content...'}
                  {stage === 'structuring' && 'Chunking & Structuring Curriculum...'}
                  {stage === 'finalizing' && 'Synthesizing Study Notes...'}
                  {!stage && 'Creating Course Module...'}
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
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 backdrop-blur-md overflow-y-auto">
          <div className="relative w-full max-w-md rounded-3xl border border-line bg-panel p-6 shadow-2xl animate-rise-in text-fg my-auto">
            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div className="flex items-center justify-between border-b border-line pb-3">
                <h2 className="font-display text-lg font-bold text-fg">Edit Course Details</h2>
                <button
                  type="button"
                  onClick={() => setEditingCourse(null)}
                  className="cursor-pointer text-muted hover:text-fg border-0 bg-transparent text-lg font-semibold"
                >
                  ×
                </button>
              </div>

              <div className="space-y-1">
                <label htmlFor="edit-course-title" className="text-xs font-semibold text-muted">Course Name</label>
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
                <label htmlFor="edit-course-desc" className="text-xs font-semibold text-muted">Course Description</label>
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
                  <span className="font-semibold text-muted">Course Document</span>
                  <span className="text-[11px] text-muted font-mono truncate max-w-[200px] inline-flex items-center gap-1" title={editingCourse.fileName}>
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
                  <div className="grid h-9 w-9 place-items-center rounded-lg bg-orange/10 text-orange">
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                  </div>
                  <span className="mt-1.5 text-xs font-bold text-fg break-all max-w-full px-2">
                    {editFile ? editFile.name : 'Upload New Document to Replace (Optional)'}
                  </span>
                  <span className="text-[10px] text-muted mt-0.5">
                    {editFile
                      ? `${(editFile.size / (1024 * 1024)).toFixed(2)} MB • Click to change document`
                      : 'PDF, PPTX, PPT, Word (DOCX/DOC), Images (PNG/JPG/WEBP), Audio • Qwen AI Tutor Powered'}
                  </span>
                  {editFile && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.preventDefault()
                        ev.stopPropagation()
                        setEditFile(null)
                      }}
                      className="mt-2 text-[11px] text-danger hover:underline cursor-pointer bg-transparent border-0 font-semibold"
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
                  className="cursor-pointer rounded-lg bg-orange px-5 py-2 text-xs font-bold text-white border-0 hover:brightness-105 shadow-md disabled:opacity-60"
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
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-navy/60 backdrop-blur-md overflow-y-auto">
          <div className="relative w-full max-w-xl max-h-[85vh] overflow-y-auto rounded-3xl border border-line bg-panel p-6 shadow-2xl animate-rise-in text-fg my-auto space-y-4">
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
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted mb-1">Description</h4>
              <p className="text-xs text-fg leading-relaxed bg-ink p-3 rounded-xl border border-line">
                {viewingCourse.description}
              </p>
            </div>

            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted mb-2">Curriculum Lessons</h4>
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

                const formatLessonDuration = (lesson, idx) => {
                  if (lesson.duration && lesson.duration !== '08:00' && lesson.duration !== '8m' && lesson.duration !== '10 mins') {
                    return lesson.duration;
                  }
                  const exp = lesson.explanation || lesson.explanations?.en;
                  if (exp && exp.length > 30) {
                    const words = exp.split(/\s+/).filter(Boolean).length;
                    const secs = Math.max(75, Math.min(300, Math.round(words / 2.15)));
                    const m = Math.floor(secs / 60).toString().padStart(2, '0');
                    const s = Math.floor(secs % 60).toString().padStart(2, '0');
                    return `${m}:${s}`;
                  }
                  const slideCount = Array.isArray(lesson.sourceSlides) && lesson.sourceSlides.length > 0 ? lesson.sourceSlides.length : 1;
                  const secs = Math.min(300, Math.max(75, slideCount * 75 + ((idx * 17) % 35)));
                  const m = Math.floor(secs / 60).toString().padStart(2, '0');
                  const s = Math.floor(secs % 60).toString().padStart(2, '0');
                  return `${m}:${s}`;
                };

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
                        <p className="font-bold">AI Curriculum Generation in Progress</p>
                        <p className="text-[11px] text-muted mt-0.5">The system is currently extracting slides, indexing vector concepts, and building structured lessons.</p>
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
                            <span>🎬</span>
                            <span>Lesson Videos</span>
                          </p>
                          <p className="text-[11px] text-muted">
                            One animated explainer per lesson: line drawings that draw themselves on as the teacher explains, with voice and subtitles
                          </p>
                        </div>
                        <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase ${
                          videoStatus?.status === 'COMPLETED'
                            ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                            : videoStatus?.status === 'FAILED'
                            ? 'bg-danger/15 text-danger border border-danger/30'
                            : (videoStatus?.status === 'QUEUED' || videoStatus?.status === 'PROCESSING')
                            ? 'bg-sky/15 text-sky border border-sky/30'
                            : 'bg-panel text-muted border border-line'
                        }`}>
                          {videoStatus?.status || 'NOT_STARTED'}
                        </span>
                      </div>

                      {(() => {
                        const st = String(videoStatus?.status || '').toUpperCase()
                        const isActive = st && st !== 'NOT_STARTED' && st !== 'COMPLETED' && st !== 'FAILED' && st !== 'CANCELLED'
                        if (!isActive) return null
                        if (videoStatus?.running === false) {
                          return (
                            <p className="text-[11px] text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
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
                            <p className="text-[10px] text-muted">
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
                        <p className="text-[11px] text-danger bg-danger/10 border border-danger/20 rounded-lg px-2.5 py-1.5">
                          {videoStatus.error}
                        </p>
                      )}

                      {Array.isArray(videoStatus?.failedLessons) && videoStatus.failedLessons.length > 0 && (
                        <p className="text-[11px] text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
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
                                className="rounded-md bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-400"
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
                                className={`cursor-pointer rounded-md px-2 py-0.5 text-[10px] font-bold border transition ${
                                  active
                                    ? 'bg-orange/15 border-orange text-orange'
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
                            className="cursor-pointer rounded-lg border border-line bg-ink px-2.5 py-1 text-[11px] font-semibold text-fg hover:border-orange/50 transition"
                          >
                            Manage videos
                          </button>
                          {videoStatus?.status && videoStatus.status !== 'NOT_STARTED' && (
                            <button
                              type="button"
                              onClick={handleDeleteVideos}
                              className="cursor-pointer rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1 text-[11px] font-semibold text-danger hover:bg-danger/20 transition"
                            >
                              {videoStatus?.status === 'COMPLETED' ? 'Delete Videos' : 'Reset'}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={videoGenerating || Boolean(videoStatus?.active)}
                            onClick={handleGenerateVideos}
                            className="cursor-pointer rounded-lg bg-orange px-3 py-1.5 text-[11px] font-semibold text-white hover:brightness-105 disabled:opacity-50 transition border-0"
                          >
                            {videoGenerating
                              ? 'Queuing...'
                              : (videoStatus?.status === 'COMPLETED' ? 'Regenerate Lesson Videos' : 'Generate Lesson Videos')}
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
                            <span className="text-[10px] text-muted font-mono shrink-0 whitespace-nowrap">{formatLessonDuration(l, idx)}</span>
                          </div>
                        ))}
                      </div>
                    ) : modules.length > 0 ? (
                      <div className="space-y-2">
                        {modules.map((m, idx) => (
                          <div key={idx} className="p-3 rounded-lg bg-ink border border-line text-xs space-y-1">
                            <div className="flex justify-between font-bold text-fg">
                              <span className="break-words min-w-0 flex-1">Module {idx + 1}: {m.title}</span>
                              <span className="text-muted text-[10px] shrink-0 whitespace-nowrap">{m.lessons ? `${m.lessons} Lessons • ` : ''}{m.duration && !m.duration.endsWith('88m') && m.duration !== `${m.lessons * 8}m` ? m.duration : `${Math.max(1, Math.round((m.lessons || 1) * 2.2))}m`}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : slides.length > 0 ? (
                      <div className="space-y-1.5">
                        {slides.map((s, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-ink border border-line text-xs">
                            <span className="font-medium text-fg break-words min-w-0 flex-1">Slide {s.slideNumber || idx + 1}: {s.title || `Lesson ${idx + 1}`}</span>
                            <span className="text-[10px] text-muted font-mono shrink-0 whitespace-nowrap">02:30</span>
                          </div>
                        ))}
                      </div>
                    ) : chunks.length > 0 ? (
                      <div className="space-y-1.5">
                        {chunks.map((c, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-ink border border-line text-xs">
                            <span className="font-medium text-fg break-words min-w-0 flex-1">{idx + 1}. {c.concept || c.topic || `Topic ${idx + 1}`}</span>
                            <span className="text-[10px] text-muted font-mono shrink-0 whitespace-nowrap">02:30</span>
                          </div>
                        ))}
                      </div>
                    ) : rawChunkCount > 0 ? (
                      <div className="p-3 rounded-lg bg-ink border border-line text-xs space-y-1">
                        <div className="flex justify-between font-bold text-fg">
                          <span>AI Curriculum Active</span>
                          <span className="text-muted text-[10px]">{rawChunkCount} Vector Chunks</span>
                        </div>
                        <p className="text-[11px] text-muted">Knowledge vectors indexed and ready for interactive learning and assessment.</p>
                      </div>
                    ) : (
                      <p className="text-xs text-muted italic">Curriculum is being prepared. Knowledge vectors and lessons will appear automatically once document processing completes.</p>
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

