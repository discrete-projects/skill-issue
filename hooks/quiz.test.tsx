import { expect, mock, test } from 'claude-code/testing'
import { parse } from './register.js'

const PANE = {
  plugin: 'skill-issue',
  component: 'Pane',
  requestId: 'skill-issue',
  props: {
    title: 'Skill Issue',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const RUN = {
  command: 'skill-issue',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const

// What a hook left running after it answered: let it settle.
const settle = async () => {
  for (let n = 0; n < 5000; n += 1) await Promise.resolve()
}

const REPLY = `Here you go:
{"summary": "A tiny map cache.", "glossary": [{"term": "Map", "kind": "keyword", "def": "Keyed collection."}, {"term": "memoization", "kind": "concept", "def": "Caching results."}, {"def": "no term"}],
 "questions": [{"q": "Q one?", "options": ["a", "b"], "answer": 1, "why": "Because b.", "topic": "Hash Maps", "cs": true,
  "learn": {"title": "Map", "url": "https://docs.example/map"}},
 {"q": "broken", "options": ["a"], "answer": 5, "why": "dropped"},
 {"q": "Q two?", "options": ["c", "d"], "answer": 0, "why": "Because c.",
  "learn": {"title": "Gone", "url": "https://docs.example/gone"}}]}`

// The first link answers, the second does not.
const FETCH = (_: unknown, e: { url: string }) => ({
  value: { status: 200, ok: !e.url.endsWith('gone'), headers: {}, text: '' },
})

test('a quiz is taken, scored and explained', async ($, on) => {
  let toast = ''
  on('ui.toast', (_, e) => {
    toast = e.text

    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'skill-issue' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // A clock that stands still: link checks answer before their timeout.
  mock.clock(on, { now: 1_000_000_000 })
  on('http.fetch', FETCH)
  let status = ''
  on('ui.status', (_, e) => {
    status = e.text ?? ''

    return { value: undefined }
  })
  let copied = ''
  on('ui.copy', (_, e) => {
    copied = e.text

    return { value: { isCopied: true } }
  })
  let kept: { quizzes: unknown[]; missed: { topic: string }[] } | undefined
  on('store.get', () => ({ value: undefined }))
  on('store.set', (_, e) => {
    kept = e.value as typeof kept

    return { value: undefined }
  })
  on('model.fork', () => ({
    value: {
      isAnswered: true,
      text: REPLY,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The command answers at once; the quiz is written after it.
  const ran = await $.command.run(RUN)
  expect(ran.text).toBe('Writing your quiz in the Skill Issue pane…')
  await settle()
  // The malformed question is dropped.
  expect(toast).toBe('Quiz ready: 2 questions (0 tokens).')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    if (surface === 'terminal') {
      // A new quiz opens on its start screen, with the logo.
      expect(await ui.find({ type: 'Text', text: /^█▀▀ █▄▀ █ █/ })).toBeDefined()
      await ui.press({ key: 'start' })
    }

    // The language-agnostic question is tagged, under its normalised topic.
    expect(
      await ui.find({ type: 'Text', text: /hash maps · CS fundamentals/ }),
    ).toBeDefined()
    await ui.press({ key: 'option-0' }) // wrong: b is right
    expect(await ui.find({ type: 'Text', text: /Not quite/ })).toBeDefined()
    expect(
      await ui.find({ type: 'Markdown', text: /\[Map\]\(https:\/\/docs\.example\/map\)/ }),
    ).toBeDefined()
    await ui.press({ key: 'next' })
    await ui.press({ key: 'option-0' }) // right
    expect(await ui.find({ type: 'Text', text: /^Correct$/ })).toBeDefined()
    // The link that did not answer is dropped, its title kept.
    expect(
      await ui.find({ type: 'Markdown', text: /search the official docs for "Gone"/ }),
    ).toBeDefined()
    await ui.press({ key: 'next' })
    expect((await ui.find({ type: 'Text', text: /Score/ }))?.text).toBe(
      'Score: 1/2 (50%)',
    )
    expect(await ui.find({ type: 'Markdown', text: /Because b/ })).toBeDefined()
    // Then what was built: the summary and its terms, defined.
    expect(await ui.find({ type: 'Markdown', text: /^A tiny map cache\.$/ })).toBeDefined()
    expect(
      await ui.find({ type: 'Markdown', text: /^- \*\*memoization\*\*: Caching results\.$/ }),
    ).toBeDefined()
    expect(await ui.find({ type: 'Markdown', text: /^- \*\*Map\*\*: Keyed collection\.$/ })).toBeDefined()
    expect(status).toBe('[SKILL ISSUE 50%]')

    // The score card shares the result and never the questions.
    await ui.press({ key: 'share' })
    expect(copied).toBe('Skill Issue 1/2\n🟥🟩')
    // The challenge link carries the whole quiz and the score to beat.
    await ui.press({ key: 'friend' })
    const link = copied.match(/challenge\.html#j(\S+)$/)?.[1] ?? ''
    const sent = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(link.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0)),
      ),
    )
    expect(sent.s).toEqual([1, 2])
    expect(sent.q[0]).toEqual(['Q one?', ['a', 'b'], 1, 'Because b.', 'hash maps', 'Map', 'https://docs.example/map'])

    // Recorded once, however often it is retaken or redrawn.
    await ui.press({ key: 'progress' })
    expect(await ui.find({ type: 'Text', text: /1 quiz, 50% overall/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /0% hash maps/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Answer: b/ })).toBeDefined()
    await ui.press({ key: 'back' })

    await ui.press({ key: 'retake' })
    expect(await ui.find({ type: 'Text', text: /Question 1 of 2/ })).toBeDefined()
    await ui.unmount()
  }
  expect(kept?.quizzes.length).toBe(1)
  expect(kept?.missed[0]?.topic).toBe('hash maps')
})

test('progress from earlier sessions is shown', async ($, on) => {
  on('command.register', () => ({ value: { command: 'skill-issue' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.status', () => ({ value: undefined }))
  mock.store(on, {
    progress: {
      quizzes: [
        { at: 1, right: 1, total: 5 },
        { at: 2, right: 4, total: 5 },
      ],
      topics: { closures: { seen: 4, right: 1 } },
      missed: [{ at: 2, topic: 'closures', q: 'Q?', answer: 'yes', why: 'Because.' }],
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...RUN, args: 'progress' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /2 quizzes, 50% overall/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /25% closures/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Answer: yes/ })).toBeDefined()
  await ui.unmount()
})

test('an unanswered fork says why', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('model.fork', () => ({
    value: { isAnswered: false, reason: 'nothing-to-fork' },
  }))

  on('ui.toast', () => ({ value: undefined }))
  await $.command.run(RUN)
  await settle()
  // The reason and the logo are drawn where there is no quiz to show.
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(
      await ui.find({ type: 'Text', text: /Nothing has been built in this session yet\. Build something, then run \/skill-issue\./ }),
    ).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^█▀▀ █▄▀ █ █/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a quiz opens by itself after enough code, from that code alone, and not again too soon', async ($, on) => {
  let forks = 0
  let opens = 0
  let sent = ''
  on('ui.open', () => ((opens += 1), { value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('http.fetch', FETCH)
  on('clock.now', () => ({ value: 1_000_000_000 }))
  on('tool.call', () => ({ result: {} }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('model.complete', (_, e) => {
    forks += 1
    sent = `${e.model}: ${e.prompt}`

    return {
      value: {
        isAnswered: true,
        text: REPLY,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }
  })
  const write = (file_path: string, content: string) =>
    $.tool.call({ tool: 'Write', file_path, content })
  const turn = async () => {
    await $.turn.complete({
      answer: 'done',
      durationMs: 1,
      isAborted: false,
      turnId: 't',
      reason: 'answer',
    })
    // The offer runs after the turn, unawaited: let it settle.
    await settle()
  }

  await write('/src/a.ts', 'const small = 1')
  await write('/README.md', 'x'.repeat(5000)) // docs do not count
  await turn()
  expect(forks).toBe(0) // too little code

  await write('/src/b.ts', 'b'.repeat(2500))
  await turn()
  expect(forks).toBe(1)
  expect(opens).toBe(1)
  // The small model, sent the code and none of the docs.
  expect(sent.startsWith('haiku: ')).toBe(true)
  expect(sent.includes('--- /src/b.ts')).toBe(true)
  expect(sent.includes('README')).toBe(false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'start' })
  expect(await ui.find({ type: 'Text', text: /Question 1 of 2/ })).toBeDefined()
  await ui.unmount()

  await write('/src/c.ts', 'c'.repeat(2500))
  await turn()
  expect(forks).toBe(1) // inside the cooldown
})

test('a learn-more link that answers too slowly is dropped, not waited on', async ($, on) => {
  const clock = mock.clock(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('http.fetch', async () => {
    await clock.sleep(60_000)

    return { value: { status: 200, ok: true, headers: {}, text: '' } }
  })
  on('model.fork', () => ({
    value: {
      isAnswered: true,
      text: REPLY,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  }))

  await $.command.run(RUN)
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'start' })
  await ui.press({ key: 'option-0' })
  expect(
    await ui.find({ type: 'Markdown', text: /search the official docs for "Map"/ }),
  ).toBeDefined()
  await ui.unmount()
})

test('a reply with stray brackets, or cut off at the token cap, still yields its questions', async () => {

  const q = { q: 'Q?', options: ['a', 'b'], answer: 1, why: 'Because.' }
  const whole = JSON.stringify({ questions: [q], summary: 'S', glossary: [{ term: 'T', def: 'one\n```js\ntwo' }] })

  expect(parse(`Quiz below (see [docs]):\n${whole}`).questions).toHaveLength(1)
  expect(parse(`Here it is: ${whole.slice(0, -20)}`).questions).toHaveLength(1)
  expect(parse(JSON.stringify([q])).questions).toHaveLength(1)
  expect(parse('{"questions": []}').questions).toHaveLength(0)
  expect(parse(whole).glossary[0]?.def).toBe('one ```js two')
})
