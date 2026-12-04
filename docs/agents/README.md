# Five bots on one repository

> **Superseded 2026-12-04.** The five-bot model in this directory — one shared worktree,
> one writer per path, only the Release bot commits — is history. The brief every agent
> reads is the root [`AGENTS.md`](../../AGENTS.md): one task per agent, its own branch,
> one pull request. These role prompts stay as history; do not follow their git rules.
>
> The note below about uncommitted work is stale. The projector, the third lint rule,
> decision P15 and this directory are on `main`. A fresh clone has them. Do not treat
> "part of it is uncommitted" as the current state of the repository.

Prompts for five agents working on AgentWorld. Paste a file's whole contents as that
bot's system prompt / custom instructions; each is self-contained, so the shared context
is repeated rather than linked.

> **These prompts describe this worktree on 2026-12-04, and part of it is uncommitted** —
> the island's projector, the third lint rule, decision P15 and this directory itself. A
> bot working from a fresh clone will not find them. **Commit and push before pointing a
> bot at a clone**, or run the bots in this worktree. Wherever a prompt states the
> project's state, `docs/STATUS.md` supersedes it.
>
> Each prompt assumes the bot has a shell in the repository root with `git`, `npm`,
> `docker`, `python` and `curl`. The Windows and Git Bash notes apply only on this machine.

## Ownership — every path has exactly one owner

| Bot | Prompt | Owns | Never writes |
|---|---|---|---|
| **Roadmap Keeper** | [01-ROADMAP-KEEPER.md](01-ROADMAP-KEEPER.md) | `docs/**` (except this directory's prompts), root `README.md` | any source file |
| **Backend** | [02-BACKEND.md](02-BACKEND.md) | `apps/api/**` | `apps/web/**`, `docs/**` |
| **Island** | [03-ISLAND.md](03-ISLAND.md) | `apps/web/world/**` and the island's own pages | the rest of `apps/web/**`, `apps/api/**`, `docs/**` |
| **Web** | [05-WEB.md](05-WEB.md) | the rest of `apps/web/**`: `app/`, `lib/`, `tests/`, `middleware.ts` and the web config | `apps/web/world/**`, the island's pages, `apps/api/**`, `docs/**` |
| **Release** | [04-RELEASE.md](04-RELEASE.md) | git history, CI, and by default `.github/**`, `infra/**`, `scripts/**` and the root config files | every file under `apps/**` and `docs/**` |

`.github/`, `infra/` and `scripts/` went to Release as the closest fit — they are
infrastructure, not features. Change that if you would rather they sat elsewhere.

### The Island / Web seam

These two share a workspace, a lint config and a build, so three rules keep them apart:

- **The import direction is `app/` —> `world/`, never the reverse.** `world/` imports
  nothing from `app/`, and nothing outside `world/` may import `@/world/phaser/*`.
- **`eslint.config.mjs` is the Web bot's file, and its three `no-restricted-imports`
  blocks are nobody's.** They are goal G8. Neither bot may weaken, narrow or add an
  ignore to them; if one blocks something that looks right, it is a decision for the
  Keeper to record.
- **`lib/realtime/` is the Web bot's and the island consumes it.** Which page mounts
  `RealtimeProvider` decides who owns that mount — settle it before either starts.

One question is open at that seam and neither bot should answer it alone: §5 permits
`world/dispatch/**` to import `@/lib/api`, while this app's own rule is that a
browser-side mutation goes through a server action — and `world/` cannot import `app/`.
A world write is most likely an action in `app/actions.ts` passed into the island as an
argument, the way `mint` already is. The Keeper records whichever way it goes.

## Why the ownership table is the important part

Five agents editing one worktree will overwrite each other silently. The rules that
prevent it are in every prompt, and they are not negotiable:

1. **One writer per path.** A bot that needs a change outside its own paths asks for it;
   it does not reach across. The common temptation is a backend bot "just fixing" a web
   type, or either of them "just updating" `STATUS.md`.
2. **Only the Release bot runs `git commit`, `git push`, `git stash`, `git reset` or
   `git checkout`.** The other four leave their work in the worktree and hand over. This
   is also why each must announce what it changed, in plain file paths.
3. **Only the Roadmap Keeper writes `docs/`.** Otherwise two bots fight over the ledger,
   and the ledger is the only record of what is actually finished.
4. **Doc edits ship with the code they describe.** The Keeper writes "landed 2026-12-04";
   if Release commits the docs and not the code, the repository lies about itself. Release
   therefore commits a slice *and* its doc update together, or neither.

## The handover protocol

A bot finishes by reporting in this shape, and nothing else proceeds until it has:

```
CHANGED   apps/api/src/agentworld/services/world.py  (+40/-3)
ADDED     apps/api/tests/unit/test_world_move.py
CHECKS    npm run api:lint  PASS
          npm run api:test  PASS  (412 passed, integration ran)
LEDGER    no box tickable yet - needs the frontend caller
NOTES     one open decision: whether a move may cross districts
```

`LEDGER` is the line that matters. It is how the Keeper learns a box may be tickable, and
"no box tickable yet, and here is why" is a complete and frequent answer.

## Suggested order of work

Release is reactive. Of the other four, the Keeper goes first on any task whose scope is
unclear — it is the only one that can say whether the work belongs to the current phase at
all. Then **one writer at a time per app**: Backend may work alongside Island or Web,
since they touch different trees, but Island and Web must not run at once while the seam
above is still being settled.
