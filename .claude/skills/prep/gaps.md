# Ticket gaps

A gap is something the night agent would have to guess at. It works unattended from the ticket's description and comments plus the `projects/<project>/tonight.md` title and bullets, and stops as `needs_review` when the intended behaviour is ambiguous or the ticket turns out to be a feature request rather than the stated change (`AGENTS.md` §5).

Check each ticket for:

- acceptance criteria that are missing, vague or untestable;
- edge cases with no stated behaviour (empty or invalid input, errors, permissions, concurrency);
- a record found by display name (team, role, queue, business unit) when the repo or its config already holds a stable id for it;
- for anything that runs repeatedly (a poller, a queue consumer, a retry): the end state of each input it skips, rejects or fails on;
- for logs or anything that must stay value-free: a rule that keeps values by shape (a regex) instead of a fixed allowlist of known values, or one that logs absent and suppressed as the same value;
- contradictions between the description and the comments, and decisions settled only in comments;
- criteria or decisions the repo's current state contradicts (e.g. a field the ticket says won't block a save is required in table metadata, while the ticket rules out a schema change);
- contracts shared with another ticket that neither defines;
- files, functions or config the ticket names that don't exist in the repo, or that it names ambiguously (more than one match);
- scope larger than one reviewable PR, or a behaviour change bigger than the title implies;
- steps the agent can't do: secrets, manual infra, tools the project's `AGENTS.md` lists as missing, Terraform `plan` or `apply`, anything needing a human.

One line per gap. No padding; "no gaps" is a fine answer.
