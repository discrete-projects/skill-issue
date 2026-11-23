# Skill Issue

A Claude Code mod that quizzes you on the code Claude just wrote for you, so you still understand what you ship.

After enough new code has been written in a session, a pane opens beside the chat with a short multiple-choice quiz on the concepts behind it. Each answer gets an explainer and a link to official documentation, and your scores are kept across sessions so you can watch yourself improve.

## What it does

- **Opens by itself.** Once about 50 lines of real code have been written (docs, config and lock files don't count), and at most once every 20 minutes, a quiz of up to 5 questions appears. If the recent work is trivial, nothing opens.
- **On demand.** `/skill-issue` writes a longer quiz (5 to 10 questions) over the whole conversation. `/skill-issue <topic>` focuses it.
- **Explainers and sources.** Every question has a short explainer and a "Learn more" link to official documentation. Links are fetched before they are shown; one that does not respond is replaced by a search hint.
- **Computer science fundamentals.** Every quiz asks for at least one language-agnostic question on a concept the code relies on.
- **Progress and study guide.** `/skill-issue progress` shows your overall score, your last 5 quizzes against the 5 before, your weakest topics, and the questions you got wrong with their explainers.

## Keys

In the pane: `s` start, `1` to `4` answer, `n` next, `r` retake, `x` copy score, `f` send to a friend, `p` progress, `b` back, `c` close.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install skill-issue --marketplace discrete-projects/skill-issue
```

From a shell:

```
claude plugin install skill-issue --marketplace discrete-projects/skill-issue
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `discrete-projects/skill-issue`, then Add plugin.

This repository is private. It installs only for people who can read it on GitHub and whose machine already holds a git credential for github.com (an SSH key, or `gh auth login` then `gh auth setup-git`).

## Cost

Automatic quizzes are written by Haiku from the recently written code only: roughly 3k to 9k tokens each. The on-demand quiz reads the whole conversation on the session's model. Each quiz reports its token count when it opens.

## Developing

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

The mod is `hooks/register.tsx`; its state contract is `types/index.d.ts`.
