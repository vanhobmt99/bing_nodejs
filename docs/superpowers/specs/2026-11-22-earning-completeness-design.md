# Earning Completeness Design

## Intent

Prevent overlapping rewards jobs from racing on the same sessions, make the browser-mode Earning result truthful about incomplete quests, and allow this installation to process non-point cards when explicitly configured.

## Goals

- Allow only one rewards runtime to use a configured session directory at a time, including direct CLI and Control API starts.
- Retry unresolved browser quests once near the end of the `/earn` pass so newly unlocked steps can run without repeatedly clicking an already-attempted step.
- Report unresolved quest steps separately from Daily Set and More Promotions instead of claiming that no Earning tasks remain.
- Preserve cards without a point badge when `skipNonPointTasks` is disabled.
- Run the existing earn/quest regression suite as part of `npm run check`.
- Set this checkout's `skipNonPointTasks` value to `false` without changing its existing parallel-search settings.

## Non-goals

- Do not bypass locked Microsoft Rewards steps or automate external third-party requirements such as joining or purchasing through Discord.
- Do not repeatedly click a child that was already attempted and remained unconfirmed during the same account run.
- Do not change the repository default for `skipNonPointTasks`; only the current local configuration opts into non-point tasks.
- Do not add a dependency or introduce a platform-specific Windows mutex.

## Constraints

- Node.js 24+, TypeScript/CommonJS runtime, ESM test files, and the existing session-path ownership remain unchanged.
- Cluster workers must not compete for the primary process lock.
- A crash may leave a lock artifact, so the next primary process must safely recover locks whose recorded process is no longer alive.
- A live or newly created lock must never be removed as stale.
- Existing user changes in `config.json` must be preserved.

## Approaches

### Selected: atomic session-directory lock

The primary process atomically creates a lock file under the configured session directory before bot initialization. The file records a random ownership token, PID, and creation time. A second process fails fast when the owner is alive. An invalid lock is only considered stale after a safety grace period, and a dead-owner lock is recoverable. Release verifies the ownership token before deleting the file.

This protects CLI, Control API, and scheduled runs without a new dependency and works across Windows and Linux.

### Rejected: Control API serialization only

The Control API already serializes jobs it owns, but it cannot prevent a direct `npm start` or an external scheduler from starting a second runtime.

### Rejected: OS mutex or supervisor service

An OS-level mutex is stronger but would add platform-specific behavior or another dependency and would not fit the current cross-platform runtime.

## Design

### Run ownership

Add a focused run-lock module in `src/core`. `src/index.ts` acquires it only when `cluster.isPrimary`, passes its release callback into process lifecycle handling, and releases it again in the top-level `finally`. Cluster workers continue normally because they inherit the primary job rather than acquiring their own lock.

The error for a live owner includes the lock path and PID but no account or session data. Normal shutdown, cancellation, and initialization failure all release the lock. Stale recovery is covered with isolated temporary directories.

### Quest recheck and reporting

The first punchcard pass keeps the current behavior: it attempts each available child once and tracks attempted children. Near the end of the `/earn` pass, the browser runner invokes punchcard processing one more time. This permits a step that became enabled after other work to run, while the existing attempted-child set prevents repeating a child whose completion was not confirmed.

When a quest still has incomplete or locked steps, punchcard processing records a parent-level unconfirmed result. The final Earning log distinguishes:

- no incomplete Daily Set or More Promotions cards;
- unresolved quest steps that require a later run or external/manual completion.

Completing the browser pass therefore means the pass executed, not that every quest was completed.

### Non-point cards

`BrowserEarnTasks` retains a rendered card without a point badge when `skipNonPointTasks` is false, assigning the existing zero/unknown point representation. Eligibility and `BrowserUrlReward` then follow the existing configuration behavior. When the setting is true, current filtering remains unchanged.

The checkout's `config.json` changes only `skipNonPointTasks` from `true` to `false` for the requested all-card behavior.

### Test integration

Regression coverage will prove:

- lock acquisition is exclusive, owner-safe on release, and recovers a genuinely stale lock;
- cluster workers do not acquire the primary lock through the entry-point integration boundary;
- a second punchcard pass can process a newly enabled step without repeating an attempted child;
- unresolved quests produce a parent-level unconfirmed result and truthful final logging;
- badge-less cards are retained only when non-point work is enabled;
- `npm run check` executes `tests/earn-quest-claim.test.mjs`.

No live Microsoft account is used for automated verification.
