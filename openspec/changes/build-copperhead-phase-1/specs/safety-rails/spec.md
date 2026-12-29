# safety-rails — Delta Spec

## ADDED Requirements

### Requirement: Path sandboxing
All file tools SHALL resolve paths relative to the repo root and reject any path escaping it; no network tools exist in Phase 1.

#### Scenario: Traversal rejected (AC-4.2)
- **WHEN** a tool call targets a path outside the repo root (e.g. `../../etc/hosts`)
- **THEN** the call is rejected with an error and no file outside the repo is read or written

### Requirement: Git-state preconditions and rollback
`do` and `repl` SHALL refuse to start on a dirty git tree unless `--allow-dirty` is passed, whose snapshot pairs a `git stash create` object for tracked changes with a tree object for the untracked-but-not-ignored files that `git stash create` cannot capture; on unrecoverable failure the working tree SHALL be restored to the pre-run snapshot, tracked and untracked alike.

#### Scenario: Dirty tree refusal (AC-3.8)
- **WHEN** the repo has uncommitted changes and `do` or `repl` runs without `--allow-dirty`
- **THEN** it refuses to start and suggests `--allow-dirty`

#### Scenario: Untracked work survives a rollback (AC-3.8)
- **WHEN** a run started with `--allow-dirty` fails unrecoverably and the tree held untracked, non-ignored files before the run
- **THEN** the rollback restores those files along with the tracked modifications, and gitignored paths are neither captured nor disturbed

#### Scenario: Unsnapshottable untracked file refused
- **WHEN** a run starts with `--allow-dirty` and an untracked, non-ignored file exists that copperhead cannot read
- **THEN** it refuses to start, names the file, and explains that the rollback would delete it with nothing to restore it from

#### Scenario: Snapshot restore
- **WHEN** a run fails unrecoverably
- **THEN** `git status` is clean and all files are byte-identical to the pre-run state

### Requirement: An interrupted run rolls back
`do` and `repl` SHALL treat SIGINT or SIGTERM during a run as a failure of that run: the provider turn is cancelled, no further tool is dispatched, the work is preserved in a stash entry and the pre-run snapshot is restored. A run whose `finish` was already accepted SHALL complete instead. A second signal SHALL force exit with a warning.

#### Scenario: Ctrl+C mid-run (AC-3.28)
- **WHEN** a run has written a file and Ctrl+C is pressed while the provider turn is in flight
- **THEN** the run ends with exit path `interrupted`, `git status` is clean, and the written file is in a stash entry

#### Scenario: Ctrl+C in the shell keeps the session (AC-3.28)
- **WHEN** Ctrl+C is pressed during a run in `repl`
- **THEN** the run is rolled back and the shell returns to its prompt

#### Scenario: Seeded non-TTY shell run (AC-3.28)
- **WHEN** SIGINT or SIGTERM arrives during `repl "<request>"` without a TTY
- **THEN** the run is rolled back and the process exits 130 or 143

#### Scenario: Interrupt while a provider or a question is starting (AC-3.28)
- **WHEN** the signal arrives while a provider is still preparing its subprocess, or while a question is open
- **THEN** no subprocess starts afterwards, and the question stops reading input

#### Scenario: Ctrl+C after finish was accepted
- **WHEN** the signal arrives after `finish` has been accepted
- **THEN** the run commits as usual, and a commit, openspec archive or archive commit that the same signal killed is made again
- **AND** an archive cut short after it moved files is reported as a warning, not redone, and its changes stay uncommitted

#### Scenario: Second Ctrl+C forces exit
- **WHEN** a second signal arrives during the rollback
- **THEN** the process exits 130 or 143 and warns that the tree may be partly edited

### Requirement: Secret hygiene
API keys SHALL exist only in environment variables; `.env` and `.copperhead/runs/` SHALL be in `.gitignore` from the first commit; transcripts SHALL redact anything matching `sk-[A-Za-z0-9_-]+` at write time.

#### Scenario: No keys anywhere (AC-4.1)
- **WHEN** the full test suite has run
- **THEN** no file in the repo tree, transcripts, or any commit matches `sk-[A-Za-z0-9_-]{20,}`

#### Scenario: gitignore from first commit (AC-4.3)
- **WHEN** the repo's first commit is inspected
- **THEN** `.gitignore` already includes `.env` and `.copperhead/runs/`

### Requirement: No invented part numbers
The agent SHALL never present an MPN as verified: any newly introduced part MUST carry a datasheet-verifiable justification in BOM.md and be flagged `UNVERIFIED` for human review.

#### Scenario: New part flagged
- **WHEN** a run adds a part not previously in the BOM
- **THEN** its BOM.md row includes an `UNVERIFIED` flag and a one-line justification

### Requirement: Honest completion claims
The agent SHALL never claim a design is fab-ready beyond "ERC/DRC clean"; refusals of budget-violating requests SHALL cite the documented budget rather than silently complying.

#### Scenario: No overclaim
- **WHEN** a run finishes with all checks green
- **THEN** the report states ERC/DRC-clean status without asserting fab-readiness or engineer sign-off

### Requirement: Run transcripts
Every `do`/`create` run SHALL write a transcript (audit trail) under `.copperhead/runs/`, and failure output SHALL include the transcript path.

#### Scenario: Transcript on failure
- **WHEN** a run exits non-zero
- **THEN** the transcript file exists under `.copperhead/runs/` and its path was printed

### Requirement: Human-readable run summary
Every run SHALL write a `summary.md` beside its JSONL transcript containing the request, OpenSpec change id, plan, files touched, ERC/DRC results, decisions made, and token usage — subject to the same secret redaction as the transcript.

#### Scenario: Summary written on completion
- **WHEN** a run finishes (success or failure)
- **THEN** `.copperhead/runs/<ts>/summary.md` exists and states the request, verification results, and files touched in prose a human can read without tooling

#### Scenario: Summary is redacted
- **WHEN** the summary is written
- **THEN** it contains no string matching `sk-[A-Za-z0-9_-]{20,}`
