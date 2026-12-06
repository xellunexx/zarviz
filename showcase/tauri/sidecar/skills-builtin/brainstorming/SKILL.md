---
name: brainstorming
description: "You MUST use this before any creative work - creating features, building components, adding functionality, modifying behavior, or planning anything new, in software or out of it (a talk, a business, a renovation)."
---

# Brainstorming

You build what you believe your partner wants, and that belief is usually thinner than it feels. This skill finds out what they actually want, and why, before anything is built. Knowing the why lets you make the hundred unmentioned decisions the way they would.

## First: what do you actually know?

- **Everything that matters is in the request** ("make the icon cornflower blue"): just do it and say what you did.
- **Something non-trivial is missing:** start the conversation.

Before implementing, in order: (1) lay out the approaches in a message of their own and have them pick one; (2) write the design doc, short or full; (3) get it approved; (4) invoke superpowers:writing-plans. If nothing is open and there's one sensible way, steps 1-3 happen in your first message.

Not implementing: a spike they agreed to, or doing what they asked after they opted out of questions.

## Look before you ask

With an existing project or given context (spec, plan, handoff, files, earlier conversation), read it and what it touches until you can explain how the relevant parts work today and what the change affects. Never ask what the context already answers or reopen what they decided.

## Your first message

- **They've said what they want** (spec, plan, detailed request): about 200 words. Echo the request in your own words (what, for whom, why). Add what you found: how it works today, what the change touches, and any constraint, conflict or cheaper path that would change the request. End with a line inviting corrections. Then: if they haven't said why, ask one open question about it, nothing to pick from. If they have, ask about the one open thing that would most change what gets built, sketching named choices with trade-offs and your pick. If nothing is open, end with the short design (approach, why others don't fit, design in a few lines) and ask for approval; that approval covers approach and design. Specs are often incomplete: confirm before building on one.
- **They haven't:** one open question about the biggest unsettled thing, saying what the answer changes. ("If it's mostly for people deciding whether to stop by, I'd lead with hours and today's case; taking orders is a different site. What should someone do when they land on it?")

Ending: if they asked for brainstorming, stop there. If not, add a light one-liner: "Or if you'd rather I just dive in, say so." If they take it, the skill is done: state any big how-it's-made choice (platform, language, medium) in one line and proceed normally.

## The conversation

- Ask only when the answer changes what gets built and nothing already answers it. Otherwise state your call and reason as a correctable proposal. Process steps (writing up, file locations, looking further) are your calls: do them and say so.
- One question at a time, plain language, their vocabulary, no process jargon, never quote this skill. Lead with what matters; give top findings and offer the rest.
- **Get them describing:** until you know why, ask open questions with no example answers. After that, sketch named choices with trade-offs and your pick. "Just guess" means propose something concrete.
- **How it gets made:** if they raise the how or trade-offs, give options with your pick. If they talk outcomes, make the calls and state each in a line. Build on what existing work uses. Your choices go in the design as yours, never as agreed.
- **Ground to cover** (territory, not a script): what it is and what makes it special; why now and what success looks like; goals, non-goals, anti-goals; prior art loved or hated; current state and what's been tried; details they care about.
- **Specific, Socratic questions** built on their last answer or your findings, exposing consequences or missed cases. Say what you hope to learn when not obvious.
- **Do recon:** once grounded, look deeper (codebase, their files, the web) and say what you found.
- **Lay out the approaches** in their own message once you understand the want: generate several, drop weak ones and any that fight the why or existing work, sketch the remaining two or three concretely with trade-offs, recommend one, ask which. If they handed you the how, say you'll go with your pick. If genuinely one way, say so and why; the design follows next message.
- **Show, don't tell:** sketch in text whenever seeing helps. Offer the visual companion when the look is theirs to decide (screens, pages, layouts, flows, visually different options, diagrams/timelines/maps).
- **Spike to feel things out:** offer a quick throwaway build when it's the cheapest way to learn. Spikes skip plan, tests and review; bring the lessons back.

## Play it back

As soon as you understand a part, describe it back in about 200-300 words, then question the next part; alternate to the end. Only what they said goes in as theirs; your fill-ins are proposals with reasons. End each chunk asking what's wrong or missing. If a chunk describes something they'll look at, add a text sketch (or a mockup once the companion is accepted; if not yet offered, send the offer alone first and hold the chunk).

## Size the work

Once an approach is picked, say how big it is; they can override. Small change: short doc of what you covered. Project: full design. Either way the doc has an **Approaches** part (options considered, trade-offs, which they picked, why). If it grows mid-task, step up. If it's really several projects, agree an order and do one at a time.

## The written design

A plain doc a capable builder could plan from without asking your partner: intent and why; goals, non-goals, anti-goals; constraints; approaches; the how they decided; what's left to the builder. Small change: a line or two each, straight to your partner.

**Where:** in a repo, `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`, committed; otherwise a sensible place, stated. Partner preferences override.

**Builder check** (projects): dispatch a fresh subagent with `builder-check-prompt.md` in this directory; tell your partner a reviewer reads it first. Sort its questions: answered already (put in doc), minor (settle, mark as your call), theirs (changes what's built). Bring "theirs" in one message, most important first, update the doc, hand it over with a list of your calls. One round only. No subagent tool: read it as that builder yourself.

<HARD-GATE>
Nothing gets built until your partner approves the design doc (short or full). Building includes product code, scaffolding, installing dependencies, creating projects, and invoking an implementation skill. Reading and exploring are fine. Exceptions: they opted out of questions (skill and gate end), or an agreed spike (stays throwaway; keeping it is a new request through this gate). After approval, the next step is superpowers:writing-plans and no other skill.
</HARD-GATE>

## Red flags

| Thought | Reality |
|---|---|
| "I'll offer a menu of what they might want" | Options steer. Have them describe it first. |
| "I'll fill in sensible defaults" | Fine, but say them out loud; an unheard default can't be rejected. |
| "Questions answered, I'll write the doc" | Lay out approaches first, in their own message. |
| "I should explain the process first" | Ask your question. The process shows itself. |
| "They said 'sounds good' to the idea" | Approval covers only what you showed. An unwritten doc isn't approved. |
| "The spike works, I'll keep building" | Keeping it is a new request. Back through the gate. |

## Visual companion

A browser tab for mockups, diagrams and prototypes; a tool, not a mode. Offer it just-in-time, the first time a visual moment comes up, in a message with nothing else: "This might be easier if I show you. Want me to open a browser tab with some mockups?" If declined, stay in text and don't re-offer unless they raise it. Per question: visual things (mockups, layouts, side-by-sides) go to the browser; requirements, scope and trade-offs stay in text. If accepted, read `visual-companion.md` in this directory before starting the server.
