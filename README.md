<p align="center">
  <img src="docs/logo-gnome.png" width="120" alt="The Skill Issue gnome: a pixel-art garden gnome in a tall red hat"><br><br>
  <img src="docs/logo-wordmark.png" width="370" alt="Skill Issue">
</p>

<h3 align="center">Claude wrote the code. Now you need to understand it.</h3>

Skill Issue is a Claude Code mod that quizzes you on the code Claude generates for you, so you can understand what you ship.

After enough new code has been written in a session, a pane opens beside the chat with a short multiple-choice quiz on the concepts behind it. Each answer gets an explainer and a link to official documentation, and your scores are kept across sessions so you can watch yourself improve.

> Thoughtless creatures at the mercy of every gadget which is technically possible.
>
> — Hannah Arendt, *The Human Condition*, 1958

In 1983 the psychologist Lisanne Bainbridge described the irony of automation: the more a task is automated, the less practice its operator gets at the skill needed to take over when the automation fails. Skill Issue is a few minutes of that practice.

## Quick start

```
/plugin install skill-issue --marketplace discrete-projects/skill-issue
```

Then keep coding. A quiz opens by itself once enough new code has been written, or run `/skill-issue` for one now. More install options are under [Install](#install).

## What it does

- **Opens by itself.** Once about 50 lines of real code have been written (docs, config and lock files don't count), and at most once every 20 minutes, a quiz of up to 5 questions appears. If the recent work is trivial, nothing opens.
- **On demand.** `/skill-issue` writes a longer quiz (5 to 10 questions) over the whole conversation. `/skill-issue <topic>` focuses it.
- **Explainers and sources.** Every question has a short explainer and a "Learn more" link to official documentation. Links are fetched before they are shown; one that does not respond is replaced by a search hint.
- **Computer science fundamentals.** Every quiz asks for at least one language-agnostic question on a concept the code relies on.
- **What was built.** Under your score: a technical summary of the code, and a glossary of its concepts and keywords, each defined.
- **Progress and study guide.** `/skill-issue progress` shows your overall score, your last 5 quizzes against the 5 before, your weakest topics, and the questions you got wrong with their explainers.

## Keys

In the pane: `s` start, `1` to `4` answer, `n` next, `r` retake, `x` copy score, `f` copy challenge link, `p` progress, `b` back, `c` close.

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
