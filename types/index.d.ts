export type Learn = {
  title: string
  /** Absent when the link the model gave could not be reached. */
  url?: string
}

export type Question = {
  q: string
  options: string[]
  /** Index into `options` of the right one. */
  answer: number
  why: string
  /** The concept it tests, short and lowercase: what progress is tracked by. */
  topic: string
  /** True for a language-agnostic computer science question. */
  cs: boolean
  /** Official documentation to read further. */
  learn?: Learn
}

export type Quiz = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error?: string
  questions: Question[]
  /** The option picked for each question answered so far. */
  answers: number[]
  /** The question on screen; `questions.length` is the score screen. */
  i: number
  /** Whether this quiz's first run is already in the permanent record. */
  isRecorded: boolean
  view: 'intro' | 'quiz' | 'progress'
  /** What was built, shown under the score. */
  summary: string
  /** Its keywords and concepts, defined. */
  glossary: Term[]
  /** Text that could not be copied (no clipboard here), shown for copying by hand. */
  uncopied?: string
}

export type Term = {
  term: string
  /** A keyword is a language keyword, API, library or tool; a concept is an idea or pattern. */
  kind: 'keyword' | 'concept'
  def: string
}

export type Auto = {
  /** Characters of code written since the last quiz, uncapped. */
  chars: number
  /** The most recent of that code, by file: what an automatic quiz is written from. */
  digest: string
  /** When a quiz last opened by itself, ms since the epoch. */
  offeredAt: number
}

export type Missed = {
  at: number
  topic: string
  q: string
  /** The right option's text. */
  answer: string
  why: string
  learn?: Learn
}

/** The permanent record, mirrored from `$.store` so the pane can draw it. */
export type Progress = {
  quizzes: { at: number; right: number; total: number }[]
  topics: Record<string, { seen: number; right: number }>
  /** The study guide: questions answered wrong, newest first. */
  missed: Missed[]
}

declare module 'claude-code' {
  interface PluginState {
    'skill-issue': {
      quiz: Shaped<Quiz>
      auto: Shaped<Auto>
      progress: Shaped<Progress>
    }
  }
}
