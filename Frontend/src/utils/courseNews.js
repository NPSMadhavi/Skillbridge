const VIDEOS_ENDED = ['NOT_STARTED', 'COMPLETED', 'FAILED', 'CANCELLED']

/** What the admin has to know about a course to tell when its lessons or videos are finished. */
export const courseState = (course) => {
  const videos = course.curriculum?.videoGeneration
  return {
    writing: course.isAiGenerating || course.processingStatus === 'PROCESSING',
    makingVideos: Boolean(videos?.status) && !VIDEOS_ENDED.includes(videos.status),
  }
}

/** Messages for what finished since the last look: before maps course id -> courseState. */
export const courseNews = (before, courses) => courses.flatMap((course) => {
  const was = before.get(course.id)
  const now = courseState(course)
  const videos = course.curriculum?.videoGeneration
  const news = []
  if (was?.writing && !now.writing) {
    const count = course.lessonsCount || course.lessons?.length || 0
    news.push(course.processingStatus === 'FAILED'
      ? { type: 'error', text: `"${course.title}" could not be turned into lessons. Please upload the file again.` }
      : { type: 'success', text: `"${course.title}" is ready: ${count} lesson${count === 1 ? '' : 's'} created successfully.` })
  }
  if (was?.makingVideos && !now.makingVideos) {
    if (videos?.status === 'FAILED') news.push({ type: 'error', text: `The lesson videos of "${course.title}" could not be made.` })
    else if (videos?.status === 'COMPLETED' && videos.failedCount) news.push({ type: 'warning', text: `The lesson videos of "${course.title}" are finished, but ${videos.failedCount} could not be made. Open the course to try those again.` })
    else if (videos?.status === 'COMPLETED') news.push({ type: 'success', text: `All lesson videos of "${course.title}" are ready.` })
  }
  return news
})
