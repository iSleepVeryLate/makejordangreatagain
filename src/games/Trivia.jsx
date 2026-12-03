import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabaseClient.js'
import { useLang } from '../context/LanguageContext.jsx'
import { serverNow } from '../lib/sync/serverClock.js'

export default function Trivia({ match, myId, answerTrivia }) {
  const { t } = useLang()
  const bs = match.board_state || {}
  const round = bs.round || 0
  const total = bs.total || 0
  const qids = bs.question_ids || []
  const scores = bs.scores || {}
  const answered = bs.answered || {}

  const qid = qids[round]
  const roundAns = answered[String(round)] || {}
  const iAnswered = roundAns[myId]
  const oppId = match.player1 === myId ? match.player2 : match.player1

  const [question, setQuestion] = useState(null)
  const [submitting, setSubmitting] = useState(false)

  // Each question has a clock (migration 0035). When it runs out the server marks
  // anyone who has not answered as "no answer" and moves on — so nobody waits on a
  // slow opponent any more. The countdown runs on the server's time.
  const startedAt = bs.round_started_at ? Date.parse(bs.round_started_at) : null
  const roundSecs = Number(bs.round_seconds) || 0
  const [now, setNow] = useState(() => serverNow())
  useEffect(() => {
    if (!startedAt || !roundSecs || match.status !== 'active') return undefined
    setNow(serverNow())
    const iv = setInterval(() => setNow(serverNow()), 500)
    return () => clearInterval(iv)
  }, [startedAt, roundSecs, match.status])
  const secsLeft = startedAt && roundSecs ? Math.max(0, Math.ceil((startedAt + roundSecs * 1000 - now) / 1000)) : null
  // did the clock run out on me in the question before this one?
  const missedLast = round > 0 && !!(answered[String(round - 1)] || {})[myId]?.timeout

  useEffect(() => {
    let active = true
    if (!qid) {
      setQuestion(null)
      return
    }
    supabase
      .from('trivia_public')
      .select('*')
      .eq('id', qid)
      .maybeSingle()
      .then(({ data }) => {
        if (active) setQuestion(data)
      })
    return () => {
      active = false
    }
  }, [qid])

  // Finished / abandoned — show the final tally instead of an empty board.
  if (match.status !== 'active') {
    return (
      <div className="trivia trivia-final">
        <div className="trivia-final-h">{t('app.trivia.finalScore')}</div>
        <div className="trivia-score big">
          <span style={{ color: 'var(--green-bright)' }}>{t('app.trivia.you')} · {scores[myId] || 0}</span>
          <span style={{ color: 'var(--txt-mid)' }}>{t('app.trivia.opponent')} · {scores[oppId] || 0}</span>
        </div>
        <div className="trivia-final-note">{t('app.trivia.questions', { n: total })}</div>
      </div>
    )
  }
  if (!question) {
    return <div className="spinner" />
  }

  const pick = async (i) => {
    if (iAnswered || submitting) return
    setSubmitting(true)
    await answerTrivia(i)
    setSubmitting(false)
  }

  const myScore = scores[myId] || 0
  const oppScore = scores[oppId] || 0
  const choices = question.choices || []

  return (
    <div className="trivia">
      <div className="trivia-progress">
        <span>{t('app.trivia.questionOf', { n: round + 1, total })}</span>
        {secsLeft !== null && (
          <span
            className="trivia-clock"
            aria-live="off"
            style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700, color: secsLeft <= 5 ? '#ff6b6b' : undefined }}
          >
            ⏱ {secsLeft}s
          </span>
        )}
        <span style={{ textTransform: 'capitalize' }}>{question.category}</span>
      </div>
      <div className="trivia-score">
        <span style={{ color: 'var(--green-bright)' }}>{t('app.trivia.you')} · {myScore}</span>
        <span style={{ color: 'var(--txt-mid)' }}>{t('app.trivia.opponent')} · {oppScore}</span>
      </div>
      <div className="trivia-q">{question.question}</div>
      <div className="trivia-choices">
        {choices.map((c, i) => {
          let cls = 'choice-btn'
          if (iAnswered && iAnswered.choice === i) {
            cls += iAnswered.correct ? ' correct' : ' wrong'
          } else if (iAnswered) {
            cls += ' picked'
          }
          return (
            <button
              key={i}
              className={cls}
              disabled={!!iAnswered || submitting}
              onClick={() => pick(i)}
            >
              {c}
            </button>
          )
        })}
      </div>
      {!iAnswered && missedLast && <div className="trivia-wait">{t('app.trivia.timeUpLast')}</div>}
      {iAnswered && (
        <div className="trivia-wait">
          {iAnswered.correct ? t('app.trivia.correct') : t('app.trivia.wrong')} {t('app.trivia.waitingAnswer')}
        </div>
      )}
    </div>
  )
}
