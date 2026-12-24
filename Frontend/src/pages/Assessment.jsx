import { useMemo, useState } from 'react'
import Certificate from './Certificate'
import { api } from '../services/api'
import { triggerCertificateBlast } from '../utils/confettiBlast'
import { getStudentUser } from '../utils/authSession'
import { readStoredLanguageCode } from '../utils/language'

/** The questions with their options in a new random order. */
const shuffleOptions = (questions) => questions.map((q, idx) => {
  const right = q.options[q.answerIndex]
  const options = [...q.options]
  for (let i = options.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[options[i], options[j]] = [options[j], options[i]]
  }
  return { id: idx + 1, prompt: q.question, options, answer: options.indexOf(right), explanation: q.explanation }
})

const Assessment = ({ course, lesson, quiz, isFinalAssessment, onExit, onFinishAssessment }) => {
  const [index, setIndex] = useState(0)
  const [selected, setSelected] = useState(null)
  const [isChecked, setIsChecked] = useState(false)
  const [score, setScore] = useState(0)
  const [userAnswers, setUserAnswers] = useState({})
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [showCertificate, setShowCertificate] = useState(false)
  const [showFailedView, setShowFailedView] = useState(false)
  // Every question is written by the AI tutor from this lesson. Without them there is no quiz.
  const [quizInfo, setQuizInfo] = useState(quiz)
  const [activeQuestions, setActiveQuestions] = useState(() => shuffleOptions(quiz?.quiz || []))
  const [loadingQuestions, setLoadingQuestions] = useState(false)
  const [questionsError, setQuestionsError] = useState('')

  const lessonTitle = lesson?.title

  const user = useMemo(() => getStudentUser() || { fullName: 'Learner', role: 'STUDENT' }, [])

  const userId = useMemo(() => {
    return user?.id || user?.finNumber || user?.email || 'guest';
  }, [user]);

  const requestQuestions = async () => {
    if (!course?.id || !lesson?.id) return
    setLoadingQuestions(true)
    setQuestionsError('')
    try {
      const res = await api.getLessonQuiz(course.id, lesson.id, lesson.title, readStoredLanguageCode() || 'en')
      setQuizInfo(res)
      setActiveQuestions(shuffleOptions(res?.quiz || []))
    } catch (err) {
      setQuestionsError(err.message)
    } finally {
      setLoadingQuestions(false)
    }
  }

  const question = activeQuestions[index]

  const handleFinish = () => {
    if (onFinishAssessment) {
      onFinishAssessment()
    } else {
      onExit?.()
    }
  }

  // The server marks the answers and decides whether the lesson and the course are finished.
  const submitQuiz = async () => {
    setSaving(true)
    setSaveError('')
    try {
      const res = await api.saveCourseProgress(course.id, {
        completedLessonId: String(lesson.id),
        quiz: {
          language: quizInfo?.language?.code,
          answers: activeQuestions.map((q, i) => q.options[userAnswers[i]])
        }
      })
      if (!res.quiz?.passed) {
        setShowFailedView(true)
      } else if (isFinalAssessment && res.completed) {
        try {
          localStorage.setItem(`skillbridge_completed_date_${userId}_${course.id}`, new Date().toISOString())
        } catch (e) { }
        triggerCertificateBlast()
        setShowCertificate(true)
      } else {
        handleFinish()
      }
    } catch (err) {
      setSaveError(err.message)
    } finally {
      setSaving(false)
    }
  }

  // A lesson with no text to ask about counts as finished without a quiz.
  const finishWithoutQuiz = async () => {
    setLoadingQuestions(true)
    try {
      await api.saveCourseProgress(course.id, { completedLessonId: String(lesson.id) })
      handleFinish()
    } catch (err) {
      setQuestionsError(err.message)
      setLoadingQuestions(false)
    }
  }

  const retakeQuiz = () => {
    setIndex(0)
    setSelected(null)
    setIsChecked(false)
    setScore(0)
    setUserAnswers({})
    setShowFailedView(false)
    setActiveQuestions([])
    requestQuestions() // the saved quiz, or a new one if the lesson has changed
  }

  const handleActionClick = () => {
    if (!isChecked) {
      // Step 1: Check answer for current question
      if (selected === null) return
      const isCorrect = selected === question.answer
      const updatedScore = score + (isCorrect ? 1 : 0)
      if (isCorrect) {
        setScore(updatedScore)
      }
      setUserAnswers(prev => ({ ...prev, [index]: selected }))
      setIsChecked(true)
    } else {
      // Step 2: Move to the next question or hand in the quiz
      if (index === activeQuestions.length - 1) {
        submitQuiz()
      } else {
        setIndex(prev => prev + 1)
        setSelected(null)
        setIsChecked(false)
      }
    }
  }

  // Calculate percentage score for certificate
  const scorePercentage = useMemo(() => {
    return Math.round((score / Math.max(1, activeQuestions.length)) * 100)
  }, [score, activeQuestions.length])

  // If user completed final assessment and passed, render official Certificate of Completion!
  if (showCertificate) {
    const savedDateStr = course?.id
      ? localStorage.getItem(`skillbridge_completed_date_${userId}_${course.id}`)
      : null
    const certDate = savedDateStr
      ? new Date(savedDateStr).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
      : new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })

    return (
      <Certificate
        course={{ ...course, date: certDate }}
        scorePercentage={scorePercentage}
        onBackHome={() => {
          handleFinish()
        }}
      />
    )
  }

  // Below the pass mark: offer another try
  if (showFailedView) {
    return (
      <div className="min-h-screen w-full bg-ink flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl border border-slate-200 p-8 max-w-lg w-full text-center shadow-sm">
          <h2 className="text-xl font-bold text-navy mt-3">Not passed yet</h2>
          <p className="text-xs text-slate-500 font-medium mt-1">
            You scored <span className="font-bold text-orange-800">{scorePercentage}%</span> ({score}/{activeQuestions.length}). You need at least <span className="font-bold text-ok">{Math.round((quizInfo?.passMark || 0) * 100)}%</span> to pass.
          </p>
          <div className="flex justify-center gap-3 mt-6">
            <button
              type="button"
              onClick={retakeQuiz}
              className="px-6 py-2.5 rounded-xl bg-orange text-navy font-bold text-xs border-0 cursor-pointer shadow-xs hover:bg-orange-hot"
            >
              Retake assessment
            </button>
            <button
              type="button"
              onClick={onExit}
              className="px-6 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold text-xs cursor-pointer hover:bg-slate-50"
            >
              Back to course
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!question) {
    return (
      <div className="min-h-screen w-full bg-ink flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl border border-slate-200 p-8 max-w-lg w-full text-center shadow-sm" aria-live="polite">
          <h2 className="text-xl font-bold text-navy">
            {loadingQuestions ? 'Preparing your questions…' : quizInfo?.noQuiz ? 'No quiz for this lesson' : 'Your questions are not ready yet'}
          </h2>
          <p className="text-sm text-slate-500 font-medium mt-2">
            {loadingQuestions
              ? 'The AI tutor is reading this lesson and writing questions about it.'
              : questionsError || (quizInfo?.noQuiz ? 'This lesson has no text to ask about.' : 'The AI tutor writes them from this lesson. Please try again.')}
          </p>
          <div className="flex justify-center gap-3 mt-6">
            <button
              type="button"
              onClick={quizInfo?.noQuiz ? finishWithoutQuiz : requestQuestions}
              disabled={loadingQuestions || !lesson?.id}
              className="px-6 py-2.5 rounded-xl bg-orange text-navy font-bold text-xs border-0 cursor-pointer shadow-xs hover:bg-orange-hot disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loadingQuestions ? 'Please wait' : quizInfo?.noQuiz ? 'Continue' : 'Get my questions'}
            </button>
            <button
              type="button"
              onClick={onExit}
              className="px-6 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 font-bold text-xs cursor-pointer hover:bg-slate-50"
            >
              Back to course
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen w-full overflow-y-auto bg-ink text-navy select-none flex flex-col font-sans px-4 py-3 sm:px-6 sm:py-4">
      {/* Top Left Header with Back Button */}
      <div className="shrink-0 w-full mb-2">
        <button
          type="button"
          onClick={onExit}
          className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold text-navy hover:text-navy transition border-0 bg-transparent p-0 cursor-pointer"
        >
          <span className="text-base">←</span> Back
        </button>
      </div>

      {/* Main Container */}
      <main className="w-full flex-1 flex justify-center items-start overflow-visible">
        <div className="bg-white rounded-xl sm:rounded-2xl border border-slate-200/80 shadow-xs w-full p-4 sm:p-6 lg:p-8 flex flex-col justify-between min-h-0 overflow-y-auto">

          {/* Header & Title Section */}
          <div className="shrink-0 text-center">
            <h1 className="text-xl sm:text-2xl font-bold text-navy tracking-tight">
              {isFinalAssessment ? 'Final Course Assessment' : 'Chapter Assessment'}
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 font-medium mt-1">
              {lessonTitle && course?.title && lessonTitle.trim().toLowerCase() !== course.title.trim().toLowerCase()
                ? `${course.title} • ${lessonTitle}`
                : (course?.title || lessonTitle || 'Course Assessment')}
            </p>

            {/* One segment per question */}
            <div className="grid grid-flow-col auto-cols-fr gap-3 max-w-md mx-auto mt-4 mb-2 w-full">
              {activeQuestions.map((q, i) => {
                let stepColor = 'bg-slate-200/90'
                const isStepChecked = i < index || (i === index && isChecked)

                if (isStepChecked) {
                  stepColor = 'bg-emerald-500'
                } else if (i === index) {
                  stepColor = 'bg-orange'
                }

                return (
                  <div
                    key={q.id}
                    className={`h-2 rounded-full transition-all duration-300 ${stepColor}`}
                  />
                )
              })}
            </div>
          </div>

          <div className="flex-1 min-h-0 flex flex-col justify-between my-1 overflow-y-auto pr-0.5">
            {/* Question Header & Prompt */}
            <div className="shrink-0 mt-1">
              <p className="text-xs sm:text-sm text-slate-500 font-semibold">
                Questions {index + 1} of {activeQuestions.length}
              </p>
              <h2 className="text-base sm:text-lg lg:text-xl font-bold text-navy mt-1 leading-snug">
                {question?.prompt}
              </h2>
            </div>

            {/* Options List */}
            <div className="flex-1 min-h-0 space-y-2.5 my-2 pr-0.5">
              {question?.options.map((optionText, optionIndex) => {
                const isSelected = selected === optionIndex
                const isCorrectOption = optionIndex === question.answer
                const isUserWrongChoice = isChecked && isSelected && !isCorrectOption

                // Card visual style determination
                let cardStyle = 'bg-white border-slate-200/90 hover:border-slate-300 text-navy font-semibold'
                let badgeStyle = 'bg-slate-100 text-slate-800 font-bold'
                let badgeIcon = String.fromCharCode(65 + optionIndex)

                if (isChecked) {
                  if (isCorrectOption) {
                    cardStyle = 'bg-emerald-50/60 border-2 border-emerald-500 text-slate-900 font-medium shadow-2xs'
                    badgeStyle = 'bg-emerald-500 text-white font-bold'
                    badgeIcon = (
                      <svg className="w-4 h-4 fill-none stroke-current stroke-[3]" viewBox="0 0 24 24">
                        <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )
                  } else if (isUserWrongChoice) {
                    cardStyle = 'bg-rose-50/60 border-2 border-rose-500 text-slate-900 font-medium shadow-2xs'
                    badgeStyle = 'bg-rose-500 text-white font-bold'
                    badgeIcon = (
                      <svg className="w-4 h-4 fill-none stroke-current stroke-[3]" viewBox="0 0 24 24">
                        <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )
                  } else {
                    cardStyle = 'bg-white border-slate-200 text-slate-400 opacity-60'
                    badgeStyle = 'bg-slate-100 text-slate-400 font-bold'
                  }
                } else if (isSelected) {
                  cardStyle = 'bg-orange-50 border-2 border-orange text-navy font-medium shadow-2xs'
                  badgeStyle = 'bg-orange text-navy font-bold'
                }

                return (
                  <button
                    key={optionIndex}
                    type="button"
                    disabled={isChecked}
                    onClick={() => !isChecked && setSelected(optionIndex)}
                    className={`w-full flex items-center gap-3.5 px-4 py-3 rounded-2xl border text-left transition cursor-pointer text-xs sm:text-sm ${cardStyle}`}
                  >
                    {/* Left Badge Circle (A, B, C, D or ✓ or ✕) */}
                    <div className={`h-7 w-7 rounded-full flex items-center justify-center shrink-0 transition text-xs ${badgeStyle}`}>
                      {badgeIcon}
                    </div>

                    <span className="leading-relaxed flex-1">{optionText}</span>
                  </button>
                )
              })}

              {/* AI Explanation Feedback Box (Renders when user checks answer) */}
              {isChecked && (
                <div className={`p-4 rounded-2xl text-left border ${selected === question.answer
                  ? 'bg-emerald-50/90 border-emerald-200/80 text-emerald-900'
                  : 'bg-rose-50/90 border-rose-200/80 text-rose-900'
                  }`}>
                  <div className="flex items-center gap-1.5 text-xs sm:text-sm font-bold">
                    <span className={selected === question.answer ? 'text-emerald-700' : 'text-rose-700'}>
                      {selected === question.answer ? 'Correct! ' : (question.explanation ? "Not quite. Here's why:" : 'Not quite.')}
                    </span>
                  </div>
                  {question.explanation && (
                    <p className={`text-xs sm:text-sm font-medium mt-1 leading-relaxed ${selected === question.answer ? 'text-emerald-800' : 'text-rose-800'
                      }`}>
                      {question.explanation}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Bottom Action Button */}
            <div className="shrink-0 text-center pt-5">
              {saveError && <p role="alert" className="mb-3 text-sm font-semibold text-rose-700">{saveError}</p>}
              <button
                type="button"
                onClick={handleActionClick}
                disabled={saving || (!isChecked && selected === null)}
                className="cursor-pointer rounded-2xl bg-orange hover:bg-orange-hot px-12 py-3.5 text-xs sm:text-sm font-bold text-navy border-0 transition shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {!isChecked
                  ? 'Check answer'
                  : index === activeQuestions.length - 1
                    ? (saving ? 'Saving…' : 'Finish quiz')
                    : 'Next question'}
              </button>
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}

export default Assessment
