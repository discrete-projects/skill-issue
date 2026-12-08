import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface } from 'claude-code'

import type { Learn, Missed, Progress, Question, Quiz, Term } from '../types'

const PANE = 'skill-issue'
// Columns of space between the pane's left edge and every view: about 20px.
const PAD = 2
const EMPTY: Quiz = {
  status: 'idle',
  questions: [],
  answers: [],
  i: 0,
  isRecorded: false,
  summary: '',
  glossary: [],
  // A new quiz opens on its start screen, with the logo.
  view: 'intro',
}
const quiz = atom({ plugin: 'skill-issue', key: 'quiz' } as const, EMPTY, {
  shape: 'quiz-3',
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
Mix the difficulty so the quiz feels doable, ordered easiest first: about half easy (what a construct, call or pattern in this code does, or naming the concept it uses), about a third medium (how or why it works), and at most two hard (what would break, edge cases, trade-offs against another approach). Easy questions still test understanding, never trivia like names or line numbers. Wrong options should be plausible but clearly wrong once you know the concept, not trick questions.
At least one question must be a language-agnostic computer science question: about a general concept this code relies on (a data structure, an algorithm, complexity, concurrency, caching, state machines, networking and the like), worded with no reference to this language, its libraries or this code. Mark those "cs": true and the rest false.
"topic" names the one concept the question tests, 1-4 lowercase words, reusing the common name for it ("closures", "hash maps", "prompt caching").
"why" is the explainer (2-3 sentences, markdown allowed): why the right answer is right and why the most tempting wrong one is wrong, pointing at the relevant code.
"learn" is where to read more, and must be official documentation: the language's, framework's, library's or platform's own docs or spec (MDN for the web platform, an RFC or standard for a protocol). For a "cs" question, the nearest official source: the standard-library documentation of the structure or algorithm, or the spec or RFC that defines it. Never a blog, tutorial site, forum, Q&A site or video. Give an https URL you are confident exists, preferring a stable top-level page over a deep link you are unsure of.
"summary" is a technical summary of what was built (3-5 sentences, markdown allowed): what it does, how it is put together, and the key mechanisms and design decisions.
"glossary" defines the keywords and concepts someone needs to understand this code, 5 to 12 of them: each "term" as it is commonly named, "kind" either "keyword" (a language keyword, API, library, tool or file format) or "concept" (an idea, pattern or technique), and "def" a one or two sentence definition, saying where it shows up in this code.
Answer straight away with ONLY a JSON object, no prose and no code fence:
{"questions": [{"q": "...", "options": ["...", "...", "...", "..."], "answer": 0, "why": "...", "topic": "...", "cs": false, "learn": {"title": "...", "url": "https://..."}}], "summary": "...", "glossary": [{"term": "...", "kind": "concept", "def": "..."}]}`

const ASK_AUTO = (digest: string) =>
  `Below is code I just wrote or changed with an AI assistant, newest last. If it holds nothing substantial worth learning or reviewing (boilerplate, renames, trivial or repetitive edits), answer with exactly {"questions": []} and nothing else.
Otherwise write a quiz of at most 5 multiple-choice questions that checks whether I understand it: the core concepts and mechanisms it uses, not trivia like file names.
${FORMAT}

${digest}`

const ASK = (focus: string) =>
  `Write a quiz that checks whether I understand the code that was built in this conversation${focus ? `, focused on: ${focus}` : ''}.
5 to 10 multiple-choice questions on the core concepts, design decisions and mechanisms actually used, not trivia like file names or line numbers.
${FORMAT}`

type Parsed = { questions: Question[]; summary: string; glossary: Term[] }

// The model's reply is untrusted: keep only well-formed questions and terms.
// It is an object, or a bare array of questions; prose around it is ignored.
function json(text: string): any {
  // Whichever opens first, then the other: "[docs] {...}" and "[{...}]" both parse.
  const pairs = ['{}', '[]'].sort((a, b) => text.indexOf(a[0]!) - text.indexOf(b[0]!))
  for (const [open, close] of pairs) {
    const at = text.indexOf(open!)
    if (at < 0) continue
    try {
      return JSON.parse(text.slice(at, text.lastIndexOf(close!) + 1))
    } catch {}
  }
  // Cut off at the token cap: questions come first, so keep their array if it closed.
  // ponytail: tries each "]" from the end, quadratic in reply length; fine for a few KB.
  const key = text.indexOf('"questions"')
  const start = key < 0 ? -1 : text.indexOf('[', key)
  if (start < 0) return undefined
  for (let end = text.lastIndexOf(']'); end > start; end = text.lastIndexOf(']', end - 1)) {
    try {
      return { questions: JSON.parse(text.slice(start, end + 1)) }
    } catch {}
  }
  return undefined
}

// One line, at most `max` characters: a newline or fence would break the glossary list.
const line = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max)

export function parse(text: string): Parsed {
  const raw = json(text)
  const list = Array.isArray(raw) ? raw : raw?.questions
  const glossary: Term[] = (Array.isArray(raw?.glossary) ? raw.glossary : [])
    .filter((one: any) => typeof one?.term === 'string' && typeof one.def === 'string' && one.term.trim())
    .slice(0, 20)
    .map((one: any): Term => ({
      term: line(one.term, 80),
      kind: one.kind === 'keyword' ? 'keyword' : 'concept',
      def: line(one.def, 400),
    }))
  const summary = typeof raw?.summary === 'string' ? raw.summary.trim().slice(0, 1500) : ''
  if (!Array.isArray(list)) return { questions: [], summary, glossary }

  const questions = list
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

  return { questions, summary, glossary }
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

// ponytail: English only; swap in a message catalog if the copy is ever translated.
const PLURAL = new Intl.PluralRules('en')
const count = (n: number, one: string, many: string) =>
  `${n} ${PLURAL.select(n) === 'one' ? one : many}`

const more = (learn: Learn | undefined) =>
  !learn
    ? ''
    : learn.url
      ? `\n\nLearn more: [${learn.title}](${learn.url})`
      : `\n\nLearn more: search the official docs for "${learn.title}"`

type Made = (Parsed & { tokens: number }) | { error: string }

// On demand the quiz is written over the whole conversation, by the session's
// model; by itself, from the digest of recent code alone, by the small one.
async function make($: EngineInterface, focus: string, digest?: string): Promise<Made> {
  const reply =
    digest === undefined
      ? await $.model.fork({ prompt: ASK(focus) })
      : await $.model.complete({
          model: AUTO_MODEL,
          prompt: ASK_AUTO(digest),
          maxTokens: 8000,
          effort: 'low',
        })
  if (!reply.isAnswered) {
    return {
      error:
        reply.reason === 'nothing-to-fork'
          ? 'Nothing has been built in this session yet. Build something, then run /skill-issue.'
          : reply.reason === 'aborted'
            ? 'The request was interrupted before the quiz was written. Run /skill-issue again.'
            : `The model did not answer (${reply.reason}). Run /skill-issue again.`,
    }
  }
  const parsed = parse(reply.text)
  const questions = await verified($, parsed.questions)
  if (questions.length === 0) {
    return { error: 'The model wrote no usable questions. Run /skill-issue again.' }
  }
  await update($, auto, s => ({ ...s, chars: 0, digest: '' }))
  const { usage } = reply
  const tokens =
    usage.input_tokens +
    usage.output_tokens +
    usage.cache_creation_input_tokens +
    usage.cache_read_input_tokens

  return { ...parsed, questions, tokens }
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
    summary: made.summary,
    glossary: made.glossary,
  }))
  const opened = await $.ui.open({ id: PANE, title: 'Skill Issue' })
  $.ui.toast(
    opened.isPlaced
      ? `A ${made.questions.length}-question quiz on what you just built is in the Skill Issue pane (${made.tokens.toLocaleString('en')} tokens).`
      : `A ${made.questions.length}-question quiz on what you just built is ready. Run /skill-issue to open it (${made.tokens.toLocaleString('en')} tokens).`,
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
  const held = await read($, progress)
  await $.store.set(STORE_KEY, held)
  $.ui.status(tag(held, at))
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

// The logo: the gnome cut out of its artwork, shrunk to 18x32 pixels and
// drawn with half blocks, two pixels to a cell (16 rows). Each string is one
// pixel row, a hex colour per pixel; ------ is empty and shows the terminal's
// own background. Drawn while a quiz is being written and when the pane is
// opened with nothing to show.
const GNOME = [
  '------------------------------------------------------------------------------------------------------------',
  '------------------------------------------------------------------------------------------------------------',
  '------------------------------------------------------------------------------------------------------------',
  '------------------------------------------a6432aa2432b------------------------------------------------------',
  '------------------------------------------a4442da0442b------------------------------------------------------',
  '------------------------------------------a7442ba6472e------------------------------------------------------',
  '------------------------------------------a7432aa7432a------------------------------------------------------',
  '------------------------------------933922a8432aa8432aa0432a------------------------------------------------',
  '------------------------------------943b24a74229a8432aa5432a------------------------------------------------',
  '------------------------------------983c25a44129a24028a64229------------------------------------------------',
  '------------------------------------9c3d26a44129a24028a54129934327------------------------------------------',
  '------------------------------85311d9e3e26a44129a54129a54129964026------------------------------------------',
  '------------------------------85311da24129a74229a74229a64229a34128------------------------------------------',
  '------------------------------84321da44129a8432aa64229a8432aa7432a------------------------------------------',
  '------------------------8c4b2d85331e9e422aa8654eb38168ba7256ae755c9f6846------------------------------------',
  '------------------------a2795b997963c5a388d1ab8fd8b499e7ba9ac7a88fae9378------------------------------------',
  '------------------917c5bad8669b4a28bd7ae8fd7b093b2947dd9a7859e836ec49d7d------------------------------------',
  '------------------887e648f8172c2b6a1d4a684e0a883d9a581e2aa85cf9c7ac4a282------------------------------------',
  '------------------928b54585953afa390ddcbb2d6b598d2bfa6c3ae97d1bba2cfbda6------------------------------------',
  '------------------5b56404b565d888578dccfb8e3d6c0e3d6bfd9cdb5dfd5becdc2aa------------------------------------',
  '------------------5a584f4c585d616a6d9c9485ddcfb8e3d5bfe4d6bfe1d3bc968b78------------------------------------',
  '------------------4a51524853585c6a7159656b78746bbeb29fe2d4bd989388656c69846b53------------------------------',
  '------------------464e50444e5455626959676e58656b5661637c74686c6e6a937a63b08667------------------------------',
  '------------------4448473a3a38444b4f5562695c6a70847e74ddb699b6907695735b8d755b------------------------------',
  '------------------485459434c504e55584b5559454e52765e48b591768071655a6363675746------------------------------',
  '------------------48535849545a59666c595f6170543561492f5f4935554e45594834604c36------------------------------',
  '------------------59544b4a53554a51534b3c2d513f2b5f4a32654d3559422d5e48335f4a34------------------------------',
  '------------------------------------------44342657432e644c345b47336654405c4a38------------------------------',
  '------------------------------------------685f507869587f6f5a766855978977614f3c------------------------------',
  '------------------------------------------------948371988a76827462988a778f806b------------------------------',
  '------------------------------------------------8a7e6e9e8e7b9c8c79867665978672------------------------------',
  '------------------------------------------------------------------------------------------------------------',
]
const pixel = (row: number, col: number) => {
  const hex = GNOME[row]!.slice(col * 6, col * 6 + 6)
  return hex === '------' ? undefined : '#' + hex
}
const cell = ({ Text }: Pick<ReturnType<EngineInterface['ui']['resolve']>, 'Text'>, row: number, col: number) => {
  const top = pixel(row * 2, col)
  const bottom = pixel(row * 2 + 1, col)
  if (top) return <Text color={top} backgroundColor={bottom}>▀</Text>
  if (bottom) return <Text color={bottom}>▄</Text>
  return ' '
}
// The name in two rows of block letters, the colour of the hat. A pane too
// narrow for it gets the name in plain bold.
const WORDMARK = [
  '█▀▀ █▄▀ █ █   █     █ █▀▀ █▀▀ █ █ █▀▀',
  '▄▄█ █ █ █ █▄▄ █▄▄   █ ▄▄█ ▄▄█ █▄█ ██▄',
]
const HAT = '#c8442f'
const logo = (
  { Box, Text }: Pick<ReturnType<EngineInterface['ui']['resolve']>, 'Box' | 'Text'>,
  columns: number,
) => {
  const wide = columns >= PAD + WORDMARK[0]!.length
  const gnomeWidth = GNOME[0]!.length / 6

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box
        flexDirection="column"
        paddingLeft={wide ? Math.floor((WORDMARK[0]!.length - gnomeWidth) / 2) : 0}
      >
        {Array.from({ length: GNOME.length / 2 }, (_, row) => (
          <Text>
            {Array.from({ length: gnomeWidth }, (_, col) => cell({ Text }, row, col))}
          </Text>
        ))}
      </Box>
      <Text> </Text>
      {wide ? (
        WORDMARK.map(line => (
          <Text color={HAT} weight="bold">
            {line}
          </Text>
        ))
      ) : (
        <Text color={HAT} weight="bold">
          SKILL ISSUE
        </Text>
      )}
    </Box>
  )
}

const average = (runs: Progress['quizzes']) =>
  percent(
    runs.reduce((sum, run) => sum + run.right, 0),
    runs.reduce((sum, run) => sum + run.total, 0),
  )

const DAY = 86_400_000
// Days since the epoch in local time, so a streak turns over at midnight.
const dayOf = (at: number) => Math.floor((at - new Date(at).getTimezoneOffset() * 60_000) / DAY)

// Days in a row, up to the given time, with at least one quiz taken.
function streak(runs: Progress['quizzes'], now: number) {
  const days = new Set(runs.map(run => dayOf(run.at)))
  let day = dayOf(now)
  if (!days.has(day)) day -= 1 // today's quiz may still come
  let count = 0
  while (days.has(day)) {
    count += 1
    day -= 1
  }
  return count
}

// The status line: overall score, the trend of the last 5 quizzes against the
// 5 before, and the streak once it is more than a day.
function tag(held: Progress, now: number) {
  const runs = held.quizzes
  if (runs.length === 0) return '[SKILL ISSUE]'
  const last = average(runs.slice(-5))
  const before = runs.length > 5 ? average(runs.slice(-10, -5)) : last
  const arrow = last > before ? ' ↑' : last < before ? ' ↓' : ''
  const days = streak(runs, now)
  return `[SKILL ISSUE ${average(runs)}%${arrow}${days > 1 ? ` 🔥${days}` : ''}]`
}

const grid = (state: Quiz) =>
  state.questions.map((one, n) => (state.answers[n] === one.answer ? '🟩' : '🟥')).join('')

// Where a friend takes a quiz sent to them. The quiz rides in the part after
// #, which the browser never sends to the server.
const CHALLENGE_PAGE = 'https://discrete-projects.github.io/skill-issue/challenge.html'

// The quiz and its score, packed into a link as base64url JSON. The "j" up
// front names the format, so a later one can be told apart.
async function challenge(state: Quiz) {
  const data = {
    v: 1,
    s: [score(state), state.questions.length],
    q: state.questions.map(one => [
      one.q,
      one.options,
      one.answer,
      one.why,
      one.topic,
      one.learn?.title ?? '',
      one.learn?.url ?? '',
    ]),
  }
  // ponytail: not compressed (the sandbox has no CompressionStream); 9 questions make a link of about 10KB
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const packed = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${CHALLENGE_PAGE}#j${packed}`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'skill-issue',
      description: 'Take a quiz on the code built in this session, or see your progress',
      argumentHint: '[progress | what to focus on]',
    })
    const saved = stored(await $.store.get(STORE_KEY))
    if (saved) await update($, progress, () => saved)
    const now = await $.clock.now().catch(() => 0)
    $.ui.status(tag(await read($, progress), now))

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
      await update($, quiz, s => ({ ...s, view: 'intro' as const }))
      await $.ui.open({ id: PANE, title: 'Skill Issue', focus: true })

      return { text: `Quiz ready: ${count(now.questions.length, 'question', 'questions')} in the Skill Issue pane.` }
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
      const { questions, summary, glossary, tokens } = made
      await update($, quiz, () => ({ ...EMPTY, status: 'ready' as const, questions, summary, glossary }))
      $.ui.toast(`Quiz ready: ${count(questions.length, 'question', 'questions')} (${tokens.toLocaleString('en')} tokens).`)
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
            <Text dimColor>No finished quizzes yet. Run /skill-issue to take one.</Text>
          ) : (
            <Box flexDirection="column">
              <Text>
                {count(runs.length, 'quiz', 'quizzes')}, {average(runs)}%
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
          {logo({ Box, Text }, e.props.bodyColumns)}
          {state.status !== 'loading' && progressButton}
        </Box>
      )
    }

    if (state.view === 'intro' && answers.length === 0) {
      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          <Text>{count(questions.length, 'question', 'questions')} on what was just built.</Text>
          {logo({ Box, Text }, e.props.bodyColumns)}
          <Box gap={2}>
            <Button key="start" hotkey="s" onPress={show('quiz')}>
              Start
            </Button>
            {progressButton}
            {closeButton}
          </Box>
        </Box>
      )
    }

    const question = questions[i]
    if (!question) {
      const right = score(state)
      const held = await read($, progress)
      const days = streak(held.quizzes, held.quizzes.at(-1)?.at ?? 0)
      const card = `Skill Issue ${right}/${questions.length}${days > 1 ? ` 🔥${days}` : ''}\n${grid(state)}`
      const copy = async (surface: RenderSurface, text: string, done: string, key: string) => {
        const copied = await $.ui.copy({ text, surface })
        const isRetryable = !copied.isCopied && copied.reason === 'unanswered'
        // With no clipboard, the text goes in the pane: a challenge link is too long for a toast.
        await update($, quiz, s => ({
          ...s,
          uncopied: copied.isCopied || isRetryable ? undefined : text,
        }))
        $.ui.toast(
          copied.isCopied
            ? done
            : isRetryable
              ? `No answer from the clipboard. Press ${key} to try again.`
              : 'No clipboard here. The text is below the buttons: copy it by hand.',
        )
      }

      return (
        <Box flexDirection="column" gap={1} paddingLeft={PAD}>
          <Text weight="bold">
            Score: {right}/{questions.length} ({percent(right, questions.length)}%)
          </Text>
          {questions.map((one, n) => {
            const pick = answers[n]
            const isRight = pick === one.answer

            return (
              <Box key={String(n)} flexDirection="column">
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
          {(state.summary || state.glossary.length > 0) && (
            <Box flexDirection="column" gap={1}>
              <Text weight="bold">What was built</Text>
              {state.summary && <Markdown text={state.summary} />}
              {(['concept', 'keyword'] as const).map(kind => {
                const terms = state.glossary.filter(one => one.kind === kind)

                return (
                  terms.length > 0 && (
                    <Box key={kind} flexDirection="column">
                      <Text weight="bold">{kind === 'concept' ? 'Concepts' : 'Keywords'}</Text>
                      <Markdown text={terms.map(one => `- **${one.term}**: ${one.def}`).join('\n')} />
                    </Box>
                  )
                )
              })}
            </Box>
          )}
          <Box gap={2}>
            <Button
              key="retake"
              hotkey="r"
              onPress={() => update($, quiz, s => ({ ...s, answers: [], i: 0, uncopied: undefined }))}
            >
              Retake
            </Button>
            <Button key="share" hotkey="x" onPress={press => copy(press.surface, card, 'Score copied.', 'x')}>
              Copy score
            </Button>
            <Button
              key="friend"
              hotkey="f"
              onPress={async press =>
                copy(
                  press.surface,
                  `I got ${right}/${questions.length} on a Skill Issue quiz about code Claude just wrote for me. Beat that: ${await challenge(state)}`,
                  'Challenge link copied. Send it to a friend.',
                  'f',
                )
              }
            >
              Copy challenge link
            </Button>
            {progressButton}
            {closeButton}
          </Box>
          {state.uncopied && <Text>{state.uncopied}</Text>}
          <Text dimColor>
            The challenge link holds all {count(questions.length, 'question', 'questions')}, and they may quote your code.
          </Text>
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
