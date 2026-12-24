import { useMemo, useState, useEffect, useCallback } from 'react'
import { api } from '../services/api'
import { cleanUnsupportedWords } from '../utils/textCleaner'
import { getStudentUser } from '../utils/authSession'

const CourseBookIcon = ({ className = "h-5 w-5" }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" />
    <path d="M4.5 16.5h15" />
  </svg>
)

const DonutProgress = ({ percentage = 0 }) => {
  const cleanPct = Math.min(100, Math.max(0, Math.round(percentage) || 0));
  const radius = 45;
  const strokeWidth = 6.5;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (cleanPct / 100) * circumference;

  return (
    <div className="relative flex items-center justify-center h-28 w-28 sm:h-36 sm:w-36 short:h-28 short:w-28 flex-shrink-0">
      <svg className="h-full w-full transform -rotate-90" viewBox="0 0 110 110">
        <circle
          cx="55"
          cy="55"
          r={radius}
          stroke="var(--color-slate-200)"
          strokeWidth={strokeWidth}
          fill="transparent"
        />
        <circle
          cx="55"
          cy="55"
          r={radius}
          stroke="var(--color-orange)"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          fill="transparent"
          className="transition-all duration-700 ease-out"
        />
      </svg>
      <div className="absolute flex flex-col items-center justify-center text-center pointer-events-none">
        <span className="font-display font-bold text-xl sm:text-2xl text-navy leading-none tracking-tight">
          {cleanPct}%
        </span>
        <span className="text-xs font-medium text-slate-400 mt-1">Completed</span>
      </div>
    </div>
  )
}

const mapRagCourse = (dbCourse) => {
  if (!dbCourse) return null;
  if (dbCourse._isMapped && Array.isArray(dbCourse.lessons) && dbCourse.lessons.length > 0) {
    return dbCourse;
  }

  const curriculumData = typeof dbCourse.curriculum === 'string'
    ? JSON.parse(dbCourse.curriculum)
    : (dbCourse.curriculumData || (typeof dbCourse.curriculum === 'object' && !Array.isArray(dbCourse.curriculum) ? dbCourse.curriculum : {}));

  // Extract authentic original slides, pages, and visuals
  const slides = (Array.isArray(curriculumData.slides) && curriculumData.slides.length > 0)
    ? curriculumData.slides
    : (Array.isArray(dbCourse.slides) ? dbCourse.slides : []);

  const pages = (Array.isArray(curriculumData.pages) && curriculumData.pages.length > 0)
    ? curriculumData.pages
    : (Array.isArray(dbCourse.pages) ? dbCourse.pages : []);

  const visuals = (Array.isArray(curriculumData.visuals) && curriculumData.visuals.length > 0)
    ? curriculumData.visuals
    : (Array.isArray(dbCourse.visuals) ? dbCourse.visuals : []);

  const fileType = curriculumData.fileType || dbCourse.fileType || (dbCourse.fileName?.split('.').pop()?.toLowerCase()) || '';

  // Extract lessons from dbCourse.lessons, curriculumData.lessons, or synthesize from chunks / slides
  let lessons = [];
  if (Array.isArray(dbCourse.lessons) && dbCourse.lessons.length > 0) {
    lessons = dbCourse.lessons;
  } else if (Array.isArray(curriculumData.lessons) && curriculumData.lessons.length > 0) {
    lessons = curriculumData.lessons;
  } else if (Array.isArray(dbCourse.curriculumData?.lessons) && dbCourse.curriculumData.lessons.length > 0) {
    lessons = dbCourse.curriculumData.lessons;
  }

  const chunks = Array.isArray(dbCourse.chunks) ? dbCourse.chunks : [];
  if (lessons.length === 0 && chunks.length > 0) {
    lessons = chunks.map((c, idx) => ({
      id: idx + 1,
      title: cleanUnsupportedWords(c.concept || c.topic || `Concept ${idx + 1}`),
      moduleTitle: cleanUnsupportedWords(c.topic || dbCourse.title),
      chapterTitle: cleanUnsupportedWords(c.topic || dbCourse.title),
      sourceSlides: Array.isArray(c.sourceSlides) && c.sourceSlides.length > 0 ? c.sourceSlides : [c.sourcePage || idx + 1],
      duration: '02:30',
      status: idx === 0 ? 'active' : 'locked',
      explanation: c.chunkText || c.semanticSummary || '',
      bulletPoints: (Array.isArray(c.keyPoints) ? c.keyPoints : []).map(kp => cleanUnsupportedWords(kp))
    }));
  } else if (lessons.length === 0 && slides.length > 0) {
    lessons = slides.map((s, idx) => ({
      id: idx + 1,
      title: cleanUnsupportedWords(s.title || `Slide ${idx + 1}`),
      moduleTitle: `Slide Presentation`,
      chapterTitle: `Slide Presentation`,
      sourceSlides: [s.slideNumber || idx + 1],
      duration: '02:00',
      status: idx === 0 ? 'active' : 'locked',
      explanation: s.fullText || '',
      bulletPoints: (s.bulletPoints || []).map(bp => cleanUnsupportedWords(bp))
    }));
  } else if (lessons.length > 0) {
    lessons = lessons.map(l => ({
      ...l,
      title: cleanUnsupportedWords(l.title),
      moduleTitle: cleanUnsupportedWords(l.moduleTitle || l.chapterTitle, dbCourse.title),
      chapterTitle: cleanUnsupportedWords(l.chapterTitle || l.moduleTitle, dbCourse.title)
    }));
  }

  return {
    _isMapped: true,
    id: dbCourse.id,
    isCustom: true,
    title: cleanUnsupportedWords(dbCourse.title),
    instructor: 'ARIA AI Tutor',
    category: 'AI Custom Courses',
    level: 'Adaptive',
    students: 'Published',
    duration: 'Self-Paced',
    modules: curriculumData.curriculum?.length || Math.ceil(lessons.length / 4) || 1,
    price: 0,
    free: true,
    badge: 'AI Course',
    badgeTone: 'orange',
    image: 'linear-gradient(135deg, #1e3a8a 0%, #3b82f6 50%, #60a5fa 100%)',
    description: cleanUnsupportedWords(dbCourse.description || curriculumData.description || 'AI custom course generated from document.'),
    fileName: dbCourse.fileName,
    fileText: dbCourse.fileText,
    fileType,
    slides,
    pages,
    visuals,
    chunks,
    learning: curriculumData.learning || [],
    includes: curriculumData.includes || [],
    curriculum: Array.isArray(curriculumData.curriculum) ? curriculumData.curriculum : [],
    curriculumData,
    lessons,
    userProgress: dbCourse.userProgress || null
  };
};

function courseProgress(course, completedIds) {
  const lessons = course.lessons?.length ? course.lessons : (course.curriculum || []);
  const total = lessons.length || course.modules || 1;
  const done = new Set((completedIds || []).filter(id => id !== null && id !== undefined && String(id).trim() !== '').map(String));
  const isDone = l => done.has(String(l.id)) || Boolean(l.title && done.has(String(l.title)));
  const matched = lessons.filter(isDone).length;
  return {
    total,
    done: Math.min(matched || done.size, total),
    percent: Math.round((Math.min(matched || done.size, total) / total) * 100)
  };
}

const getCompletedLessonIdsForCourse = (courseId, userId) => {
  if (!courseId || !userId) return [];

  const possibleKeys = [
    `skillbridge_progress_${userId}_${courseId}`
  ];
  if (userId === 'guest') {
    possibleKeys.push(`skillbridge_progress_${courseId}`);
    possibleKeys.push(`skillbridge_progress_guest_${courseId}`);
  }

  for (const key of possibleKeys) {
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return Array.from(new Set(parsed.filter(id => id !== null && id !== undefined).map(String)));
        }
      }
    } catch (e) { }
  }

  return [];
};

const Home = ({ onOpenCourse, onPlayCourse }) => {
  const [ragCourses, setRagCourses] = useState([])
  const [selectedCourseId, setSelectedCourseId] = useState(null)
  const [userProgressMap, setUserProgressMap] = useState({})
  const [loading, setLoading] = useState(true)
  const loadingCourses = loading
  const [loadFailed, setLoadFailed] = useState(false)

  const user = useMemo(() => getStudentUser() || { fullName: 'Learner', role: 'STUDENT' }, [])

  const userId = useMemo(() => {
    return user?.id || user?.finNumber || user?.email || 'guest';
  }, [user]);

  const loadCourses = useCallback(() => {
    setLoading(true);
    api.getCourses()
      .then(res => {
        setLoadFailed(false);
        if (Array.isArray(res)) {
          const mapped = res.map(mapRagCourse);
          setRagCourses(mapped);

          // Restore last played course or pick active in-progress course
          try {
            const savedLastPlayed = localStorage.getItem(`skillbridge_last_played_${userId}`) || localStorage.getItem('skillbridge_last_played');
            if (savedLastPlayed && mapped.some(c => String(c.id) === String(savedLastPlayed))) {
              setSelectedCourseId(savedLastPlayed);
            } else if (mapped.length > 0) {
              const inProgress = mapped.find(c => {
                const completed = getCompletedLessonIdsForCourse(c.id, userId);
                const total = c.lessons?.length || c.modules || 1;
                return completed.length > 0 && completed.length < total;
              });
              if (inProgress) {
                setSelectedCourseId(inProgress.id);
              } else {
                const started = mapped.find(c => getCompletedLessonIdsForCourse(c.id, userId).length > 0);
                if (started) {
                  setSelectedCourseId(started.id);
                } else {
                  setSelectedCourseId(mapped[0].id);
                }
              }
            } else {
              setSelectedCourseId(null);
            }
          } catch (e) {
            setSelectedCourseId(mapped[0]?.id || null);
          }
        }
      })
      .catch(err => {
        console.error("Error fetching courses catalog:", err);
        setLoadFailed(true);
      })
      .finally(() => {
        setLoading(false);
      });
  }, [userId]);

  useEffect(() => {
    loadCourses();

    let lastFetch = Date.now();
    // Auto-refresh only when tab gains focus after at least 60 seconds of inactivity
    const handleFocus = () => {
      if (Date.now() - lastFetch > 60000) {
        lastFetch = Date.now();
        loadCourses();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetch > 60000) {
        lastFetch = Date.now();
        loadCourses();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadCourses]);

  const allAvailableCourses = useMemo(() => {
    return ragCourses;
  }, [ragCourses]);

  // Load progress directly from batch course query with fast local fallback (0 extra HTTP roundtrips)
  useEffect(() => {
    const initialMap = {};
    allAvailableCourses.forEach(c => {
      initialMap[c.id] = c.userProgress
        ? (c.userProgress.completedLessonIds || []).map(String)
        : getCompletedLessonIdsForCourse(c.id, userId);
    });
    setUserProgressMap(initialMap);
  }, [allAvailableCourses, userId]);

  // Compute dynamic progress statistics
  const stats = useMemo(() => {
    let totalModules = 0;
    let completedModulesCount = 0;
    let completedCourses = 0;
    let inProgressCourses = 0;

    allAvailableCourses.forEach(c => {
      const courseLessons = (Array.isArray(c.lessons) && c.lessons.length > 0)
        ? c.lessons
        : (Array.isArray(c.curriculum) && c.curriculum.length > 0 ? c.curriculum : []);
      const lessonsCount = courseLessons.length > 0 ? courseLessons.length : (c.modules || 1);
      totalModules += lessonsCount;

      const rawCompleted = userProgressMap[c.id] || [];
      const uniqueCompletedIds = new Set(
        (Array.isArray(rawCompleted) ? rawCompleted : [])
          .filter(id => id !== null && id !== undefined && String(id).trim() !== '')
          .map(String)
      );

      let courseDoneCount = 0;
      if (courseLessons.length > 0) {
        courseDoneCount = courseLessons.filter(l =>
          uniqueCompletedIds.has(String(l.id)) ||
          (l.title && uniqueCompletedIds.has(String(l.title)))
        ).length;
        if (courseDoneCount === 0 && uniqueCompletedIds.size > 0) {
          courseDoneCount = Math.min(uniqueCompletedIds.size, lessonsCount);
        }
      } else {
        courseDoneCount = Math.min(uniqueCompletedIds.size, lessonsCount);
      }

      // Safeguard: courseDoneCount cannot exceed total lessons for this course
      courseDoneCount = Math.min(courseDoneCount, lessonsCount);
      completedModulesCount += courseDoneCount;

      if (courseDoneCount >= lessonsCount && lessonsCount > 0) {
        completedCourses += 1;
      } else if (courseDoneCount > 0) {
        inProgressCourses += 1;
      }
    });

    const overallProgress = totalModules > 0
      ? Math.min(100, Math.max(0, Math.round((completedModulesCount / totalModules) * 100)))
      : 0;

    return {
      totalModules,
      completedModulesCount,
      completedCourses,
      inProgressCourses,
      overallProgress
    };
  }, [allAvailableCourses, userProgressMap]);

  const formattedDate = useMemo(() => {
    return new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  }, []);

  const activeCourseObj = useMemo(() => {
    if (selectedCourseId) {
      const found = allAvailableCourses.find(c => String(c.id) === String(selectedCourseId));
      if (found) return found;
    }

    // Try finding an in-progress course first
    const inProgress = allAvailableCourses.find(c => {
      const completed = userProgressMap[c.id] || [];
      const total = c.lessons?.length || c.modules || 1;
      return completed.length > 0 && completed.length < total;
    });
    if (inProgress) return inProgress;

    // Or any started course
    const started = allAvailableCourses.find(c => (userProgressMap[c.id] || []).length > 0);
    if (started) return started;

    return allAvailableCourses[0] || null;
  }, [selectedCourseId, allAvailableCourses, userProgressMap])

  const activeCourseRaw = userProgressMap[activeCourseObj?.id] || [];
  const activeCourseLessons = activeCourseObj?.lessons || [];
  const activeCourseTotalLessons = activeCourseLessons.length > 0
    ? activeCourseLessons.length
    : (activeCourseObj?.modules || 1);

  const activeCourseCompletedCount = useMemo(() => {
    const uniqueIds = new Set(activeCourseRaw.filter(id => id !== null && id !== undefined).map(String));
    if (activeCourseLessons.length > 0) {
      const matched = activeCourseLessons.filter(l => uniqueIds.has(String(l.id)) || (l.title && uniqueIds.has(String(l.title)))).length;
      return matched > 0 ? matched : Math.min(uniqueIds.size, activeCourseTotalLessons);
    }
    return Math.min(uniqueIds.size, activeCourseTotalLessons);
  }, [activeCourseRaw, activeCourseLessons, activeCourseTotalLessons]);

  const activeCourseProgressPct = activeCourseTotalLessons > 0
    ? Math.min(100, Math.round((activeCourseCompletedCount / activeCourseTotalLessons) * 100))
    : 0;

  const displayCourses = useMemo(() => {
    return ragCourses;
  }, [ragCourses]);

  return (
    <div className="w-full shrink-0 lg:h-full lg:overflow-hidden flex flex-col px-4 sm:px-8 lg:px-10 py-4 lg:py-4.5 bg-ink text-navy">
      {/* Top Greeting Header */}
      <div className="shrink-0 mb-1.5 sm:mb-2">
        <h1 className="font-display text-lg sm:text-xl lg:text-2xl font-bold tracking-tight text-navy">
          Welcome back, {user.fullName || 'Learner'}
        </h1>
        <p className="text-xs text-slate-400 font-medium mt-0.5">
          {formattedDate}
        </p>
      </div>

      {/* 2-Column Main Dashboard Grid - Full Screen Coverage */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-4 lg:gap-6 items-stretch pb-0.5">

        {/* LEFT COLUMN: Continue Learning Banner + Your Learning Progress */}
        <div className="lg:col-span-6 flex flex-col gap-4 lg:h-full lg:min-h-0">

          {/* TOP BLUE CARD: Continue Learning */}
          <div
            style={{ background: 'linear-gradient(135deg, var(--color-navy) 0%, var(--color-navy-mid) 100%)' }}
            className="rounded-2xl p-5 lg:p-6 short:p-4 text-white flex justify-between items-center relative overflow-hidden min-h-64 lg:min-h-0 lg:flex-[1.25]"
          >
            <div className="flex flex-col justify-between self-stretch z-20 w-[58%] sm:w-1/2">
              <span className="text-sm font-semibold text-blue-100">
                Continue learning
              </span>

              <div className="my-auto py-1">
                <h3 className="font-display text-xl sm:text-2xl lg:text-[26px] font-bold tracking-tight text-white leading-tight line-clamp-3 short:line-clamp-2 short:text-xl">
                  {activeCourseObj ? activeCourseObj.title : 'No course yet'}
                </h3>
                <p className="text-xs text-blue-100/90 font-medium mt-1">
                  {activeCourseObj
                    ? `${activeCourseCompletedCount} of ${activeCourseTotalLessons} lessons done`
                    : 'Your administrator will assign one'}
                </p>
              </div>

              <div className="w-full my-1">
                <div className="w-full bg-white/20 h-2 rounded-full overflow-hidden mb-1.5">
                  <div
                    className="bg-orange h-full rounded-full transition-all duration-500"
                    style={{ width: `${activeCourseProgressPct}%` }}
                  />
                </div>
                <span className="text-xs font-bold text-blue-100">
                  {`${activeCourseProgressPct}% complete`}
                </span>
              </div>

              {activeCourseObj ? (
                <button
                  type="button"
                  onClick={() => onPlayCourse?.(activeCourseObj)}
                  className="mt-2 short:mt-1 inline-flex items-center gap-2 rounded-xl bg-orange px-5 py-2.5 short:py-2 text-sm font-bold text-navy hover:bg-orange-hot transition cursor-pointer border-0 w-fit"
                >
                  {activeCourseProgressPct === 100 ? 'Review course' : activeCourseCompletedCount > 0 ? 'Continue' : 'Start course'}
                </button>
              ) : null}
            </div>

            {/* 3D Engineer Avatar Illustration */}
            <div className="absolute right-[-110px] bottom-0 h-full pointer-events-none z-10 flex items-end">
              <img
                src="/avatar.png"
                alt="Learning Avatar"
                className="h-[100%] w-auto max-w-none"
              />
            </div>
          </div>

          {/* BOTTOM WHITE CARD: Your learning progress */}
          <div className="bg-white rounded-2xl p-4 lg:p-5 short:p-3 border border-slate-200/70 flex flex-col justify-between lg:flex-1 lg:min-h-0">
            <h3 className="font-display text-xs sm:text-sm font-semibold text-navy tracking-tight mb-1">
              Your learning progress
            </h3>

            <div className="flex items-center gap-4 lg:gap-6 my-auto">
              {/* Left: Donut Progress Ring */}
              <div className="shrink-0 scale-95 lg:scale-100 origin-center">
                <DonutProgress percentage={stats.overallProgress} />
              </div>

              {/* Right: Top Motivation Text + Bottom Horizontal 3 Stats Row */}
              <div className="flex flex-col justify-center gap-2.5 sm:gap-3 flex-1 min-w-0">
                {/* Top Motivation Text */}
                <div>
                  <h4 className="font-display text-base sm:text-lg lg:text-xl font-bold text-navy tracking-tight leading-snug">
                    {stats.overallProgress > 0 ? "You're doing great" : displayCourses.length > 0 ? "Ready to start?" : "Welcome to SkillBridge"}
                  </h4>
                  <p className="text-xs text-slate-400 font-normal mt-0.5 leading-snug">
                    {stats.overallProgress > 0
                      ? "Keep going, one lesson at a time"
                      : displayCourses.length > 0
                        ? "Start your lessons and track your progress"
                        : "Your assigned courses will appear here"}
                  </p>
                </div>

                {/* Bottom: 3 Stats Badges in Horizontal Row */}
                <div className="flex items-center justify-between gap-2 pt-1 w-full min-w-0">
                  {/* Total Modules */}
                  <div className="flex items-center gap-2">
                    <div className="hidden h-8 w-8 rounded-xl bg-slate-100 text-navy sm:flex items-center justify-center flex-shrink-0">
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-sm font-bold font-display text-navy leading-none">{stats.totalModules}</p>
                      <p className="text-xs text-slate-400 font-medium mt-0.5">Lessons</p>
                    </div>
                  </div>

                  {/* Vertical Divider 1 */}
                  <div className="w-[1px] h-6 bg-slate-100 flex-shrink-0" />

                  {/* Completed */}
                  <div className="flex items-center gap-2">
                    <div className="hidden h-8 w-8 rounded-xl bg-slate-100 text-navy sm:flex items-center justify-center flex-shrink-0">
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-sm font-bold font-display text-navy leading-none">{stats.completedCourses}</p>
                      <p className="text-xs text-slate-400 font-medium mt-0.5">Courses done</p>
                    </div>
                  </div>

                  {/* Vertical Divider 2 */}
                  <div className="w-[1px] h-6 bg-slate-100 flex-shrink-0" />

                  {/* In Progress */}
                  <div className="flex items-center gap-2">
                    <div className="hidden h-8 w-8 rounded-xl bg-slate-100 text-navy sm:flex items-center justify-center flex-shrink-0">
                      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-sm font-bold font-display text-navy leading-none">{stats.inProgressCourses}</p>
                      <p className="text-xs text-slate-400 font-medium mt-0.5">In progress</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: Full Height My courses Card */}
        <div className="lg:col-span-6 bg-white rounded-2xl p-4 lg:p-5 border border-slate-200/70 flex flex-col lg:h-full lg:min-h-0 lg:overflow-hidden">
          <div className="flex items-center justify-between mb-2.5 flex-shrink-0">
            <h3 className="font-display text-base sm:text-lg font-bold text-navy tracking-tight">
              My courses
            </h3>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={loadCourses}
                disabled={loadingCourses}
                title="Refresh my courses"
                aria-label="Refresh my courses"
                className="cursor-pointer p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition disabled:opacity-50"
              >
                <svg className={`h-3.5 w-3.5 ${loadingCourses ? 'animate-spin text-orange-700' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
              </button>
              <span className="text-xs text-slate-400 font-medium">
                {displayCourses.length} course{displayCourses.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>

          <div className="flex-1 min-h-0 flex flex-col divide-y divide-slate-100/80 overflow-y-auto pr-1">
            {displayCourses.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-slate-400 my-auto">
                <CourseBookIcon className="mb-3 h-9 w-9 text-slate-300" />
                <p className="text-xs font-semibold text-slate-600">{loadingCourses ? 'Loading your courses…' : loadFailed ? 'Your courses could not be loaded' : 'No courses yet'}</p>
                <p className="text-xs text-slate-400 mt-1 max-w-xs">
                  {loadFailed ? 'Check your internet connection, then try again.' : 'Your administrator will assign your first course. It will show up here.'}
                </p>
                <button
                  type="button"
                  onClick={loadCourses}
                  className="mt-3 cursor-pointer inline-flex items-center gap-1.5 rounded-lg bg-orange-50 hover:bg-orange-100 px-3 py-1.5 text-xs font-bold text-orange-700 transition border border-orange-200"
                >
                  <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span>{loadFailed ? 'Try again' : 'Check again'}</span>
                </button>
              </div>
            ) : (
              displayCourses.map((c) => {
                const { done, total, percent } = courseProgress(c, userProgressMap[c.id]);
                const isCompleted = done >= total;

                return (
                  <div key={c.id} className="py-3.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className={`h-11 w-11 rounded-xl flex items-center justify-center flex-shrink-0 ${isCompleted ? 'bg-ok/10 text-ok' : 'bg-navy text-white'}`}>
                        <CourseBookIcon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h4 className="font-display text-sm font-bold text-navy line-clamp-2">{c.title}</h4>
                        <div className="mt-1.5 flex items-center gap-2.5 whitespace-nowrap text-xs text-slate-500">
                          <span className="h-1.5 w-12 sm:w-20 shrink-0 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">
                            <span className={`block h-full rounded-full ${isCompleted ? 'bg-ok' : 'bg-orange'}`} style={{ width: `${percent}%` }} />
                          </span>
                          {done} of {total} lessons
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onPlayCourse?.(c)}
                      className={`h-10 w-24 sm:w-28 shrink-0 cursor-pointer rounded-xl text-sm font-bold transition ${done > 0 && !isCompleted
                        ? 'border-0 bg-orange text-navy hover:bg-orange-hot'
                        : 'border border-slate-300 bg-white text-navy hover:bg-slate-100'}`}
                    >
                      {isCompleted ? 'Review' : done > 0 ? 'Continue' : 'Start'}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

      </div>
    </div>
  )
}

export default Home