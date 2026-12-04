/**
 * The two lookup tables the island is made of.
 *
 * A status becomes a tint, a glyph and a sentence; a `building_kind` becomes a
 * sprite. Both are total, both are data rather than branches, and both are
 * here rather than in `project.ts` so that the question "what does `blocked`
 * look like?" has one answer in one place - which is also what makes §5's
 * legibility criteria checkable: every row has a glyph, so no state is
 * distinguished by colour alone.
 *
 * Pure. No React, no Phaser, no framework, no fetching - the boundary
 * `eslint.config.mjs` enforces for `world/projector/**`.
 */

import { statusLabel } from "@/lib/agents/presentation";
import type {
  AgentStatus,
  AnimationIntentKind,
  Building,
  StatusExpression,
  StatusBadge,
  StatusTint,
} from "@/world/types";

/**
 * Every status, and how it reads at a glance.
 *
 * Keyed by `AgentStatus` with no index signature and no default, so the
 * compiler is what notices a status with no row of its own. What notices a
 * status the *backend* has added is one layer out: `AgentStatus` is the
 * island's own copy of that union now, and the both-directions check in
 * `world/types.test.ts` is what fails when the two drift.
 *
 * `offline` is the only shuttered one: §6 says "character absent,
 * building shuttered", and §5 adds the reason it must still be drawn at all -
 * "the shuttered building *is* the information".
 *
 * Tint and glyph only. **The words come from `statusLabel`**, which the agents
 * page already uses, because §5 asks for "one source, three presentations" and
 * an island that called a status something else would be the second source.
 * It also stops this table inventing claims the data does not support: an
 * earlier draft of it described `offline` as "heartbeat lapsed", which is
 * wrong - nothing folds a lapsed heartbeat to `offline`, only
 * `agent.deregistered` and an explicit `agent.status_changed` do
 * (`domain/reducers/fold.py`), and an overdue heartbeat is `liveness: stale`,
 * which this layer does not draw at all.
 */
interface StatusLook {
  readonly tint: StatusTint;
  readonly badge: StatusBadge;
  readonly shuttered: boolean;
}

const STATUS_LOOKS: Readonly<Record<AgentStatus, StatusLook>> = {
  provisioning: { tint: "pending", badge: "ellipsis", shuttered: false },
  idle: { tint: "calm", badge: "dot", shuttered: false },
  working: { tint: "active", badge: "gear", shuttered: false },
  blocked: { tint: "attention", badge: "question", shuttered: false },
  error: { tint: "fault", badge: "cross", shuttered: false },
  maintenance: { tint: "muted", badge: "wrench", shuttered: false },
  paused: { tint: "muted", badge: "pause", shuttered: false },
  offline: { tint: "absent", badge: "unplugged", shuttered: true },
};

/** The statuses this layer knows, which is all of them. */
export const ISLAND_STATUSES: readonly AgentStatus[] = Object.keys(STATUS_LOOKS) as AgentStatus[];

/** How one status looks, and what to call it. */
export function statusExpression(status: AgentStatus): StatusExpression {
  const look = STATUS_LOOKS[status];
  return { ...look, describedAs: statusLabel(status) };
}

/**
 * What each status should be doing, when there is a scene to do it in.
 *
 * `offline` has none, which is the honest answer rather than an omission: the
 * character is absent, so there is nothing for it to play. The three kinds are
 * what a status alone can justify - see `AnimationIntent`'s own note on why
 * `walk_to` is not among them yet.
 */
export const STATUS_INTENTS: Readonly<Record<AgentStatus, AnimationIntentKind | null>> = {
  provisioning: "idle",
  idle: "idle",
  working: "work",
  blocked: "alert",
  error: "alert",
  maintenance: "idle",
  paused: "idle",
  offline: null,
};

/**
 * The sprite drawn for a `building_kind` nothing recognises.
 *
 * `"workshop"` deliberately, because it is the value the backend itself
 * defaults to - `DEFAULT_BUILDING_KIND` in `services/world.py` - so an agent
 * with no `kind` and an agent with an unrecognised one land on the same
 * building, and the island has one "ordinary building" rather than two.
 */
export const FALLBACK_BUILDING = "workshop";

/**
 * The kinds the sprite set knows.
 *
 * **One entry today, and that is not a placeholder.** `agents.kind` is
 * unvalidated free text that no backend code reads, and the art that would
 * justify a second entry is Phase 9's; `"workshop"` is in here because it is
 * what the auto-layout writes when an agent has no `kind` of its own. Every
 * other value a deployment has typed falls back, which is exactly the
 * behaviour §5 requires: "an unknown `kind` must render as the default
 * building rather than as nothing". Adding art is adding a line here.
 */
export const KNOWN_BUILDING_KINDS: readonly string[] = [FALLBACK_BUILDING];

/**
 * Which sprite to draw for a `building_kind`, and whether it was known.
 *
 * Trimmed and lower-cased before the comparison, because `agents.kind` is
 * free text a person typed: `"Workshop "` is the same intention as
 * `"workshop"`, and treating it as unknown would fall back for no reason a
 * user could see. The original string is kept in `kind`, because what the
 * backend holds is not this function's to rewrite.
 */
export function resolveBuilding(kind: string): Building {
  const normalised = kind.trim().toLowerCase();
  const known = KNOWN_BUILDING_KINDS.includes(normalised);
  return { kind, sprite: known ? normalised : FALLBACK_BUILDING, known };
}
