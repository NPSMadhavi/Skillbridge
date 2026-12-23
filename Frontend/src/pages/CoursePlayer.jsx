import { useMemo, useState, useEffect, useRef } from 'react'
import { api } from '../services/api'
import VoiceTutorManager, { TutorState, containsStrictWakeWord, containsWakeWord, extractQuestionFromWakeWord, isNoiseOrHallucination, isDanglingFragment } from '../services/voiceTutorService'
import logo from '../assets/SkillBridge_AI.png'
import { persistLanguageSelection, readStoredLanguageCode, textMatchesLanguage } from '../utils/language'
import { cleanUnsupportedWords, cleanForSpeech as cleanSpeechUtil, stripSlidePlaceholders } from '../utils/textCleaner'
import { buildTeacherLectureSentences } from '../utils/teacherNarrator'
import { getStudentUser } from '../utils/authSession'
import { nextPartQuestion, soundsLike } from '../utils/lessonVideo'
import LipSyncAvatar from '../components/avatar/LipSyncAvatar'
import { VideoCheckOverlay } from '../components/player/LiveClassStage'

const CourseBookIcon = ({ className = "h-5 w-5" }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" />
    <path d="M4.5 16.5h15" />
  </svg>
)

const LANGUAGES = [
  { value: 'en', label: 'English', code: 'EN', native: 'English' },
  { value: 'zh', label: 'Chinese (中文)', code: 'ZH', native: '中文' },
  { value: 'ms', label: 'Malay (Bahasa Melayu)', code: 'MS', native: 'Bahasa Melayu' },
  { value: 'ta', label: 'Tamil (தமிழ்)', code: 'TA', native: 'தமிழ்' },
  { value: 'bn', label: 'Bangla (বাংলা)', code: 'BN', native: 'বাংলা' },
  { value: 'te', label: 'Telugu (తెలుగు)', code: 'TE', native: 'తెలుగు' },
  { value: 'hi', label: 'Hindi (हिन्दी)', code: 'HI', native: 'हिन्दी' },
];

const SPEECH_LANGUAGES = {
  en: 'en-US',
  zh: 'zh-CN',
  ms: 'ms-MY',
  ta: 'ta-IN',
  bn: 'bn-BD',
  te: 'te-IN',
  hi: 'hi-IN',
};

const GREETINGS = {
  en: "Hello! I am ARIA, your personal AI tutor. Ask me any question about this lesson and I will explain it for you!",
  zh: "你好！我是 ARIA，你的个人 AI 导师。你可以问我关于本课的任何问题，我会为你解答！",
  ms: "Hai! Saya ARIA, tutor AI peribadi anda. Tanya saya sebarang soalan tentang pelajaran ini dan saya akan menerangkannya untuk anda!",
  ta: "வணக்கம்! நான் ARIA, உங்கள் தனிப்பட்ட AI ஆசிரியர். இந்த பாடம் குறித்த எந்த கேள்வியையும் என்னிடம் கேளுங்கள், நான் உங்களுக்கு விளக்குகிறேன்!",
  bn: "হ্যালো! আমি ARIA, আপনার ব্যক্তিগত AI টিউটর। এই পাঠ সম্পর্কে যে কোনো প্রশ্ন আমাকে জিজ্ঞাসা করুন, আমি আপনাকে বুঝিয়ে দেব!",
  te: "నమస్కారం! నేను ARIA, మీ వ్యక్తిగత AI ట్యూటర్. ఈ పాఠం గురించి ఏ ప్రశ్నైనా నన్ను అడగండి, నేను మీకు వివరిస్తాను!",
  hi: "नमस्ते! मैं ARIA हूँ, आपकी व्यक्तिगत AI शिक्षक। इस पाठ के बारे में कोई भी प्रश्न पूछें, मैं आपको समझाऊँगी!",
};

const normalizeLanguageCode = (pref) => {
  if (!pref) return null;
  const l = String(pref).toLowerCase().trim();
  if (l === 'zh' || l.includes('chinese') || l.includes('中文') || l === 'cn') return 'zh';
  if (l === 'ms' || l.includes('malay') || l.includes('melayu') || l === 'my') return 'ms';
  if (l === 'ta' || l.includes('tamil') || l.includes('தமிழ்')) return 'ta';
  if (l === 'bn' || l.includes('bangla') || l.includes('bengali') || l.includes('বাংলা') || l === 'bd') return 'bn';
  if (l === 'te' || l.includes('telugu') || l.includes('తెలుగు')) return 'te';
  if (l === 'hi' || l.includes('hindi') || l.includes('हिन्दी')) return 'hi';
  if (l === 'en' || l.includes('english')) return 'en';
  return null;
};

// A part's question waits this long for an answer, then the video goes on by itself.
const CHECK_QUESTION_WAIT_SEC = 15;
const MAX_COUNTDOWN_HOLD_SEC = 20;

// In-memory instant client cache for lesson explanations (Key: `${courseId}_${lessonId}_${langCode}`)
const lessonExplanationClientCache = new Map();
// Lesson beats (live animated class) per lesson+language, kept next to the explanation cache.
const lessonBeatsClientCache = new Map();

const normalizeForCompare = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Live class: turn lesson beats into the spoken sentence list plus, for each sentence, which
 * beat it belongs to, its position in the beat, and whether it is the beat's check question.
 */
function buildBeatLecture(beats) {
  const items = [];
  (beats || []).forEach((beat, beatIdx) => {
    const narration = String(beat?.spoken_narration || '').trim();
    const question = String(beat?.check_question || '').trim();
    const parts = narration.split(/[\r\n]+|(?<=[.!?।。！？])\s+/).map(t => t.trim()).filter(t => t.length > 2);
    if (question && parts.length && normalizeForCompare(parts[parts.length - 1]) === normalizeForCompare(question)) {
      parts.pop();
    }
    parts.forEach((text, pos) => items.push({ text, beatIdx, pos, count: parts.length, isCheck: false }));
    if (question) items.push({ text: question, beatIdx, pos: parts.length, count: parts.length, isCheck: true });
  });
  return items;
}
// Audio/Utterance cache pool for pre-warmed concepts (Key: `${courseId}_${lessonId}_${conceptIndex}`)
const ttsUtterancePool = new Map();

export const haltAllSkillBridgeAudio = () => {
  try {
    if (window._skillbridgeCurrentAudio) {
      const audio = window._skillbridgeCurrentAudio;
      audio.onended = null;
      audio.onerror = null;
      audio.onplay = null;
      audio.onpause = null;
      audio.ontimeupdate = null;
      audio.pause();
      audio.currentTime = 0;
      audio.src = '';
      window._skillbridgeCurrentAudio = null;
    }
  } catch (e) { }

  if (window._skillbridgeResumeInterval) {
    clearInterval(window._skillbridgeResumeInterval);
    window._skillbridgeResumeInterval = null;
  }

  try {
    if (window._skillbridgeCurrentUtterance) {
      window._skillbridgeCurrentUtterance.onstart = null;
      window._skillbridgeCurrentUtterance.onend = null;
      window._skillbridgeCurrentUtterance.onerror = null;
      window._skillbridgeCurrentUtterance.onpause = null;
      window._skillbridgeCurrentUtterance.onresume = null;
      window._skillbridgeCurrentUtterance = null;
    }
    if (window._skillbridgeCurrentAudio) {
      try {
        window._skillbridgeCurrentAudio.onplay = null;
        window._skillbridgeCurrentAudio.ontimeupdate = null;
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio.src = '';
      } catch (_) {}
      window._skillbridgeCurrentAudio = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
  } catch (e) { }
};

const CoursePlayer = ({
  course,
  initialCompletedLessonId,
  initialAutoPlayNext,
  initialNextLessonId,
  onExit,
  onAssessment
}) => {
  const user = useMemo(() => getStudentUser() || { fullName: 'Learner', role: 'STUDENT' }, [])

  const userId = useMemo(() => {
    return user?.id || user?.finNumber || user?.email || 'guest';
  }, [user]);

  const [dropdownOpen, setDropdownOpen] = useState(false)
  const dropdownRef = useRef(null)
  const [pipelineState, setPipelineState] = useState('PREPARING') // 'PREPARING' | 'READY' | 'PLAYING'

  // Pre-warm browser Web Speech synthesis voices on component mount
  useEffect(() => {
    window.speechSynthesis?.getVoices()
  }, [])

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Universal component unmount cleanup to guarantee zero background audio or speech synthesis and save playback
  useEffect(() => {
    isMountedRef.current = true;

    const handlePopState = () => {
      isMountedRef.current = false;
      playingRef.current = false;
      isAriaSpeakingRef.current = false;
      isAnsweringRef.current = false;
      wasLecturePlayingRef.current = false;
      if (utteranceRef.current) {
        utteranceRef.current.onstart = null;
        utteranceRef.current.onend = null;
        utteranceRef.current.onerror = null;
        utteranceRef.current = null;
      }
      haltAllSkillBridgeAudio();
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pagehide', handlePopState);
    window.addEventListener('beforeunload', handlePopState);

    return () => {
      isMountedRef.current = false;
      playingRef.current = false;
      isAriaSpeakingRef.current = false;
      isAnsweringRef.current = false;
      wasLecturePlayingRef.current = false;

      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pagehide', handlePopState);
      window.removeEventListener('beforeunload', handlePopState);

      if (utteranceRef.current) {
        utteranceRef.current.onstart = null;
        utteranceRef.current.onend = null;
        utteranceRef.current.onerror = null;
        utteranceRef.current = null;
      }

      haltAllSkillBridgeAudio();
      if (followUpTimerRef.current) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
      if (awakeTimerRef.current) {
        clearTimeout(awakeTimerRef.current);
        awakeTimerRef.current = null;
      }

      if (voiceManagerRef.current) {
        try {
          voiceManagerRef.current.destroy();
        } catch (e) { }
        voiceManagerRef.current = null;
      }

      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        try { mediaRecorderRef.current.stop(); } catch (e) { }
        mediaRecorderRef.current = null;
      }

      if (micStreamRef.current) {
        try {
          micStreamRef.current.getTracks().forEach(t => t.stop());
        } catch (e) { }
        micStreamRef.current = null;
      }

      if (activeLessonRef.current?.id && (currentSentenceIdxRef.current > 0 || elapsedSecondsRef.current > 0)) {
        try {
          const uId = user?.id || user?.finNumber || user?.email || 'guest';
          const pbKey = `skillbridge_playback_${uId}_${course?.id}`;
          const raw = localStorage.getItem(pbKey);
          const data = raw ? JSON.parse(raw) : { lastActiveLessonId: activeLessonRef.current.id, lessons: {} };
          if (!data.lessons) data.lessons = {};
          data.lastActiveLessonId = activeLessonRef.current.id;
          data.lessons[String(activeLessonRef.current.id)] = {
            sentenceIdx: Math.max(0, currentSentenceIdxRef.current || 0),
            elapsedSeconds: Math.max(0, elapsedSecondsRef.current || 0),
            updatedAt: Date.now()
          };
          localStorage.setItem(pbKey, JSON.stringify(data));
        } catch (e) { }
      }
    };
  }, [course?.id, user]);

  // Selected teaching language: explicit choice (survives refresh), then profile default
  const [selectedLanguageCode, setSelectedLanguageCode] = useState(() => {
    try {
      const stored = readStoredLanguageCode()
      if (stored) return stored

      const userRaw = sessionStorage.getItem('skillbridge_user')
      if (userRaw) {
        const u = JSON.parse(userRaw)?.user
        const code = normalizeLanguageCode(u?.preferredLanguage || u?.preferLanguage)
        if (code) return code
      }
    } catch (e) { }
    return 'en'
  })

  const currentLangObj = useMemo(() => {
    return LANGUAGES.find(l => l.value === selectedLanguageCode) || LANGUAGES[0]
  }, [selectedLanguageCode])

  const preferredLanguage = currentLangObj.label
  const preferredVoiceLangCode = currentLangObj.value
  const speechRecognitionLang = SPEECH_LANGUAGES[selectedLanguageCode] || 'en-US'

  const explanationRequest = useRef(0)
  const pendingLangRatioRef = useRef(null)
  const [retryCount, setRetryCount] = useState(0)
  const [explanationError, setExplanationError] = useState(false)

  const handleLanguageChange = (newLangCode) => {
    const langObj = LANGUAGES.find(l => l.value === newLangCode) || LANGUAGES[0]
    if (langObj.value === selectedLanguageCode) return
    explanationRequest.current++

    // Preserve logical playback position across language switches
    const totalPrev = Array.isArray(sentences) && sentences.length > 0 ? sentences.length : 1
    pendingLangRatioRef.current = {
      lessonId: activeLessonId,
      ratio: Math.min(1, Math.max(0, (currentSentenceIdxRef.current || 0) / totalPrev)),
      elapsed: elapsedSecondsRef.current || 0,
    }

    setSelectedLanguageCode(langObj.value)
    ttsUtterancePool.clear()
    persistLanguageSelection(langObj.value)

    // Halt stale audio playback immediately without clearing the visible lesson or resetting position
    playingRef.current = false;
    setPlaying(false);
    setIsAriaSpeaking(false);
    isAriaSpeakingRef.current = false;
    setActiveSpokenWord('');

    if (speechTimeoutRef.current) {
      clearTimeout(speechTimeoutRef.current);
      speechTimeoutRef.current = null;
    }
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }

    try {
      if (window._skillbridgeCurrentAudio) {
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.onplay = null;
        window._skillbridgeCurrentAudio.ontimeupdate = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio.src = '';
        window._skillbridgeCurrentAudio = null;
      }
      window.speechSynthesis.cancel();
      preloadedAudioMap.current.clear();
    } catch (e) { }
    setExplanationError(false)

    setChatMessages((prev) => {
      if (prev.length <= 1) {
        return [{ sender: 'aria', text: GREETINGS[langObj.value] || GREETINGS.en }]
      }
      return prev
    })
  }

  // Save last played course ID
  useEffect(() => {
    if (course?.id) {
      try {
        const userId = user?.id || user?.finNumber || user?.email || 'guest';
        localStorage.setItem(`skillbridge_last_played_${userId}`, String(course.id));
        localStorage.setItem('skillbridge_last_played', String(course.id));
      } catch (e) { }
    }
  }, [course?.id, user]);

  const userInitials = useMemo(() => {
    if (!user.fullName) return 'JL'
    const parts = user.fullName.trim().split(' ')
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase()
    }
    return user.fullName.substring(0, 2).toUpperCase()
  }, [user])

  const storageKey = useMemo(() => {
    return `skillbridge_progress_${userId}_${course?.id}`
  }, [course?.id, userId])

  const playbackStorageKey = useMemo(() => {
    return `skillbridge_playback_${userId}_${course?.id}`
  }, [course?.id, userId])

  const getSavedPlayback = (lessonId) => {
    if (!lessonId) return null;
    try {
      const raw = localStorage.getItem(playbackStorageKey);
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data?.lessons?.[String(lessonId)] || data?.lessons?.[Number(lessonId)] || null;
    } catch (e) {
      return null;
    }
  };

  const saveLessonPlayback = (lessonId, sentenceIdx, elapsedSec) => {
    if (!lessonId || !course?.id) return;
    try {
      const raw = localStorage.getItem(playbackStorageKey);
      const data = raw ? JSON.parse(raw) : { lastActiveLessonId: lessonId, lessons: {} };
      if (!data.lessons) data.lessons = {};
      data.lastActiveLessonId = lessonId;
      data.lessons[String(lessonId)] = {
        sentenceIdx: Math.max(0, sentenceIdx || 0),
        elapsedSeconds: Math.max(0, elapsedSec || 0),
        currentSlide: currentPageNum || 1,
        updatedAt: Date.now()
      };
      localStorage.setItem(playbackStorageKey, JSON.stringify(data));
    } catch (e) { }
  };

  const clearLessonPlayback = (lessonId) => {
    if (!lessonId || !course?.id) return;
    try {
      const raw = localStorage.getItem(playbackStorageKey);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.lessons) {
        delete data.lessons[String(lessonId)];
        delete data.lessons[Number(lessonId)];
        localStorage.setItem(playbackStorageKey, JSON.stringify(data));
      }
    } catch (e) { }
  };

  const [completedLessons, setCompletedLessons] = useState(() => {
    const init = {}
    if (initialCompletedLessonId) {
      init[initialCompletedLessonId] = true
      init[String(initialCompletedLessonId)] = true
    }
    if (course?.lessons) {
      course.lessons.forEach(l => {
        if (l.status === 'done') {
          init[l.id] = true
          init[String(l.id)] = true
        }
      })
    }
    try {
      const saved = localStorage.getItem(storageKey)
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) {
          parsed.forEach(id => {
            if (id !== null && id !== undefined) {
              init[id] = true
              init[String(id)] = true
            }
          })
        }
      }
    } catch (e) {
      console.warn('Failed to parse localStorage course progress:', e)
    }
    return init
  })

  const isLessonDone = (lessonId) => {
    if (!lessonId) return false
    return Boolean(
      completedLessons[lessonId] ||
      completedLessons[String(lessonId)] ||
      (!isNaN(lessonId) && completedLessons[Number(lessonId)])
    )
  }

  const markLessonCompleted = (lessonId) => {
    if (!lessonId) return
    clearLessonPlayback(lessonId)
    setCompletedLessons(prev => {
      const updated = {
        ...prev,
        [lessonId]: true,
        [String(lessonId)]: true
      }
      if (!isNaN(lessonId)) {
        updated[Number(lessonId)] = true
      }
      const uniqueLessonIds = Array.from(new Set(Object.keys(updated).filter(k => updated[k]).map(String)))
      try {
        localStorage.setItem(storageKey, JSON.stringify(uniqueLessonIds))
      } catch (e) { }

      if (course?.id) {
        const lessonsCount = course.lessons?.length || (course.curriculum?.length || 1);
        const calcPct = Math.min(100, Math.max(0, Math.round((uniqueLessonIds.length / lessonsCount) * 100)));
        const isDone = uniqueLessonIds.length >= lessonsCount;
        api.saveCourseProgress(course.id, {
          completedLessonId: String(lessonId),
          completedLessonIds: uniqueLessonIds,
          progress: calcPct,
          completed: isDone
        }).catch(err => console.warn('Failed to save course progress to DB:', err.message))
      }
      return updated
    })
  }

  const [activeLessonId, setActiveLessonId] = useState(() => {
    if (initialAutoPlayNext && initialNextLessonId) {
      return initialNextLessonId
    }
    if (course?.lessons) {
      // 1. Check if there was a saved active lesson with progress from last session
      try {
        const savedPb = localStorage.getItem(`skillbridge_playback_${userId}_${course?.id}`);
        if (savedPb) {
          const pbData = JSON.parse(savedPb);
          if (pbData?.lastActiveLessonId && course.lessons.some(l => l.id === pbData.lastActiveLessonId)) {
            return pbData.lastActiveLessonId;
          }
        }
      } catch (e) { }

      const saved = localStorage.getItem(storageKey)
      let completedMap = {}
      try {
        if (saved) {
          const parsed = JSON.parse(saved)
          if (Array.isArray(parsed)) {
            parsed.forEach(id => {
              if (id !== null && id !== undefined) {
                completedMap[id] = true
                completedMap[String(id)] = true
              }
            })
          }
        }
      } catch (e) { }

      if (initialCompletedLessonId) {
        completedMap[initialCompletedLessonId] = true
        completedMap[String(initialCompletedLessonId)] = true
      }

      // Automatically select the first uncompleted lesson
      const firstUncompleted = course.lessons.find((lesson) => {
        return !completedMap[lesson.id] && !completedMap[String(lesson.id)] && lesson.status !== 'done'
      })
      if (firstUncompleted) return firstUncompleted.id
      return course.lessons.find((lesson) => lesson.status === 'active')?.id || course.lessons[0]?.id
    }
    return course?.lessons?.[0]?.id
  })

  // Fetch DB progress on mount and sync with local state
  useEffect(() => {
    if (course?.id) {
      api.getCourseProgress(course.id)
        .then(res => {
          if (res.completedLessonIds && Array.isArray(res.completedLessonIds)) {
            setCompletedLessons(prev => {
              const updated = { ...prev }
              res.completedLessonIds.forEach(id => {
                if (id !== null && id !== undefined) {
                  updated[id] = true
                  updated[String(id)] = true
                }
              })
              try {
                localStorage.setItem(storageKey, JSON.stringify(Object.keys(updated)))
              } catch (e) { }
              return updated
            })

            // If current active lesson is already completed and user didn't request a specific lesson, auto advance
            if (!initialAutoPlayNext && course?.lessons) {
              const completedSet = new Set(res.completedLessonIds.map(String))
              const nextUncompleted = course.lessons.find(l => !completedSet.has(String(l.id)) && l.status !== 'done')
              if (nextUncompleted && completedSet.has(String(activeLessonId))) {
                setActiveLessonId(nextUncompleted.id)
              }
            }
          }
        })
        .catch(err => {
          console.warn('Failed to fetch user course progress from DB:', err.message)
        })
    }
  }, [course?.id, storageKey])

  const [playing, setPlaying] = useState(Boolean(initialAutoPlayNext))
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const isManuallyPausedRef = useRef(false)
  const autoplayAttemptedRef = useRef(false)
  const [explanation, setExplanation] = useState('')
  const [lessonVisuals, setLessonVisuals] = useState([])
  const [enlargedVisual, setEnlargedVisual] = useState(null)
  const [loadingExplanation, setLoadingExplanation] = useState(false)
  const [loadingQuiz, setLoadingQuiz] = useState(false)

  // Teaching slide states
  const [currentSentenceIdx, setCurrentSentenceIdx] = useState(0)

  // Live animated class: beats of the current lesson, and the check question ARIA is waiting on
  const [lectureBeats, setLectureBeats] = useState(null)
  const [checkPending, setCheckPending] = useState(null)
  const checkPendingRef = useRef(null)
  const lectureBeatsRef = useRef(null)
  const sentenceMetaRef = useRef([])
  const liveClassActiveRef = useRef(false)

  // Universal Document Viewer States (PowerPoint / PDF Slides)
  const [currentPageNum, setCurrentPageNum] = useState(1)
  const [zoomLevel, setZoomLevel] = useState(1)
  const [fitToWidth, setFitToWidth] = useState(false)
  const [slideImageLoadError, setSlideImageLoadError] = useState(false)
  const [publishedVideos, setPublishedVideos] = useState([])
  const [videoPlaybackRate, setVideoPlaybackRate] = useState(1)
  const videoPlayerRef = useRef(null)
  const wasVideoPlayingRef = useRef(false)
  const [tutorGuidance, setTutorGuidance] = useState({
    keyPoints: [],
    safetyWarnings: [],
    transition: ''
  })

  // Keyboard navigation for presentation slides (ArrowLeft: previous slide, ArrowRight: next slide)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (['INPUT', 'TEXTAREA'].includes(e.target?.tagName)) return;
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        setCurrentPageNum(p => Math.max(1, p - 1));
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        setCurrentPageNum(p => (documentPages.length > 0 ? Math.min(documentPages.length, p + 1) : p + 1));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Chat states initialized with localized greeting
  const [chatMessages, setChatMessages] = useState(() => [
    { sender: 'aria', text: GREETINGS[selectedLanguageCode] || GREETINGS.en }
  ])
  const [chatInput, setChatInput] = useState('')
  const [chatLoading, setChatLoading] = useState(false)

  // Video / Slide player controls states
  const playerRef = useRef(null)
  const [muted, setMuted] = useState(false)
  const [showCC, setShowCC] = useState(true)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [chatCollapsed, setChatCollapsed] = useState(false)

  // Centralized Voice Tutor & Always-On Hands-Free states
  const [tutorVoiceState, setTutorVoiceState] = useState(TutorState.IDLE)
  const [interactionPhase, setInteractionPhase] = useState('IDLE') // IDLE | TEACHING | INTERRUPTED | LISTENING | TRANSCRIBING | THINKING | ANSWERING | RESUMING | COMPLETED
  const chatAbortControllerRef = useRef(null)
  const [recording, setRecording] = useState(false)
  const [mediaRecorder, setMediaRecorder] = useState(null)
  const [handsFreeVoice, setHandsFreeVoice] = useState(true)
  const [voiceStatusText, setVoiceStatusText] = useState('')
  const [isAriaSpeaking, setIsAriaSpeaking] = useState(false)
  const [aiTutorName, setAiTutorName] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('skillbridge_ai_settings') || sessionStorage.getItem('skillbridge_ai_settings') || '{}');
      if (saved.aiName) return saved.aiName;
      const admin = JSON.parse(sessionStorage.getItem('skillbridge_admin') || localStorage.getItem('skillbridge_admin') || '{}');
      if (admin.aiName) return admin.aiName;
      const user = JSON.parse(sessionStorage.getItem('skillbridge_user') || localStorage.getItem('skillbridge_user') || '{}');
      if (user.aiName) return user.aiName;
    } catch (_) {}
    return 'ARIA';
  })
  const [aiWakeWord, setAiWakeWord] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('skillbridge_ai_settings') || sessionStorage.getItem('skillbridge_ai_settings') || '{}');
      if (saved.wakeWord) return saved.wakeWord;
      const admin = JSON.parse(sessionStorage.getItem('skillbridge_admin') || localStorage.getItem('skillbridge_admin') || '{}');
      if (admin.wakeWord) return admin.wakeWord;
      const user = JSON.parse(sessionStorage.getItem('skillbridge_user') || localStorage.getItem('skillbridge_user') || '{}');
      if (user.wakeWord) return user.wakeWord;
    } catch (_) {}
    return 'Hey ARIA';
  })
  const [aiVoiceConfig, setAiVoiceConfig] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('skillbridge_ai_settings') || sessionStorage.getItem('skillbridge_ai_settings') || '{}');
      if (saved.aiVoiceGender || saved.gender) {
        const isM = (saved.aiVoiceGender || saved.gender || '').toLowerCase() === 'male';
        return {
          gender: isM ? 'male' : 'female',
          voiceName: saved.aiVoiceName || saved.voiceName || (isM ? 'en-US-ChristopherNeural' : 'en-US-JennyNeural'),
          rate: typeof saved.aiVoiceRate === 'number' ? saved.aiVoiceRate : 0.95,
          pitch: typeof saved.aiVoicePitch === 'number' ? saved.aiVoicePitch : 1.0
        };
      }
      const admin = JSON.parse(sessionStorage.getItem('skillbridge_admin') || localStorage.getItem('skillbridge_admin') || '{}');
      if (admin.aiVoiceGender) {
        const isM = admin.aiVoiceGender.toLowerCase() === 'male';
        return {
          gender: isM ? 'male' : 'female',
          voiceName: admin.aiVoiceName || (isM ? 'en-US-ChristopherNeural' : 'en-US-JennyNeural'),
          rate: typeof admin.aiVoiceRate === 'number' ? admin.aiVoiceRate : 0.95,
          pitch: typeof admin.aiVoicePitch === 'number' ? admin.aiVoicePitch : 1.0
        };
      }
      const user = JSON.parse(sessionStorage.getItem('skillbridge_user') || localStorage.getItem('skillbridge_user') || '{}');
      if (user.aiVoiceGender) {
        const isM = user.aiVoiceGender.toLowerCase() === 'male';
        return {
          gender: isM ? 'male' : 'female',
          voiceName: user.aiVoiceName || (isM ? 'en-US-ChristopherNeural' : 'en-US-JennyNeural'),
          rate: typeof user.aiVoiceRate === 'number' ? user.aiVoiceRate : 0.95,
          pitch: typeof user.aiVoicePitch === 'number' ? user.aiVoicePitch : 1.0
        };
      }
    } catch (_) {}
    return {
      gender: 'female',
      voiceName: 'en-US-JennyNeural',
      rate: 0.95,
      pitch: 1.0
    };
  })

  // Professional studio neural teacher acoustics: smooth, human-like voice with natural warmth
  const tutorRate = aiVoiceConfig.rate || 0.92
  const tutorPitch = typeof aiVoiceConfig.pitch === 'number' ? aiVoiceConfig.pitch : 1.0
  const preloadedAudioMap = useRef(new Map())
  const activeCourseIdRef = useRef(course?.id || '')
  if (course?.id && activeCourseIdRef.current !== course.id) {
    activeCourseIdRef.current = course.id;
  }

  // Dynamic Viseme Lip-Sync and Google Voice Pacing states
  const [activeSpokenWord, setActiveSpokenWord] = useState('')
  const [activeCharIndex, setActiveCharIndex] = useState(0)
  const speechTimeoutRef = useRef(null)
  const watchdogRef = useRef(null)

  // Live listener for real-time voice settings updates across tabs and AI Tutor Settings page
  useEffect(() => {
    const handleVoiceUpdate = (e) => {
      const data = e.detail;
      if (!data) return;
      if (data.aiName) setAiTutorName(data.aiName);
      if (data.wakeWord) setAiWakeWord(data.wakeWord);
      if (data.aiVoiceGender) {
        const isM = data.aiVoiceGender.toLowerCase() === 'male';
        setAiVoiceConfig({
          gender: isM ? 'male' : 'female',
          voiceName: data.aiVoiceName || (isM ? 'en-US-ChristopherNeural' : 'en-US-JennyNeural'),
          rate: typeof data.aiVoiceRate === 'number' ? data.aiVoiceRate : 0.95,
          pitch: typeof data.aiVoicePitch === 'number' ? data.aiVoicePitch : 1.0
        });
      }
      preloadedAudioMap.current.clear();
    };

    window.addEventListener('skillbridge_ai_settings_updated', handleVoiceUpdate);
    return () => window.removeEventListener('skillbridge_ai_settings_updated', handleVoiceUpdate);
  }, []);

  // Fetch company AI Tutor and custom wake word configuration
  useEffect(() => {
    let isMounted = true
    const tenantCode = course?.tenantCode || course?.tenant?.code || null
    api.getCompanyAiSettings(tenantCode).then((settings) => {
      if (isMounted && settings?.aiName) {
        setAiTutorName(settings.aiName)
        setAiWakeWord(settings.wakeWord || `Hey ${settings.aiName}`)
        if (settings.aiVoiceGender || settings.aiVoiceName || settings.aiVoiceRate) {
          const isMale = (settings.aiVoiceGender || '').toLowerCase() === 'male'
          setAiVoiceConfig({
            gender: isMale ? 'male' : 'female',
            voiceName: settings.aiVoiceName || (isMale ? 'en-US-ChristopherNeural' : 'en-US-JennyNeural'),
            rate: typeof settings.aiVoiceRate === 'number' ? settings.aiVoiceRate : 0.95,
            pitch: typeof settings.aiVoicePitch === 'number' ? settings.aiVoicePitch : (isMale ? 0.78 : 1.0)
          })
        }
        setChatMessages(prev => {
          if (prev.length === 1 && prev[0].sender === 'aria') {
            const template = GREETINGS[selectedLanguageCode] || GREETINGS.en
            return [{ sender: 'aria', text: template.replace(/ARIA/g, settings.aiName) }]
          }
          return prev
        })
      }
    }).catch(() => {})
    return () => { isMounted = false }
  }, [selectedLanguageCode, course?.id, course?.tenantCode])


  const requestPlayerFullscreen = () => {
    if (!playerRef.current) return
    if (document.fullscreenElement === playerRef.current) {
      setIsFullscreen(true)
      return
    }
    const doRequest = () => {
      const req = playerRef.current?.requestFullscreen || playerRef.current?.webkitRequestFullscreen
      if (!req) return
      Promise.resolve(req.call(playerRef.current))
        .then(() => setIsFullscreen(true))
        .catch(() => { })
    }

    if (document.fullscreenElement && document.fullscreenElement !== playerRef.current) {
      Promise.resolve(document.exitFullscreen?.())
        .then(() => setTimeout(doRequest, 50))
        .catch(() => doRequest())
    } else {
      doRequest()
    }
  }

  const toggleFullscreen = () => {
    if (!playerRef.current) return
    if (!document.fullscreenElement) {
      requestPlayerFullscreen()
    } else {
      document.exitFullscreen?.().then(() => setIsFullscreen(false)).catch(() => { })
    }
  }

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    document.addEventListener('webkitfullscreenchange', onFsChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      document.removeEventListener('webkitfullscreenchange', onFsChange)
    }
  }, [])

  useEffect(() => {
    if (playing) {
      setChatCollapsed(true)
    } else if (!isFullscreen) {
      setChatCollapsed(false)
    }
  }, [playing, isFullscreen])

  const voiceManagerRef = useRef(null)
  const wasPlayingRef = useRef(false)
  const wasLecturePlayingRef = useRef(false)
  const savedLecturePositionRef = useRef(0)
  const currentSentenceIdxRef = useRef(0)
  const inConversationModeRef = useRef(false)
  const followUpTimerRef = useRef(null)
  const isAnsweringRef = useRef(false)
  const isAriaSpeakingRef = useRef(false)
  const isAwakeRef = useRef(false)
  const awakeTimerRef = useRef(null)
  const handsFreeVoiceRef = useRef(true)
  const isMountedRef = useRef(true)
  const playingRef = useRef(Boolean(initialAutoPlayNext))
  const micStreamRef = useRef(null)

  // Scroll references for transcripts / chalkboard notes
  const activeSentenceRef = useRef(null)
  const notesScrollRef = useRef(null)

  // Auto-scroll transcripts smoothly as the teacher explains
  useEffect(() => {
    if (activeSentenceRef.current) {
      activeSentenceRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest'
      })
    } else if (notesScrollRef.current) {
      notesScrollRef.current.scrollTo({
        top: notesScrollRef.current.scrollHeight,
        behavior: 'smooth'
      })
    }
  }, [currentSentenceIdx])

  // Auto-scroll left sidebar curriculum list so recent played scrolls up and current playing is at the top
  const activeLessonListRef = useRef(null)
  useEffect(() => {
    const timer = setTimeout(() => {
      if (activeLessonListRef.current) {
        activeLessonListRef.current.scrollIntoView({
          behavior: 'smooth',
          block: 'start'
        })
      }
    }, 150)
    return () => clearTimeout(timer)
  }, [activeLessonId, course?.lessons])
  const audioContextRef = useRef(null)
  const analyserRef = useRef(null)
  const mediaRecorderRef = useRef(null)
  const audioChunksRef = useRef([])
  const vadStateRef = useRef('IDLE') // 'IDLE' | 'AWAKE' | 'RECORDING' | 'PROCESSING'
  const vadLoopIdRef = useRef(null)
  const recognitionRef = useRef(null)
  const lastSpeechTimeRef = useRef(0)
  const recordingStartTimeRef = useRef(0)
  const speechFramesCountRef = useRef(0)
  const manualRecordingRef = useRef(false)
  const activeLessonRef = useRef(null)
  const sentencesRef = useRef([])
  const isTranscribingRef = useRef(false)
  const chatMessagesRef = useRef(chatMessages)
  const lastProcessedTextRef = useRef('')
  const lastProcessedTimeRef = useRef(0)
  const chatEndRef = useRef(null)
  const chatInputRef = useRef(null)

  useEffect(() => {
    chatMessagesRef.current = chatMessages
  }, [chatMessages])

  // Auto-scroll chat to latest message
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [chatMessages, chatLoading])

  // Keep refs in sync with state
  useEffect(() => {
    handsFreeVoiceRef.current = handsFreeVoice
  }, [handsFreeVoice])

  useEffect(() => {
    isAriaSpeakingRef.current = isAriaSpeaking
  }, [isAriaSpeaking])

  useEffect(() => {
    playingRef.current = playing
    voiceManagerRef.current?.setLecturePlaying(playing)
  }, [playing])

  useEffect(() => {
    currentSentenceIdxRef.current = currentSentenceIdx
  }, [currentSentenceIdx])

  // Effect to handle auto-play next lesson when coming back from assessment
  useEffect(() => {
    if (initialCompletedLessonId) {
      markLessonCompleted(initialCompletedLessonId)
    }
    if (initialAutoPlayNext && initialNextLessonId) {
      setActiveLessonId(initialNextLessonId)
      setPlaying(true)
    }
  }, [initialCompletedLessonId, initialAutoPlayNext, initialNextLessonId])

  const selectVoiceForLanguage = (voices, langCode) => {
    if (!voices || voices.length === 0) return null
    const l = (langCode || 'en').toLowerCase()

    // 0. If company admin set a specific preferred voice name
    if (aiVoiceConfig?.voiceName) {
      const keyword = aiVoiceConfig.voiceName.toLowerCase().replace(/^en-us-/, '').replace(/neural$/, '')
      const explicit = voices.find(v => v.lang.toLowerCase().split('-')[0] === l && v.name.toLowerCase().includes(keyword))
      if (explicit) return explicit
    }

    // Exclude male voices when female is desired (ARIA is female AI tutor)
    const isDisallowed = (name) => {
      const n = (name || '').toLowerCase()
      const isMale = (aiVoiceConfig?.gender || '').toLowerCase() === 'male'
      if (isMale) {
        return n.includes('zira') || n.includes('female') || n.includes('jenny') || n.includes('ava')
      }
      return n.includes('david') || n.includes('george') || n.includes('mark') || n.includes('guy') || n.includes('brian') || n.includes('christopher') || n.includes('ryan') || n.includes('eric') || n.includes('male') || n.includes('james') || n.includes('richard')
    }

    if (l === 'en') {
      const isMale = (aiVoiceConfig?.gender || '').toLowerCase() === 'male'
      const enVoices = voices.filter(v => v.lang.toLowerCase().startsWith('en') && !isDisallowed(v.name))

      if (isMale) {
        const maleVoice = enVoices.find(v => {
          const n = v.name.toLowerCase()
          return (n.includes('natural') || n.includes('neural') || n.includes('online')) &&
            (n.includes('guy') || n.includes('christopher') || n.includes('ryan') || n.includes('andrew') || n.includes('brian') || n.includes('eric'))
        }) || enVoices.find(v => v.name.toLowerCase().includes('google') && v.name.toLowerCase().includes('male'))
          || enVoices.find(v => (v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('neural')) && !v.name.toLowerCase().includes('female'))
          || enVoices.find(v => v.name.toLowerCase().includes('male'))
        if (maleVoice) {
          return maleVoice
        }
      } else {
        // Female:
        // 1. Microsoft Jenny (Natural) / Ava / Emma / Aria / Sonia / Microsoft Zira
        const naturalFemale = enVoices.find(v => {
          const n = v.name.toLowerCase()
          return (n.includes('natural') || n.includes('neural') || n.includes('online')) &&
            (n.includes('jenny') || n.includes('ava') || n.includes('emma') || n.includes('aria') || n.includes('sonia') || n.includes('neerja'))
        })
        if (naturalFemale) {
          return naturalFemale
        }

        // 2. Google US English / Google UK English Female
        const googleVoice = enVoices.find(v => {
          const n = v.name.toLowerCase()
          return n.includes('google us english') || n.includes('google uk english female') || (n.includes('google') && !n.includes('male'))
        })
        if (googleVoice) {
          return googleVoice
        }

        // 3. Microsoft Zira Desktop (Built-in Windows female voice)
        const ziraVoice = enVoices.find(v => v.name.toLowerCase().includes('zira'))
        if (ziraVoice) {
          return ziraVoice
        }

        // 4. Any other natural female voice
        const anyNatural = enVoices.find(v => {
          const n = v.name.toLowerCase()
          return (n.includes('natural') || n.includes('neural') || n.includes('online')) && !n.includes('guy') && !n.includes('male')
        })
        if (anyNatural) {
          return anyNatural
        }
      }

      // 6. Apple / WebKit natural voices (Samantha, Karen, Victoria)
      const appleVoice = enVoices.find(v => {
        const n = v.name.toLowerCase()
        return n.includes('samantha') || n.includes('karen') || n.includes('victoria')
      })
      if (appleVoice) {
        return appleVoice
      }

      // 7. Any other female/non-male English voice
      const fallbackEn = enVoices.find(v => !isDisallowed(v.name))
      if (fallbackEn) {
        return fallbackEn
      }
      return null
    } else if (l === 'zh') {
      const zhVoices = voices.filter(v => v.lang.toLowerCase().startsWith('zh') || v.lang.toLowerCase().includes('chinese') || v.lang.toLowerCase().includes('cmn'))
      const bestZh = zhVoices.find(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('google') || v.name.toLowerCase().includes('xiaoxiao'))
      if (bestZh) return bestZh
      if (zhVoices.length > 0) return zhVoices[0]
    } else if (l === 'ms') {
      const msVoices = voices.filter(v => v.lang.toLowerCase().startsWith('ms') || v.lang.toLowerCase().startsWith('id') || v.lang.toLowerCase().includes('malay') || v.lang.toLowerCase().includes('indonesian'))
      const bestMs = msVoices.find(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('google') || v.name.toLowerCase().includes('yasmin'))
      if (bestMs) return bestMs
      if (msVoices.length > 0) return msVoices[0]
    } else if (l === 'ta') {
      const taVoices = voices.filter(v => v.lang.toLowerCase().startsWith('ta') || v.lang.toLowerCase().includes('tamil'))
      const bestTa = taVoices.find(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('google') || v.name.toLowerCase().includes('pallavi'))
      if (bestTa) return bestTa
      if (taVoices.length > 0) return taVoices[0]
    } else if (l === 'bn') {
      const bnVoices = voices.filter(v => v.lang.toLowerCase().startsWith('bn') || v.lang.toLowerCase().includes('bengali') || v.lang.toLowerCase().includes('bangla'))
      const bestBn = bnVoices.find(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('google') || v.name.toLowerCase().includes('tanishaa'))
      if (bestBn) return bestBn
      if (bnVoices.length > 0) return bnVoices[0]
    } else if (l === 'te') {
      const teVoices = voices.filter(v => v.lang.toLowerCase().startsWith('te') || v.lang.toLowerCase().includes('telugu'))
      const bestTe = teVoices.find(v => v.name.toLowerCase().includes('natural') || v.name.toLowerCase().includes('google') || v.name.toLowerCase().includes('shruti') || v.name.toLowerCase().includes('mohan'))
      if (bestTe) return bestTe
      if (teVoices.length > 0) return teVoices[0]
    }

    const match = voices.find(v => v.lang.toLowerCase().startsWith(l) && !isDisallowed(v.name))
    return match || voices.find(v => v.lang.toLowerCase().startsWith(l)) || null
  }

  // Auto-resume lecture from the exact saved concept/sentence position
  const resumeLectureFromExactPosition = () => {
    if (!isMountedRef.current) return;
    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current)
      followUpTimerRef.current = null
    }
    inConversationModeRef.current = false
    isAwakeRef.current = false
    isAnsweringRef.current = false
    vadStateRef.current = 'IDLE'
    voiceManagerRef.current?.setConversationMode(false)
    voiceManagerRef.current?.setAwake(false)
    voiceManagerRef.current?.returnToSleep?.()

    if (wasLecturePlayingRef.current) {
      const targetPos = Math.max(0, savedLecturePositionRef.current || 0);
      currentSentenceIdxRef.current = targetPos;
      setCurrentSentenceIdx(targetPos);
      isManuallyPausedRef.current = false;
      playingRef.current = true;
      setPlaying(true);
      wasLecturePlayingRef.current = false;
      setVoiceStatusText('▶️ Resuming lecture from where you left off...');
      setTimeout(() => {
        if (isMountedRef.current) setVoiceStatusText('');
      }, 2500);
    } else if (wasVideoPlayingRef.current) {
      wasVideoPlayingRef.current = false;
      videoPlayerRef.current?.play?.().catch(() => {});
      setVoiceStatusText('▶️ Resuming AI video...');
      setTimeout(() => {
        if (isMountedRef.current) setVoiceStatusText('');
      }, 2500);
    } else {
      setVoiceStatusText('');
    }
  }

  const ACKNOWLEDGMENTS = {
    en: "Yes, I'm listening.",
    zh: "我在听，请问有什么可以帮您？",
    ms: "Ya, saya mendengar.",
    ta: "சொல்லுங்கள், நான் கேட்கிறேன்.",
    bn: "হ্যাঁ, বলুন আমি শুনছি।",
    te: "చెప్పండి, నేను వింటున్నాను."
  }

  const RESUME_COURSE_PHRASES = {
    en: "Continuing to the course.",
    zh: "正在继续课程。",
    ms: "Menyambung semula kursus.",
    ta: "பாடத்தைத் தொடர்கிறேன்.",
    bn: "কোর্সে ফিরে যাচ্ছি।",
    te: "పాఠాన్ని కొనసాగిస్తున్నాను."
  }

  // Said when an answer to a check question cannot be checked (AI unreachable).
  const CHECK_ANSWER_FALLBACK = {
    en: "Thank you for your answer. Let's keep going.",
    hi: "आपके उत्तर के लिए धन्यवाद। आइए आगे बढ़ते हैं।",
    te: "మీ సమాధానానికి ధన్యవాదాలు. ముందుకు వెళ్దాం.",
    ta: "உங்கள் பதிலுக்கு நன்றி. தொடர்ந்து செல்வோம்.",
    bn: "আপনার উত্তরের জন্য ধন্যবাদ। চলুন এগিয়ে যাই।",
    zh: "谢谢你的回答。我们继续。",
    ms: "Terima kasih atas jawapan anda. Mari kita teruskan."
  }

  const clearCheckPending = () => {
    checkPendingRef.current = null
    setCheckPending(null)
  }

  // Live class: ARIA has just asked a beat's check question. Pause the lecture right after it
  // and listen for the answer without the wake word.
  const enterCheckQuestionWait = (idx) => {
    if (!isMountedRef.current) return
    const meta = sentenceMetaRef.current[idx]
    const beat = lectureBeatsRef.current?.[meta?.beatIdx]
    const pending = {
      question: (sentencesRef.current || [])[idx] || beat?.check_question || '',
      beatIdx: meta?.beatIdx ?? 0,
      narration: beat?.spoken_narration || '',
      answer: '',
      evaluating: false,
      feedback: '',
      correct: null,
    }
    wasLecturePlayingRef.current = true
    savedLecturePositionRef.current = idx + 1
    currentSentenceIdxRef.current = idx
    playingRef.current = false
    setPlaying(false)
    voiceManagerRef.current?.setLecturePlaying(false)
    checkPendingRef.current = pending
    setCheckPending(pending)
    setInteractionPhase('LISTENING')
    const vm = voiceManagerRef.current
    if (vm) {
      vm.ttsMutedUntil = 0
      vm.setState(TutorState.FOLLOW_UP_LISTENING)
      vm.resetFollowUpTimeout()
      try { vm.restartSpeechRecognition?.(true) } catch (_) {}
    }
    setVoiceStatusText(`🙋 ${aiTutorName} is waiting for your answer: say it, or type it in the chat`)
  }

  // Lesson video: the video reached the end of a beat (its narration ends with the check question).
  // Pause it and wait for the answer; resumeLectureFromExactPosition() plays the video again.
  const askedVideoChecksRef = useRef(new Set())
  const autoPlayNextVideoRef = useRef(false)
  const partQuestionTimerRef = useRef(null)
  const videoPausedAtRef = useRef(0)
  // While a question is open the video rests on a frame just inside the part ({ held }) and goes
  // on from the part's exact end ({ resumeAt }), so nothing is repeated or skipped.
  const heldFrameRef = useRef(null)
  const [checkSecondsLeft, setCheckSecondsLeft] = useState(null)

  const isLessonVideoPlaying = () => Boolean(videoPlayerRef.current && !videoPlayerRef.current.paused)

  // Returns whether the question was put to the student (a part may have none).
  const enterVideoCheckWait = (sceneIdx) => {
    if (!isMountedRef.current || checkPendingRef.current) return false
    const scene = videoScenesRef.current[sceneIdx]
    if (!scene) return false
    const lesson = activeLessonRef.current
    const langBeats = lesson?.lectureBeats?.[selectedLanguageCode]
    const enBeats = lesson?.lectureBeats?.en
    const question = scene.checkQuestion
      || langBeats?.[scene.beatIndex]?.check_question
      || enBeats?.[scene.beatIndex]?.check_question
      || ''
    if (!question) return false
    const video = videoPlayerRef.current
    if (video) {
      video.pause()
      const resumeAt = Number(scene.end)
      const held = Math.max(Number(scene.start) || 0, resumeAt - 0.35)
      heldFrameRef.current = { held, resumeAt }
    }
    wasVideoPlayingRef.current = true
    wasLecturePlayingRef.current = false
    const pending = {
      question,
      beatIdx: scene.beatIndex ?? sceneIdx,
      narration: (langBeats || enBeats)?.[scene.beatIndex]?.spoken_narration || '',
      answer: '',
      evaluating: false,
      feedback: '',
      correct: null,
      source: 'video',
    }
    checkPendingRef.current = pending
    setCheckPending(pending)
    if (video) video.currentTime = heldFrameRef.current.held
    setInteractionPhase('LISTENING')
    const vm = voiceManagerRef.current
    if (vm) {
      vm.ttsMutedUntil = 0
      vm.setState(TutorState.FOLLOW_UP_LISTENING)
      vm.resetFollowUpTimeout()
      try { vm.restartSpeechRecognition?.(true) } catch (_) {}
    }
    setVoiceStatusText(`🙋 ${aiTutorName} is waiting for your answer: say it, or type it in the chat`)
    return true
  }

  const partQuestionKey = (i) => `${activeLanguageVideo?.id || ''}#${i}`

  // timeupdate only comes about four times a second, too coarse to stop between two words, so the
  // last stretch of a part is timed exactly.
  const watchForPartQuestion = (video) => {
    clearTimeout(partQuestionTimerRef.current)
    if (!video || video !== videoPlayerRef.current || video.paused || video.seeking || checkPendingRef.current) return
    const due = nextPartQuestion(videoScenesRef.current, video.currentTime, (i) => askedVideoChecksRef.current.has(partQuestionKey(i)))
    if (!due) return
    if (due.wait > 0.02) {
      partQuestionTimerRef.current = setTimeout(() => watchForPartQuestion(video), (due.wait / (video.playbackRate || 1)) * 1000)
      return
    }
    askedVideoChecksRef.current.add(partQuestionKey(due.index))
    enterVideoCheckWait(due.index)
  }

  // Parts before the new position count as asked; later ones may ask again.
  const handleVideoSeeking = (video) => {
    if (checkPendingRef.current) return
    const t = video.currentTime || 0;
    (videoScenesRef.current || []).forEach((sc, i) => {
      if (Number(sc.end) > t + 0.3) askedVideoChecksRef.current.delete(partQuestionKey(i))
      else askedVideoChecksRef.current.add(partQuestionKey(i))
    })
  }

  // Playing again after a question: jump from the held frame to the end of the part. If the
  // student moved the video meanwhile, their position stays.
  const leaveHeldFrame = (video) => {
    const hold = heldFrameRef.current
    heldFrameRef.current = null
    if (!hold || Math.abs(video.currentTime - hold.held) > 0.25) return
    video.currentTime = Math.min(hold.resumeAt, video.duration || hold.resumeAt)
  }

  const skipCheckQuestion = () => {
    if (!checkPendingRef.current) return
    clearCheckPending()
    isAnsweringRef.current = false
    setInteractionPhase('TEACHING')
    resumeLectureFromExactPosition()
  }
  const skipCheckQuestionRef = useRef(null)
  skipCheckQuestionRef.current = skipCheckQuestion

  // The student answered the check question: ARIA checks it against the beat, gives short
  // spoken feedback, then continues with the next beat.
  const answerCheckQuestion = async (answerText) => {
    const pending = checkPendingRef.current
    const answer = String(answerText || '').trim()
    if (!pending || !answer || pending.answer || isAnsweringRef.current) return
    isAnsweringRef.current = true
    const answered = { ...pending, answer, evaluating: true }
    checkPendingRef.current = answered
    setCheckPending(answered)
    setChatMessages(prev => [...prev, { sender: 'user', text: answer }])
    setInteractionPhase('THINKING')
    voiceManagerRef.current?.clearFollowUpTimeout?.()
    voiceManagerRef.current?.setState(TutorState.PROCESSING)
    setVoiceStatusText(`⚡ ${aiTutorName} is checking your answer...`)

    let feedback = ''
    let correct = null
    try {
      const res = await api.checkLessonAnswer(course?.id, activeLessonRef.current?.id, {
        question: pending.question,
        answer,
        beatIndex: pending.beatIdx,
        beatNarration: pending.narration,
        language: selectedLanguageCode,
        aiName: aiTutorName,
      })
      feedback = String(res?.feedback || '').trim()
      correct = res?.correct || null
    } catch (err) {
      console.warn('[LiveClass] Answer check notice:', err?.message)
    }
    if (!isMountedRef.current || checkPendingRef.current !== answered) {
      isAnsweringRef.current = false
      return
    }
    if (!feedback) feedback = CHECK_ANSWER_FALLBACK[selectedLanguageCode] || CHECK_ANSWER_FALLBACK.en

    const reviewed = { ...answered, evaluating: false, feedback, correct }
    checkPendingRef.current = reviewed
    setCheckPending(reviewed)
    setChatMessages(prev => [...prev, { sender: 'aria', text: feedback }])
    setInteractionPhase('ANSWERING')
    voiceManagerRef.current?.setState(TutorState.ARIA_SPEAKING)
    speakAriaAnswer(feedback, () => {
      isAnsweringRef.current = false
      if (checkPendingRef.current !== reviewed) return
      // Leave the feedback on the board for a moment, then carry on with the next beat.
      setTimeout(() => {
        if (!isMountedRef.current || checkPendingRef.current !== reviewed) return
        clearCheckPending()
        setInteractionPhase('TEACHING')
        resumeLectureFromExactPosition()
      }, 1200)
    })
  }

  // Pre-load multilingual wake acknowledgement audio so ARIA responds in 50ms upon saying "Hey ARIA"
  const wakeAckAudioRef = useRef(null);

  useEffect(() => {
    const ack = ACKNOWLEDGMENTS[selectedLanguageCode] || ACKNOWLEDGMENTS.en;
    const isMale = (aiVoiceConfig?.gender || '').toLowerCase() === 'male';
    try {
      const url = api.getTtsAudioUrl(ack, {
        language: selectedLanguageCode,
        gender: isMale ? 'MALE' : 'FEMALE',
        rate: tutorRate,
        pitch: tutorPitch
      });
      const audio = new Audio();
      audio.preload = 'auto';
      audio.src = url;
      audio.load();
      wakeAckAudioRef.current = audio;
    } catch (_) {
      wakeAckAudioRef.current = null;
    }
  }, [selectedLanguageCode, tutorRate, tutorPitch, aiVoiceConfig?.gender]);

  const speakAriaAnswer = (text, onEndCallback) => {
    if (!isMountedRef.current || !text) {
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
      voiceManagerRef.current?.setTutorSpeaking(false);
      if (isMountedRef.current) onEndCallback?.();
      return;
    }

    try {
      if (window._skillbridgeCurrentAudio) {
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      }
      window.speechSynthesis.cancel();
      preloadedAudioMap.current.clear();
    } catch (e) { }

    const cleanText = text
      .replace(/###/g, '')
      .replace(/####/g, '')
      .replace(/\*\*/g, '')
      .replace(/- /g, '')
      .replace(/---/g, '')
      .trim();

    if (!cleanText) {
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
      voiceManagerRef.current?.setTutorSpeaking(false);
      if (isMountedRef.current) onEndCallback?.();
      return;
    }

    // Immediately mark tutor speaking to prevent microphone echo capture during buffer phase
    setIsAriaSpeaking(true);
    isAriaSpeakingRef.current = true;
    voiceManagerRef.current?.setTutorSpeaking(true, cleanText);

    // Split answer into sentences for instant <150ms streaming playback
    const rawSentences = cleanText.split(/(?<=[.?!;।\n]+[\s\u200B]+)|(?<=[。！？\n])/g)
      .map(s => s.trim())
      .filter(s => s.length > 0);

    const sentences = rawSentences.length > 0 ? rawSentences : [cleanText];
    let hasFinished = false;
    let isCancelled = false;
    const answerPreloadMap = new Map();

    const finishTTS = () => {
      if (hasFinished) return;
      hasFinished = true;
      isCancelled = true;
      answerPreloadMap.clear();
      setActiveSpokenWord('');
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
      voiceManagerRef.current?.setTutorSpeaking(false, cleanText);
      if (isMountedRef.current) {
        onEndCallback?.();
      }
    };

    const isMale = (aiVoiceConfig?.gender || '').toLowerCase() === 'male';
    const effectiveGender = isMale ? 'MALE' : 'FEMALE';

    // Pre-fetch helper: buffer upcoming sentences into memory while current sentence plays
    const prefetchSentence = (idx) => {
      if (idx >= sentences.length || answerPreloadMap.has(idx)) return;
      try {
        const nextUrl = api.getTtsAudioUrl(sentences[idx], {
          language: selectedLanguageCode,
          gender: effectiveGender,
          rate: tutorRate,
          pitch: tutorPitch,
        });
        const preAudio = new Audio(nextUrl);
        preAudio.preload = 'auto';
        preAudio.load();
        answerPreloadMap.set(idx, preAudio);
      } catch (_) { }
    };

    const playSentenceAt = (idx) => {
      if (isCancelled || !isMountedRef.current || idx >= sentences.length) {
        finishTTS();
        return;
      }

      const sentenceText = sentences[idx];

      let audio = answerPreloadMap.get(idx);
      if (!audio || audio.error) {
        const audioUrl = api.getTtsAudioUrl(sentenceText, {
          language: selectedLanguageCode,
          gender: effectiveGender,
          rate: tutorRate,
          pitch: tutorPitch,
        });
        audio = new Audio(audioUrl);
        audio.preload = 'auto';
      }
      answerPreloadMap.delete(idx);
      window._skillbridgeCurrentAudio = audio;

      // Pipeline pre-fetch: buffer NEXT sentence into memory cache immediately
      if (idx + 1 < sentences.length) {
        prefetchSentence(idx + 1);
      }

      let sentenceWatchdog = null;
      let hasAdvanced = false;

      const advanceOrFinish = (nextIdx) => {
        if (hasAdvanced) return;
        hasAdvanced = true;
        if (sentenceWatchdog) {
          clearTimeout(sentenceWatchdog);
          sentenceWatchdog = null;
        }
        if (audio) {
          audio.onplay = null;
          audio.ontimeupdate = null;
          audio.onended = null;
          audio.onerror = null;
          try {
            audio.pause();
            audio.currentTime = 0;
            audio.src = '';
          } catch (_) {}
        }
        try { window.speechSynthesis.cancel(); } catch (_) {}
        if (nextIdx < sentences.length) {
          playSentenceAt(nextIdx);
        } else {
          finishTTS();
        }
      };

      // Watchdog: If audio does not start playing within 8s, advance cleanly to next segment
      sentenceWatchdog = setTimeout(() => {
        console.warn(`[VOICE] Sentence ${idx} audio load watchdog timed out; advancing cleanly.`);
        advanceOrFinish(idx + 1);
      }, 8000);

      audio.onplay = () => {
        if (sentenceWatchdog) {
          clearTimeout(sentenceWatchdog);
          sentenceWatchdog = null;
        }
        try { window.speechSynthesis.cancel(); } catch (_) {}
        if (isCancelled || !isMountedRef.current) return;
        setIsAriaSpeaking(true);
        isAriaSpeakingRef.current = true;
        voiceManagerRef.current?.setTutorSpeaking(true, sentenceText);
      };

      audio.ontimeupdate = () => {
        if (audio.duration > 0) {
          const ratio = audio.currentTime / audio.duration;
          const words = sentenceText.split(/\s+/);
          const wordIdx = Math.min(words.length - 1, Math.floor(ratio * words.length));
          setActiveSpokenWord(words[wordIdx] || '');
        }
      };

      audio.onended = () => {
        advanceOrFinish(idx + 1);
      };

      audio.onerror = (e) => {
        console.warn(`[VOICE] Studio audio error on sentence ${idx}:`, e);
        advanceOrFinish(idx + 1);
      };

      const doPlay = () => {
        if (isCancelled || !isMountedRef.current || hasAdvanced) return;
        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.catch((playErr) => {
            console.warn('[VOICE] Neural audio play deferred:', playErr?.message);
            setTimeout(() => {
              if (!hasAdvanced && isMountedRef.current && !isCancelled) {
                const retry = audio.play();
                if (retry !== undefined) {
                  retry.catch(() => advanceOrFinish(idx + 1));
                }
              }
            }, 600);
          });
        }
      };

      if (audio.readyState >= 2) {
        doPlay();
      } else {
        const onReady = () => {
          audio.removeEventListener('canplay', onReady);
          audio.removeEventListener('canplaythrough', onReady);
          audio.removeEventListener('loadeddata', onReady);
          doPlay();
        };
        audio.addEventListener('canplay', onReady, { once: true });
        audio.addEventListener('canplaythrough', onReady, { once: true });
        audio.addEventListener('loadeddata', onReady, { once: true });
        audio.load();
      }
    };

    // Instant launch: Sentence 0 audio takes only ~120ms to synthesize and begins playing immediately!
    playSentenceAt(0);
  };

  const interruptLectureAndWake = (question = null) => {
    setInteractionPhase('INTERRUPTED');
    // Abort any previous in-flight Q&A request so outdated answers never play after re-interruption
    if (chatAbortControllerRef.current) {
      try { chatAbortControllerRef.current.abort(); } catch (_) {}
      chatAbortControllerRef.current = null;
    }

    // ==========================================================
    // 1. SAVE COURSE POSITION + STOP COURSE
    // ==========================================================

    const wasPlaying = Boolean(playingRef.current || playing);
    if (videoPlayerRef.current && !videoPlayerRef.current.paused) {
      wasVideoPlayingRef.current = true;
      try { videoPlayerRef.current.pause(); } catch (_) {}
    }
    if (wasPlaying) {
      if (!wasLecturePlayingRef.current) {
        wasLecturePlayingRef.current = true;
        savedLecturePositionRef.current = currentSentenceIdxRef.current;
      }

      // Immediately flag paused in ref & state so lecture loops halt synchronously
      playingRef.current = false;
      setPlaying(false);
      voiceManagerRef.current?.setLecturePlaying(false);
    } else if (isAriaSpeakingRef.current) {
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
    }

    // ==========================================================
    // 2. DETACH & CANCEL ANY RUNNING LECTURE UTTERANCES / AUDIO
    // ==========================================================
    if (speechTimeoutRef.current) {
      clearTimeout(speechTimeoutRef.current);
      speechTimeoutRef.current = null;
    }
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
    if (utteranceRef.current) {
      utteranceRef.current.onstart = null;
      utteranceRef.current.onend = null;
      utteranceRef.current.onerror = null;
      utteranceRef.current.onboundary = null;
      utteranceRef.current = null;
    }
    window._activeSpeechUtterance = null;

    try {
      if (window._skillbridgeCurrentAudio) {
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      }
      try {
        if (window._skillbridgeCurrentAudio) {
          window._skillbridgeCurrentAudio.pause();
          window._skillbridgeCurrentAudio.currentTime = 0;
          window._skillbridgeCurrentAudio = null;
        }
        window.speechSynthesis.cancel();
        preloadedAudioMap.current.clear();
      } catch (e) { }
    } catch (e) { }

    setIsAriaSpeaking(false);
    isAriaSpeakingRef.current = false;
    isAnsweringRef.current = false;

    // ==========================================================
    // 3. ENTER GREETING & SPEAK "Yes, I'm listening."
    // ==========================================================

    if (question) {
      voiceManagerRef.current?.setState(TutorState.ACTIVE_LISTENING);
      voiceManagerRef.current?.resetFollowUpTimeout();
      handleVoiceQuestion(question);
      return;
    }

    voiceManagerRef.current?.setState(
      TutorState.ARIA_GREETING
    );

    const ack =
      ACKNOWLEDGMENTS[selectedLanguageCode] ||
      ACKNOWLEDGMENTS.en;

    setVoiceStatusText(
      `👋 ${aiTutorName}: "${ack}"`
    );

    let ackCompleted = false;
    let ackWatchdog = null;

    const onAckEnd = () => {
      if (ackCompleted) return;
      ackCompleted = true;
      if (ackWatchdog) {
        clearTimeout(ackWatchdog);
        ackWatchdog = null;
      }
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
      const vm = voiceManagerRef.current;
      vm?.setTutorSpeaking(false);
      if (vm) {
        if (vm.cooldownTimeoutId) {
          clearTimeout(vm.cooldownTimeoutId);
          vm.cooldownTimeoutId = null;
        }
        vm.ttsMutedUntil = 0;
        vm.setState(TutorState.ACTIVE_LISTENING);
        vm.resetFollowUpTimeout();
        try {
          vm.restartSpeechRecognition?.(true);
        } catch (e) { }
      }
      setVoiceStatusText(`👂 Listening for your question…`);
    };

    // 5.5s Safety Watchdog guarantees onAckEnd ALWAYS fires if audio stalls or fails to start
    ackWatchdog = setTimeout(() => {
      console.warn('[VOICE] Wake acknowledgment audio watchdog fired; auto-transitioning to ACTIVE_LISTENING');
      onAckEnd();
    }, 5500);

    // Fast-path: If pre-buffered audio is ready, play instantly (< 50ms latency)
    if (wakeAckAudioRef.current?.readyState >= 3) {
      try {
        const audio = wakeAckAudioRef.current;
        audio.currentTime = 0;
        setIsAriaSpeaking(true);
        isAriaSpeakingRef.current = true;
        voiceManagerRef.current?.setTutorSpeaking(true, ack);
        audio.onended = onAckEnd;
        audio.onerror = () => {
          if (ackWatchdog) { clearTimeout(ackWatchdog); ackWatchdog = null; }
          speakAriaAnswer(ack, onAckEnd);
        };
        const playPromise = audio.play();
        if (playPromise !== undefined) {
          playPromise.catch((err) => {
            console.warn('[VOICE] Fast-path audio play notice:', err);
            if (ackWatchdog) { clearTimeout(ackWatchdog); ackWatchdog = null; }
            speakAriaAnswer(ack, onAckEnd);
          });
        }
        return;
      } catch (err) {
        console.warn('[VOICE] Pre-buffered wake audio error:', err);
      }
    }

    // speakAriaAnswer manages its own load/playback watchdogs and invokes onAckEnd on completion
    if (ackWatchdog) {
      clearTimeout(ackWatchdog);
      ackWatchdog = null;
    }
    speakAriaAnswer(ack, onAckEnd);
  };

  const handleAvatarCall = async () => {
    // If audioContext was suspended due to browser autoplay policy, resume it with this user gesture
    try {
      if (voiceManagerRef.current?.audioContext?.state === 'suspended') {
        await voiceManagerRef.current.audioContext.resume().catch(() => {});
      }
    } catch (e) { }

    // Ensure handsFreeVoice is active
    if (!handsFreeVoice) {
      setHandsFreeVoice(true);
      handsFreeVoiceRef.current = true;
    }

    // Check / prompt microphone permission directly within user gesture
    if (navigator?.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
      } catch (micErr) {
        console.warn('[VOICE] Microphone permission notice on avatar call:', micErr);
        if (micErr.name === 'NotAllowedError' || micErr.name === 'PermissionDeniedError') {
          setVoiceStatusText('⚠️ Microphone access was denied. Please allow microphone permissions in your browser.');
          return;
        }
      }
    }

    interruptLectureAndWake();
  };

  // What the lesson video has just said, from its captions.
  const recentVideoSpeech = () => {
    const video = videoPlayerRef.current
    const cues = video?.textTracks?.[0]?.cues
    if (!cues) return ''
    const t = video.currentTime
    return Array.from(cues).filter((c) => c.endTime > t - 15 && c.startTime < t + 2).map((c) => c.text).join(' ')
  }

  const isLectureEcho = (text) => {
    if (!text) return false
    if (voiceManagerRef.current?.isTranscriptSelfEcho?.(text)) return true

    const captured = String(text).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
    const capturedWords = captured.split(/\s+/).filter(w => w.length > 2)
    if (capturedWords.length < 4) return false

    const candidates = []
    const sentences = sentencesRef.current || []
    const idx = currentSentenceIdxRef.current || 0
    for (let i = Math.max(0, idx - 2); i <= Math.min(sentences.length - 1, idx + 1); i++) {
      if (sentences[i]) candidates.push(sentences[i])
    }
    for (const msg of (chatMessagesRef.current || []).slice(-4)) {
      if (msg?.sender === 'aria' && msg.text) candidates.push(msg.text)
    }

    for (const candidate of candidates) {
      const n = String(candidate).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
      if (!n || n.length < 20) continue
      const sourceWords = n.split(/\s+/).filter(w => w.length > 2)
      if (sourceWords.length < 4) continue
      const sourceSet = new Set(sourceWords)
      const matchCount = capturedWords.filter(w => sourceSet.has(w)).length
      const overlap = matchCount / capturedWords.length
      if (matchCount >= 4 && overlap >= 0.6) return true
    }
    return false
  }

  const handleVoiceQuestion = async (userSpeech) => {
    if (!isMountedRef.current || !userSpeech || isAnsweringRef.current) return
    const rawSpeech = userSpeech.trim()
    if (rawSpeech.length < 3 || isNoiseOrHallucination(rawSpeech)) {
      return
    }

    if (checkPendingRef.current) {
      if (checkPendingRef.current.answer) return
      if (voiceManagerRef.current?.isTranscriptSelfEcho?.(rawSpeech)) return
      // The end of the spoken question, heard from the loudspeaker, is not an answer.
      if (soundsLike(rawSpeech, checkPendingRef.current.question)) return
      const spokenAnswer = (extractQuestionFromWakeWord(rawSpeech, aiWakeWord, aiTutorName) || rawSpeech).trim()
      if (spokenAnswer.length < 1) return
      if (/^(skip|next|continue|resume|carry on|go on)[.!]?$/i.test(spokenAnswer)) {
        skipCheckQuestion()
      } else {
        answerCheckQuestion(spokenAnswer)
      }
      return
    }

    if (isLectureEcho(rawSpeech)) {
      return
    }

    // Never accept non-wake-word voice transcripts while the course lecture is actively playing
    if (playingRef.current && !containsWakeWord(rawSpeech, aiWakeWord, aiTutorName)) {
      return
    }
    if (isLessonVideoPlaying() && !containsStrictWakeWord(rawSpeech, aiWakeWord, aiTutorName)) {
      return
    }

    // Extra safeguard: discard any audio that is an echo of the assistant's greeting or self-utterance
    const norm = rawSpeech.toLowerCase().replace(/[.,/#!$%^&*;:{}=\-_`~()?'"“”‘’]/g, ' ').replace(/\s+/g, ' ').trim()
    const lowerName = (aiTutorName || 'aria').toLowerCase().trim()
    const selfEchoPhrases = [
      'yes tell me im listening', 'yes tell me i am listening', 'yes tell me',
      'im listening', 'i am listening', 'tell me', 'listening', 'yes', 'yeah',
      'yes im listening', 'yes i am listening',
      'continuing to the course', 'continuing to course', 'resuming course', 'resuming lecture',
      `hello i am ${lowerName}`, `i am ${lowerName}`, `i am ${lowerName} your personal ai tutor`,
      `hello i am aria`, `i am aria`, `i am aria your personal ai tutor`,
      'i didnt catch your question can you ask again', 'i didnt catch your question',
      'didnt catch your question', 'can you ask again', 'please ask again',
      'i did not catch a question please ask me something about this lesson',
      'i did not catch a question', 'please ask me something',
      'i m ready to help with your course questions', 'how can i help you', 'what would you like to know',
      'i ll check check check', 'check check check', 'hello dear hello dear', 'hello dear',
      '我在听', '请问有什么可以帮您', '我在听请问', '请问', '正在继续课程', '我没有听清您的提问', '请再问一次',
      'ya saya mendengar', 'sila beritahu saya', 'saya mendengar', 'menyambung semula kursus', 'sila tanya semula',
      'சொல்லுங்கள் நான் கேட்கிறேன்', 'நான் கேட்கிறேன்', 'சொல்லுங்கள்', 'பாடத்தைத் தொடர்கிறேன்', 'மீண்டும் கேளுங்கள்',
      'বলুন আমি শুনছি', 'আমি শুনছি', 'হ্যাঁ বলুন', 'কোর্সে ফিরে যাচ্ছি', 'আবার জিজ্ঞাসা করুন',
      'చెప్పండి నేను వింటున్నాను', 'నేను వింటున్నాను', 'చెప్పండి', 'పాఠాన్ని కొనసాగిస్తున్నాను'
    ]
    if (selfEchoPhrases.some(e => norm === e)) {
      return
    }

    // Reject repetitive word loops (Whisper hallucinations e.g. "check check check")
    const words = norm.split(/\s+/).filter(Boolean)
    const unique = new Set(words)
    if (words.length >= 3 && unique.size <= 1) {
      return
    }
    if (words.length >= 4 && unique.size <= 2) {
      return
    }

    const lower = rawSpeech.toLowerCase()

    // Voice navigation commands
    if (lower === 'resume' || lower === 'continue' || lower === 'play' || lower === 'carry on' || lower === 'back to lecture') {
      const resumePhrase = RESUME_COURSE_PHRASES[selectedLanguageCode] || RESUME_COURSE_PHRASES.en
      setVoiceStatusText(`▶️ ${resumePhrase}`)
      speakAriaAnswer(resumePhrase, () => {
        resumeLectureFromExactPosition()
        voiceManagerRef.current?.returnToSleep()
      })
      return
    }
    if (lower === 'pause' || lower === 'pause lecture' || lower === 'stop' || lower === 'never mind' || lower === 'goodbye' || lower === 'bye') {
      try {
      if (window._skillbridgeCurrentAudio) {
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      }
      window.speechSynthesis.cancel();
      preloadedAudioMap.current.clear();
    } catch (e) { }
      setPlaying(false)
      wasLecturePlayingRef.current = false
      wasVideoPlayingRef.current = false
      setVoiceStatusText('⏸️ Standing by.')
      isAnsweringRef.current = false
      voiceManagerRef.current?.returnToSleep()
      return
    }

    const cleanQuestion = extractQuestionFromWakeWord(rawSpeech, aiWakeWord, aiTutorName) || rawSpeech
    if (!cleanQuestion || cleanQuestion.length < 3 || isNoiseOrHallucination(cleanQuestion)) {
      return
    }

    if (isDanglingFragment(cleanQuestion)) {
      voiceManagerRef.current?.setState(TutorState.ACTIVE_LISTENING)
      voiceManagerRef.current?.resetFollowUpTimeout()
      setVoiceStatusText('👂 Still listening… please finish your question')
      return
    }

    // Deduplication check: prevent duplicate triggers for identical utterance within 2.5s
    const now = Date.now()
    if (lastProcessedTextRef.current === cleanQuestion.toLowerCase() && (now - lastProcessedTimeRef.current < 2500)) {
      return
    }
    lastProcessedTextRef.current = cleanQuestion.toLowerCase()
    lastProcessedTimeRef.current = now

    // If lecture is playing when question arrives, immediately stop lecture synchronously
    const wasPlaying = Boolean(playingRef.current || playing);
    if (videoPlayerRef.current && !videoPlayerRef.current.paused) {
      wasVideoPlayingRef.current = true;
      try { videoPlayerRef.current.pause(); } catch (_) {}
    }
    if (wasPlaying) {
      if (!wasLecturePlayingRef.current) {
        wasLecturePlayingRef.current = true;
        savedLecturePositionRef.current = currentSentenceIdxRef.current;
      }
      playingRef.current = false;
      setPlaying(false);
      voiceManagerRef.current?.setLecturePlaying(false);
    }
    if (speechTimeoutRef.current) {
      clearTimeout(speechTimeoutRef.current);
      speechTimeoutRef.current = null;
    }
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
    if (utteranceRef.current) {
      utteranceRef.current.onstart = null;
      utteranceRef.current.onend = null;
      utteranceRef.current.onerror = null;
      utteranceRef.current.onboundary = null;
      utteranceRef.current = null;
    }
    window._activeSpeechUtterance = null;
    if (window._skillbridgeCurrentAudio) {
      try {
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      } catch (e) { }
    }
    try {
      window.speechSynthesis.cancel();
      preloadedAudioMap.current.clear();
    } catch (e) { }

    isAnsweringRef.current = true
    voiceManagerRef.current?.setState(TutorState.PROCESSING)

    // 65s Safety Watchdog (aligned with 60s chatWithTutor abort timeout) prevents permanent locking
    const answeringWatchdog = setTimeout(() => {
      if (isAnsweringRef.current) {
        console.warn('[VOICE] Question answering watchdog timed out (65s); recovering state.');
        isAnsweringRef.current = false;
        setChatLoading(false);
        if (voiceManagerRef.current?.state === TutorState.PROCESSING || voiceManagerRef.current?.state === TutorState.ARIA_SPEAKING) {
          voiceManagerRef.current?.returnToSleep();
        }
      }
    }, 65000);

    // Get current concept being explained on chalkboard
    const currentConceptText = (sentencesRef.current && sentencesRef.current[savedLecturePositionRef.current]) ||
      (sentencesRef.current && sentencesRef.current[currentSentenceIdxRef.current]) ||
      activeLessonRef.current?.title || ''

    setVoiceStatusText(`✨ Question: "${cleanQuestion}"`)
    setChatMessages((prev) => [...prev, { sender: 'user', text: cleanQuestion }])
    setChatLoading(true)
    setInteractionPhase('THINKING')

    if (chatAbortControllerRef.current) {
      try { chatAbortControllerRef.current.abort(); } catch (_) {}
    }
    const qAbortController = new AbortController();
    chatAbortControllerRef.current = qAbortController;

    try {
      const historyToSend = (chatMessagesRef.current || []).slice(-8)
      const courseIdToUse = course?.id || activeCourseIdRef.current || 'active-course';
      const chatRes = await api.chatWithTutor(courseIdToUse, {
        message: cleanQuestion,
        courseTitle: course?.title || 'Safety & Operations Course',
        moduleTitle: activeLessonRef.current?.moduleTitle || activeLessonRef.current?.chapterTitle || '',
        lessonId: activeLessonRef.current?.id,
        lessonTitle: activeLessonRef.current?.title,
        slideNumber: currentPageNum,
        slideContent: currentDocPage?.text || '',
        previousExplanation: explanation || '',
        currentConcept: currentConceptText,
        language: selectedLanguageCode,
        conversationId: `conv_${courseIdToUse}`,
        conversationHistory: historyToSend,
        aiName: aiTutorName
      }, qAbortController.signal)
      if (!isMountedRef.current || qAbortController.signal.aborted) {
        clearTimeout(answeringWatchdog);
        return;
      }
      const ariaAnswer = chatRes.text || chatRes.reply || "I'm ready to help with your course questions!"
      setChatMessages((prev) => [...prev, { sender: 'aria', text: ariaAnswer }])
      setVoiceStatusText(`🎓 ${aiTutorName} is explaining...`)
      setInteractionPhase('ANSWERING')

      voiceManagerRef.current?.setState(TutorState.ARIA_SPEAKING)

      // Speak ARIA answer with 100% microphone suppression and echo recording
      speakAriaAnswer(ariaAnswer, () => {
        clearTimeout(answeringWatchdog);
        if (qAbortController.signal.aborted) return;
        isAnsweringRef.current = false
        if (wasLecturePlayingRef.current) {
          setInteractionPhase('RESUMING')
          const resumePhrase = RESUME_COURSE_PHRASES[selectedLanguageCode] || RESUME_COURSE_PHRASES.en
          setVoiceStatusText(`▶️ ${resumePhrase}`)
          setTimeout(() => {
            if (qAbortController.signal.aborted) return;
            speakAriaAnswer(resumePhrase, () => {
              resumeLectureFromExactPosition()
              setInteractionPhase('TEACHING')
            })
          }, 400)
        } else {
          setInteractionPhase('LISTENING')
          // Lecture was paused or idle: transition to follow-up listening so student can ask another question!
          const vm = voiceManagerRef.current;
          if (vm) {
            vm.ttsMutedUntil = 0;
            vm.setState(TutorState.FOLLOW_UP_LISTENING);
            vm.resetFollowUpTimeout();
            try {
              vm.restartSpeechRecognition?.(true);
            } catch (e) { }
          }
          setVoiceStatusText(`💬 ${aiTutorName} is listening for your next question...`);
        }
      })
    } catch (err) {
      clearTimeout(answeringWatchdog);
      if (err?.name === 'AbortError' || qAbortController.signal.aborted) {
        return;
      }
      console.error('[VOICE] ARIA AI Tutor chat error:', err)
      setChatMessages((prev) => [...prev, { sender: 'aria', text: `⚠️ ${err.message || 'The AI tutor is temporarily unavailable. Please try again in a moment.'}` }])
      isAnsweringRef.current = false
      setTimeout(() => {
        if (wasLecturePlayingRef.current) {
          const resumePhrase = RESUME_COURSE_PHRASES[selectedLanguageCode] || RESUME_COURSE_PHRASES.en
          setVoiceStatusText(`▶️ ${resumePhrase}`)
          speakAriaAnswer(resumePhrase, () => {
            resumeLectureFromExactPosition()
            voiceManagerRef.current?.returnToSleep()
          })
        } else {
          voiceManagerRef.current?.returnToSleep()
        }
      }, 1000)
    } finally {
      setChatLoading(false)
    }
  }

  // Centralized Voice Interaction & Always-On Hands-Free Microphone Lifecycle (8-State Machine)
  useEffect(() => {
    if (!handsFreeVoice) {
      if (voiceManagerRef.current) {
        voiceManagerRef.current.destroy()
        voiceManagerRef.current = null
      }
      setVoiceStatusText('')
      return
    }

    setVoiceStatusText(`🎙️ Always-On Mic Active (${currentLangObj.native}) — Say "${aiWakeWord}" anytime!`)

    const onWake = transcript => {
      if (!isMountedRef.current || isAnsweringRef.current) return
      const question = extractQuestionFromWakeWord(transcript, aiWakeWord, aiTutorName)
      const complete = question && !isDanglingFragment(question) && !isNoiseOrHallucination(question)
      interruptLectureAndWake(complete ? question : null)
    }

    const manager = new VoiceTutorManager({
      debug: false,
      followUpTimeoutMs: 12000,
      aiName: aiTutorName,
      wakeWord: aiWakeWord,
      onWakeWordDetected: onWake,
      onAudioCaptured: async (audioBlob, context = {}) => {
        if (!isMountedRef.current) return
        // Recorded while the lesson video was speaking (or had only just stopped)?
        context.overVideo = isLessonVideoPlaying() || Date.now() - videoPausedAtRef.current < 4000
        if (isTranscribingRef.current) {
          // Never drop a potential wake/question capture while an earlier chunk is still transcribing
          manager._pendingAudioCapture = { audioBlob, context }
          return
        }
        const runCapture = async (blob, ctx) => {
          isTranscribingRef.current = true
          try {
            const isWakeDetection = ctx.isWakeDetection || manager.state === TutorState.SLEEPING
            const res = await api.transcribeSpeech(blob, selectedLanguageCode)
            if (!isMountedRef.current || voiceManagerRef.current !== manager || isAnsweringRef.current) return;
            const transcription = (res?.text || '').trim()

            if (!transcription || isNoiseOrHallucination(transcription) || transcription.length < 3) {
              const recordedState = ctx.state
              // After wake, empty Whisper must NOT sleep — keep listening for the question
              if (
                recordedState === TutorState.ACTIVE_LISTENING ||
                recordedState === TutorState.FOLLOW_UP_LISTENING ||
                manager.state === TutorState.ACTIVE_LISTENING ||
                manager.state === TutorState.FOLLOW_UP_LISTENING ||
                manager.state === TutorState.PROCESSING
              ) {
                if (!isWakeDetection && recordedState !== TutorState.SLEEPING) {
                  manager.setState(TutorState.ACTIVE_LISTENING)
                  manager.resetFollowUpTimeout()
                  setVoiceStatusText(`👂 Still listening… ask your question (or say "${aiWakeWord}")`)
                  return
                }
              }
              if (isWakeDetection || manager.state === TutorState.SLEEPING) {
                if (manager.state !== TutorState.SLEEPING) manager.returnToSleep()
              }
              return
            }

            // The loose match takes "area" or "audio" for the tutor's name, and lessons say those words.
            const calledTutor = ctx.overVideo
              ? containsStrictWakeWord(transcription, aiWakeWord, aiTutorName)
              : containsWakeWord(transcription, aiWakeWord, aiTutorName)
            if (calledTutor) {
              manager._pendingAudioCapture = null
              onWake(transcription)
              return
            }

            const videoEcho = ctx.overVideo && !checkPendingRef.current && soundsLike(transcription, recentVideoSpeech())
            if (playingRef.current || isLessonVideoPlaying() || isAriaSpeakingRef.current || videoEcho || isLectureEcho(transcription)) {
              if (manager.state === TutorState.PROCESSING) {
                manager.returnToSleep()
              }
              return
            }

            if (isWakeDetection) {
              if (manager.state === TutorState.PROCESSING) manager.returnToSleep()
              return
            }

            // Final noise gate before LLM — reject ambient Whisper loops or dangling fragments
            if (isNoiseOrHallucination(transcription)) {
              if (manager.state === TutorState.PROCESSING) manager.returnToSleep()
              return
            }

            if (isDanglingFragment(transcription)) {
              if (
                manager.state === TutorState.PROCESSING ||
                manager.state === TutorState.ACTIVE_LISTENING ||
                manager.state === TutorState.FOLLOW_UP_LISTENING
              ) {
                manager.setState(TutorState.ACTIVE_LISTENING)
                manager.resetFollowUpTimeout()
                setVoiceStatusText('👂 Still listening… please continue your question')
              }
              return
            }

            handleVoiceQuestion(transcription)
          } catch (err) {
            console.warn('[VOICE] Voice transcription notice:', err?.message || err)
            if (manager.state !== TutorState.SLEEPING) {
              manager.returnToSleep()
            }
            setVoiceStatusText(`😴 Sleeping • Say "${aiWakeWord}" to wake`)
          } finally {
            isTranscribingRef.current = false
            const next = manager._pendingAudioCapture
            if (next && isMountedRef.current && voiceManagerRef.current === manager && !isAnsweringRef.current) {
              manager._pendingAudioCapture = null
              runCapture(next.audioBlob, next.context)
            }
          }
        }
        await runCapture(audioBlob, context)
      },
      onQuestionReady: (questionText) => {
        if (!isMountedRef.current) return;
        handleVoiceQuestion(questionText)
      },
      onReturnToSleep: () => {
        if (!isMountedRef.current) return;
        if (checkPendingRef.current) {
          // Still waiting on a check question: stay paused. The student can say the wake word
          // with their answer, type it, or press Skip.
          if (!checkPendingRef.current.answer) {
            setVoiceStatusText(`🙋 Say "${aiWakeWord}" and your answer, type it in the chat, or press Skip`)
          }
          return;
        }
        if (wasLecturePlayingRef.current) {
          const resumePhrase = RESUME_COURSE_PHRASES[selectedLanguageCode] || RESUME_COURSE_PHRASES.en
          setVoiceStatusText(`▶️ ${resumePhrase}`)
          speakAriaAnswer(resumePhrase, () => {
            resumeLectureFromExactPosition()
          })
        } else if (wasVideoPlayingRef.current) {
          // Woken without a question: the video must not stay paused.
          resumeLectureFromExactPosition()
        } else {
          setVoiceStatusText(`🎙️ Always-On Mic Active (${currentLangObj.native}) — Say "${aiWakeWord}" anytime!`)
        }
      }
    })

    manager.onStateChange((newState) => {
      if (!isMountedRef.current) return;
      setTutorVoiceState(newState)
      if (newState === TutorState.SLEEPING) {
        setVoiceStatusText(`🎙️ Always-On Mic Active (${currentLangObj.native}) — Say "${aiWakeWord}" anytime!`)
      } else if (newState === TutorState.WAKE_DETECTED) {
        setVoiceStatusText(`✨ "${aiWakeWord}" Detected! Waking up...`)
      } else if (newState === TutorState.ARIA_GREETING) {
        const ack = ACKNOWLEDGMENTS[selectedLanguageCode] || ACKNOWLEDGMENTS.en
        setVoiceStatusText(`👋 ${aiTutorName}: "${ack}"`)
      } else if (newState === TutorState.ACTIVE_LISTENING) {
        setVoiceStatusText(`👂 Listening for your question (${currentLangObj.native})...`)
      } else if (newState === TutorState.PROCESSING) {
        setVoiceStatusText(`⚡ ${aiTutorName} is searching course knowledge...`)
      } else if (newState === TutorState.ARIA_SPEAKING) {
        setVoiceStatusText(`🗣️ ${aiTutorName} is explaining...`)
      } else if (newState === TutorState.FOLLOW_UP_LISTENING) {
        setVoiceStatusText('💬 Ask a follow-up question, or wait to resume lecture...')
      } else if (newState === TutorState.RETURN_TO_SLEEP) {
        setVoiceStatusText('💤 Returning to standby mode...')
      } else if (newState === TutorState.ERROR) {
        setVoiceStatusText('⚠️ Microphone unavailable or permission denied.')
      }
    })

    manager.start(speechRecognitionLang)
    voiceManagerRef.current = manager

    return () => {
      if (voiceManagerRef.current) {
        voiceManagerRef.current.destroy()
        voiceManagerRef.current = null
      }
    }
    // Keep deps narrow — aiName/wakeWord updates must not remount (destroys mid-listen)
  }, [handsFreeVoice, speechRecognitionLang, course?.id, aiWakeWord, aiTutorName])

  // Hot-update wake config without destroying the mic session
  useEffect(() => {
    if (!voiceManagerRef.current) return
    voiceManagerRef.current.aiName = aiTutorName
    voiceManagerRef.current.wakeWord = aiWakeWord
    voiceManagerRef.current.options = {
      ...voiceManagerRef.current.options,
      aiName: aiTutorName,
      wakeWord: aiWakeWord
    }
  }, [aiTutorName, aiWakeWord])

  const activeLesson = useMemo(
    () => course?.lessons.find((lesson) => lesson.id === activeLessonId) || course?.lessons[0],
    [course, activeLessonId],
  )

  // Lessons are taught only by their generated video: no narrated script is fetched or spoken.
  useEffect(() => {
    if (!activeLesson?.id) return;
    setElapsedSeconds(0);
    elapsedSecondsRef.current = 0;
    setLoadingExplanation(false);
  }, [activeLesson?.id]);

  // Complete Unicode regex matching all emojis
  const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F000}-\u{1F02F}]|[\u{1F0A0}-\u{1F0FF}]|[\u{1F100}-\u{1F64F}]|[\u{1F680}-\u{1F6FF}]|[\u{1F900}-\u{1F9FF}]|[\u{1FA00}-\u{1FA6F}]|[\u{1FA70}-\u{1FAFF}]|[\u{2300}-\u{23FF}]|[\u{2B50}]|[\u{FE00}-\u{FE0F}]/gu

  // Helper to clean raw text for Speech TTS (removes hashtags, references, markdown symbols, placeholders, and emojis)
  const cleanForSpeech = (text) => {
    if (!text) return ''
    return stripSlidePlaceholders(cleanSpeechUtil(text))
  }

  // Helper to clean raw text for Chalkboard Display (removes emojis, references, #, ###, markdown symbols, placeholders, prompt leakage)
  const cleanForBoard = (text) => {
    if (!text) return ''
    return stripSlidePlaceholders(cleanUnsupportedWords(text))
  }

  // Spoken sentences of the lecture. With lesson beats (live class) each sentence also carries
  // its beat, its position in the beat, and whether it is the beat's check question.
  const lectureScript = useMemo(() => {
    if (!explanation) return { sentences: [], meta: [] }
    if (Array.isArray(lectureBeats) && lectureBeats.length > 0) {
      const items = buildBeatLecture(lectureBeats)
        .map(item => ({ ...item, text: cleanForSpeech(stripSlidePlaceholders(cleanUnsupportedWords(item.text))) }))
        .filter(item => item.text && item.text.length > 5 && (item.isCheck || !isNoiseOrHallucination(item.text)))
      if (items.length > 0) {
        return { sentences: items.map(item => item.text), meta: items }
      }
    }
    const cleanExp = stripSlidePlaceholders(cleanUnsupportedWords(explanation))
    const teacherSentences = buildTeacherLectureSentences(cleanExp, activeLesson?.title || '', course?.title || '', selectedLanguageCode)
    const lines = teacherSentences
      .map(s => cleanForSpeech(s))
      .filter(s => s && s.length > 5 && !isNoiseOrHallucination(s))

    return { sentences: lines, meta: [] }
  }, [explanation, lectureBeats, activeLesson?.title, course?.title, selectedLanguageCode])
  const sentences = lectureScript.sentences
  const liveClassActive = lectureScript.meta.length > 0
  sentenceMetaRef.current = lectureScript.meta
  lectureBeatsRef.current = liveClassActive ? lectureBeats : null
  liveClassActiveRef.current = liveClassActive

  // A check question belongs to one lesson in one language: drop it when either changes.
  useEffect(() => {
    if (checkPendingRef.current) {
      wasLecturePlayingRef.current = false
      isAnsweringRef.current = false
    }
    clearCheckPending()
  }, [activeLessonId, selectedLanguageCode])

  // Where the live class board is: the beat of the current sentence (or of the open question).
  const liveMetaIdx = Math.max(0, Math.min(currentSentenceIdx, lectureScript.meta.length - 1))
  const liveMeta = lectureScript.meta[liveMetaIdx] || null
  const liveBeatIdx = checkPending ? checkPending.beatIdx : (liveMeta?.beatIdx ?? 0)

  // Fetch published VideoOutput records from GET /api/v1/courses/:courseId/videos
  // While lesson videos are still being generated, check again (interval set by the backend) so a
  // lesson's video replaces the live class as soon as it is ready (no page reload needed).
  const [videoGenLive, setVideoGenLive] = useState(null)
  // Which course the lesson-video list has been loaded for: until then the page cannot know
  // whether a lesson has a video, so nothing may start narrating.
  const [videoInfoCourseId, setVideoInfoCourseId] = useState(null)
  useEffect(() => {
    if (!course?.id) return;
    let active = true;
    let timer = null;
    let lastVg = null;
    const load = () => {
      api.getCourseVideos(course.id)
        .then((res) => {
          if (!active) return;
          if (Array.isArray(res?.videos)) {
            setPublishedVideos(res.videos);
          }
          const vg = res?.videoGeneration || null;
          lastVg = vg;
          setVideoGenLive(vg);
          setVideoInfoCourseId(course.id);
          // Videos still coming: check every playerRefreshMs, so a finished lesson video replaces
          // the "Preparing" screen by itself. Otherwise check slowly, to notice a run the trainer
          // starts while the learner is on the page.
          if (vg?.playerRefreshMs) timer = setTimeout(load, vg.pending ? vg.playerRefreshMs : vg.playerRefreshMs * 3);
        })
        .catch(() => {
          if (!active) return;
          setVideoInfoCourseId(course.id);
          // A failed check while videos were coming: try again instead of stopping for good.
          if (lastVg?.pending && lastVg.playerRefreshMs) timer = setTimeout(load, lastVg.playerRefreshMs);
        });
    };
    load();
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [course?.id, selectedLanguageCode]);

  const videoGenState = course?.curriculumData?.videoGeneration || course?.curriculum?.videoGeneration || null;
  const courseVideosMap = useMemo(() => videoGenState?.videos || {}, [videoGenState]);
  const activeLanguageVideo = useMemo(() => {
    // 1. Prefer published VideoOutput records from /api/v1/courses/:courseId/videos
    if (publishedVideos.length > 0) {
      const lessonIdStr = activeLesson?.id != null ? String(activeLesson.id) : null;
      const lessonIdx = course?.lessons ? course.lessons.findIndex(l => String(l.id) === lessonIdStr) + 1 : null;
      const lessonMatches = publishedVideos.filter(v =>
        (v.lessonId != null && lessonIdStr && String(v.lessonId) === lessonIdStr) ||
        (v.lessonNumber != null && lessonIdx && Number(v.lessonNumber) === lessonIdx)
      );
      // Only this lesson's videos, or a whole-course video; never another lesson's video.
      const pool = lessonMatches.length > 0 ? lessonMatches : publishedVideos.filter(v => v.lessonId == null && v.lessonNumber == null);
      if (pool.length === 0) return null;
      const exact = pool.find(v => v.languageCode === selectedLanguageCode);
      if (exact) return { ...exact, language: exact.languageCode };
      const enFallback = pool.find(v => v.languageCode === 'en');
      if (enFallback) return { ...enFallback, language: enFallback.languageCode };
      return { ...pool[0], language: pool[0].languageCode };
    }

    // 2. Fallback to embedded curriculum.videoGeneration.videos map
    if (Object.keys(courseVideosMap).length > 0) {
      return courseVideosMap[selectedLanguageCode] || courseVideosMap.en || Object.values(courseVideosMap)[0] || null;
    }
    return null;
  }, [publishedVideos, activeLesson?.id, course?.lessons, courseVideosMap, selectedLanguageCode]);
  const hasAnyCourseVideo = Boolean(activeLanguageVideo?.videoUrl || activeLanguageVideo?.mp4Url);
  const lessonVideoReady = Boolean(activeLanguageVideo?.lessonId != null && String(activeLanguageVideo.lessonId) === String(activeLesson?.id));
  // Lessons are taught only by their generated video. What the player shows (first match wins):
  //   video       - this lesson's generated video (or a whole-course video)
  //   loading     - the lesson-video list is not loaded yet
  //   preparing   - videos are still coming (run in progress, or about to resume after a
  //                 backend restart) and this lesson has not failed in it
  //   unavailable - no video yet and none being made (or this lesson's video failed)
  const videoInfoLoaded = Boolean(course?.id) && videoInfoCourseId === course.id;
  const lessonFailedInRun = (Array.isArray(videoGenLive?.failedLessons) ? videoGenLive.failedLessons : [])
    .some((f) => String(f?.lessonId) === String(activeLesson?.id));
  const wholeCourseVideo = hasAnyCourseVideo && activeLanguageVideo?.lessonId == null && activeLanguageVideo?.lessonNumber == null;
  const playerMode = lessonVideoReady ? 'video'
    : !videoInfoLoaded ? 'loading'
    : ((videoGenLive?.pending ?? videoGenLive?.active) && !lessonFailedInRun) ? 'preparing'
    : wholeCourseVideo ? 'video'
    : 'unavailable';


  // Switching lessons: nothing of the previous lesson may keep running (ARIA's answer, a pending
  // "resume the video" after it, a check question already asked, the lecture voice). The old
  // <video> unmounts by itself (it is keyed by its URL); the ref already points at the new one.
  // Changing the teaching language gets the same teardown (an ARIA answer still streaming in the
  // old language must not be spoken over the new video).
  const previousLessonIdRef = useRef(`${activeLessonId}|${selectedLanguageCode}`)
  useEffect(() => {
    const key = `${activeLessonId}|${selectedLanguageCode}`;
    if (previousLessonIdRef.current === key) return;
    previousLessonIdRef.current = key;
    try { chatAbortControllerRef.current?.abort?.(); } catch (_) { /* already finished */ }
    chatAbortControllerRef.current = null;
    haltAllSkillBridgeAudio();
    isAriaSpeakingRef.current = false;
    isAnsweringRef.current = false;
    setIsAriaSpeaking(false);
    wasVideoPlayingRef.current = false;
    wasLecturePlayingRef.current = false;
    askedVideoChecksRef.current = new Set();
    heldFrameRef.current = null;
    clearTimeout(partQuestionTimerRef.current);
    const vm = voiceManagerRef.current;
    vm?.setLecturePlaying?.(false);
    if (vm && vm.state && vm.state !== TutorState.SLEEPING) vm.returnToSleep?.();
    setChatLoading(false);
  }, [activeLessonId, selectedLanguageCode]);
  const videoScenes = lessonVideoReady && Array.isArray(activeLanguageVideo?.scenes) ? activeLanguageVideo.scenes : [];
  const videoScenesRef = useRef([])
  videoScenesRef.current = videoScenes

  // An unanswered question does not hold the video up. The countdown stops while the student is
  // typing or speaking.
  useEffect(() => {
    if (checkPending?.source !== 'video' || checkPending.answer || chatInput.trim()) {
      setCheckSecondsLeft(null)
      return undefined
    }
    let left = CHECK_QUESTION_WAIT_SEC
    let held = 0
    setCheckSecondsLeft(left)
    const timer = setInterval(() => {
      const vm = voiceManagerRef.current
      const busy = isTranscribingRef.current || isAnsweringRef.current || isAriaSpeakingRef.current
        || vm?.isRecording || vm?.state === TutorState.PROCESSING
      // Background noise can look like speech, so it only holds the countdown for a while.
      if (busy && held < MAX_COUNTDOWN_HOLD_SEC) {
        held += 1
        return
      }
      left -= 1
      if (left > 0) setCheckSecondsLeft(left)
      else skipCheckQuestionRef.current?.()
    }, 1000)
    return () => clearInterval(timer)
  }, [checkPending, chatInput])

  useEffect(() => () => clearTimeout(partQuestionTimerRef.current), [])


  // Intelligently determine which visual to display for the active spoken sentence/concept
  const activeVisual = useMemo(() => {
    const list = (lessonVisuals && lessonVisuals.length > 0) ? lessonVisuals : (activeLesson?.visuals || []);
    if (!list || list.length === 0) return null;

    const sizeOf = (vis) => vis.sizeBytes || (typeof vis.dataUrl === 'string' ? vis.dataUrl.length : 0);
    const isFullSlide = (vis) =>
      String(vis.id || '').startsWith('full_slide') ||
      String(vis.id || '').startsWith('full_page') ||
      String(vis.purpose || '').toLowerCase().includes('exact powerpoint') ||
      String(vis.purpose || '').toLowerCase().includes('exact document page');

    const photos = list.filter((vis) =>
      (vis.dataUrl || vis.url) && (isFullSlide(vis) || sizeOf(vis) >= 50000)
    );
    const pool = photos.length > 0 ? photos : list.filter((vis) => vis.dataUrl || vis.url);
    if (pool.length === 0) return null;

    const ranked = [...pool].sort((a, b) => {
      if (isFullSlide(a) !== isFullSlide(b)) return isFullSlide(a) ? -1 : 1;
      return sizeOf(b) - sizeOf(a);
    });

    if (ranked.length === 1) return ranked[0];

    const sourceSlides = Array.isArray(activeLesson?.sourceSlides) ? activeLesson.sourceSlides : [];
    if (sourceSlides.length > 0) {
      const bySlide = ranked.find((vis) => sourceSlides.includes(vis.sourceSlide || vis.sourcePage));
      if (bySlide) return bySlide;
    }

    return ranked[0];
  }, [lessonVisuals, activeLesson?.visuals, activeLesson?.sourceSlides]);

  const resolveMediaUrl = (url, fallbackSlideNum = 1) => {
    if (!url) {
      if (course?.id) {
        return api.getCourseSlideImageUrl(course.id, fallbackSlideNum);
      }
      return null;
    }
    if (typeof url === 'string') {
      if (url.startsWith('data:')) return url;
      if (url.startsWith('http://') || url.startsWith('https://')) return url;
      if (url.startsWith('/api')) return api.getAuthenticatedMediaUrl(url);
    }
    return url;
  };

  // Reset slide image load error when current page or lesson changes
  useEffect(() => {
    setSlideImageLoadError(false);
  }, [currentPageNum, activeLessonId]);

  // Universal Document Viewer Page Extraction (PDF, PPTX, PPT, DOCX, DOC, Images)
  const documentPages = useMemo(() => {
    // 1. Check slides (PPTX, PPT)
    const slidesList = (Array.isArray(course?.slides) && course.slides.length > 0)
      ? course.slides
      : (Array.isArray(course?.curriculumData?.slides) && course.curriculumData.slides.length > 0)
        ? course.curriculumData.slides
        : (course?.curriculum && typeof course.curriculum === 'object' && Array.isArray(course.curriculum.slides) && course.curriculum.slides.length > 0)
          ? course.curriculum.slides
          : null;

    if (slidesList && slidesList.length > 0) {
      return slidesList.map((s, idx) => {
        const sNum = s.slideNumber || idx + 1;
        const fullImg = s.fullSlideImage ||
          (Array.isArray(s.images) ? (s.images.find(im => String(im.id || '').startsWith('full_slide') || String(im.id || '').startsWith('slide_') || im.purpose?.includes('exact powerpoint')) || s.images[0]) : null) ||
          s.image;
        const rawUrl = fullImg?.url || fullImg?.dataUrl || (typeof fullImg === 'string' ? fullImg : null) || s.image;
        const imgUrl = rawUrl ? resolveMediaUrl(rawUrl, sNum) : null;
        return {
          pageNumber: sNum,
          title: s.title || `Slide ${sNum}`,
          type: 'slide',
          image: imgUrl,
          text: s.fullText || '',
          headings: s.headings || [],
          paragraphs: s.paragraphs || [],
          tables: s.tables || [],
          bulletPoints: s.bulletPoints || [],
          speakerNotes: s.speakerNotes || ''
        };
      });
    }

    // 2. Check pages (PDF, DOCX, Images, Text)
    const pagesList = (Array.isArray(course?.pages) && course.pages.length > 0)
      ? course.pages
      : (Array.isArray(course?.curriculumData?.pages) && course.curriculumData.pages.length > 0)
        ? course.curriculumData.pages
        : (course?.curriculum && typeof course.curriculum === 'object' && Array.isArray(course.curriculum.pages) && course.curriculum.pages.length > 0)
          ? course.curriculum.pages
          : null;

    if (pagesList && pagesList.length > 0) {
      return pagesList.map((p, idx) => {
        const pNum = p.page_number || p.pageNumber || idx + 1;
        const fullImg = p.pageImage ||
          (Array.isArray(p.images) ? (p.images.find(im => String(im.id || '').startsWith('full_page') || im.purpose?.includes('exact document page')) || p.images[0]) : null) ||
          p.image;
        const rawUrl = fullImg?.url || fullImg?.dataUrl || (typeof fullImg === 'string' ? fullImg : null) || p.image;
        const imgUrl = rawUrl ? resolveMediaUrl(rawUrl, pNum) : null;
        return {
          pageNumber: pNum,
          title: p.title || `Page ${pNum}`,
          type: 'page',
          image: imgUrl,
          text: p.text || '',
          headings: p.headings || [],
          paragraphs: p.paragraphs || [],
          bulletPoints: p.bulletPoints || []
        };
      });
    }

    // 3. Fallback: Check curriculum.lessons with visuals or slideData
    if (Array.isArray(course?.lessons) && course.lessons.length > 0) {
      return course.lessons.map((l, idx) => {
        const sNum = l.sourceSlides?.[0] || idx + 1;
        const v = (Array.isArray(l.visuals) ? (l.visuals.find(vis => String(vis.id || '').startsWith('full_')) || l.visuals[0]) : null) || l.slideData?.images?.[0];
        const rawUrl = v?.dataUrl || v?.url;
        const imgUrl = rawUrl ? resolveMediaUrl(rawUrl, sNum) : null;
        return {
          pageNumber: sNum,
          title: l.title || `Section ${idx + 1}`,
          type: 'section',
          image: imgUrl,
          text: l.slideData?.fullText || l.explanation || '',
          headings: l.slideData?.headings || [],
          paragraphs: l.slideData?.paragraphs || [],
          bulletPoints: l.slideData?.bulletPoints || []
        };
      });
    }

    return [];
  }, [course]);

  const totalPages = useMemo(() => Math.max(1, documentPages.length), [documentPages]);

  const currentDocPage = useMemo(() => {
    if (!documentPages || documentPages.length === 0) return null;
    return documentPages.find(p => p.pageNumber === currentPageNum) || documentPages[0];
  }, [documentPages, currentPageNum]);

  const fileTypeBadge = useMemo(() => {
    const ext = (course?.fileName || '').split('.').pop()?.toLowerCase();
    const type = (course?.fileType || course?.curriculumData?.fileType || course?.curriculum?.fileType || ext || '').toLowerCase();
    if (type.includes('pdf')) return 'PDF DOCUMENT';
    if (type.includes('ppt')) return 'POWERPOINT SLIDES';
    if (type.includes('doc')) return 'WORD DOCUMENT';
    if (['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tiff', 'image'].includes(type)) return 'ORIGINAL IMAGE';
    return `${(ext || 'TRAINING').toUpperCase()} DOCUMENT`;
  }, [course]);

  // Synchronize currentPageNum when activeLesson changes
  useEffect(() => {
    if (activeLesson) {
      const pageNum = activeLesson.sourceSlides?.[0] || (course?.lessons ? course.lessons.findIndex(l => l.id === activeLesson.id) + 1 : 1);
      if (pageNum && pageNum !== currentPageNum) {
        setCurrentPageNum(pageNum);
      }
    }
  }, [activeLesson, course?.lessons]);

  const handleNavigatePage = (targetPageNum) => {
    if (targetPageNum < 1 || targetPageNum > totalPages) return;
    setCurrentPageNum(targetPageNum);
    // Explaining a single page replaces the live class beats for now.
    clearCheckPending();
    setLectureBeats(null);

    const matchingLesson = course?.lessons?.find(l => {
      const s = Array.isArray(l.sourceSlides) ? l.sourceSlides : [l.id];
      return s.includes(targetPageNum);
    });

    if (matchingLesson && matchingLesson.id !== activeLessonId) {
      setActiveLessonId(matchingLesson.id);
    }

    try {
      if (window._skillbridgeCurrentAudio) {
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      }
      window.speechSynthesis.cancel();
    } catch (e) {}

    // Instant client cache hit for visited slides
    const cacheKey = `${course?.id}_slide_${targetPageNum}_${selectedLanguageCode}`;
    if (lessonExplanationClientCache.has(cacheKey)) {
      const cachedExp = lessonExplanationClientCache.get(cacheKey);
      setExplanation(cachedExp);
      setLoadingExplanation(false);
      setPipelineState('READY');
      setCurrentSentenceIdx(0);
      setElapsedSeconds(0);
      if (playingRef.current) setPlaying(true);
      return;
    }

    // Instant cache hit from pre-loaded course slides payload
    const slidesList = (Array.isArray(course?.slides) && course.slides.length > 0)
      ? course.slides
      : ((Array.isArray(course?.curriculumData?.slides) && course.curriculumData.slides.length > 0)
        ? course.curriculumData.slides
        : (course?.curriculum?.slides || []));
    const targetSlide = slidesList.find(s => (s.slideNumber || s.sourceSlide) === targetPageNum);
    const preCachedSlideExp = targetSlide?.isAiTaught === true
      ? (targetSlide?.explanations?.[selectedLanguageCode] || (selectedLanguageCode === 'en' ? targetSlide?.explanation : null))
      : null;

    if (preCachedSlideExp && typeof preCachedSlideExp === 'string' && preCachedSlideExp.length > 20) {
      lessonExplanationClientCache.set(cacheKey, preCachedSlideExp);
      setExplanation(preCachedSlideExp);
      setLoadingExplanation(false);
      setPipelineState('READY');
      setCurrentSentenceIdx(0);
      setElapsedSeconds(0);
      if (playingRef.current) setPlaying(true);
      return;
    }

    setLoadingExplanation(true);
    const request = ++explanationRequest.current;
    setExplanationError(false);
    setExplanation('');

    api.explainCoursePage(course.id, targetPageNum, selectedLanguageCode)
      .then(res => {
        if (!isMountedRef.current || explanationRequest.current !== request) return;
        setTutorGuidance({
          keyPoints: res.key_points || [],
          safetyWarnings: res.safety_warnings || [],
          transition: res.suggested_next_transition || ''
        });
        const exp = res.spoken_explanation || res.explanation || '';
        if (exp) {
          lessonExplanationClientCache.set(cacheKey, exp);
          setExplanation(exp);
          setCurrentSentenceIdx(0);
          setElapsedSeconds(0);
          if (playingRef.current) setPlaying(true);
        }
        setLoadingExplanation(false);
      })
      .catch(err => {
        if (!isMountedRef.current || explanationRequest.current !== request) return;
        console.warn('Page explain notice:', err.message);
        setLoadingExplanation(false);
      });
  };

  const getRealLessonDurationStr = (lesson, activeExp = null, idx = 0) => {
    // Check active loaded explanation, or the lesson's stored explanation
    const expText = (activeExp && activeExp.length > 30)
      ? activeExp
      : (lesson?.explanation || lesson?.explanations?.en || '');

    if (expText && expText.length > 30) {
      const words = expText.split(/\s+/).length;
      const secs = Math.max(60, Math.min(240, Math.round(words / 2.2)));
      const m = Math.floor(secs / 60).toString().padStart(2, '0');
      const s = Math.floor(secs % 60).toString().padStart(2, '0');
      return `${m}:${s}`;
    }

    if (lesson?.duration) {
      const str = String(lesson.duration).trim();
      if (str.includes(':')) {
        const parts = str.split(':').map(p => parseInt(p, 10) || 0);
        const totalSecs = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (totalSecs > 0 && totalSecs <= 300) {
          const m = Math.floor(totalSecs / 60).toString().padStart(2, '0');
          const s = Math.floor(totalSecs % 60).toString().padStart(2, '0');
          return `${m}:${s}`;
        }
      }
    }

    // Deterministic fallback
    const baseSecs = 65 + ((idx * 17) % 55);
    const m = Math.floor(baseSecs / 60).toString().padStart(2, '0');
    const s = Math.floor(baseSecs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  const parseDurationSeconds = (durationStr) => {
    if (!durationStr) return 105;
    if (typeof durationStr === 'number') return durationStr;

    const str = String(durationStr).trim();
    if (str.includes(':')) {
      const parts = str.split(':').map(p => parseInt(p, 10) || 0);
      if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
      } else if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
    } else if (str.toLowerCase().includes('m')) {
      const num = parseInt(str, 10);
      if (!isNaN(num)) return num * 60;
    }
    const parsed = parseInt(str, 10);
    return !isNaN(parsed) && parsed > 0 ? parsed : 105;
  };

  const activeRealDurationStr = useMemo(() => {
    const idx = course?.lessons?.findIndex(l => l.id === activeLesson?.id) ?? 0;
    return getRealLessonDurationStr(activeLesson, explanation, idx >= 0 ? idx : 0);
  }, [activeLesson, explanation, course?.lessons]);

  const totalSeconds = useMemo(() => {
    return parseDurationSeconds(activeRealDurationStr);
  }, [activeRealDurationStr]);

  // Live real-time playback elapsed seconds state
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const elapsedSecondsRef = useRef(0);

  useEffect(() => {
    elapsedSecondsRef.current = elapsedSeconds;
  }, [elapsedSeconds]);

  // Continuously persist current playback position when sentence or time advances
  useEffect(() => {
    if (activeLesson?.id && !isLessonDone(activeLesson.id) && (currentSentenceIdx > 0 || elapsedSeconds > 0)) {
      saveLessonPlayback(activeLesson.id, currentSentenceIdx, elapsedSeconds);
    }
  }, [activeLesson?.id, currentSentenceIdx, elapsedSeconds]);

  // Align elapsedSeconds when concept index changes during initial lesson open or manual seek (NOT during active playback to prevent skipping)
  useEffect(() => {
    if (!loadingExplanation && sentences.length > 0 && totalSeconds > 0 && !playing) {
      const sentenceSec = Math.min(
        totalSeconds,
        Math.round((currentSentenceIdx / Math.max(1, sentences.length)) * totalSeconds)
      );
      setElapsedSeconds(sentenceSec);
      elapsedSecondsRef.current = sentenceSec;
    }
  }, [currentSentenceIdx, loadingExplanation, sentences.length, totalSeconds, playing]);

  // Real-time second-by-second ticking ONLY when playing and actively speaking
  useEffect(() => {
    if (!playing || loadingExplanation || loadingQuiz || !isAriaSpeaking) return;

    const interval = setInterval(() => {
      setElapsedSeconds((prev) => {
        const next = prev + 1;
        if (next >= totalSeconds) {
          return totalSeconds;
        }
        elapsedSecondsRef.current = next;
        return next;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [playing, loadingExplanation, loadingQuiz, isAriaSpeaking, totalSeconds]);

  const formatTime = (s) => {
    const total = Math.max(0, Math.round(s || 0));
    const mins = Math.floor(total / 60).toString().padStart(2, '0');
    const secs = Math.floor(total % 60).toString().padStart(2, '0');
    return `${mins}:${secs}`;
  };

  const formattedTimeString = useMemo(() => {
    if (loadingExplanation) {
      return `00:00 / ${activeRealDurationStr}`;
    }
    return `${formatTime(elapsedSeconds)} / ${formatTime(totalSeconds)}`;
  }, [loadingExplanation, elapsedSeconds, totalSeconds, activeRealDurationStr]);

  const utteranceRef = useRef(null);

  const handleTogglePlay = () => {
    if (!playing && checkPendingRef.current) {
      skipCheckQuestion();
      return;
    }
    if (!playing) {
      isManuallyPausedRef.current = false;
      autoplayAttemptedRef.current = true;
      setAutoplayBlocked(false);
      if (currentSentenceIdx >= sentences.length - 1 && elapsedSeconds >= totalSeconds - 1) {
        setCurrentSentenceIdx(0);
        currentSentenceIdxRef.current = 0;
        setElapsedSeconds(0);
        elapsedSecondsRef.current = 0;
      }
      try {
        if (window._skillbridgeCurrentAudio) {
          window._skillbridgeCurrentAudio.pause();
          window._skillbridgeCurrentAudio.currentTime = 0;
          window._skillbridgeCurrentAudio = null;
        }
        window.speechSynthesis.cancel();
      } catch (e) { }
      playingRef.current = true;
      setPlaying(true);
      setChatCollapsed(true);
      requestPlayerFullscreen();
    } else {
      isManuallyPausedRef.current = true;
      savedLecturePositionRef.current = currentSentenceIdxRef.current;
      playingRef.current = false;
      if (speechTimeoutRef.current) {
        clearTimeout(speechTimeoutRef.current);
        speechTimeoutRef.current = null;
      }
      if (watchdogRef.current) {
        clearTimeout(watchdogRef.current);
        watchdogRef.current = null;
      }
      if (window._skillbridgeCurrentAudio) {
        try {
          window._skillbridgeCurrentAudio.onended = null;
          window._skillbridgeCurrentAudio.onerror = null;
          window._skillbridgeCurrentAudio.onplay = null;
          window._skillbridgeCurrentAudio.ontimeupdate = null;
          window._skillbridgeCurrentAudio.pause();
          window._skillbridgeCurrentAudio.currentTime = 0;
          window._skillbridgeCurrentAudio.src = '';
          window._skillbridgeCurrentAudio = null;
        } catch (e) { }
      }
      try {
        window.speechSynthesis.cancel();
      } catch (e) { }
      setIsAriaSpeaking(false);
      isAriaSpeakingRef.current = false;
      setActiveSpokenWord('');
      setPlaying(false);
      if (activeLesson?.id && !isLessonDone(activeLesson.id)) {
        saveLessonPlayback(activeLesson.id, currentSentenceIdxRef.current, elapsedSecondsRef.current);
      }
    }
  };

  // Key takeaways bullet points for Transcript Box
  const lectureNotesList = useMemo(() => {
    if (!explanation) {
      return [
        'Frontend: Client-side logic (React, HTML/CSS, JavaScript)',
        'Backend: Server-side logic (Node.js, Express, API routes)',
        'Database: Storing data (SQL vs NoSQL, schema design)'
      ]
    }
    const lines = explanation.split('\n').map(l => cleanForBoard(l)).filter(l => l.length > 5)
    if (lines.length >= 3) return lines.slice(0, 4)
    return [
      'Frontend: Client-side logic (React, HTML/CSS, JavaScript)',
      'Backend: Server-side logic (Node.js, Express, API routes)',
      'Database: Storing data (SQL vs NoSQL, schema design)'
    ]
  }, [explanation])

  const handleTakeChapterAssessmentRef = useRef(null);


  useEffect(() => {
    activeLessonRef.current = activeLesson
  }, [activeLesson])

  useEffect(() => {
    sentencesRef.current = sentences
  }, [sentences])

  const overallProgressPercentage = useMemo(() => {
    if (!course?.lessons || course.lessons.length === 0) return 0
    const completedCount = course.lessons.filter(l => isLessonDone(l.id) || l.status === 'done').length
    return Math.min(100, Math.max(0, Math.round((completedCount / course.lessons.length) * 100)))
  }, [completedLessons, course?.lessons])

  const highestUnlockedIdx = useMemo(() => {
    let maxIdx = 0
    if (!course?.lessons) return 0
    course.lessons.forEach((l, idx) => {
      const isDone = isLessonDone(l.id) || l.status === 'done'
      if (isDone) {
        maxIdx = Math.max(maxIdx, idx + 1)
      }
    })
    return maxIdx
  }, [course?.lessons, completedLessons])

  const activeLessonIndex = useMemo(() => {
    if (!course?.lessons || !activeLesson) return 0
    const idx = course.lessons.findIndex(l => l.id === activeLesson.id)
    return idx >= 0 ? idx : 0
  }, [course?.lessons, activeLesson])

  const isNavigatingAssessmentRef = useRef(false)

  const handleTakeChapterAssessment = async () => {
    if (!activeLesson || isNavigatingAssessmentRef.current) return
    isNavigatingAssessmentRef.current = true
    setPlaying(false)
    window.speechSynthesis?.cancel()
    if (voiceManagerRef.current) {
      voiceManagerRef.current.setLecturePlaying(false)
    }
    setLoadingQuiz(true)
    markLessonCompleted(activeLesson.id)

    const currentIdx = course.lessons.findIndex(l => l.id === activeLesson.id)
    const nextLesson = course.lessons[currentIdx + 1]
    const nextLessonId = nextLesson ? nextLesson.id : null

    try {
      const quizRes = await api.getLessonQuiz(course.id, activeLesson.id, activeLesson.title, selectedLanguageCode)
      setLoadingQuiz(false)
      onAssessment?.(course, activeLesson, quizRes?.quiz || null, nextLessonId)
    } catch (err) {
      console.warn('RAG quiz generation fallback:', err)
      setLoadingQuiz(false)
      onAssessment?.(course, activeLesson, null, nextLessonId)
    }
  }

  handleTakeChapterAssessmentRef.current = handleTakeChapterAssessment

  const handleSendChat = (e) => {
    e.preventDefault()
    if (!chatInput.trim() || chatLoading) return

    const userMsg = chatInput.trim()
    setChatInput('')

    if (checkPendingRef.current && !checkPendingRef.current.answer) {
      answerCheckQuestion(userMsg)
      return
    }

    // If lecture is playing, immediately stop lecture synchronously
    const wasPlaying = Boolean(playingRef.current || playing);
    if (videoPlayerRef.current && !videoPlayerRef.current.paused) {
      wasVideoPlayingRef.current = true;
      try { videoPlayerRef.current.pause(); } catch (_) {}
    }
    if (wasPlaying) {
      if (!wasLecturePlayingRef.current) {
        wasLecturePlayingRef.current = true;
        savedLecturePositionRef.current = currentSentenceIdxRef.current;
      }
      playingRef.current = false;
      setPlaying(false);
      voiceManagerRef.current?.setLecturePlaying(false);
    }
    if (speechTimeoutRef.current) {
      clearTimeout(speechTimeoutRef.current);
      speechTimeoutRef.current = null;
    }
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
    if (utteranceRef.current) {
      utteranceRef.current.onstart = null;
      utteranceRef.current.onend = null;
      utteranceRef.current.onerror = null;
      utteranceRef.current.onboundary = null;
      utteranceRef.current = null;
    }
    window._activeSpeechUtterance = null;
    if (window._skillbridgeCurrentAudio) {
      try {
        window._skillbridgeCurrentAudio.onended = null;
        window._skillbridgeCurrentAudio.onerror = null;
        window._skillbridgeCurrentAudio.pause();
        window._skillbridgeCurrentAudio.currentTime = 0;
        window._skillbridgeCurrentAudio = null;
      } catch (e) { }
    }
    try {
      window.speechSynthesis.cancel();
      preloadedAudioMap.current.clear();
    } catch (e) { }

    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current)
      followUpTimerRef.current = null
    }

    // Synchronously engage lockouts so the microphone will NOT listen to the tutor's own audio
    isAnsweringRef.current = true
    voiceManagerRef.current?.setState?.(TutorState.PROCESSING)
    voiceManagerRef.current?.setConversationMode?.(true)

    setChatMessages(prev => [...prev, { sender: 'user', text: userMsg }])
    setChatLoading(true)
    inConversationModeRef.current = true
    setVoiceStatusText(`✨ Question: "${userMsg}"`)

    // 60s Safety Watchdog prevents permanent answering lock if network or LLM is delayed
    const chatAnsweringWatchdog = setTimeout(() => {
      if (isMountedRef.current && isAnsweringRef.current) {
        console.warn('[CHAT] Tutor answering watchdog triggered (60s)');
        isAnsweringRef.current = false;
        setChatLoading(false);
      }
    }, 60000);

    const currentConceptText = (sentencesRef.current && sentencesRef.current[savedLecturePositionRef.current]) ||
      (sentencesRef.current && sentencesRef.current[currentSentenceIdxRef.current]) ||
      activeLessonRef.current?.title || ''

    const courseIdToUse = course?.id || activeCourseIdRef.current || 'active-course';
    api.chatWithTutor(courseIdToUse, {
      message: userMsg,
      courseTitle: course?.title || 'Safety & Operations Course',
      lessonId: activeLessonRef.current?.id,
      lessonTitle: activeLessonRef.current?.title,
      currentConcept: currentConceptText,
      language: selectedLanguageCode,
      conversationId: `conv_${courseIdToUse}`,
      conversationHistory: (chatMessagesRef.current || []).slice(-8),
      aiName: aiTutorName
    })
      .then(res => {
        if (!isMountedRef.current) {
          clearTimeout(chatAnsweringWatchdog);
          isAnsweringRef.current = false;
          return;
        }
        const ariaAnswer = res.text || res.reply || "I'm ready to help with your course questions!"
        setChatMessages(prev => [...prev, { sender: 'aria', text: ariaAnswer }])
        setVoiceStatusText(`🎓 ${aiTutorName} is answering...`)
        setChatLoading(false)

        speakAriaAnswer(ariaAnswer, () => {
          clearTimeout(chatAnsweringWatchdog);
          isAnsweringRef.current = false;
          if (wasLecturePlayingRef.current) {
            const resumePhrase = RESUME_COURSE_PHRASES[selectedLanguageCode] || RESUME_COURSE_PHRASES.en;
            setVoiceStatusText(`▶️ ${resumePhrase}`);
            setTimeout(() => {
              speakAriaAnswer(resumePhrase, () => {
                resumeLectureFromExactPosition();
                voiceManagerRef.current?.returnToSleep();
              });
            }, 400);
          } else if (handsFreeVoiceRef.current) {
            isAwakeRef.current = true;
            inConversationModeRef.current = true;
            voiceManagerRef.current?.setState?.(TutorState.FOLLOW_UP_LISTENING);
            setVoiceStatusText(`💬 ${aiTutorName} is listening for follow-up (or say "Resume")...`);
            followUpTimerRef.current = setTimeout(() => {
              voiceManagerRef.current?.returnToSleep?.();
              resumeLectureFromExactPosition();
            }, 6000);
          } else {
            voiceManagerRef.current?.returnToSleep?.();
            setVoiceStatusText('');
          }
        })
      })
      .catch(err => {
        clearTimeout(chatAnsweringWatchdog);
        isAnsweringRef.current = false;
        if (!isMountedRef.current) return;
        console.error('Chat tutor error:', err);
        setChatMessages(prev => [...prev, { sender: 'aria', text: `⚠️ ${err.message || 'The AI tutor is temporarily unavailable. Please try again in a moment.'}` }])
        setChatLoading(false)
        if (wasLecturePlayingRef.current) {
          setTimeout(() => {
            resumeLectureFromExactPosition()
          }, 1500)
        } else {
          voiceManagerRef.current?.returnToSleep?.()
          setVoiceStatusText('')
        }
      })
  }

  // Comprehensive Back button exit handler ensuring immediate speech cancellation
  const handleExit = () => {

    // 1. Immediately flag unmounted and stop all playback flags BEFORE triggering Web Speech cancel
    isMountedRef.current = false;
    setPlaying(false);
    playingRef.current = false;
    setIsAriaSpeaking(false);
    isAriaSpeakingRef.current = false;
    isAnsweringRef.current = false;
    wasLecturePlayingRef.current = false;

    // 2. Detach utterance listeners so onend/onerror cannot fire next sentence
    if (utteranceRef.current) {
      utteranceRef.current.onstart = null;
      utteranceRef.current.onend = null;
      utteranceRef.current.onerror = null;
      utteranceRef.current = null;
    }

    // 3. Halt all audio elements, speech synthesis queue, and intervals
    haltAllSkillBridgeAudio();

    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
    if (awakeTimerRef.current) {
      clearTimeout(awakeTimerRef.current);
      awakeTimerRef.current = null;
    }

    if (voiceManagerRef.current) {
      try {
        voiceManagerRef.current.destroy();
      } catch (e) { }
      voiceManagerRef.current = null;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      try { mediaRecorderRef.current.stop(); } catch (e) { }
      mediaRecorderRef.current = null;
    }

    if (micStreamRef.current) {
      try {
        micStreamRef.current.getTracks().forEach(t => t.stop());
      } catch (e) { }
      micStreamRef.current = null;
    }

    if (activeLessonRef.current?.id && !isLessonDone(activeLessonRef.current.id)) {
      saveLessonPlayback(activeLessonRef.current.id, currentSentenceIdxRef.current, elapsedSecondsRef.current);
    }

    onExit?.();
  };

  // Unified module grouping for course curriculum
  const moduleGroups = useMemo(() => {
    const rawLessons = (course.lessons && course.lessons.length > 0)
      ? course.lessons
      : (course.curriculum && Array.isArray(course.curriculum) && course.curriculum.length > 0 && course.curriculum[0].lessons)
        ? course.curriculum.flatMap(m => m.lessons || [])
        : [];
    if (!rawLessons || !rawLessons.length) return []
    const groups = []
    let currentGroup = null

    rawLessons.forEach((rawLesson, index) => {
      const lesson = {
        ...rawLesson,
        title: cleanUnsupportedWords(rawLesson.title, `Lesson ${index + 1}`)
      }
      const rawModule = cleanUnsupportedWords(lesson.moduleTitle || lesson.chapterTitle || 'Module 1', 'Module 1')
      if (!currentGroup || currentGroup.moduleTitle !== rawModule) {
        currentGroup = {
          moduleTitle: rawModule,
          lessons: []
        }
        groups.push(currentGroup)
      }
      currentGroup.lessons.push({ lesson, index })
    })

    return groups
  }, [course.lessons, course.curriculum])

  const lessonsTotal = course.lessons?.length || 0
  const nextLessonInList = course.lessons?.[activeLessonIndex + 1] || null
  const nextLessonUnlocked = Boolean(nextLessonInList) && (isLessonDone(activeLesson?.id) || activeLesson?.status === 'done' || activeLessonIndex + 1 <= highestUnlockedIdx)
  const ariaTalking = isAriaSpeaking || tutorVoiceState === TutorState.ARIA_SPEAKING || tutorVoiceState === TutorState.ARIA_GREETING
  const ariaListening = tutorVoiceState === TutorState.ACTIVE_LISTENING || tutorVoiceState === TutorState.FOLLOW_UP_LISTENING
  const openLesson = (lessonId) => {
    if (!lessonId || lessonId === activeLesson?.id) return
    haltAllSkillBridgeAudio()
    autoPlayNextVideoRef.current = true
    setElapsedSeconds(0)
    setActiveLessonId(lessonId)
  }
  // "Ask ARIA" from the player: open the chat and put the cursor in it (no voice is started, so
  // nothing talks over anything; the avatar is there for voice).
  const focusAriaChat = () => {
    setChatCollapsed(false)
    setTimeout(() => {
      const input = chatInputRef.current
      if (!input) return
      input.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
      input.focus({ preventScroll: true })
    }, 60)
  }
  const fmtClock = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0))
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }

  return (
    <div className="min-h-screen lg:h-screen lg:max-h-screen overflow-y-auto lg:overflow-hidden bg-slate-100/70 text-slate-900 flex flex-col font-sans">
      <style>{`
        .lesson-video video::cue { font-size: 0.72em; line-height: 1.3; background: rgba(2, 6, 23, 0.72); color: #f8fafc; }
        .no-scrollbar::-webkit-scrollbar { display: none; width: 0px; height: 0px; }
        .no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
        .thin-scroll { scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
      `}</style>

      {/* Top bar: back, course, progress, language */}
      <header className="shrink-0 bg-white border-b border-slate-200">
        <div className="px-3 sm:px-5 h-14 flex items-center gap-3 sm:gap-4">
          <button
            type="button"
            onClick={handleExit}
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer border-0 bg-transparent"
          >
            <span aria-hidden="true">←</span> Back
          </button>
          <div className="h-6 w-px bg-slate-200 hidden sm:block" />
          <div className="h-8 w-8 shrink-0 rounded-lg bg-[#2563eb] text-white hidden sm:flex items-center justify-center">
            <CourseBookIcon className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-sm font-bold text-slate-900 truncate">{cleanUnsupportedWords(course.title)}</h1>
            <div className="flex items-center gap-2 mt-0.5">
              <div className="h-1.5 w-28 sm:w-40 rounded-full bg-slate-200 overflow-hidden">
                <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${overallProgressPercentage}%` }} />
              </div>
              <span className="text-[11px] text-slate-500 font-medium tabular-nums">{overallProgressPercentage}% complete</span>
            </div>
          </div>
          {(videoGenLive?.pending ?? videoGenLive?.active) && playerMode !== 'preparing' && (
            <span className="hidden md:inline-flex items-center gap-1.5 rounded-full bg-amber-50 border border-amber-200 px-2.5 py-1 text-[11px] font-semibold text-amber-700">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
              Making videos {videoGenLive?.progress || 0}%
            </span>
          )}
          <label className="flex items-center gap-1.5 text-xs text-slate-500">
            <span className="hidden sm:inline font-medium">Language</span>
            <select
              value={selectedLanguageCode}
              onChange={(e) => handleLanguageChange(e.target.value)}
              className="h-8 bg-white border border-slate-200 rounded-lg px-2 text-xs font-semibold text-slate-800 hover:border-slate-300 focus:outline-none focus:ring-2 focus:ring-[#ff8c21]/30 focus:border-[#ff8c21] cursor-pointer transition"
            >
              {LANGUAGES.map((lang) => (
                <option key={lang.value} value={lang.value}>{lang.label}</option>
              ))}
            </select>
          </label>
        </div>
      </header>

      <main className={`w-full p-3 sm:p-4 grid grid-cols-1 gap-3 sm:gap-4 flex-1 min-h-0 lg:overflow-hidden ${chatCollapsed
          ? 'lg:grid-cols-[250px_1fr_56px] xl:grid-cols-[280px_1fr_56px]'
          : 'lg:grid-cols-[250px_1fr_300px] xl:grid-cols-[280px_1fr_340px]'
        }`}>

        {/* LEFT: lessons */}
        <aside className="bg-white rounded-2xl border border-slate-200 flex flex-col min-h-[200px] max-h-[50vh] lg:max-h-none lg:h-full lg:min-h-0 overflow-hidden">
          <div className="shrink-0 px-4 pt-4 pb-3 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">Lessons</h2>
            <span className="text-[11px] font-semibold text-slate-400 tabular-nums">
              {course.lessons.filter((l) => isLessonDone(l.id) || l.status === 'done').length}/{lessonsTotal} done
            </span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto thin-scroll px-2 py-2 space-y-3">
            {moduleGroups.map((group, gIdx) => (
              <div key={gIdx}>
                {moduleGroups.length > 1 && (
                  <p className="px-2 pt-1 pb-1.5 text-[10px] font-bold text-[#ff8c21] uppercase tracking-wider truncate" title={group.moduleTitle}>
                    {cleanUnsupportedWords(group.moduleTitle)}
                  </p>
                )}
                <ul className="space-y-0.5">
                  {group.lessons.map(({ lesson, index }) => {
                    const isActive = lesson.id === activeLesson?.id
                    const isCompleted = isLessonDone(lesson.id) || lesson.status === 'done'
                    const prevLessonDone = Boolean(index > 0 && (isLessonDone(course.lessons[index - 1]?.id) || course.lessons[index - 1]?.status === 'done'))
                    const isUnlocked = index === 0 || isCompleted || prevLessonDone || index <= highestUnlockedIdx
                    return (
                      <li key={lesson.id} ref={isActive ? activeLessonListRef : null}>
                        <button
                          type="button"
                          disabled={!isUnlocked}
                          onClick={() => isUnlocked && openLesson(lesson.id)}
                          className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-left transition border-0 cursor-pointer disabled:cursor-not-allowed ${isActive
                            ? 'bg-blue-50 ring-1 ring-blue-200'
                            : isUnlocked ? 'bg-transparent hover:bg-slate-50' : 'bg-transparent opacity-50'
                            }`}
                        >
                          <span className={`h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-[11px] font-bold ${isActive
                            ? 'bg-[#2563eb] text-white'
                            : isCompleted ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'
                            }`}>
                            {isCompleted && !isActive ? '✓' : isUnlocked ? index + 1 : '🔒'}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className={`block text-[12.5px] leading-snug line-clamp-2 ${isActive ? 'font-semibold text-slate-900' : 'font-medium text-slate-700'}`}>
                              {cleanUnsupportedWords(lesson.title)}
                            </span>
                            <span className="block text-[10.5px] text-slate-400 mt-0.5">
                              {isActive && playerMode === 'video' ? 'Now playing' : getRealLessonDurationStr(lesson, null, index)}
                            </span>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
        </aside>

        {/* CENTER: the lesson video */}
        <section className="min-h-0 lg:h-full overflow-y-auto no-scrollbar flex flex-col gap-3">
          <div className="shrink-0 flex items-end justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-slate-500">
                Lesson {activeLessonIndex + 1} of {lessonsTotal}
                {(activeLesson?.chapterTitle || activeLesson?.moduleTitle) && (
                  <span className="text-[#ff8c21]"> · {cleanUnsupportedWords(activeLesson.chapterTitle || activeLesson.moduleTitle)}</span>
                )}
              </p>
              <h2 className="text-lg sm:text-xl font-bold text-slate-900 leading-tight truncate">
                {cleanUnsupportedWords(activeLesson?.title || '')}
              </h2>
            </div>
            {nextLessonInList && (
              <button
                type="button"
                disabled={!nextLessonUnlocked}
                onClick={() => openLesson(nextLessonInList.id)}
                className="shrink-0 inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:border-slate-300 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
                title={nextLessonUnlocked ? `Next: ${nextLessonInList.title}` : 'Finish this lesson to unlock the next one'}
              >
                Next lesson <span aria-hidden="true">→</span>
              </button>
            )}
          </div>

          {/* Player */}
          <div
            ref={playerRef}
            className="lesson-video relative w-full mx-auto aspect-video bg-slate-950 rounded-2xl overflow-hidden shadow-lg ring-1 ring-black/5 shrink-0"
            style={{ maxWidth: 'calc((100vh - 230px) * 16 / 9)', minWidth: 'min(100%, 320px)' }}
          >
            {loadingQuiz && (
              <div className="absolute inset-0 z-40 bg-slate-950/95 flex flex-col items-center justify-center text-center p-6">
                <span className="text-4xl mb-3" aria-hidden="true">🎉</span>
                <h3 className="text-lg sm:text-xl font-bold text-white mb-1">Chapter complete</h3>
                <p className="text-sm text-slate-300 max-w-md mb-5">{aiTutorName} is preparing your chapter assessment. It starts in a few seconds.</p>
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#ff8c21]/25 border-t-[#ff8c21]" />
              </div>
            )}

            {playerMode === 'loading' ? (
              <div className="absolute inset-0 flex items-center justify-center gap-2 text-slate-300">
                <div className="h-5 w-5 animate-spin rounded-full border-2 border-white/15 border-t-white/80" />
                <span className="text-sm font-medium">Loading lesson…</span>
              </div>
            ) : playerMode === 'preparing' ? (
              <div className="absolute inset-0 bg-gradient-to-br from-[#2a1d3a] to-[#3B2547] flex flex-col items-center justify-center text-center px-6">
                <div className="h-12 w-12 animate-spin rounded-full border-4 border-[#F59E0B]/25 border-t-[#F59E0B] mb-5" />
                <p className="text-white text-lg sm:text-xl font-bold mb-1.5">Preparing your animated lesson</p>
                <p className="text-slate-300 text-sm max-w-md">
                  {String(videoGenLive?.currentLessonId ?? '') === String(activeLesson?.id ?? '-')
                    ? `This lesson's video is being made now${videoGenLive?.stageLanguage ? ` (${String(videoGenLive.stageLanguage).toUpperCase()})` : ''}.`
                    : `Videos are being made lesson by lesson${videoGenLive?.lessonsTotal ? ` (${Math.min((videoGenLive.lessonsDone || 0) + 1, videoGenLive.lessonsTotal)} of ${videoGenLive.lessonsTotal})` : ''}.`}
                  {' '}It starts here automatically when ready.
                </p>
              </div>
            ) : playerMode === 'unavailable' ? (
              <div className="absolute inset-0 bg-gradient-to-br from-slate-900 to-slate-800 flex flex-col items-center justify-center text-center px-6">
                <span className="text-4xl mb-3" aria-hidden="true">🎬</span>
                <p className="text-white text-lg font-bold mb-1.5">This lesson's video isn't ready yet</p>
                <p className="text-slate-300 text-sm max-w-md">
                  {lessonFailedInRun
                    ? "Making this lesson's video didn't work this time. Your trainer can generate it again."
                    : "Your trainer hasn't generated it yet. It will appear here by itself once it's made."}
                  {' '}Meanwhile, ask {aiTutorName} anything about “{cleanUnsupportedWords(activeLesson?.title || 'this lesson')}”.
                </p>
                <button
                  type="button"
                  onClick={focusAriaChat}
                  className="mt-5 h-9 px-4 rounded-xl bg-[#ff8c21] hover:bg-[#e87a15] text-white text-xs font-bold border-0 cursor-pointer transition"
                >
                  Ask {aiTutorName}
                </button>
              </div>
            ) : (
              <>
                <video
                  ref={videoPlayerRef}
                  key={`${activeLanguageVideo.language}-${activeLanguageVideo.videoUrl || activeLanguageVideo.mp4Url}`}
                  src={api.getAuthenticatedMediaUrl(activeLanguageVideo.videoUrl || activeLanguageVideo.mp4Url)}
                  preload="auto"
                  controls
                  playsInline
                  autoPlay={autoPlayNextVideoRef.current}
                  onLoadedMetadata={() => {
                    if (videoPlayerRef.current) {
                      videoPlayerRef.current.playbackRate = videoPlaybackRate;
                    }
                  }}
                  onPlay={(e) => {
                    autoPlayNextVideoRef.current = false;
                    // One voice at a time: playing the video stops ARIA if it is still talking.
                    const vm = voiceManagerRef.current;
                    if (vm && (vm.isTutorSpeaking || (vm.state && vm.state !== TutorState.SLEEPING))) {
                      try { chatAbortControllerRef.current?.abort?.(); } catch (_) {}
                      haltAllSkillBridgeAudio();
                      vm.returnToSleep?.();
                    }
                    wasVideoPlayingRef.current = false;
                    // Pressing play while a question is open means "skip it".
                    if (checkPendingRef.current && !checkPendingRef.current.answer) {
                      clearCheckPending();
                      wasVideoPlayingRef.current = false;
                    }
                    leaveHeldFrame(e.currentTarget);
                    voiceManagerRef.current?.setLecturePlaying?.(true);
                  }}
                  onSeeking={(e) => handleVideoSeeking(e.currentTarget)}
                  onPause={() => {
                    videoPausedAtRef.current = Date.now();
                    voiceManagerRef.current?.setLecturePlaying?.(false);
                  }}
                  onTimeUpdate={(e) => {
                    watchForPartQuestion(e.currentTarget);
                    const t = Math.floor(e.currentTarget.currentTime || 0);
                    setElapsedSeconds(t);
                    elapsedSecondsRef.current = t;
                    if (activeLesson?.id && t > 0 && t % 5 === 0) {
                      saveLessonPlayback(activeLesson.id, 0, t);
                    }
                  }}
                  onEnded={() => {
                    voiceManagerRef.current?.setLecturePlaying?.(false);
                    // The last part's question comes before the lesson counts as finished.
                    const last = videoScenesRef.current.length - 1;
                    if (checkPendingRef.current) return;
                    if (last >= 0 && !askedVideoChecksRef.current.has(partQuestionKey(last))) {
                      askedVideoChecksRef.current.add(partQuestionKey(last));
                      if (enterVideoCheckWait(last)) return;
                    }
                    if (activeLesson?.id && !isLessonDone(activeLesson.id)) {
                      markLessonCompleted(activeLesson.id);
                    }
                    if (!lessonVideoReady) return;
                    const currentIdx = course.lessons.findIndex(l => l.id === activeLesson?.id);
                    const nextLesson = course.lessons[currentIdx + 1];
                    const currentModule = activeLesson?.moduleTitle || activeLesson?.chapterTitle || '';
                    const nextModule = nextLesson?.moduleTitle || nextLesson?.chapterTitle || '';
                    if (!nextLesson || currentModule !== nextModule) {
                      setVoiceStatusText('🎉 Chapter complete! Preparing your assessment, please wait...');
                      setLoadingQuiz(true);
                      setTimeout(() => handleTakeChapterAssessmentRef.current?.(), 600);
                    } else {
                      setVoiceStatusText(`✅ Lesson completed! Advancing to: ${nextLesson.title}...`);
                      autoPlayNextVideoRef.current = true;
                      setTimeout(() => setActiveLessonId(nextLesson.id), 800);
                    }
                  }}
                  className="w-full h-full object-contain bg-black"
                >
                  {(activeLanguageVideo.subtitleUrl || activeLanguageVideo.vttUrl) && (
                    <track
                      kind="subtitles"
                      src={api.getAuthenticatedMediaUrl(activeLanguageVideo.subtitleUrl || activeLanguageVideo.vttUrl)}
                      srcLang={activeLanguageVideo.language || selectedLanguageCode}
                      label={currentLangObj.native || selectedLanguageCode.toUpperCase()}
                      default
                    />
                  )}
                </video>
                {checkPending?.source === 'video' && (
                  <VideoCheckOverlay checkState={checkPending} tutorName={aiTutorName} onSkip={skipCheckQuestion} secondsLeft={checkSecondsLeft} />
                )}
              </>
            )}
          </div>

          {/* Under the video: settings, then the lesson's parts */}
          {playerMode === 'video' && (
            <div className="shrink-0 w-full mx-auto space-y-3" style={{ maxWidth: 'calc((100vh - 230px) * 16 / 9)', minWidth: 'min(100%, 320px)' }}>
              <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-slate-500">
                <span className="inline-flex items-center gap-1.5">
                  <span className="px-1.5 py-0.5 rounded-md bg-slate-200/70 text-slate-700 font-bold uppercase text-[10px] tracking-wide">{activeLanguageVideo?.language}</span>
                  AI lesson video
                </span>
                <div className="flex items-center gap-3">
                  <label className="inline-flex items-center gap-1.5">
                    <span>Speed</span>
                    <select
                      value={videoPlaybackRate}
                      onChange={(e) => {
                        const rate = Number(e.target.value) || 1;
                        setVideoPlaybackRate(rate);
                        if (videoPlayerRef.current) videoPlayerRef.current.playbackRate = rate;
                      }}
                      className="h-7 bg-white border border-slate-200 rounded-lg px-1.5 text-xs font-semibold text-slate-800 cursor-pointer focus:outline-none focus:border-[#ff8c21]"
                    >
                      <option value={0.75}>0.75×</option>
                      <option value={1}>1×</option>
                      <option value={1.25}>1.25×</option>
                      <option value={1.5}>1.5×</option>
                    </select>
                  </label>
                  {activeLanguageVideo?.srtUrl && (
                    <a
                      href={api.getAuthenticatedMediaUrl(activeLanguageVideo.srtUrl)}
                      download={`${activeLanguageVideo.language}.srt`}
                      className="font-semibold text-slate-600 hover:text-[#ff8c21] transition"
                    >
                      Subtitles (.srt)
                    </a>
                  )}
                </div>
              </div>

              {videoScenes.length > 1 && (
                <div className="bg-white rounded-2xl border border-slate-200 p-3">
                  <h3 className="px-1 pb-2 text-xs font-bold uppercase tracking-wider text-slate-500">In this lesson</h3>
                  <ol className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                    {videoScenes.map((sc, i) => {
                      const start = Number(sc.start) || 0;
                      const end = Number(sc.end) || start;
                      const current = elapsedSeconds >= Math.floor(start) && (i === videoScenes.length - 1 || elapsedSeconds < Math.floor(end));
                      const watched = !current && elapsedSeconds >= Math.floor(end);
                      return (
                        <li key={`${sc.beatIndex ?? i}`}>
                          <button
                            type="button"
                            onClick={() => {
                              const v = videoPlayerRef.current;
                              if (!v) return;
                              v.currentTime = start;
                              v.play?.().catch(() => {});
                            }}
                            title={sc.title || `Part ${i + 1}`}
                            className={`w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition border-0 cursor-pointer ${current ? 'bg-orange-50 ring-1 ring-[#ff8c21]/50' : 'bg-transparent hover:bg-slate-50'}`}
                          >
                            <span className={`h-6 w-6 shrink-0 rounded-full flex items-center justify-center text-[11px] font-bold ${current
                              ? 'bg-[#ff8c21] text-white'
                              : watched ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                              {watched ? '✓' : i + 1}
                            </span>
                            <span className={`min-w-0 flex-1 truncate text-[12.5px] ${current ? 'font-semibold text-slate-900' : 'font-medium text-slate-700'}`}>
                              {sc.title || `Part ${i + 1}`}
                            </span>
                            <span className="shrink-0 text-[11px] text-slate-400 tabular-nums">{fmtClock(start)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
            </div>
          )}
        </section>

        {/* RIGHT: Ask ARIA */}
        {chatCollapsed ? (
          <aside className="hidden lg:flex bg-white rounded-2xl border border-slate-200 h-full min-h-0 flex-col items-center py-3 gap-3">
            <button
              type="button"
              onClick={() => setChatCollapsed(false)}
              className="flex flex-col items-center gap-2 px-1 py-1 text-slate-600 hover:text-[#ff8c21] transition cursor-pointer border-0 bg-transparent"
              title={`Open Ask ${aiTutorName}`}
            >
              <span className={`h-10 w-10 rounded-full overflow-hidden bg-slate-800 ring-2 ${ariaTalking ? 'ring-[#ff8c21]' : ariaListening ? 'ring-emerald-500' : 'ring-slate-200'}`}>
                <LipSyncAvatar
                  character={(aiVoiceConfig?.gender || '').toLowerCase() === 'male' ? 'male' : 'female'}
                  isSpeaking={ariaTalking}
                  audioElement={typeof window !== 'undefined' ? window._skillbridgeCurrentAudio : null}
                  size={40}
                  className="w-full h-full object-cover"
                />
              </span>
              <span className="text-[10px] font-bold tracking-wide [writing-mode:vertical-rl] rotate-180">Ask {aiTutorName}</span>
            </button>
          </aside>
        ) : (
          <aside className="bg-white rounded-2xl border border-slate-200 flex flex-col min-h-[340px] lg:h-full lg:min-h-0 overflow-hidden">
            {/* Tutor header: avatar (tap to talk), name, state, mic toggle */}
            <div className="shrink-0 px-3.5 py-3 border-b border-slate-100 flex items-center gap-3">
              <button
                type="button"
                onClick={handleAvatarCall}
                title={`Talk to ${aiTutorName} (or say "${aiWakeWord}")`}
                className={`relative h-11 w-11 shrink-0 rounded-full overflow-hidden bg-slate-800 cursor-pointer border-0 p-0 ring-2 transition ${ariaTalking ? 'ring-[#ff8c21]' : ariaListening ? 'ring-emerald-500' : 'ring-slate-200 hover:ring-[#ff8c21]/60'}`}
              >
                <LipSyncAvatar
                  character={(aiVoiceConfig?.gender || '').toLowerCase() === 'male' ? 'male' : 'female'}
                  isSpeaking={ariaTalking}
                  audioElement={typeof window !== 'undefined' ? window._skillbridgeCurrentAudio : null}
                  size={44}
                  className="w-full h-full object-cover pointer-events-none"
                />
              </button>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-slate-900 leading-tight">Ask {aiTutorName}</h3>
                <p className="text-[11px] text-slate-500 truncate">
                  {ariaTalking ? 'Speaking…' : ariaListening ? 'Listening…' : chatLoading ? 'Thinking…' : <>Tap the avatar or say “{aiWakeWord}”</>}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHandsFreeVoice(v => !v)}
                className={`h-8 w-8 shrink-0 rounded-lg flex items-center justify-center border transition cursor-pointer ${handsFreeVoice
                  ? 'bg-emerald-50 text-emerald-600 border-emerald-200'
                  : 'bg-slate-50 text-slate-400 border-slate-200'
                  }`}
                title={handsFreeVoice ? 'Voice on: tap to turn the microphone off' : 'Voice off: tap to turn the microphone on'}
                aria-pressed={handsFreeVoice}
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3" />
                  {!handsFreeVoice && <path d="M3 3l18 18" />}
                </svg>
              </button>
              <button
                type="button"
                onClick={() => setChatCollapsed(true)}
                className="hidden lg:flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-400 hover:text-slate-700 hover:bg-slate-50 transition cursor-pointer bg-transparent"
                title={`Hide Ask ${aiTutorName}`}
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
                  <path d="M4 10.75A.75.75 0 0 1 4.75 10h10.5a.75.75 0 0 1 0 1.5H4.75a.75.75 0 0 1-.75-.75Z" />
                </svg>
              </button>
            </div>

            {/* Messages */}
            <div className="flex-1 min-h-0 overflow-y-auto thin-scroll px-3.5 py-3 space-y-2.5">
              {chatMessages.length === 0 && !chatLoading && (
                <div className="h-full flex flex-col items-center justify-center text-center px-4 text-slate-400">
                  <span className="text-2xl mb-2" aria-hidden="true">💬</span>
                  <p className="text-xs">Questions about this lesson? Ask {aiTutorName} here.</p>
                </div>
              )}
              {chatMessages.map((msg, idx) => (
                <div key={idx} className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`rounded-2xl px-3.5 py-2 text-[13px] leading-relaxed max-w-[88%] whitespace-pre-line ${msg.sender === 'user'
                      ? 'bg-[#2563eb] text-white rounded-br-md'
                      : 'bg-slate-100 text-slate-800 rounded-bl-md'
                      }`}
                  >
                    {msg.text}
                  </div>
                </div>
              ))}
              {chatLoading && (
                <div className="flex justify-start">
                  <div className="rounded-2xl rounded-bl-md bg-slate-100 px-3.5 py-2.5 flex items-center gap-1" aria-label={`${aiTutorName} is typing`}>
                    <span className="h-1.5 w-1.5 rounded-full bg-slate-400 animate-bounce" />
                    <span className="h-1.5 w-1.5 rounded-full bg-slate-400 animate-bounce [animation-delay:0.15s]" />
                    <span className="h-1.5 w-1.5 rounded-full bg-slate-400 animate-bounce [animation-delay:0.3s]" />
                  </div>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Input */}
            <form onSubmit={handleSendChat} className="shrink-0 flex items-center gap-2 border-t border-slate-100 p-3">
              <input
                ref={chatInputRef}
                type="text"
                placeholder={`Ask ${aiTutorName} anything…`}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                className="flex-1 h-10 bg-slate-50 border border-slate-200 rounded-xl px-3 text-[13px] text-slate-900 placeholder-slate-400 focus:bg-white focus:border-[#ff8c21] focus:ring-2 focus:ring-[#ff8c21]/20 focus:outline-none transition"
              />
              <button
                type="submit"
                disabled={!chatInput.trim() || chatLoading}
                className="h-10 w-10 shrink-0 grid place-items-center rounded-xl bg-[#ff8c21] hover:bg-[#e87a15] text-white border-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition"
                title="Send"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              </button>
            </form>
          </aside>
        )}
      </main>
    </div>
  )
}

export default CoursePlayer;
