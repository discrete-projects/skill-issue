import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Learn, Missed, Progress, Question, Quiz } from '../types'

const PANE = 'skill-issue'
// Columns of space between the pane's left edge and every view: about 20px.
const PAD = 2
const EMPTY: Quiz = {
  status: 'idle',
  questions: [],
  answers: [],
  i: 0,
  isRecorded: false,
  view: 'quiz',
}
const quiz = atom({ plugin: 'skill-issue', key: 'quiz' } as const, EMPTY, {
  shape: 'quiz-2',
})

const auto = atom(
  { plugin: 'skill-issue', key: 'auto' } as const,
  { chars: 0, digest: '', offeredAt: 0 },
  { shape: 'auto-2' },
)

// The permanent record lives in $.store under this key; the atom mirrors it
// for the pane, which redraws when it changes.
const STORE_KEY = 'progress'
const NO_PROGRESS: Progress = { quizzes: [], topics: {}, missed: [] }
const progress = atom(
  { plugin: 'skill-issue', key: 'progress' } as const,
  NO_PROGRESS,
  { shape: 'progress-1' },
)
// ponytail: the record is capped, not paged; raise these if years of quizzes matter.
const MAX_QUIZZES = 500
const MAX_MISSED = 100

// ponytail: fixed thresholds; make them userConfig options if they need tuning per person.
// A quiz opens by itself once this much code has been written (about 50 lines)...
const MIN_CHARS = 2000
// ...and at most this often.
const COOLDOWN_MS = 20 * 60_000
// The newest code kept for an automatic quiz: about 6k tokens, its input cost.
const DIGEST_CHARS = 24_000
// The small model that writes automatic quizzes from the digest alone.
const AUTO_MODEL = 'haiku'
// How long a learn-more link gets to answer before it counts as dead, so one
// slow documentation site cannot hold the whole quiz back.
const LINK_TIMEOUT_MS = 3000
// Edits to these teach nothing: docs, config, data, lock files.
const NOT_CODE =
  /\.(mdx?|txt|json[c5]?|ya?ml|toml|lock|csv|tsv|svg|ini|cfg|conf|log|env)$|(^|\/)\.env|(^|\/)(package-lock|pnpm-lock|yarn\.lock)/i

// The code an edit wrote, or nothing for a tool or file that does not count.
function written(e: Record<string, unknown>): { path: string; code: string } | undefined {
  const tool = String(e['tool'])
  const path = e[tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']
  const code =
    e[tool === 'Edit' ? 'new_string' : tool === 'Write' ? 'content' : 'new_source']
  if (!['Edit', 'Write', 'NotebookEdit'].includes(tool)) return undefined
  if (typeof path !== 'string' || typeof code !== 'string') return undefined
  if (NOT_CODE.test(path) || code.trim() === '') return undefined

  return { path, code }
}

const FORMAT = `Each question has 4 options with exactly one right answer; vary which position is right.
At least one question must be a language-agnostic computer science question: about a general concept this code relies on (a data structure, an algorithm, complexity, concurrency, caching, state machines, networking and the like), worded with no reference to this language, its libraries or this code. Mark those "cs": true and the rest false.
"topic" names the one concept the question tests, 1-4 lowercase words, reusing the common name for it ("closures", "hash maps", "prompt caching").
"why" is the explainer (2-3 sentences, markdown allowed): why the right answer is right and why the most tempting wrong one is wrong, pointing at the relevant code.
"learn" is where to read more, and must be official documentation: the language's, framework's, library's or platform's own docs or spec (MDN for the web platform, an RFC or standard for a protocol). For a "cs" question, the nearest official source: the standard-library documentation of the structure or algorithm, or the spec or RFC that defines it. Never a blog, tutorial site, forum, Q&A site or video. Give an https URL you are confident exists, preferring a stable top-level page over a deep link you are unsure of.
Answer straight away with ONLY a JSON array, no prose and no code fence:
[{"q": "...", "options": ["...", "...", "...", "..."], "answer": 0, "why": "...", "topic": "...", "cs": false, "learn": {"title": "...", "url": "https://..."}}]`

const ASK_AUTO = (digest: string) =>
  `Below is code I just wrote or changed with an AI assistant, newest last. If it holds nothing substantial worth learning or reviewing (boilerplate, renames, trivial or repetitive edits), answer with exactly [] and nothing else.
Otherwise write a quiz of at most 5 multiple-choice questions that checks whether I understand it: the core concepts and mechanisms it uses (why it works, what would break, why this approach), not trivia like file names.
${FORMAT}

${digest}`

const ASK = (focus: string) =>
  `Write a quiz that checks whether I understand the code that was built in this conversation${focus ? `, focused on: ${focus}` : ''}.
5 to 10 multiple-choice questions on the core concepts, design decisions and mechanisms actually used (why it works, what would break, why this approach over another), not trivia like file names or line numbers.
${FORMAT}`

// The model's reply is untrusted: keep only well-formed questions.
export function parse(text: string): Question[] {
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []

  return raw
    .filter(
      one =>
        typeof one?.q === 'string' &&
        typeof one.why === 'string' &&
        Array.isArray(one.options) &&
        one.options.length >= 2 &&
        one.options.every((option: unknown) => typeof option === 'string') &&
        Number.isInteger(one.answer) &&
        one.answer >= 0 &&
        one.answer < one.options.length,
    )
    .slice(0, 10)
    .map(({ q, options, answer, why, topic, cs, learn }): Question => {
      const title = typeof learn?.title === 'string' ? learn.title.trim() : ''
      const url = typeof learn?.url === 'string' ? learn.url.trim() : ''

      return {
        q,
        options,
        answer,
        why,
        topic:
          (typeof topic === 'string' ? topic.trim().toLowerCase().slice(0, 60) : '') ||
          'general',
        cs: cs === true,
        ...(title && {
          // Only an https link without markdown-breaking characters is kept.
          learn: /^https:\/\/[^\s()<>\[\]]+$/.test(url) ? { title, url } : { title },
        }),
      }
    })
}

// A model can invent a URL: each link is fetched once, and one that does not
// answer is dropped, its title kept. No tokens are spent on this.
async function verified($: EngineInterface, questions: Question[]) {
  return Promise.all(
    questions.map(async (one): Promise<Question> => {
      const url = one.learn?.url
      if (!one.learn || !url) return one
      const isReachable = await Promise.race([
        $.http
          .fetch(url)
          .then(reply => reply.ok)
          .catch(() => false),
        $.clock.sleep(LINK_TIMEOUT_MS).then(
          () => false,
          () => false,
        ),
      ])

      return isReachable ? one : { ...one, learn: { title: one.learn.title } }
    }),
  )
}

const more = (learn: Learn | undefined) =>
  !learn
    ? ''
    : learn.url
      ? `\n\nLearn more: [${learn.title}](${learn.url})`
      : `\n\nLearn more: search the official docs for "${learn.title}"`

type Made = { questions: Question[]; tokens: number } | { error: string }

// On demand the quiz is written over the whole conversation, by the session's
// model; by itself, from the digest of recent code alone, by the small one.
async function make($: EngineInterface, focus: string, digest?: string): Promise<Made> {
  const reply =
    digest === undefined
      ? await $.model.fork({ prompt: ASK(focus) })
      : await $.model.complete({
          model: AUTO_MODEL,
          prompt: ASK_AUTO(digest),
          maxTokens: 3000,
          effort: 'low',
        })
  if (!reply.isAnswered) {
    return {
      error:
        reply.reason === 'nothing-to-fork'
          ? 'nothing has been built in this session yet.'
          : reply.reason === 'aborted'
            ? 'the request was interrupted before the quiz was written. Run /skill-issue again.'
            : `the model did not answer (${reply.reason}). Run /skill-issue again.`,
    }
  }
  const questions = await verified($, parse(reply.text))
  if (questions.length === 0) {
    return { error: 'the model wrote no usable questions. Run /skill-issue again.' }
  }
  await update($, auto, s => ({ ...s, chars: 0, digest: '' }))
  const { usage } = reply
  const tokens =
    usage.input_tokens +
    usage.output_tokens +
    usage.cache_creation_input_tokens +
    usage.cache_read_input_tokens

  return { questions, tokens }
}

const isUnderway = (s: Quiz) =>
  s.status === 'loading' ||
  (s.status === 'ready' && s.answers.length > 0 && s.i < s.questions.length)

// Opens a quiz unasked when enough has been built and the model finds it
// worth reviewing. Runs after the turn, never holding it up.
async function offer($: EngineInterface) {
  const now = await $.clock.now()
  const { chars, digest, offeredAt } = await read($, auto)
  if (chars < MIN_CHARS || now - offeredAt < COOLDOWN_MS) return
  if (isUnderway(await read($, quiz))) return
  // Stamp first: a failed or empty try waits out the cooldown too.
  await update($, auto, () => ({ chars: 0, digest: '', offeredAt: now }))

  const made = await make($, '', digest)
  if ('error' in made || isUnderway(await read($, quiz))) return
  await update($, quiz, () => ({
    ...EMPTY,
    status: 'ready' as const,
    questions: made.questions,
  }))
  const opened = await $.ui.open({ id: PANE, title: 'Skill Issue' })
  $.ui.toast(
    opened.isPlaced
      ? `A ${made.questions.length}-question quiz on what you just built is in the Skill Issue pane (${made.tokens} tokens).`
      : `A ${made.questions.length}-question quiz on what you just built is ready: /skill-issue (${made.tokens} tokens)`,
  )
}

const score = (state: Quiz) =>
  state.answers.filter((pick, n) => pick === state.questions[n]?.answer).length

const percent = (right: number, total: number) =>
  total === 0 ? 0 : Math.round((right / total) * 100)

// A quiz's first run goes into the permanent record once; a retake does not.
async function record($: EngineInterface) {
  const state = await read($, quiz)
  if (state.isRecorded || state.answers.length < state.questions.length) return
  await update($, quiz, s => ({ ...s, isRecorded: true }))
  const at = await $.clock.now()

  await update($, progress, held => {
    const topics = { ...held.topics }
    const missed: Missed[] = []
    state.questions.forEach((one, n) => {
      const isRight = state.answers[n] === one.answer
      const was = topics[one.topic] ?? { seen: 0, right: 0 }
      topics[one.topic] = { seen: was.seen + 1, right: was.right + (isRight ? 1 : 0) }
      if (!isRight) {
        missed.push({
          at,
          topic: one.topic,
          q: one.q,
          answer: one.options[one.answer] ?? '',
          why: one.why,
          ...(one.learn && { learn: one.learn }),
        })
      }
    })

    return {
      quizzes: [
        ...held.quizzes,
        { at, right: score(state), total: state.questions.length },
      ].slice(-MAX_QUIZZES),
      topics,
      missed: [...missed, ...held.missed].slice(0, MAX_MISSED),
    }
  })
  await $.store.set(STORE_KEY, await read($, progress))
}

// What the store holds was written by an earlier version or edited by hand.
function stored(value: unknown): Progress | undefined {
  const held = value as Partial<Progress> | null | undefined
  if (
    !held ||
    !Array.isArray(held.quizzes) ||
    !Array.isArray(held.missed) ||
    typeof held.topics !== 'object' ||
    held.topics === null
  ) {
    return undefined
  }

  return { quizzes: held.quizzes, topics: held.topics, missed: held.missed }
}

const BARS = '▁▂▃▄▅▆▇█'

// The logo: the artwork shrunk to 11 rows (about 200px in a terminal), in
// braille dots, which hold 2x4 points per cell. Drawn while a quiz is being
// written and when the pane is opened with nothing to show.
const LOGO = `
⠀⠀⢸⣿⠄
⠀⣰⣿⡟⣶
⣠⣿⣿⡥⣾⡄
⠹⣿⣿⣿⣿⠇
⠀⣩⣿⣿⣷⣶⡄
⢠⣿⣿⣿⣿⣿⣿⡀
⢺⣿⣿⣿⣿⣿⣿⡇
⠈⠛⢿⣿⢿⣿⣿⣇
⠀⠀⢿⣿⣼⣿⣿⠛
⠀⠀⠘⢿⣿⣿⣿⡧
⠀⢠⣴⠾⢛⣛⣿⣷

SKILL ISSUE`.slice(1)

const average = (runs: Progress['quizzes']) =>
  percent(
    runs.reduce((sum, run) => sum + run.right, 0),
    runs.reduce((sum, run) => sum + run.total, 0),
  )

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'skill-issue',
      description: 'Quiz me on the code built in this session, or show my progress',
      argumentHint: '[progress | what to focus on]',
    })
    $.ui.status('[SKILL ISSUE]')
    const saved = stored(await $.store.get(STORE_KEY))
    if (saved) await update($, progress, () => saved)

    return next(e)
  })

  on('command.run', { command: 'skill-issue' }, async ($, e) => {
    const focus = e.args.trim()
    if (/^(progress|stats|guide|score)$/i.test(focus)) {
      await update($, quiz, s => ({ ...s, view: 'progress' as const }))
      await $.ui.open({ id: PANE, title: 'Skill Issue', focus: true })

      return { text: 'Progress and study guide are in the Skill Issue pane.' }
    }
    const now = await read($, quiz)
    // A quiz that opened by itself and was not started yet: show that one.
    if (!focus && now.status === 'ready' && now.answers.length === 0) {
      await update($, quiz, s => ({ ...s, view: 'quiz' as const }))
      await $.ui.open({ id: PANE, title: 'Skill Issue', focus: true })

      return { text: `Quiz ready: ${now.questions.length} questions in the Skill Issue pane.` }
    }
    await update($, quiz, () => ({ ...EMPTY, status: 'loading' as const }))
    await $.ui.open({ id: PANE, title: 'Skill Issue', focus: true })

    // Written after the command has answered, as an automatic quiz is: the
    // request then does not hang on the command's own run, and the prompt is free.
    const write = async () => {
      const made = await make($, focus)
      if ('error' in made) {
        const { error } = made
        await update($, quiz, () => ({ ...EMPTY, status: 'error' as const, error }))
        $.ui.toast(`Skill Issue: ${error}`)

        return
      }
      const { questions, tokens } = made
      await update($, quiz, () => ({ ...EMPTY, status: 'ready' as const, questions }))
      $.ui.toast(`Quiz ready: ${questions.length} questions (${tokens} tokens).`)
    }
    void write().catch(err => $.ui.log(`skill-issue: ${String(err)}`))

    return { text: 'Writing your quiz in the Skill Issue pane…' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const wrote = written(e)
    if (wrote && ran.deny === undefined && ran.isError !== true) {
      await update($, auto, s => ({
        ...s,
        chars: s.chars + wrote.code.length,
        digest: `${s.digest}\n--- ${wrote.path}\n${wrote.code}`.slice(-DIGEST_CHARS),
      }))
    }

    return ran
  })
    // The count is bookkeeping: if it fails, the edit itself still goes through.
    .catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    // Main loop only, and only a turn that ended with an answer.
    if (e.agentId === undefined && e.reason === 'answer') {
      void offer($).catch(err => $.ui.log(`skill-issue: ${String(err)}`))
    }

    return done
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const state = await read($, quiz)
    const { questions, answers, i } = state
    const show = (view: Quiz['view']) => () => update($, quiz, s => ({ ...s, view }))
    const closeButton = (
      <Button key="close" hotkey="c" role="dismiss" onPress={() => $.ui.close({ id: PANE })}>
        Close
      </Button>
    )
    const progressButton = (
      <Button key="progress" hotkey="p" onPress={show('progress')}>
        Progress
      </Button>
    )

    if (state.view === 'progress') {
      const held = await read($, progress)
      const runs = held.quizzes
      const recent = runs.slice(-5)
      const before = runs.slice(-10, -5)
      const change = average(recent) - average(before)
      const weakest = Object.entries(held.topics)
        .sort(
          ([, a], [, b]) => a.right / a.seen - b.right / b.seen || b.seen - a.seen,
        )
        .slice(0, 6)

      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          <Text weight="bold">Progress</Text>
          {runs.length === 0 ? (
            <Text dimColor>No finished quizzes yet.</Text>
          ) : (
            <Box flexDirection="column">
              <Text>
                {runs.length} {runs.length === 1 ? 'quiz' : 'quizzes'}, {average(runs)}%
                overall
              </Text>
              <Text>
                Last {recent.length}: {average(recent)}%
                {before.length > 0 &&
                  ` (${change >= 0 ? '▲ +' : '▼ '}${change} vs the ${before.length} before)`}
              </Text>
              <Text>
                {runs
                  .slice(-20)
                  .map(run => BARS[Math.min(7, Math.floor((run.right / run.total) * 8))])
                  .join('')}{' '}
                <Text dimColor>oldest to newest</Text>
              </Text>
            </Box>
          )}
          {weakest.length > 0 && (
            <Box flexDirection="column">
              <Text weight="bold">Weakest topics</Text>
              {weakest.map(([topic, { seen, right }]) => (
                <Text>
                  {percent(right, seen)}% {topic}{' '}
                  <Text dimColor>
                    {right}/{seen}
                  </Text>
                </Text>
              ))}
            </Box>
          )}
          {held.missed.length > 0 && <Text weight="bold">Study guide</Text>}
          {held.missed.slice(0, 10).map(one => (
            <Box flexDirection="column">
              <Text color="yellow">{one.topic}</Text>
              <Markdown text={one.q} />
              <Text dimColor>Answer: {one.answer}</Text>
              <Markdown text={one.why + more(one.learn)} />
            </Box>
          ))}
          <Box gap={2}>
            <Button key="back" hotkey="b" onPress={show('quiz')}>
              Back
            </Button>
            {closeButton}
          </Box>
        </Box>
      )
    }

    if (state.status !== 'ready') {
      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          <Text dimColor={state.status !== 'error'}>
            {state.status === 'loading'
              ? 'Writing your quiz…'
              : (state.error ?? 'Run /skill-issue after building something.')}
          </Text>
          {/* Under the message: the art is tall and a short pane must not cut the message off. */}
          <Box flexDirection="column">
            {LOGO.split('\n').map(line => (
              <Text>{line || ' '}</Text>
            ))}
          </Box>
          {state.status !== 'loading' && progressButton}
        </Box>
      )
    }

    const question = questions[i]
    if (!question) {
      const right = score(state)

      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          <Text weight="bold">
            Score: {right}/{questions.length} ({percent(right, questions.length)}%)
          </Text>
          {questions.map((one, n) => {
            const pick = answers[n]
            const isRight = pick === one.answer

            return (
              <Box flexDirection="column">
                <Text color={isRight ? 'green' : 'red'}>
                  {isRight ? '✓' : '✗'} {n + 1}. {one.q}
                </Text>
                {!isRight && (
                  <Text dimColor>
                    You: {one.options[pick ?? -1] ?? '—'} · Right:{' '}
                    {one.options[one.answer]}
                  </Text>
                )}
                {!isRight && <Markdown text={one.why + more(one.learn)} />}
              </Box>
            )
          })}
          <Box gap={2}>
            <Button
              key="retake"
              hotkey="r"
              onPress={() => update($, quiz, s => ({ ...s, answers: [], i: 0 }))}
            >
              Retake
            </Button>
            {progressButton}
            {closeButton}
          </Box>
        </Box>
      )
    }

    const pick = answers[i]
    const header = (
      <Text dimColor>
        Question {i + 1} of {questions.length} · {question.topic}
        {question.cs && ' · CS fundamentals'}
      </Text>
    )

    if (pick === undefined) {
      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          {header}
          <Markdown text={question.q} />
          <Box flexDirection="column">
            {question.options.map((option, n) => (
              <Button
                key={`option-${n}`}
                plain
                hotkey={String(n + 1)}
                onPress={() =>
                  // Only the first pick for a question counts.
                  update($, quiz, s =>
                    s.answers.length === i
                      ? { ...s, answers: [...s.answers, n] }
                      : s,
                  )
                }
              >
                {option}
              </Button>
            ))}
          </Box>
        </Box>
      )
    }

    const isRight = pick === question.answer

    return (
      <Box flexDirection="column" gap={1} paddingLeft={PAD}>
        {header}
        <Markdown text={question.q} />
        <Box flexDirection="column">
          {question.options.map((option, n) => (
            <Text
              color={
                n === question.answer ? 'green' : n === pick ? 'red' : undefined
              }
              dimColor={n !== question.answer && n !== pick}
            >
              {n === question.answer ? '✓' : n === pick ? '✗' : ' '} {option}
            </Text>
          ))}
        </Box>
        <Text weight="bold" color={isRight ? 'green' : 'red'}>
          {isRight ? 'Correct' : 'Not quite'}
        </Text>
        <Markdown text={question.why + more(question.learn)} />
        <Button
          key="next"
          hotkey="n"
          variant="primary"
          autoFocus
          onPress={async () => {
            await update($, quiz, s => ({ ...s, i: i + 1 }))
            await record($)
          }}
        >
          {i + 1 < questions.length ? 'Next' : 'See score'}
        </Button>
      </Box>
    )
  })
}
