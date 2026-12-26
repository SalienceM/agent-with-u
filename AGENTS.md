# AgentWithU - Project Documentation

## Project Overview

AgentWithU is an enhanced Codex frontend application built with a Python WebSocket backend and a React frontend, shipped either as a Tauri desktop app or a self-hosted web service. It provides a rich GUI for interacting with Codex AI, featuring clipboard image paste support, multi-model switching, session management, and streaming responses.

**Key Features:**
- Clipboard image paste (solves Snipaste integration pain point)
- Rich UI with Markdown rendering and code highlighting
- Multi-model backend switching (Codex Agent SDK, OpenAI-compatible, Anthropic API)
- Session persistence with JSON file storage
- Streaming responses with typing effect
- Slash command support for quick actions

## Tech Stack

### Backend (Python)
- **Python 3.10+**
- **websockets 13+** - WebSocket server; the IPC channel between Python and the frontend
- **Codex-agent-sdk 0.1+** - Official Codex Agent SDK
- **httpx 0.27+** - Async HTTP client for OpenAI-compatible APIs
- **Pillow 10+** - Image processing for clipboard handling

### Frontend (TypeScript/React)
- **Node.js 18+**
- **React 18.2** - UI framework
- **Vite 5.0** - Build tool and dev server
- **TypeScript 5.3** - Type safety
- **@vitejs/plugin-react** - React HMR support

## Directory Structure

```
D:\Codex-view-tool\
├── AGENTS.md                 # This documentation file
├── README.md                 # User-facing documentation (Chinese)
├── pyproject.toml            # Python package configuration
├── requirements.txt          # Python dependencies
├── src/
│   ├── ws_main.py            # Entry point: WebSocket backend server (executor node)
│   ├── relay_server.py       # Standalone relay server S (C–C/S architecture)
│   ├── types.py              # Shared type definitions and dataclasses
│   └── backend/
│       ├── bridge_ws.py      # WebSocket bridge (core IPC layer, Qt-free)
│       ├── relay.py          # Relay link: executor dials out to relay S
│       ├── backends.py       # ModelBackend interface + implementations
│       ├── clipboard.py      # Clipboard image handling
│       ├── paths.py          # Data directory single source of truth
│       └── session_store.py  # JSON file session persistence
├── src-tauri/                # Tauri desktop client (Rust shell + webview)
│   └── src/lib.rs            # Spawns backend sidecar; desktop role config
└── frontend/
    ├── index.html            # Entry HTML
    ├── package.json          # Node.js dependencies
    ├── vite.config.ts        # Vite configuration
    ├── tsconfig.json         # TypeScript configuration
    └── src/
        ├── main.tsx          # React entry point
        ├── App.tsx           # Root component
        ├── api.ts            # WebSocket → Python bridge wrapper
        ├── components/
        │   ├── ChatInput.tsx     # Input area + image paste + model switcher
        │   ├── ImagePreview.tsx  # Clipboard image thumbnail preview
        │   ├── MessageBubble.tsx # Message rendering (Markdown, code blocks)
        │   └── Sidebar.tsx       # Session list sidebar
        ├── hooks/
        │   ├── useChat.ts        # Chat state + stream handling + slash commands
        │   ├── useClipboardImage.ts  # Clipboard paste hook
        │   └── useConfig.ts      # User configuration hook
        └── utils/
            └── markdown.ts       # Lightweight Markdown → HTML renderer
```

## Build / Test / Run Commands

### Installation

```bash
# Install Python dependencies
pip install -r requirements.txt

# Install frontend dependencies (run once)
cd frontend
npm install
```

### Development Mode

```bash
# Terminal 1: Start Vite dev server (frontend HMR)
cd frontend
npm run dev

# Terminal 2: Start the WebSocket backend
python -m src.ws_main

# Terminal 3 (optional): Tauri desktop shell in dev mode
cd src-tauri && cargo tauri dev
```

### Production Mode

```bash
# Build frontend first
cd frontend
npm run build

# Run the WebSocket backend
python -m src.ws_main
```

### Build for Distribution

#### Option 1: Use build script (Recommended)

```bash
# Windows
build_all.bat
```

This script will:
1. Install all Python and Node.js dependencies
2. Build the frontend with Vite
3. Package the Python backend with PyInstaller (including Codex-agent-sdk)
4. Build the Tauri desktop application

#### Option 2: Manual PyInstaller build

```bash
# Install PyInstaller
pip install pyinstaller

# Build backend sidecar with all required hidden imports
pyinstaller --name "agent-with-u-backend" --onefile --console ^
    --hidden-import websockets ^
    --hidden-import PIL ^
    --hidden-import claude_agent_sdk ^
    --hidden-import certifi --collect-data certifi ^
    --collect-all pydantic_core ^
    --hidden-import pydantic --hidden-import mcp ^
    --hidden-import dashscope --collect-all dashscope ^
    --noconfirm ws_main_entry.py
```

The desktop app is the Tauri shell (`src-tauri/`); it bundles the
PyInstaller backend above as its sidecar (`agent-with-u-backend`).

**Important**: The `claude_agent_sdk` module must be included in `hiddenimports` because it's dynamically imported at runtime. Additionally, `--collect-all pydantic_core` is required because `pydantic_core._pydantic_core` is a compiled C extension (`.pyd`) that PyInstaller's static analysis cannot detect. The dependency chain is: `claude_agent_sdk → mcp → pydantic → pydantic_core._pydantic_core`.

## Coding Conventions

### Python Backend

1. **Type Hints**: Use full type annotations for all functions and class attributes
2. **Dataclasses**: Use `@dataclass` for structured data with `to_dict()` methods
3. **Async Patterns**:
   - The backend is fully async; `ws_main` runs the asyncio event loop directly
4. **WebSocket Bridge** (`bridge_ws.py`):
   - JSON-RPC over WebSocket: `{"id","method","params"}` → `{"id","result"}`
   - Push events to the frontend as `{"event","data"}` frames
   - Serialize all cross-language data as JSON strings
5. **Naming**:
   - Private methods: `_method_name()`
   - Signal names: camelCase (e.g., `streamDelta`, `sessionUpdated`)
   - Use Chinese comments for complex logic (project convention)

### Frontend (TypeScript/React)

1. **Strict Mode**: TypeScript strict mode enabled
2. **Functional Components**: Use `React.FC` with explicit props interfaces
3. **Hooks Pattern**:
   - Custom hooks for reusable logic (`useChat`, `useClipboardImage`)
   - `useRef` for stable references in callbacks
   - `useCallback` for memoized event handlers
4. **State Management**:
   - Local state with `useState`
   - Ref patterns for values needed in closures without re-renders
5. **Styling**: Inline styles with CSS-in-JS objects (no external CSS files)
6. **Naming**:
   - Components: PascalCase
   - Hooks: `useXxx` pattern
   - Styles: `xxxStyle` suffix

### Cross-Cutting Conventions

1. **JSON Serialization**: All IPC data serialized as JSON with `ensure_ascii=False`
2. **Error Handling**: Catch exceptions at boundary layers, propagate errors via signals/callbacks
3. **Logging**: Use `print()` with `file=sys.stderr` for backend debugging
4. **Dark Theme**: UI uses dark color palette (#1a1a2e background, rgba whites for text)

## Important Notes for AI Assistants

### Architecture Key Points

1. **WebSocket Bridge is Core IPC**: `BridgeWS` (`src/backend/bridge_ws.py`) is the single source of truth for frontend-backend communication. All cross-language calls go through this layer as JSON-RPC over WebSocket.

2. **Clipboard Image Flow**:
   ```
   Snipaste → System Clipboard → QClipboard.image() → QImage → PNG bytes → base64 → JSON → React
   ```

3. **Streaming Response Handling**:
   - Backend emits `StreamDelta` objects via `streamDelta` signal
   - Frontend accumulates deltas (text, thinking, tool calls) in refs
   - Final `done` delta triggers state commit and persistence

4. **Session Persistence**:
   - Sessions stored in `~/.agent-with-u/sessions/<id>.json`
   - Index file at `~/.agent-with-u/sessions/index.json` for fast listing
   - Auto-save after each message completion

### Client navigation and private Sessions

`clientNavigation.ts` and `workbench.ts` persist bounded navigation-only snapshots by
client ID, user and realm. Group collapse keys use executor identity. Each window keeps
its own snapshot; only explicit main-window navigation updates the cold-start fallback.
Detached windows and background events never replace it. Restore before writing, retain
offline IDs, and never infer deletion from an empty/failed list. Old relay snapshots require
a matching configured identity/realm and one-time migration claim. Storage failures are
classified (`quota` / `blocked` / `size` / `unknown`) instead of one generic toast: the same
kind is announced once, a quota failure first drops the rebuildable session-list cache and
retries, and success clears the failure. Per-window `sessionStorage` still holds the snapshot
while `localStorage` is degraded. The session-list offline cache has a 1.5 MB budget so one
very large node cannot crowd out navigation state.

Session `is_private` / `privacy_revision` are independent of favorites. `sessionPrivacyGet/Set`
use field CAS and requestId with the existing owner/window boundary, disk-before-publish
and stale-body protection. `SessionPrivacy` adapts the favorite coordinator using a separate
IndexedDB repository; storage must load before visibility is known. Unknown receipts only
read until resolved. Do not route private metadata through unversioned appearance updates.

`sessionVisibility.ts` owns the in-memory, window-local reveal switch (default false; reset
on identity changes). Apply presentation projections without filtering the authoritative API
inventory or mutating tab membership. Hidden mounted workbenches retain drafts/jobs but lose
visible panes, toolbar context, keyboard focus and portals. Both prompt composers, homepage,
Session selectors and notifications use the same gate; unreadable metadata stays neutral.
Revealing restores tab order without stealing focus. This is UI privacy, not encryption or
API access control; old clients may ignore it. See `docs/session-navigation-privacy.md`.

### Same-directory conversation history

Ordinary Session deletion is now a durable recycle-bin transition. `sessionTrash` /
`sessionTrashRestore` use independent index CAS metadata (`isTrashed`, `trashRevision`,
`trashedAt`) and request receipts; `sessionTrashStatus` is read-only. Keep transcript,
native binding and sidecars; publish `session_changed`, never `session_deleted` for
soft deletion. Restore preserves archive/privacy/favorite state and does not resume
automation. All executor admissions and schedulers must respect trash/lifecycle guards.
Only explicit `destroySession` calls permanent record cleanup. See
`docs/session-recycle-bin.md`; test with temporary stores, never production Sessions.

`session_history.py` implements `sessionRenew` / read-only status/history/log-location RPCs.
The composer “新会话 · 同目录” and `/new` create a fresh Session and replace this window's
tab only after confirmed persistence; they never call the destructive legacy clear RPC.
Keep the source transcript, native binding, title, drafts and jobs intact. Successful renewal
archives the source using versioned index metadata; archive and the candidate completion receipt
commit in one atomic index write. Never rewrite the source body to archive it. Status is read-only;
unfinished renewal retries reuse the request ID. Cancellation holds the conversation guard until
the archive writer settles. Old successful receipts never re-archive an explicitly restored source.
`sessionArchiveRestore/Status` use owner/window boundaries and revision checks. Archived Sessions
remain readable under a peer Sidebar archive group with the existing private visibility gate,
but have no composer/redo/queue actions; executor turn admission and scheduling also enforce this.
History selection stops portal click propagation so the old pane cannot override navigation. New Sessions
inherit an explicit settings whitelist and current private/favorite metadata, never native
thread IDs, token usage, task workspace identity or transient grants. `historyRootId` /
`historySourceId` form a separate time axis; no title rewrite or collaboration-parent reuse.
Requests persist window-scoped IDs before sending; lost replies get one automatic read,
manual continuation reuses the same ID, and late results never steal focus. Keep owner,
executor, window and active-process guards. History is lazy/paged and uses the shared private
visibility projection. DSH log-location reads only binding metadata on the owning executor,
never start/resume the native runtime. See `docs/session-history.md`.

### Model Backends

The `ModelBackend` abstract class supports multiple implementations:

| Backend | Type | Description |
|---------|------|-------------|
| `ClaudeAgentBackend` | `Codex-agent-sdk` | Spawns `Codex` CLI with `--output-format stream-json` |
| `OpenAICompatibleBackend` | `openai-compatible` | Direct HTTP API calls to OpenAI-compatible endpoints |

Backend selection is runtime-configurable via the UI dropdown. A backend is the
account/connection/runner, not necessarily a single model. `Session` therefore
persists optional `model_override` + `reasoning_effort` runtime knobs separately.
For `codex-office`, these become Codex CLI `--model` and
`model_reasoning_effort` overrides; an empty value keeps the backend/Codex default.

Codex reasoning choices are read on opening runtime settings from the target executor's
`model/list` (`supportedReasoningEfforts` / `defaultReasoningEffort`), per selected model.
`codexSessionModelCatalog` checks Session ownership and uses its cwd without resuming
the active native thread; pre-creation settings use the explicitly selected executor.
SSH Sessions report unsupported rather than querying local Codex. Directory defaults
are not effective config.toml defaults. Missing/failed capabilities never become a
hard-coded list; existing drafts remain visible as unconfirmed. Reads are coalesced
in flight, bounded, identity-scoped and do not hold the chat/stop RPC write barrier.
Reasoning normalization validates safe tokens instead of a fixed effort enum, so new
Codex values survive Session/LOOP persistence and CLI/app-server submission. Qwen is
unchanged. Protocol fields were checked against isolated Codex 0.162.1 JSON schema;
directory results do not prove account availability or upstream freshness.

`DashScopeImageBackend` must never stream downloaded result images as inline Base64
Markdown. It atomically stores result bytes under `paths.sub("skill-images")` and emits only
the short `/api/skill-images/<uuid>` reference, which `MessageBubble` hydrates through the
executor RPC even over Relay. `markdownToHtml` additionally extracts legacy inline data images
before calling `marked` and catches parser failures; marked v9 overflows its call stack around an
8MB data URI, so removing either boundary reintroduces an application-wide render crash.

Markdown 里指向当前 Session 工作目录的图片（相对路径、`file://`、根内绝对路径）由
`frontend/src/utils/workspaceImages.ts` 解析，经 `syncFileStat` + `syncReadFile` 读成 data URL，
不再让浏览器按页面地址请求。`resolveFileLink` 负责把路径限制在工作目录内并拒绝 `..` 越界；
扩展名白名单（png/jpg/jpeg/webp/gif/bmp/avif，不含 svg）、8 MiB 上限、48 条成功缓存与并发去重。
读取失败时显示“仅支持当前 Session 工作目录内的图片”，不生成会 404 的“打开原链接”。

### Codex native threads and SSH Remote

Codex sessions may persist `Session.codex_connection_mode`: empty means the
regular `codex exec` path, `node` means a local app-server on the selected
AgentWithU executor, and `ssh` means an app-server transported over SSH.
`node` is the normal way to take over existing Codex threads on a home executor
reached through AgentWithU Relay; it does not require SSH or a public home IP.

App-server sessions do not spawn `codex exec`. `CodexOfficeBackend` starts
`codex app-server --listen stdio://` locally on the executor or through OpenSSH,
then talks JSON-RPC over the process's stdin/stdout (directly for `node`, through SSH for
`ssh`). `session.agent_session_id` is the native Codex
thread id, so a newly created thread or an attached existing thread can be resumed.
Resume sends `excludeTurns: true` so the model retains its native context without
returning the entire transcript. Takeover/sync reads metadata and descending pages
of four turns, retaining only visible items (200 messages / about 4M characters).
Legacy method-not-found alone allows full thread/read. Keep the 128 MiB JSONL frame
guard for both app-server and exec. Model compaction does not shrink rollout history.

`/compact` preserves AWU history. The frontend uses `compact_context` to avoid
older executors' destructive command. Direct and queued actions share the chat turn
registry. Codex requires a matching compact item and completed turn, Claude requires
a compact boundary and successful result. Qwen and Harness compact automatically.
API history is projected once, with bounded recent text and earlier excerpts.
Do not replay user prompts on compaction failure or confuse submission with success.

The New Session dialog exposes only normal creation and takeover of a thread on
the selected AgentWithU executor. `codexLocalThreads` lists those threads. The
earlier direct SSH-host creation UI was removed; persisted SSH sessions and the
backend transport remain readable for compatibility, but new clients do not
discover SSH aliases or create this session kind.
The takeover inventory explicitly requests user-level source kinds (`cli`,
`vscode`, `exec`, `appServer`, `unknown`); an empty `sourceKinds` is not “all” in
app-server and would omit `exec`/`appServer` threads. Internal `subAgent*` threads
stay hidden.

Thread provenance and execution transport are separate. `Session.codex_thread_attached`
records that the AgentWithU session was created by attaching an existing native Codex
thread; `codex_connection_mode="ssh"` records that Codex commands execute through SSH.
Both may be true at once. The Sidebar therefore renders independent `🧲 接管` and
`⌁ SSH Codex` badges instead of deriving one meaning from the other.

**Running-turn follow-up semantics.** Ordinary Codex sessions now use executor-local
`codex app-server` by default (set `AGENTWITHU_CODEX_APP_SERVER=false` on a Backend to
retain the legacy `codex exec` path). While a turn is active, `turn/steer` requests are
queued onto the owning app-server coroutine; no second coroutine may read that process'
stdout. The UI labels this native same-turn behavior as **引导当前轮**. Qwen Code SDK
does not expose equivalent steering: its **中断后重引导** action first persists a
priority `SeqTask`, then aborts the current query and resumes with that task after the
authoritative chat-turn registry becomes idle. Plain **排到下一轮** remains available
for every Backend. `ChatMessage.delivery_mode` (`steer` / `redirect`) records the
visible provenance; the two stronger semantics must never be presented as equivalent.

Codex app-server notifications are scoped to the current connection's confirmed root
thread and turn (`codex_turn_events.py`). Foreign/old text, thinking, tools, errors,
usage and terminal events cannot complete or contaminate the root answer. Requests
are dispatched separately: root questions and command/file approvals retain their
native IDs; foreign/unverifiable requests receive explicit rejection, never root
authorization. One stdout reader owns steering; pending answers/approvals stop on
cancellation. Only a valid root terminal succeeds; failure/interruption/EOF/protocol
errors retain partial text and explicit unsuccessful results. `done` only ends display.
Completed item text may append a verified missing suffix at its current content
boundary; conflicts or late suffixes crossing text/tools fail visibly. Child activity
metadata uses the existing tool channel without child answers/prompts. Diagnostics
are bounded shape/count summaries. Schema evidence is from isolated Codex 0.167.0;
tests use fake transports and temporary stores, never production thread resume.
See `docs/native-user-interactions.md` for validation and compatibility limits.

DSH rc.3 now provides native text steering through the trusted `awu/steer` bridge,
calling the active root Agent's `steer()`; SDK `session/prompt` is followup, never steer.
Identity, generation, config, current native turn and cancellation signal are checked
before insertion. One SDK stdout reader remains authoritative; independent response
waiters do not consume notifications. Receipt loss triggers at most one read-only
`awu/steerStatus`, never a write retry. Pending receipt work holds normal worker exit.
The composer has no separate steer button: Ctrl-or-Cmd+Enter is the steer
entry for capable running backends, and Enter still queues; the placeholder
states both. Text attachments work; DSH images remain queue-only. Composer
receipts persist before submission and clear only the accepted matching draft revision.
New Seq conversions persist a request ID; unknown/restart conversions stay interrupted
with visible context rather than auto-requeue. Real rc.3 plus loopback fake-model tests
verify one native turn, one initial prompt and correction in the next request.
Codex and DSH share the same composer, Seq conversion, `steerMessage` RPC and
`follow_up_added` / `deliveryMode=steer` rendering, with matching draft receipts.
DSH serializes consecutive steer deliveries in admission order like Codex's control
queue, rechecking turn/stop before each write; its SDK reader continues draining
notifications independently. UI differences are capability-driven (DSH text only,
Codex text/images), not a separate DSH interaction mode.

**In-app development trials.** For a UI change with a verified trial, put the trial link
on a separate final line of the assistant reply. Use `[试用新版](#awu-trial/java-review)`
for the built-in read-only comparison of the current Session's Java reports. For a
self-contained offline page use `[试用新版](trial-previews/demo.awu-trial.html)` with
the actual generated path. An optional `[对比原版](trial-previews/before.awu-trial.html)`
can follow on that same line. Only offer files present in the current workspace.
Label sample data clearly. Keep real Session data and AWU APIs out of offline pages.
See `docs/development-trials.md` for generation, validation and compatibility.

**Codex inline visualizations.** Codex's `visualize` plugin emits an inline marker in
assistant text: `\uE200visualize\uE202{"path":...,"title":...}\uE201`. The frontend parses
it into a `VisualizeCard` instead of showing the raw JSON; unknown markers stay literal.
The card asks the executor's `visualizationRead` RPC for the HTML, which only allows
`.html`/`.htm` under `$CODEX_HOME/visualizations` (default `~/.codex/visualizations`),
caps at 4 MB, and returns UTF-8 text. The HTML runs in a sandboxed iframe
(`allow-scripts`, CSP `default-src 'none'`, inline styles/scripts only) with Codex theme
variables injected; it gets no network, storage, or parent-page access.

### Visualized Loop Integration (loop sessions)

Sessions have a `session_type` of `normal` (default) or `loop`. Loop sessions
keep a separate **stage file** at `~/.agent-with-u/loops/<session_id>.json`
(managed by `src/backend/loop_store.py`), independent of the chat transcript.

The global stage advances one-way: `loopidea → loopexecute → loopout`.

- **loopidea** — non-blocking brainstorm. The frontend posts ideas (text and/or
  **image attachments** — `loopSubmitIdea(session_id, prompt, images_json)`, images
  persisted on `IdeaEntry` and fed into that idea's expansion turn); the backend
  runs them through a concurrency pool (`asyncio.Semaphore(3)`), each idea an
  independent one-shot agent turn. Sealing forms the **global goal** and switches
  to `loopexecute`.
- **loopexecute** — each iteration (`LoopRecord`, numbered by `seq`) is an
  **evidence-driven incremental evolution** of the current workspace. Every pass
  re-anchors on the global goal and original ideas, consumes the latest diagnosis
  plus Addons pending at pass start, verifies the real artifacts, preserves work
  already proven correct, and selects a related batch of ready tasks (or a
  verifiable exploration hypothesis). It is neither a full restart nor a predetermined
  phase split across loop numbers. It runs three sub-stages: `prepare` (freeze the
  diagnostic/Addon basis and plan 1–4 necessary steps), `execute` (run the steps —
  consecutive `concurrent` steps go in parallel via `asyncio.gather`, `sequential`
  steps in order; each `LoopStep` tracks `status` pending→running→done/error and
  persists its `output` for replay), `analysis` (independently verify the cumulative
  workspace against the global goal and persist `verified`, `gaps`, `next_focus`).
  Sub-stage and per-step timings are persisted (`LoopRecord.sub_started`,
  `LoopStep.started_at/ended_at`) to drive the flow view's durations.
  Scores ≥70/≥85 are necessary but not sufficient for deliverable/outputtable:
  new iterations also require a complete, stable task scope and verified acceptance.
  A composite **risk coefficient** (0–1) participates in stopping decisions;
  the displayed iteration budget remains the configured per-round maximum. **Auto-continue** (`loopSetAuto`): when on,
  a finished loop auto-starts the next until stop/cancel. **Resume**: state is
  persisted per sub-stage and per step, so an interrupted loop is `resumable` —
  `loopRunIteration` continues the last unfinished `LoopRecord` from its breakpoint
  (skipping already-done steps) instead of starting a new one. The serialized
  payload carries `running` / `resumable` (injected by `_loop_payload`).
- **loopout** — per-round output stage (auto-entered when outputtable + optimization
  potential is low / improvement curve flattens / risk too high / max loops hit;
  or manually). Anti-self-deception guard: with `independent_eval` on, a **first**
  loop that is already "outputtable + converged" does **not** auto-seal — one
  re-check loop is required (≥2 analyzed loops) before the convergence seal, so a
  single optimistic self-report can't end the round prematurely.
  It is **not** terminal: `loopContinue` starts a **new round** from
  loopout (stage → loopexecute, `round`+1, status active, risk reset), reusing the
  same working dir / agent context, with an optional new/edited goal. Scores, risk,
  trend, and the effective-max-loops budget are scoped **per round** (`round_loops()`);
  `seq` stays globally unique. The workbench shows the round's result (not an
  automatic success claim), a new-round goal and per-round history. Top-level iteration
  tasks are registered in `_loop_tasks`, so a manual transition while a backend step is
  stuck can cancel both the isolated backend call and its owning asyncio task. Entering
  loopout while running first seals the partial record as interrupted; starting a new
  round from a legacy `loopout + running` state does the same and then advances
  atomically, preventing an orphaned run from blocking `loopContinue`. An unfinished
  record from an older round is never resumed in the new round.

Loop turns run silently against the agent (`_loop_run_agent`); their plans,
results and scores stream to a dedicated **LoopPanel** (`frontend/src/components/
LoopPanel.tsx`) via `loopUpdated` (compact state) and `loopProgress` (sub-stage text
deltas) push events — they do **not** pollute the chat transcript. For a loop
session the **LoopPanel is rendered inline as the pane's content** (ChatPane
detects `sessionType === 'loop'` and renders `<LoopPanel embedded />` instead of
the message list + chat input). This is deliberate: a loop session has **no
free-form chat box**. `LoopPanel` shares one `useLoopWorkbenchState` controller across
the restored primary **面板 / 流程** views. The three-stage rail, iteration cards,
score rings and current-round score/risk/budget metrics are visible again; scores
are never completion badges. Formal tasks and sub-milestone counts remain separate.
Flow lanes and selected stage/step output occupy the main workspace. Run/resume,
Auto, stop, takeover, goal and strategy controls are direct and shared. Dangerous
discard stays in "更多操作" with independent disk-restore confirmation.
"来源" opens compact status, explicit discovery/change, conflict or unbind forms;
unbind disposition is absent until requested. "运行诊断" separates coverage,
retained faults and dependency origins; technical evidence is expandable.
"需要处理" targets the exact issue/revision, never a generic settings warehouse;
only current causal references merge issues. Opening/checking never resumes work.
"目标与补充" keeps goal revisions, original images/ideas and applied Addons;
the main-face Addon composer affects the next applicable planning boundary.
`useLoopWorkbenchState` owns subscription/stream buffering and revision-coalesced
lazy detail reads, keyed by owner/executor/Session. Hidden details and repeated
pushes do not reload; historic selection stays put. Auxiliary operations use a
bounded overlay (580px desktop, full width narrow), a single title, keyboard focus
trap and Escape/back focus return, preserving drafts and main workspace width.
The versioned `iterationRequest` compact snapshot reuses the submission gate and
is only “can request”, not permission or a ready/acceptance verdict. Submission and
actual execution recheck authoritative boundaries. Unsupported/stale coverage alone
does not disable requests; real faults and unconfirmed exits remain protected.
`effectiveDependencies` is a bounded projection of source, declaration validation
and observed checks, never new discovery during serialization. Empty optional
workflow selection does not hide an OpenSpec source dependency. Legacy/offline and
late identity/revision results remain distinct; never retry writes or fall back nodes.
The global "俺寻思" entry remains outside this workbench.

AIMEIN shares that controller but uses its own compact sandbox controls and a default
runtime field, including records that do not yet have a Sprint. `aimeinRuntime.ts`
projects actual calls and bounded output; `AimeinRuntimePanel` keeps independent
channels, history, scroll-follow and saved-output paging without polling. Real
prepare/plan activity drives the matching flow even before a target graph exists;
waiting, offline and historical state cannot masquerade as active work. Review
overview preserves all configured reports, disagreements and unknowns without another
model or majority acceptance. Assembly defaults to saved Sprint targets plus
dependencies; custom assembly is an explicit next-planning suggestion. The former
probe is labeled 成果与验证. See `docs/aimein-execution-mode.md` sections 19–20.
The default observation field prioritizes saved-step progress, verified goal coverage,
current activity and exceptions; performance/efficiency stay unmeasured without data.
Full channels/history expand on demand. Targets occupy single-layer pages of at most
12 plots, with all 40 targets reachable and only focused direct dependency routes.
Reviewer configuration supports 1–3 distinct models. Version-2 attempts freeze
`reviewerCount`; legacy missing counts mean three, invalid counts never accept.
All frozen reviewers must return valid reports. Scene seats, routes, summaries and
vessel coverage use that attempt's count, never a later policy's smaller roster.

**Sandbox mode removed (UI + default-off).** The Layer-2 working-dir sandbox
(`validate_tool_sandbox` / `validate_sandbox_path`) had incomplete, false-positive-prone
support, so its UI was removed everywhere (chat toolbar 🔒, LoopPanel header 🔒, the
`set_sandbox_enabled` plumbing in ChatPane) and `Session.sandbox_enabled` now defaults
**False** (and `session_store` loads it as False regardless of persisted value), so the
enforcement code stays in the tree but is inert. To revive it, flip those defaults and
re-add a toggle.
Rationale: the old chat box shared `session.agent_session_id` with the loop's
prepare/execute/analysis turns (cross-context pollution) and split attention; the
panel-only design removes both. `LoopPanel` still supports a floating overlay
mode (`embedded` omitted) but the app uses the inline mode.

**Adaptive delivery and progress guard.** `loop_delivery.py` provides bounded
conversion handoff, step evidence packets, structured reviewer reports and progress
comparison. Handoff includes recent visible text and Skill IDs, never hidden thinking,
attachments or historical tool grants; LOOP calls now also carry current Session
constraints and bound Skill hints. `workMode` (`auto | delivery | explore`) selects
task batching versus hypothesis testing. The reviewer reports stable task IDs,
dependencies, implemented/verified/manual states and scoped blockers. Local blockers
do not automatically stall independent work; global/safety blockers pause Auto.
No-progress comparisons use evidence-backed task-state advances, not score increases
or rewritten reports. `progressPatience` (default 3, range 2–8) triggers visible
Auto pause after repeated non-progress, with replanning before that limit. These are
reviewer observations, not machine proofs. Full reports live in lazy record details;
compact pushes contain only counts and the guard. Legacy records remain unknown;
known old default strategies migrate, custom strategies are preserved. See
`docs/loop-adaptive-delivery.md` for boundaries and compatibility.

Sequential execution retains its native context; fresh/retried calls receive prior
step evidence. A deterministic display summary replaces the extra model summary
call; analysis receives bounded head-and-tail originals. Backend failures after
partial output remain failures. Explicit `loopControl.pause` requests halt subsequent
stages at call boundaries. A lower score or automatic loopout never restores an old
Git snapshot; rollback remains a separate explicit discard/recovery operation.

Automated Codex iterations request native `read-only` for planning/read steps and
`workspace-write` for write steps/legacy analysis, separately from the removed Layer-2
sandbox above. Unsupported sandbox requests fail rather than retry unrestricted.
Actual isolation depends on the installed Codex/platform. Other Backends receive
the same safety constraints but do not gain equivalent OS isolation. Tests that
write user data must first verify a separate test-user directory; project snapshots
do not protect external user files.
Each call's role explanation uses the same access value as its Backend request:
read-only planning may schedule authorized write/sequential execution later. A
planner must not infer global missing write permission from its own read-only turn
or from one denied user-file read; real authorization/safety blockers still pause.
Historical next-focus notes are not permanent priority locks when a newer explicit
user disposition changes scheduling; unresolved losses and acceptance remain visible.

**OpenSpec 原生续跑（优先于下文的通用任务建图）。** `loop_openspec.py` /
`loop_openspec_bridge.py` 在用户显式运行/开启 Auto 时，用当前目标指定或唯一真实候选
自动采用 OpenSpec change；仅查看不发现/绑定/启动。相同来源范围变化记录差异并自动刷新，
不再反复要求确认。歧义、来源消失、CLI blocked、越界/执行身份变化仍须处理。
显式要求 OpenSpec 后点击推进，`loop_openspec_preparation.py` 在来源核对前准备绑定 Skill；
无本地项目/活动 change 或明确缺少必需工件时，最多一次 workspace-write 准备调用，
初始化当前项目并衔接明确引用的既有方案，无需重复确认。原方案保留，真实 CLI 复核通过才继续；
准备无验收信用，失败暂停且不自动重放。只读查看和能力绑定不部署/初始化，已绑定来源消失不重建，
不自动安装 CLI 或借用父项目/store。实际 Backend 决定原生 Skill 根，Codex 为 `.agents/skills`，
不受主 Session Backend 或宿主全局 PATH 缺失的误导。准备输出在 stageDetails 按需查看。
prepare+workspace-write 是授权的工件准备，角色提示不得按阶段名强制只读；普通 prepare+read-only 仍仅规划。
已明确批准的本机 MXC 切换可使用指定 Backend 的独立 cliPath 启动入口（原 CLI 加
`-c windows.sandbox=mxc`），不修改全局配置、其他 Backend、原访问策略或托管限制。
切换需核验实际 app-server 和原 Session；不得自动回退、修改 ACL、结束其他程序，
也不能把一次兼容命令或未支持版本的预检当作生产任务验收。
准备返回的 openspecPreparation/taskBlockers 仅作有界受阻说明，不绑定虚构任务或猜测原生原因，
不能被后续缺目录检查覆盖；已有 env_* 暂停优先。命令 stdout 不可伪造原生环境诊断。
直接根据真实 tasks 勾选运行 apply，不要求第二份 taskPlan/milestone/delivery 台账。
自动任务完成后调用只读 verify；critical 和需修复 warning 进入修复→verify，建议不导致无限优化。
用户明确排除的独立人工项保持未勾选；含实现工作的混合项不整体排除。否定和后续恢复安排
不能误判为跳过。模型 verify 是有界评审结论，不是机器证明；未知/失败/变化中的结论不通过。
保留 Auto/预算/风险/停止/原生环境/未确认退出及已有真实阻塞；只替代内部重复计划格式。
`openspecRun` 保留原任务进度和验证问题，紧凑推送只发 `openspecSummary`，原文仍按需读取。
`loop_startup_bridge.py` 用 owned helper 准备快照并先推送启动状态；取消不等于退出，
running/unknown 持久保护本 Session。普通保存与转交/修复共用有序异步写队列，不更换未完成队列。
工作台 `LoopActionController` 显示提交中/已接收/完成/失败/结果未知，12 秒包括连接等待，
未知后最多一次自动只读核对，无写重试。运行接收不等于完成，保存失败保留草稿，反馈不串 Session。
本仓库验证使用 fake Backend、临时仓库和隔离浏览器；不声称生产模型/用户项目验收。

**任务级阻塞恢复（通用 LOOP）。** `loop_task_blockers.py` 冻结有界任务图并归约传递依赖；
`loop_task_recovery.py` / `loop_task_recovery_bridge.py` 将完整协议校验前移到规划接受边界；
初次/纠正/execute 重规划共享最多三次只读规划额度，新协议损坏不走 legacy 写兜底。
历史修复是绑定问题/控制修订和 requestId 的独立显式操作，最多两次只读候选调用；
原文缺失/影响未知不启动纠正。通过确定性核对后用共享 `OrderedLoopWrites` 提交替代映射，
保留原始无效记录、已执行成果与全部真实阻塞；不启用 Auto、不自动运行、不获得验收信用。
未知退出/落盘结果保持预留；超时、断线和重启不重放请求。紧凑推送只含动作资格/回执摘要，
完整审计经 `loopGetRecord` 懒加载；共享控制器只对未知结果合并一次只读查询，没有轮询或节点回退。
决定/守卫只按当前 causeRef 与修订精确合并。正常来源不建议重绑，真实环境/授权门槛始终优先。
`loop_task_blocker_bridge.py` 在调用边界接收顶层 `taskBlockers`，停止本轮未启动步骤，
复用 analysis 至多一次独立 `read-only` 复核，再由既有决定/去重调度器重规划独立任务。
显式 `loopControl.pause`（含旧未分类暂停）、停止/控制权、原生环境、未确认退出、Auto/预算/风险
始终优先；不得从“Access denied”正文猜测沙箱根因或解除授权门槛。未解决阻塞跨轮保留，
旧身份/迟到失败只记历史；running/unknown 复核不自动重放。新任务协议的普通验收也只读，
不在分析中绕过测试前置。阻塞复核无完成度评分，不当作一次独立收口验收。
`loop_task_isolation.py` 只核对工作区内路径、文件修订和有限模型观察，不执行证据命令。
隔离准备与应用测试分开调用，前置须绑定计划/Backend/访问策略/配置，未知则不启动测试。
真实存档基线仅在用户/规则/规格明确要求时保留；不能默加、伪造或豁免。文件哈希和模型复核
不等于 OS 隔离证明，不改 ACL、不换宿主/节点/通道重试拒绝资源。反馈复用紧凑摘要与懒加载详情。
旧暂停必须显式恢复；相关回归只用 fake Backend/隔离文件，未验证外部 Godot 项目或生产 Session。

**LOOP control handoff.** `loop_control_bridge.py` owns the shared eligibility,
bounded receipts and session-local reservation for `loopControlGet/Request`.
Accepted is not committed: only the ordered stage-file commit changes ownership,
round and manual record. `loop_control_snapshot.py` gates an owned helper before
snapshot I/O; timeout or unconfirmed cleanup retains the reservation. Frozen builds
enter through `--agentwithu-control-snapshot` before server/log initialization.
`OrderedLoopWrites` merges concurrent Addon/aside saves without restoring stale
control fields. Its owned write also installs committed fields on the event loop;
cancelling the waiter cannot skip that merge. Recovery must check outstanding writes
before declaring interruption or releasing a reservation. Session metadata is a
repairable mirror, never transaction authority. Index writers serialize separately
from the short-lived memory lock, freezing after acquiring the write lock; disk I/O
must not hold the memory lock used by handoff mirrors and lightweight reads.
Legacy takeover/release adapters still await terminal results. Release never schedules
models/queues or enables Auto. The frontend shares per-user/executor/session feedback
across menus, workbench/details and chat; strict 12-second waits include connection readiness.
Unknown outcomes trigger one coalesced read, not write retry or polling. View hydration
failure has its own read-only retry. Timeout and hydration guards must match the active
request identity and phase, never a previous committed receipt. Never clear a reservation just because the UI
timed out, a worker task was cancelled, or the in-memory registry disappeared.

**LOOP execution environment.** `loop_execution_environment.py` and
`loop_environment_bridge.py` keep bounded evidence separate from task acceptance.
`loop_environment_workflow.py` revalidates explicit Skill/command declarations;
installed or bound Skills alone never require a CLI or bind an OpenSpec change.
Automatic calls and explicit checks share actual backend/cwd/access identities.
`codex_environment.py` supports only verified executor-local Windows app-server
profiles (currently Codex 0.154.0): fixed read-only checks, no model requests,
10-second commands/30-second flow, native 1 MiB capture per stream but AWU accepts
only complete results strictly below 32 KiB. A single reader and probe-only pre-decode
frame limit bound checks; formal thread/turn responses and events retain 128 MiB.
Windows has no command/exec terminate; owned Job
and process handles in `owned_process_tree.py` confirm cleanup, retaining activity
when exit is unknown. Never clear that lock merely because cancellation was sent.
Confirmed pre-spawn OS failures create no orphan lock; an absent process reference
alone never proves this. All delayed preflight outcomes are history-only when stale,
including timeout/cancel and final notifications; real unconfirmed cleanup still locks.
`native_policy` is partial coverage, not actual helper equivalence; actual-tool
faults cannot be cleared by weaker probes or manual success. Environment waits do
not fabricate model errors or erase normal-call/blocked-task evidence.
Get/Check/SelectWorkflow RPCs enforce owner/executor/revision/idle boundaries;
checks neither enable Auto nor resume work. Unknown/offline executor routing fails
without fallback. `LoopExecutionEnvironment.tsx` lives in on-demand "运行诊断", with lazy
details and no polling. No automatic install, PATH/ACL change or permission escape.
See `docs/loop-adaptive-delivery.md`; opt-in native tests use isolated homes and a
loopback fake provider, never production Sessions or paid model requests.

**俺寻思 (global attention sidecar).** A single App-topbar entry opens the App-level
`ThoughtsAssistant`; ordinary Session and Loop headers deliberately expose no duplicate
entry. `loopAsk` and `chatAsk` share `AsideInspectionBridge` and `InspectionRunner`:
isolated `text_only.send_text_only` inference proposes bounded query/answer JSON;
only the executor's restricted reader accesses the current project. Never resume the
main `agent_session_id`, enable native tools, or fall back to another Backend/node.
The prompt combines fresh `aside_runtime.runtime_evidence` with validated UI context
(current Session, previewed file, Settings, Backend Manager, Release Center,
Skills, assets, notes, connection, logs or manual). `AsideTurn.context_*` routes
history per focus object; legacy records migrate to `contextKey=session`.
Transient `content` is capped at 50K characters and never persisted, while binary,
Base64 and Office bytes are stripped in `attentionContext.ts`. The global panel
can float above the whole app, dock as a resizable right split, or detach into a
wide browser/Tauri window; the native window can be always-on-top. A transient
`BroadcastChannel` follows focused panes/Sessions/files without persisting file
content. Selecting a text annotation in ReviewWorkbench injects its exact quote;
selecting an image annotation also crops that region and sends it as an implicit
image attachment. The composer uses the same streaming speech-to-text path as the
normal chat input and only fills the draft—it never auto-sends or starts spoken
replies. Pasted and focus-derived image Base64 is not persisted (only `image_count`).

`aside_files.py` pins and checks actual Windows handles (POSIX no-follow descriptors),
rejecting links/reparse points, out-of-root/device/UNC/ADS paths, known credentials and
binary files. File I/O and explicit Skill reference reads run as owned async workers;
cancelled waiters cannot release an unconfirmed read/model reservation. This reservation
belongs only to the aside, never the main LOOP or other Sessions. Questions have 180s,
24 read operations, 256 KiB/file, 1 MiB of workspace reads and extracted report data,
and 64K project-evidence characters. Skip duplicate queries and finalize after two
duplicate-only batches or three batches without new evidence. A Java review focus
binds one executor-verified frozen report to the turn. Its change inventory and line
diffs use one operation and at most 56K evidence characters. Keep live queries separate
from snapshot coverage and persist only bounded counts and path labels.
Discovery (including reference preparation)
ends at 120s, reserving the final 60s for one evidence-only answer; search consumes at
most 512 KiB within the same total read budget, leaving room for targeted reads.
Reads reserve bytes before I/O; cached revisions do not consume disk bytes twice.
Global limits finalize, local file limits allow other targets, repeated identical
irrecoverable limit queries do not repeat I/O. Discovery cancellation must settle both
owned tasks and native Harness activity before summary generation; user cancellation
never summarizes. Python 3.10 cancellation is explicitly tracked per model Task to
avoid interrupting cleanup twice. Late packets cannot enter the final answer.
`aside_openspec.py` reads real tasks without
CLI, binding or scheduling: explicit target → valid association → unique candidate;
ambiguous/failed sources do not silently switch. File checkboxes, excluded manual scope
and model verify remain different evidence. @SKILL adds reference material without
disabling project queries; the Skill marketplace remains pure document Q&A.
`inspection` persists only whitelisted bounded phase/source metadata, not query packets
or file bodies. The UI shows preparation/read/answer and actual terminal/unknown states,
strict owner/executor/Session routing and monotonic turn revisions, including legacy
terminal events without metadata. Timeout reads once, never replays submission. Retry
fills a draft for a new user submission. See `docs/thoughts-readonly-inspection.md`.
Source metadata carries only allowlisted limit reasons and bounded counts: directory
pages, search coverage and text character ranges render separately. Legacy missing
reasons stay unknown. Timeout cause is independent of exit state: confirmed terminal
messages say exit confirmed, while unknown retains the reservation. Neither a partial
answer nor an exit confirmation proves complete project coverage or model success.

Loop state is read/written through a process-level singleton cache
(`_loop_state` / `_loop_save` / `_loop_create`) so a running iteration's
whole-file overwrites and concurrent aside appends share one object and don't
clobber each other.

**Per-stage evidence and detail freshness.** `LoopRecord.stage_details` (wire key
`stageDetails`) durably retains each planning attempt's raw output, parsed JSON,
structure-validation results and retry provenance, plus execution summaries and
analysis raw/parsed results. Plan validation is not task acceptance. Failed planning
stays `retrying` during bounded retries; exhausted retries retain the existing minimal
increment fallback as an explicit, expandable system-generated step and mark Prepare
`degraded`, never ordinary success. Exceptions retain their failing stage and available
partial-output tails. Legacy records without originals are labelled as such, not invented.
Compact pushes only carry stage status/count/message, never these large audit bodies.
Flow-stage and individual-step buttons select independent detail views. The visible,
selected record refreshes lazily on a compact revision change (including step status,
attempts and end times); identical pushes, streaming deltas and hidden tabs do not trigger
detail reads. In-flight reads are coalesced and failures expose retry; completed steps
stay expandable while authoritative persisted detail replaces the live replay.

**LOOP call diagnostics.** `LoopRecord.call_diagnostics` / `callDiagnostics` stores at
most 64 content-free call observations (32 recent phase transitions each). Timings
separate local Skill/reference preparation, entry into Backend, first model/tool event,
first text, last activity, and terminal outcome. Prompt characters/token estimates exclude
implicit Agent context; HTTP JSON sizes are estimates, not wire/usage counters. API backends
expose HTTP attempts/status and retry backoff; CLI/SDK acceptance never claims provider
acceptance or internal queue visibility. Error evidence retains categories/status only, not
raw exceptions, prompts, headers, URLs or credentials. Diagnostic updates reuse session-routed
`loopProgress` pushes, throttled to once per second with no idle timer/polling; cached data
is checkpointed during activity and at call boundaries. Compact state includes only the
latest call; lazy full-record reads refresh at call boundaries, not on diagnostic activity.
The existing retry/degrade/continue policy remains unchanged. Flow cards have full-size
stage buttons and independent step buttons, plus a sticky historical/latest navigator.
Only the current round's last unfinished record may animate; stale historical timers freeze.

**Optional chat Kit Prompt.** `Session.abilities.kitToolsMode` is a session-scoped
`auto | on | off` policy exposed as an immutable built-in Prompt control in Sidebar's
binding dialog. Missing values (including legacy/new Sessions) mean `auto`: inject only
when this Session has an enabled visible Kit or a nonterminal Kit run. `on` supports
explicit discovery even with an empty list; `off` overrides inventory. Resolve at the
normal chat send boundary, not from keywords, model arguments or global workspace Kits.
Inactive turns receive neither CLI instructions/lease tokens nor the reserved API tool.
The policy is not approval delegation; `Kit 代确认` stays a separate one-send grant, and
cannot override a disabled/unavailable tool. Changes affect subsequent sends, not existing
native history or submitted Kit jobs. Old clients omitting the field in ability updates
preserve an existing explicit choice. The binding dialog does not load full Kit state or
poll to implement this feature; dynamic tokens never enter saved Prompt templates.

**Addons (执行中补充).** `loopAddAddon` / `loopRemoveAddon` let the user queue
supplementary requirements while a loop runs — they do **not** affect the current
loop. The add input is a multi-line textarea with **image paste** support;
`loopAddAddon(session_id, text, images_json)` persists the images (base64) on the
`Addon` and feeds them into the consuming `prepare` turn (`_loop_run_agent` takes
an optional `images`). Pending items render as compact 2-line cards (thumbnail
strip + truncated text) that expand on click. Pending addons are folded into the
**next** loop's `analysis` (for trend / planning) and `prepare` (where they're
consumed: marked `applied` with the `seq` that incorporated them). Pending addons are freely add/edit/removable until
consumed (`loopEditAddon` edits text + images inline); applied ones remain as history — surfaced in a collapsible **"📌 Addon
历史" card** (always available, incl. loopout) that groups applied addons by the
loop (`appliedSeq` → round / `#seq`) that incorporated them. The active add/queue
UI lives in the workbench's "补充要求" disclosure (execution and result stages).

**Global goal provenance & versioning.** Sealing ideas forms the **global goal**.
The original ideas (`state.ideas`) are kept and surfaced in the LoopPanel's
GoalCard ("原始诉求" disclosure) so you can trace where the goal came from. Every
goal change is recorded as a `GoalRevision` in `state.goal_history`
(`{goal, hint, source, createdAt}`, `source` = `seal` | `refine` | `manual`),
rendered as a "目标演变" version timeline. `loopRefineGoal(session_id, hint)` is
**LLM-guided** (no manual editing): it feeds the model the current goal + original
ideas + the hint and rewrites the goal, appending a `refine` revision. Manual edit
(`loopSetGoal`) and seal/synthesis also append revisions.

**Strategy & mental model (`LoopPolicy`).** The knobs that govern loop behavior
are a per-session `LoopPolicy` on the stage file (`loop_store.LoopPolicy`):
`deliverable_score` (70), `outputtable_score` (85), `max_loops` (8),
`risk_threshold` (0.85 — risk ≥ this seals to loopout), `independent_eval` (True),
`intent_guard` (True — see below), `work_mode` (`auto`), `progress_patience` (3),
a per-position **`backends` map** (`{prepare, execute, idea, goal, analysis, aside}` → backend id;
each empty = follow the session) so every "AI analysis/transformation" point can run
on a **different backend** for heterogeneous planning, execution, and evaluation.
Automated LOOP calls use isolated contexts, so `execute` may also route every step,
and fallback execution to another backend on the same executor; manual
takeover remains on the Session backend. A separate per-position
**`runtimes` map** (`{prepare, execute, idea, goal, analysis, aside}` →
`{model, reasoningEffort}`) lets one Codex backend use different models/effort by
role; non-execute roles inherit the execute profile only when they share the same
backend, while roles routed elsewhere inherit that backend's own default. `prepare`
is deliberately separate from `execute`: a stronger model/backend may identify the
increment focus and produce the 1–4 step plan, while the session backend executes
each step with a cheaper model. Thus a typical policy can plan and review with
Sol/max while executing with Terra/medium without cloning backend configs. The backend and resolved runtime actually used per
loop is persisted on `LoopRecord.backends` (`{prepare, execute, analysis}`) and the payload
also stores `LoopRecord.runtimes`; `_loop_payload` resolves both into readable
labels (`backendLabels`). The
LoopPanel result sections and the flow-view Prepare/Execute/Analysis chips show a compact
**backend tag** (🧭 规划 / ⚙️ 执行 / 🔍 评审) so you can see who planned, executed, and reviewed. `_loop_run_agent`/`_run_aside`
resolve the override and fall back to the session backend if it's missing; legacy
`evalBackendId` migrates into `analysis`+`goal`. Plus a free-text `strategy` ("心智")
injected as a "must follow" block into every `prepare` and `analysis` prompt. **Anti-self-deception**: the default
strategy is evidence-first ("default incomplete; verify real artifacts; beware the
美好陷阱"), and when `independent_eval` is on, `analysis` runs on an **independent
agent session** (`{sid}:eval:{seq}`, not resuming the executor's optimistic
context) framed as a skeptical reviewer that must verify against the working dir —
this breaks the doer↔scorer feedback loop that otherwise inflates scores and
collapses the loop into a self-congratulatory fixed point. Reusable **presets**
(`LoopPolicyStore`, built-ins 稳健交付 / 快速探索 / 高标准研究 / 对抗式自检 + user-saved)
are pickable like Prompts/Skills via `loopPolicyPreset{List,Save,Delete}` and the
`LoopPolicyEditor`'s preset bar. These replace the old hardcoded module
constants — `effective_max_loops`, `_recompute_risk`, `_loop_should_stop`,
deliverable/outputtable flags all read the policy. It is **editable at session
creation** (NewSessionDialog shows `LoopPolicyEditor` for loop sessions, applied
via `loopSetPolicy` right after `createSession`) and **viewable/adjustable live**
(a collapsible "⚙️ 策略与心智" PolicyCard in workbench task settings). Policy changes don't
touch an in-flight loop — they take effect from the next prepare/analysis.
Legacy stage files without `policy` migrate their old `maxLoops` into the policy.
The shared editor + defaults live in `frontend/src/components/LoopPolicyEditor.tsx`.

**Model capability ledger (cross-session, `model_ledger.ModelLedger`).** Foundation
for agentic allocation: a long-lived ledger at `~/.agent-with-u/model-ledger/ledger.json`
records, per backend × model × reasoning effort × role (`execute` / `analysis` / …), usage counts and — for
execution — the analysis score it achieved, accumulated across sessions. Written
when a loop's analysis completes (the selected execute backend gets the score, planning
and evaluation backends get participation ticks); read via `modelLedgerList` and surfaced in the
`LoopPolicyEditor` as a "📊 各模型历史表现" reference (execute average per concrete runtime profile)
so allocation can be informed by who actually delivers. (Next stages — a routing
"brain" that picks N backends per task, multi-party plan + pick-best, and an early
human↔model intent-divergence guard — build on this.)

**Session Token observability.** `Session.token_usage` is the durable lifetime ledger
for both ordinary chat and LOOP-internal model calls. Exact Backend `usage` is preferred;
when a Backend exposes no counters, `token_usage.estimate_tokens` records a conservative
text-length estimate and marks the trend event `estimated`, so the UI never presents false
precision. The ledger keeps cumulative input/output/cache/reasoning totals, a bounded recent
event window, explicit context events (`/compact`, `/new`, visible-history clear, bridge-side
history summarization), and detected large context drops. It survives message pagination and
manual compaction; legacy Sessions bootstrap once from persisted assistant-message usage.
Codex app-server additionally maps `thread/tokenUsage/updated.last.inputTokens` to current
context size and `modelContextWindow` to its limit. Version-2 accounting never derives context
from aggregated turn input. Latest request input remains visible without a known window;
percentages require a provider window or an explicitly labelled matching-model config limit.
Reset, compaction, backend/model/native-thread changes and new unknown measurements invalidate
the prior context. Main-chat and LOOP snapshots are separate. Resumed Codex totals require a
baseline; a missing baseline is explicitly estimated, never charged as fresh history. Message
footers persist settled turn counts (`usageScope=turn`), with raw provider totals only as audit
data. Version-1 lifetime totals remain intact and labelled unverified legacy history.
`provider_usage.py` handles Claude dict/object usage, Anthropic exclusive cache inputs and
multi-request SSE snapshots, and OpenAI inclusive prompt/cache counts plus usage-only frames.
POE does not opt into OpenAI stream usage. Harness cache inclusion and Qwen direct-reply/audit
semantics remain unchanged. See `docs/token-usage-accounting.md`. `_loop_run_agent` records every
idea/goal/prepare/step/analysis/aside call (and legacy summary calls), while manual LOOP takeover is recorded as
a LOOP `manual` event. `getSessionTokenUsage` returns a compact summary and
`token_usage_updated` pushes live changes. `TokenUsageMonitor` is shared by ChatPane and the
LOOP header: its collapsed pill expands into separately labelled lifetime input/output totals,
two directional trend lines, context
occupancy, compaction/reset history, and a warning threshold. The threshold is a controller-side
`localStorage` preference scoped by current user identity; it must never be persisted to a
shared executor.

The Token chart uses a shared axis for input/output, with single-direction filters that
rescale the axis so smaller output counts remain readable. Latest, recent average, and
peak statistics stay separate for input/output/total (directional peaks can occur in
different calls); the call-detail selector exposes exact counts on touch screens too.
Estimated events retain hollow markers and explicit labels. Cache/reasoning are subcounts,
not additions to input + output. Updates remain push-driven, without refresh polling.

**Call input/output evidence.** The Token monitor has an executor-persisted, default-off
per-Session capture switch and a lazy “查看此笔输入 / 输出” action. `call_trace.py` stores
redacted evidence separately under `call-traces/`, bounded to 24 files / 20 MiB per Session
and 800K text characters per record; never put bodies into usage pushes or Session JSON.
Session-scoped get/toggle/clear RPCs retain owner/node routing; clearing invalidates active
recorders too. Ordinary chat and LOOP calls are captured, not Thoughts' transient previews.
Old, disabled and expired records are explicitly unavailable, never reconstructed from chat.
OpenAI/Anthropic adapters capture request JSON and returned events. Qwen records SDK evidence
and, only when capture is enabled, a process-local Node preload observes fetch model-request
JSON via a bounded stderr channel consumed before logging. Qwen 0.19.8's bundled undici
is observed through request diagnostics and already-sent body chunks, preserving callback
arguments/returns without consuming request/response streams. It does not proxy requests,
persist headers, change global settings or propagate to tool children; propagation is limited
to Qwen's same-entry memory relaunch and verified cli-entry.js → cli.js bin wrapper. Unsupported CLI
transports show the SDK boundary limitation, never claim complete provider input. Binary
attachments/secrets are stripped and truncation is labelled. Evidence may still contain
project text; users can disable capture and explicitly clear it.

`qwen_usage.py` deduplicates completed assistant usage, retains cache counts and numeric
provider fields, and supplies native totals as a checkpoint. Main accounting uses observed
reply usage, never replacing it with a larger cumulative delta. `qwenAccounting` stores
reply counts, checkpoint before/after and its source event ID, signed delta, unattributed
remainder and the actual booked counts. Missing baselines and counter resets are explicit;
unattributed remainder is not proof of auxiliary model requests. SDK usage-event counts
(including zero-usage thinking events) are not labelled network request counts. Each trace
attempt exposes observer readiness/capture failure, request structure character counts
(not tokens), and independently labelled captured JSON boundaries. Result-only resumed calls without a checkpoint are explicitly estimated
while establishing a baseline; reported zero deltas stay zero. Existing ambiguous legacy
totals are not silently rewritten. Tests include fake-provider installed-Qwen validation
(`AWU_TEST_NATIVE_QWEN_TRACE=1 python -m unittest tests.test_qwen_trace_native`), with isolated
temporary homes/workspaces and no paid model calls. `AWU_TEST_QWEN_ENTRY` selects a versioned
CLI entry without changing global installations; `AWU_TEST_QWEN_CMD=1` exercises a Windows
CMD wrapper. Contracts cover installed 0.14.0 and the 0.19.8 release entry.

**Intent guard (`intent_guard`, default on).** Early human↔model intent-divergence
check: after the **first** loop of a round, or a loop following observed no-progress,
produces its plan (in `_loop_do_prepare`,
before the heavy execute), `_intent_check` runs one lightweight independent turn
(on the `analysis` backend) comparing the plan's direction against the user's real
intent (global goal + original ideas). It writes `state.intent_alert`
(`{aligned, severity low/medium/high, divergence, suggestion, dismissed}`). The UI
shows a non-blocking `IntentBanner` only on medium/high divergence — it never halts
execution (respecting "don't over-interrupt"); the user can refine the goal or
discard. The banner has a one-click **"✨ 采纳建议"** that feeds the
divergence/suggestion into `loopRefineGoal` (rewrites the goal to realign) and then
dismisses. Dismiss via `loopDismissIntent`. Normal progressing loops skip this extra call.

**Stop & discard a loop (`loopDiscard`).** A mis-clicked / unwanted iteration can
be thrown away as if it never ran: `loopDiscard(session_id, seq=0)` (defaults to
the last loop). If it's running, a `_loop_cancel` flag + `backend.abort` interrupts
the in-flight agent turn(s) and the running task's `finally` does the cleanup; if
idle, the RPC cleans up directly. `_discard_record` removes the `LoopRecord`,
**reverts any addons it consumed** (`applied` with that `seq` → back to `pending`),
and **rolls back the agent context**: each iteration snapshots
`session.agent_session_id` into `LoopRecord.agent_checkpoint` before its first turn
(version isolation), and discard restores it — so the thrown-away loop's
conversation doesn't pollute later loops. **File-level isolation**: if the working
dir is a git repo, each iteration also takes a *non-destructive* snapshot
(`git_snapshot` — temp `GIT_INDEX_FILE` + `add -A` + `write-tree` + `commit-tree`,
captures tracked + untracked, respects `.gitignore`, touches nothing) into
`LoopRecord.git_checkpoint`. On discard the UI asks a second confirm; if accepted,
`git_restore_snapshot` (`read-tree -u --reset` + `clean -fd` + `reset`) rolls the
working tree back to before the loop — reverting the loop's edits and removing the
files it created, while preserving pre-loop uncommitted/untracked changes. The
`restore_files` flag rides the `_loop_cancel` dict for the running-discard path.
The "🗑 停止并删除本次" button shows in the execute ops row while running or resumable.

**Manual takeover (`control_mode`).** A loop session keeps `session_type="loop"`
but can switch its persisted `LoopState.control_mode` between `loop` and `manual`.
Only an idle `loopexecute` session with no resumable half-finished pass can call
`loopTakeover`; takeover disables auto-run and appends a `LoopRecord(kind="manual")`.
`ChatPane` then renders the ordinary chat surface for the same session. Each completed
user/assistant exchange is mirrored into `manual_messages` (including tool calls and
thinking metadata) and into sequential `LoopStep` entries. The record also freezes a
read-only `manual_context` digest of the goal and earlier loop results, which is injected
into the first manual turn and remains inspectable in LoopPanel. `loopRelease` is allowed
only after the executor's authoritative chat-task registry is idle (persisted/local
`streaming` flags are not trusted); it seals the manual record without inventing an
analysis score and returns ownership to LOOP. Opening and immediately releasing creates
no empty pass and is not blocked by a paused sequence queue. During takeover, ChatPane's
`🗂 LOOP 总览` opens `LoopPanel` in `inspectOnly` mode: goals, history, evidence
and settings remain inspectable in a read-only workbench while mutation
controls stay hidden. The next automated prepare sees a non-empty manual record through
loop history.

**LOOP/session reload performance.** Reopening a LOOP must not transfer the full stage
merely to decide whether it is automated or manually taken over. `Session.loop_control_mode`
mirrors ownership into the Session index, while `LoopStore` maintains a tiny
`loops/<id>.meta.json` sidecar as the authoritative fast fallback (legacy stages migrate
on first read). `ChatPane` loads `loadSessionMeta` first and renders manual takeover as an
ordinary chat immediately; it never calls `loopGetState` for ownership. Automated LOOP
panes pass `hydrationEnabled=false` to `useChat`, so invisible chat history is not loaded.
`loopGetState` and `loopUpdated` carry compact records with large step outputs, results,
manual context and manual transcript removed; selecting a timeline record calls
`loopGetRecord` to fetch just that full detail. Manual transcript snapshots also omit
base64 attachments and cap tool input/output. Finally, `Session.to_dict(message_limit)`
and `loadSessionMessages` slice `ChatMessage` objects before calling `to_dict()`, so
pagination is O(requested messages), not O(full history). Preserve these boundaries when
adding LOOP fields or new consumers; the dashboard also relies on compact updates.

`loadSessionMeta` uses a shared in-flight request per identity/executor/Session with
a 12-second deadline including connection readiness. It propagates offline, timeout,
missing and incomplete metadata errors instead of silently turning them into null.
`SessionRoutingCache` notifies retained consumers when either an RPC or a push updates
metadata; revision guards still keep delayed loads from overwriting takeover events.
ChatPane offers explicit retry and reloads metadata after its own executor reconnects.
Never equate missing metadata with loading forever, or native Codex context recovery.

Loop RPCs: `loopGetState`, `loopSubmitIdea`, `loopRemoveIdea`, `loopSealIdea`,
`loopSetGoal`, `loopRefineGoal`, `loopSetPolicy`, `loopRunIteration`, `loopDiscard`,
`loopTakeover`, `loopRelease`, `loopSetAuto`, `loopAdvanceToOut`, `loopContinue`, `loopAsk`, `loopAddAddon`,
`loopRemoveAddon`, `loopEditAddon`, `loopGetRecord`. `createSession` takes an optional third `session_type` argument.

### Session workbench tabs

**Chat image viewer.** Message attachments, Markdown/tool images and composer thumbnails
share `ImageLightbox.tsx`. Mount through `AppModalPortal`, outside chat transforms and
overflow/paint containment; `AppModalVisibilityContext` also unmounts its global listeners
while the owning Session is hidden. Fit natural image dimensions to a symmetric stage in
the visual viewport (including resize), without upscaling small originals. Wheel/trackpad
and pointer-pinch zoom continuously around the pointer; bounded pan reaches every edge.
Fit/1:1, double-click, keyboard controls, focus return, load/retry and a focus trap stay
local to the viewer, with no image upload, model calls or backend changes. Geometry lives
in `utils/imageViewport.ts`; verify unit geometry and `image-preview.spec.ts` on desktop
and touch viewports when changing this behavior.

**Desktop UI density.** `frontend/src/utils/uiDensity.ts` supplies shared `--ui-*`
spacing/height tokens to `.app-root` only for viewports wider than 768px with a fine
pointer. Desktop workbench chrome, Session rows, composer, Settings, Backend/connection
forms, extension and Kit/LOOP panels use these tokens; inline fallbacks preserve the
existing narrow-screen/touch dimensions. This is spacing, not zoom: never scale fonts,
Markdown, file previews or canvases with a universal selector. The desktop sidebar
defaults to 272px including its 40px activity rail; a saved drag-resized width is kept.
HomeDashboard keeps its independent compact/comfortable preference within the tighter
desktop shell. Validate both themes, desktop/touch bounds and text-size invariance in
`frontend/tests/acceptance/ui-density.spec.ts` when changing these tokens.

The top workbench tab ledger (`frontend/src/utils/workbench.ts`) contains the permanent
`chat` overview tab, unique `session:<id>` tabs opened by user navigation, and `library` /
`market` extension tabs. It must never eagerly open or hydrate the entire Session list.
`paneSessions` still assigns visible split-grid slots; selecting a Session already visible
in another slot focuses that slot instead of duplicating its renderer. Each open Session
has one keyed, kept-mounted `SessionWorkbench` with a stable `ChatPane`; switching tabs
or extension pages hides it without discarding drafts, transcript, pagination or scroll state. `ChatPane.isVisible` prevents
hidden streaming updates from resetting scroll offsets, and `isFocused` gates keyboard,
screenshot and attention actions. Closing a Session tab only removes its view, never calls
abort/delete RPCs; Session-owned `AppModalPortal` overlays inherit the same visibility
through `AppModalVisibilityContext`, so hidden tabs cannot leave floating dialogs behind.
Executor tasks and global stream bookkeeping survive. Session deletion,
migration and authenticated-user changes remove/remap/reset tabs with the existing pane
and ownership boundaries. Tab titles are live Session metadata, not tab identity. Running /
completion indicators use the shared Session sets. Overflow scrolling is local to the tab
bar; do not scroll the whole chat document when revealing the active tab.

`SessionWorkbench` keeps Chat/Engine presentation separate from normal/LOOP execution.
Engine has a 240px file tree, central embedded document surface and 360px conversation;
under 900px it exposes region navigation. `FileTreePanel` portals its existing safe
preview/editor into the central host; Chat retains its modal. The same ChatPane stays
mounted across mode changes, including automated LOOP versus manual-chat routing.
Ctrl/Meta+P has one owner: it reveals and focuses the file tree's existing filename
search (including from a hidden/narrow directory region), and Escape restores the prior
region/focus. The center document toolbar retains project-content search, read-only Git
comparison and editor navigation, but does not host a second quick-open query.
Mode saves use the exact user/executor/session/cwd and reject stale or missing receipts.
Only known unsupported capability permits explicitly labelled, bounded local preferences.
There is no fullscreen, command, control-transfer or process launch on entry. The terminal
area is explicit-only: opening it never creates a Shell. Multi-file/type-default views,
versioned safe editing, per-window layout, authenticated ACK/commit handoff and managed
LSP/PTY resources are integrated. Native drag/tray/whole-application exit acceptance
remains a separate manual gate; see `docs/engine-workbench-verification.md`.
`engineering_host.py` is released only after Windows Job ownership; it resets the
inherited Ctrl+C-ignore attribute before ConPTY spawn. Linux uses an isolated subreaper
and pidfds, including daemonized children. Only confirmed tree exit releases LOOP activity.
LSP close carries both buffer revision and provider protocol version and shares the sync
lock; stale close cannot evict a newer buffer. Windows/Linux frozen-helper checks are
terminal evidence, not certification of every optional model Backend distribution.

The versioned workbench snapshot stores tab order, selected tab, four pane assignments,
focused pane and layout per controller identity (`mode` + stable userId). The current
window's sessionStorage takes precedence over its localStorage fallback. Identity
changes restore only that user's snapshot, never inherit another user's tabs; legacy
unscoped pane preferences migrate for the local user only. Reload-restored hidden tabs
remain unmounted until first selected, then follow the existing keep-mounted behavior.
Only navigation IDs are persisted here, not transcript, input attachments or Kit grants.
Ordinary input drafts still have their existing in-memory lifetime across tab switches.

**Input recall survives restart.** `utils/inputHistory.ts` stores the last ten nonempty,
consecutively deduplicated submitted/queued input texts in controller `localStorage`,
scoped by user identity, executor and Session. Save synchronously at send time, before
automatic image parameters are added, not on unmount or every keystroke. Store text only:
attachments, tool prompts/tokens and per-send Kit delegation are never captured. A missing
history may seed once from this Session's already hydrated user messages; do not fetch
extra pages or replace newer local slash/queue inputs with a transcript. Oversized entries
are omitted rather than truncated (32K/entry, 64K/history); storage failure preserves an
in-window fallback and warns without blocking send. Successful Session deletion removes
its local history. Arrow recall only fills the composer; Down/Escape restores the draft,
and multiline selection/editing keeps normal cursor behavior. In-memory drafts use the
same identity/node/Session key but are not persisted by this feature.

### Skill market branches and AI explanations

**Skill usage manuals and attention references.** Repo Skill cards expose a separate
human-facing usage guide, source Markdown preview, and independent Web/Tauri window.
`skill_manuals.SkillManuals` stores custom guides under `skill-library/.manuals/`,
outside installed package directories; reinstalls preserve them, rename/delete follow
the Skill, and library backups include them. Saves compare the expected content revision
and replace atomically; source hashes flag outdated guides. No manual becomes SKILL.md,
an activation or a deployment. Without a custom guide, use local USAGE/README/SKILL.md
(bounded, confined paths), never fetch remote docs on browsing. `listSkillManuals` is
metadata-only; get/save are explicit node-routed, off-loop calls. Body reads happen only
on opening a guide or asking a question. The renderer escapes raw HTML and uses a
script/network-disabled opaque iframe; source mode is escaped text.

Thoughts' opt-in `@SKILL:name` picker reads installed names from the Session executor.
It does not require activation. The backend resolves references from the question itself,
never trusts a client-supplied manual body. References are auxiliary to the current
Session/project and UI focus, never replace its attention key, label or visible snapshot.
References are strictly per-message: chips derive from the current draft's explicit
`@SKILL` tokens, never from a sticky selection or history. Sending submits that draft
without appending references. Success clears the draft/chips; rejected sends keep them
for retry. Plain text/image followups never automatically reread manuals; prior Q&A
remains ordinary history. Adding/removing references keeps the same question history. Legacy `skills:<names>`
turns migrate to their owning Session thread without changing questions/answers/timestamps;
real `panel:library` focus stays separate. The UI shows a named reference strip beneath
the primary attention card; unpinned Session/executor changes clear transient references,
draft and images, while explicit pinning retains the original target and unsent draft.
At most three parent/child references expand to 100 documents with a shared
36K-character budget (up to 12K per document). Every selected child receives a fair
budget, provenance and explicit truncation notices; oversized groups fail before a
model call, never silently drop later children. Missing manuals produce persistent errors.
These turns use `text_only.send_text_only` (text output, no native tools or project inheritance),
a 180-second bound and a separately cancellable task; ordinary aside semantics stay intact.
Skill references can accompany uploaded screenshots (up to 8, 16 MiB total, 20M pixels/image).
Image bytes and formats are validated; executor file paths are never read. API/Codex/Claude
carry native image blocks. Qwen gets only generated image references inside the disposable
workspace, while all document-supplied `@` paths remain escaped and native tools stay denied.
Unsupported model/media errors fail explicitly, never silently retry without the images.
The answer also receives a read-only snapshot of referenced child bindings and registered
commands for the Session, explicitly separating CLI commands, slash aliases and prerequisites.
`aside_context.project_reference_snapshot` reads only the authoritative Session workspace:
bounded top-level names and README.md/package.json/pyproject.toml/openspec/config.yaml snippets
(2.5K each, 10K total), plus shallow OpenSpec spec/change names. No recursive scan, CLI call,
hidden credential files, out-of-workspace symlink targets, or controller-supplied cwd is used.
SSH/unconfigured/unreadable workspaces are explicitly unknown, not inspected on the wrong node.
These snapshots are fetched only for an explicit referenced question on a worker thread,
never polled or persisted; the isolated model still has no project or tool access.
Reference labels resolve parent names from metadata on the correct node (stable IDs remain
the identity), independently of the Session/file attention label.
Reference bodies are not saved with the question; only a new explicit reference rereads guides.

**Repository parents.** `skill_groups.SkillGroups` derives stable `repo.<hash>` IDs from
the case-insensitive repository identity, independent of branch, install count or display
name. A one-Skill repository is also a parent; unprovenanced/local Skills stay independent
rather than guessing a shared repository. Executor-local `.groups.json` stores optional
display names with optimistic revision checks, outside installed packages. `listSkills`
adds parent metadata; Repo and ability binding default to collapsed parent rows. Parent
selection changes the current installed child names in one existing ability-save RPC;
partial legacy selections remain partial, child-only actions preserve other repositories,
and later installs never silently broaden a Session's execution permissions. Group default
flags are saved atomically for current children; native slash/deployment identities stay
child-level. Parent management never installs, deploys or executes a Skill implicitly.

`listSkillManuals` exposes parent metadata with expandable child choices. The picker adds
a stable parent token plus readable display name, so renaming never breaks picker-created
references or detached windows. Explicit quoted display-name aliases are also accepted,
but ambiguous aliases fail closed. Parent previews aggregate child originals/maintained
guides with a fair 128K cap; parent guides are saved separately under `.manuals/` and their
source hashes cover child membership and document revisions. Referencing a parent always
includes every child's latest guide plus any maintained parent overview, deduplicating
explicit child references. A custom parent guide never replaces child evidence. No market
downloads, activation or model calls occur when browsing metadata or previewing manuals.
Tests: `test_skill_groups.py`, `skill-groups.test.cjs`, `skill-groups.spec.ts`.

The library uses full-width Skills / Prompts tabs with a local metadata search instead
of mixing repository banners and narrow tiles. `AbilityLibraryRow` keeps repository,
standalone Skill, child and Prompt geometry consistent. Only manual preview and an
always-visible management disclosure accompany the title; maintenance/default/secrets/
delete controls are keyboard- and touch-accessible in the disclosure, never hover-only.
Repository title toggles nested children. Search matches children but preserves the whole
group for parent operations. Browsing, filtering and tab switches make no new RPCs.
Keep light/dark and narrow layout coverage in `skill-groups.spec.ts`.

`detachedWindow.ts` owns scratchpad, Thoughts and Skill-manual opening. Browser popups
must be opened synchronously within the user click, before any native import. Tauri
calls wait for created/error with a deadline, restore/show/focus existing windows and
propagate errors; do not silently fall back to `window.open` inside a Tauri webview or
close the originating pane on failure. Native capabilities explicitly grant show,
unminimize, focus, close and scoped child creation where needed. Detached URLs have
mutually exclusive page selectors and retain the same deployment prefix and node IDs.
Tests: `test_skill_manuals.py`, `skill-manuals.test.cjs`, `skill-manuals.spec.ts`.

**Library loading and binding stay read-only until execution.** Sidebar opens the
ability dialog immediately, then uses `loadSessionMeta` (never full chat history)
and reads Skills/Prompts on that Session's executor. Loading, errors with retry,
and an actually empty library are distinct; closed/old-node responses cannot
repopulate the dialog. Saves are serialized in the UI and only applied after an
`ok` response. Repo has an explicit executor selector; all CRUD/import/secrets and
runtime actions keep that node. It never sends the active Session's potentially
foreign working directory as a library filter and does not refresh while hidden.

`loadSession`, branching and ability selection must not copy Skill directories.
Binding stores the selection/constraints; ordinary chat and LOOP await native Skill
preparation on a worker thread before invoking a model, including unbound-directory
cleanup. Standard Skills use a durable `.awu-managed.json` source/target stat map
to copy only changed/missing files; template text is compared on every preparation.
Unrelated target files are preserved. A separate deployment lock serializes copies
and source mutations without blocking library reads during large session deployments.
Disk-heavy Skill RPCs run off the event loop; failures propagate instead of becoming
fake empty lists. Keep `test_skill_library_responsiveness.py` and
`skill-library-loading.spec.ts` regressions when changing these boundaries.

**Installation location is explicit.** The market has an independent “安装到” executor
picker. A newly opened market defaults to the focused Session's executor (home if no
Session); the standalone library dialog seeds its library node. The choice stays fixed
across Session tab and same-user default-connection changes, and never changes global
connections. The market displays that node's name/host and actual Skill library/runtime
roots from read-only `skillMarketLocation`.
Only the desktop's `local` sidecar is labelled 本机; browser `local` connections mean
the directly connected server, not storage on the browser device. The location card
reserves its height while loading. Unconfirmed locations and offline nodes disable
installation. Catalog/source changes/install/job polling/AI explanations use the
same explicit executor key. Explicit selection or identity changes invalidate catalog,
source drafts/filters, review, location and late responses. Missing/offline selections
remain selected and fail closed; never silently fall back to another node. Source additions
and single installs lock the picker while pending. A batch snapshot locks it until the user
cancels the unsubmitted review or finishes viewing a known terminal result; merely hiding
the batch dialog or changing the same user's home node keeps its original target and polling.
The separate manual `onPrepare` action carries the actual key into `SkillRuntimeDialog`, so preparation cannot
drift to a new default. Selecting another runtime node only inspects its existing
Skill copy, never copies or installs Skill files there. File import, dependency
preparation and Agent activation remain separate steps.

**Repository batch import.** The market's “安装此仓库全部” uses every catalog item from
the selected source (or selected item's source), independent of the search filter.
The review dialog freezes paths/digests, source, executor and library directory, with
an explicit default-off overwrite policy. `skillMarketInstallBatch` creates one
owner-scoped job (1–500 items), serially imports files and exposes per-item results;
current copies and same-name conflicts/local edits are skipped by default, repository
duplicate names require individual selection, and failures retain earlier successes.
Content digests are rechecked, with conflict/edit protection rechecked atomically under
the store's deployment lock. Same request IDs reuse running/terminal receipts while
retained; changed parameters with the same ID are rejected. An uncertain transport
failure rechecks the original batch, while a confirmed terminal retry submits only
failed/unfinished items. Closing the batch dialog retains its receipt while the market
remains mounted; “查看安装批次” reopens it. Jobs are transient and do not survive executor
restart. Neither single nor batch import automatically opens runtime preparation or
activates Skills; “查看运行准备” is manual and a ready plan has no prepare confirmation.
Source management and verbose repository metadata start collapsed; compact cards and
a wider modal prioritize the list and source preview without shrinking text. Tests:
`test_skill_market_batch.py`, `skill-market-batch.spec.ts`, `skill-market-target.spec.ts`.

Large repository archives are streamed to reference-held temporary disk snapshots
(1 GiB compressed maximum, cache <=4 archives / 2 GiB, TTL 15 minutes). Catalogs
retain metadata only, not support-file bytes. Installation reopens only the selected
Skill, rechecks its complete content digest against the preview, and installs all
of its files. `skill_store` and `skill_runtime` share the per-Skill limits of 256 MiB,
20,000 files and 16 MiB per file; local uploaded ZIPs retain a 64 MiB compressed cap.
Keep traversal/symlink, duplicate-path, archive-entry and expanded-size checks intact.
`skillMarketList` / `skillMarketInstall` accept `background=true` for short receipts;
`skillMarketJobGet` is owner-scoped. New clients poll these jobs on the original node
and show progress, so large downloads never hold the serial WebSocket dispatcher.
Legacy awaited calls remain compatible. Closing the market stops list polling, not
the executor task; reopening reuses an in-flight job. File audits use searchable
100-entry pages instead of rendering tens of thousands of DOM nodes.

Market asynchronous UI uses reserved sync/status, source snapshot and directory-link
slots. Initial catalog loading renders list/detail skeletons, while refresh and RPC
errors retain the last successful catalog. Source warnings scroll within their reserved
slot instead of pushing the filters down. Narrow layouts retain fixed list/detail
viewports. Backend loading is distinct from an empty eligible Backend list; loading,
missing-Backend and generated explanations share one content frame. Preserve these
geometry invariants (`skill-market-layout.spec.ts`) when adding async messages.

`skillMarketAddSource(repository, name, branch)` accepts an optional explicit branch.
The branch field overrides an inline `@ref` or GitHub `tree` ref, and disambiguates
slash-containing branches. Explicit refs are validated, URL-encoded, persisted with
`refExplicit`, and never silently fall back to another branch. Bare legacy repository
inputs retain main-then-master discovery; choosing main explicitly upgrades that source
in place and invalidates its archive/catalog caches. The UI displays effective refs.

The market's original/AI detail toggle calls short `skillMarketExplainStart` and
`skillMarketExplainGet` RPCs. `SkillMarketExplainer` owns bounded background jobs,
180-second deadlines and one-hour in-memory result reuse by owner/source/path/digest/
Backend. Jobs are not chat Sessions and never receive chat history, project workspace
paths, Skill activation or MCP. `text_only.send_text_only` supports OpenAI-compatible,
Anthropic API, Codex, Qwen Code and both Claude Backends. API requests have no tools;
Agent document calls use disposable homes/workspaces, fresh non-resuming contexts and
native execution restrictions, not the normal chat runner or its permission bypass.
Qwen uses a known singleton core-tool allowlist excluded by its denylist (empty lists
mean default tools, not no tools); Claude uses `tools=[]`, no settings/MCP/Skills.
Codex has no execution environments, read-only sandbox, disabled execution features
and an ephemeral thread. Some CLI versions still declare skills.list/read: the local
catalog must be verified empty before inference and any tool event fails the job.
Only credential access snapshots and whitelisted connection/model configuration are
reused; copied refresh tokens are blanked to prevent isolated refresh from invalidating
the main client's login. Expired access credentials require refreshing login in the
original client. CLI/SDK incompatibility fails closed, never retries through normal chat.
Use `AWU_TEST_NATIVE_TEXT_ONLY=1 python -m unittest tests.test_text_only_native` to check
installed CLIs against a loopback fake provider without spending model credits.
Source content is looked up on the executor against
the selected digest, capped at 50K with a visible truncation notice, and treated as
untrusted documentation. Results explain purpose, usage, prerequisites and caveats;
they are plain rendered text, not executable markup or a safety certification.
Switching documents, users or nodes must not show a late result on another item.
Returning to original text stops polling, not the accepted background job. Installation
still requires the independent original-source review checkbox.

### Session 定时指令

普通 Session 的 `SessionPromptScheduler` 在执行节点运行，先独占
`session-schedules/state.lock` 并恢复账本，再交给 `SequenceScheduler`。
`session_schedule_rules/store/bridge.py` 分别管理时区计算、SQLite 事务和身份范围 RPC。
客户端只配置和观察，不计时派发。见 `docs/session-scheduled-prompts.md`。
UI 入口是输入框工具栏的常驻 **定时指令** 控件（不是聊天区顶部的独立一行）；已有计划时
显示数量，运行/待输入/暂停时显示状态，队列暂停时面板内提供显式 **恢复队列**。

同一计划最多一个待执行实例；稳定 occurrence/task/user/assistant ID 关联原聊天，
保留手动队列、暂停和原生退出守卫。一次性计划耗尽下一时点不等于停用。
主轮次退出并确认聊天保存后才能记完成；claimed/running 恢复缺终态、队列冲突或
来源损坏均保留未知/受阻，禁止自动重试。通用队列编辑、删除、引导和错误重置不能
处理定时项；显式重试必须新建 attempt。不得继承历史 Kit 委托、workspace lease 或令牌。

SQLite 在有界后台队列中执行，取消等待不取消已提交写。已提交回执不能因后续对账
失败变成“未保存”。UI 以 owner/executor/Session 隔离草稿和 requestId，重连只合并
一次只读核对；不重发写、不回退节点、不按 token 拉历史。`scheduleRef` 白名单独立于
Skill 来源，实时输出复用原聊天；原生输入必须精确关联原助手消息。
Windows/冻结分发需携带 tzdata。降级前处理未完成定时项，不能删账本解除未知保护。
相关测试仅使用临时数据和 fake Backend，不在真实 Session 安排任务。

### Workspace Kits (experimental)

Workspace Kits are Session-level standard accessories stored separately in
`~/.agent-with-u/workspace-kits/<session_id>.json` by
`src/backend/workspace_kit_store.py`. The design boundary is intentional:

- Humans define the **objective**, **success criteria**, **safety constraints**, and
  optional file/object references in natural language. The primary editor must not
  require users to author shell code or machine predicates.
- `kitGenerate` normally runs an independent, non-resuming AI compiler turn on the
  Session backend. It may inspect explicitly referenced workspace files read-only,
  returns a preview, and never saves or executes the Kit automatically. Product-known
  deterministic templates may bypass the model but still pass through the same
  normalization/safety pipeline. The original NL contract, implementation summary,
  provenance, and warnings persist on the Kit.
- The AI compiles that contract into a deterministic shell command, typed inputs,
  machine assertions, outputs, schedule, and view. Shell/command/assertion editing is
  retained only in the collapsible **Advanced implementation** escape hatch.
- Normal clicks are **not AI-driven**: they execute the saved deterministic command
  and derive green/red strictly from `evaluate_assertions`. AI can regenerate or
  repair the implementation, but cannot self-declare execution success.
- A Kit has `executionTarget = executor | client` (default `executor`) and may compile
  to ordered `steps`. `command` steps can run on either side, `file_push` streams a
  client-local file to the Session executor with bounded chunks + size/SHA-256 check +
  atomic replace, and `kit_call` reuses another Kit in the same Session. Calls are
  expanded into a frozen run plan, reject cycles/depth > 8, run strictly in order, and
  skip everything after the first failed step. The backend owns the authoritative
  `KitRun`/step verdict; a desktop client only claims and performs explicit client
  actions. Scheduled runs that require a client fail closed when no client can act.
- Chat-created chains carry `chatChain` provenance and reuse a deterministic key of their
  ordered `kit_call` ids/inputs, DSL and contract (not titles or run ids). A new request
  creates a new run on the existing definition; a retry still returns its original run.
  The live child DSL is expanded afresh, while old run plans remain frozen. Idle, pristine
  legacy duplicates are archived through `WorkspaceKitState.chain_aliases`; they are not
  deleted or rewritten. List/push payloads show one canonical card and project
  `KitRun.canonicalKitId` for combined history/last-run display, preserving original
  `kitId`, steps, versions and approval scope. Active runs/terminals, optimized chains and
  conflicting enable states are not automatically merged. Deleting a canonical card
  removes its archived definitions as well, but retains all run history.
- `awu_capability` is the white-listed protocol bridge from deterministic Kit DSL to
  AgentWithU product services; a Kit can never name an arbitrary Bridge RPC. The first
  registered capability is `release.publish_latest`. It scans and filters fresh build
  artifacts, calls Release Center preview to freeze a plan, then persists
  the exact selection. Without explicit kinds/artifact IDs, Windows desktop publishing
  selects only NSIS (never falls back to MSI); other platforms retain their filters.
  Explicit kinds/IDs remain supported. Build inventories and frozen/running plans keep
  their original artifacts; published-local installation uses the resulting published subset.
  It then persists
  `waiting_approval`. Formal publishing cannot start until `kitCapabilityRespond` records
  a human approval, a scoped run-button human approval, or a validated one-run chat delegation bound to the plan fingerprint.
  ChatInput's default-off `kitApprovalDelegation` send field is the only chat opt-in;
  Its UI is a default-off switch under the composer's 更多 → 确认与提醒.
  Enabling it exposes a cancellable `Kit · 仅本次` toolbar indicator. Sending, hiding the Session,
  Session/Backend changes, busy/queue transitions and reload clear the composer opt-in;
  ordinary pane focus changes preserve it. It is never part of a navigation snapshot.
  prose, attachments, generated Kit DSL and model tool arguments cannot grant permission.
  `ChatKitTools` binds this opt-in to one run/chain, owner, Session workspace, capability
  arguments and release-config fingerprint for six hours. The first prepared plan's
  fingerprint is then frozen in `KitRun.approval_delegation`. `approve` requires a fresh
  `status` review in the live chat lease, exact step/plan fingerprint, node permission,
  successful preflight and an unchanged grant scope. Repeated confirmations return the
  same receipt, and the shared responder audits `source=chat-delegated`, user message and
  delegation id. A grant survives chat completion for that run, not for another run;
  queue, realtime voice and subsequent sends do not inherit the opt-in. Generation and
  Schedule still cannot grant or self-approve. After approval, the existing Release Center
  job owns upload/manifest semantics while bounded progress is mirrored into `KitStepRun`;
  cancelling the Kit also cancels the release job. Capability metadata declares risk,
  physical-node permission and approval policy in `src/backend/kit_capabilities.py`.
- Kit 本机更新能力 `node.update_local_published` 只接受执行器绑定的窄服务 context，
  不接受模型提供的命令、路径、目标、owner 或发布回执。组合使用真实构建 Kit 的
  `captureBuild` 回执、`bindBuild` 发布和唯一末尾安装步骤；保存不执行，Schedule 禁用。
  更新使用当前 run 成功发布的不可变清单及 SHA-256，不改常规更新源，不读取 latest 决定对象。
  只支持已安装 Windows 桌面；本地壳通过独立握手证明实例，通知不广播到远端控制窗口。
  运行按钮通过 `kitRunPreview` 展开并展示本次发布目的地、来源与安装重启设备；人工确认后
  `KitRun.button_approval` 绑定 owner/Session/run/Kit/输入/配置/设备范围，逐步绑定首次具体计划。
  预览仅在内存保留十分钟；授权持久保存、最长一天，仅供本次手动 human run 使用，与聊天委托隔离。
  重复同一确认只返回原运行；范围/设备变化、过期或交接忙闲失败停止自动继续，保留具体计划人工入口。
  无运行前授权的旧请求仍分别确认；聊天发布委托永远不授权安装。安装确认绑定 owner/Session/run/step/
  fingerprint/requestId，重新检查权限、实例、忙闲和节点共享预留。交接屏障拒绝新任务；
  持久化未知 LOOP/Kit 活动、不可读记录不能当作空闲。
  活动检查流式校验完整 JSON，只投影运行/启动/转交/修复/退出状态，不加载历史正文；
  16 MiB 约束用于活动投影，另保留 64 MiB 本次读取与 512 文件上限。修订缓存绑定真实
  dev/ino/size/mtime/ctime，Windows 不用 DirEntry 的零文件 ID。路径句柄及读取前后修订
  变化、损坏、重定向仍拒绝。选择 accepted 提示只在选择/暂存阶段显示，迟到回包不覆盖失败。
  journal 为安装责任来源，双文件写失败不发安装通知；助手一次性领取，
  不以安装器退出码代替桌面与 Backend 完整版本验收。
  新交接只关闭壳实际持有的 sidecar，不借用全局 PID 文件。handing_off/waiting_restart/
  verifying/result_unknown 都是非成功活动状态；kitResume 只核对，不重跑。交接前只取消
  本请求，确认后不能保证撤回，不杀安装器、不回滚；未知保持保护。有界恢复最多 13 次，
  180 秒未验收显示未知。首次协议部署使用原更新入口，构建时才写 kitUpdateProtocol=1。
  相关测试仅用隔离目录和 fake 发布/安装，不代表生产升级验收。见 `docs/kit-local-update-chain.md`。
  手动安装后，同一已安装实例的新桌面进程与 Backend 完整版本核对且达到原目标，
  可用 create-new 原子抢占原请求 launch 标记，关闭从未启动助手的旧请求并恢复操作。
  原 Kit 保留 failed/recovery，不伪造安装回执或成功；已有 launch/claim/installed/result
  证据或证据损坏仍保护。清理终态内存屏障按 requestId，不依赖 Kit 历史存在。
- 独立「本机一键检查并更新」使用 `node.check_update_local`，只读执行设备更新中心的已配置源/通道，
  检查后冻结快照，选择和确认不重读 latest 换装。签名策略、SHA-256、设备身份、人工安装确认、
  忙闲/预留及重启验收沿用相同边界。完整身份一致才报告 `current`（检查成功，无安装）；离线/未知/
  旧清单不是无更新。`node.update_local_published` 仍严格绑定当前 run，保存和运行均拒绝缺少唯一
  `bindBuild` 发布的旧错误单步定义；不得静默迁移生产 Kit。Windows 注册路径仅去空白和成对外引号
  后 canonicalize，保留唯一目录与真实 exe 匹配，不修改注册表或绕过 installed 守卫。
- 本机打包直装 `node.update_local_build` 消费当前 run 唯一成功 executor 构建的 `captureBuild` 回执，
  不读更新源/latest，不接受任意路径或安装参数。纯本地路径不上传；明确要求发布后本地直装时，
  允许唯一构建之后的唯一 `bindBuild` 发布，成功后读取本机保存的实际上传签名清单，核对同次版本及
  发布范围内的制品，直接使用本地包，不重新下载。缺失/变更/失败不走远端兜底。生成器复用真实构建
  Kit；保存与运行均校验顺序、唯一末尾安装及手动运行。核对登记候选/本地文件后复制到更新暂存区，校验
  SHA-256/大小，沿用已安装 Windows 身份、节点预留、本次人工确认和重启验收。选择与确认绑定
  原回执、可选发布回执和验证策略；取消保留原构建与已发布结果。签名策略不放宽：要求签名或配置验证密钥时拒绝未签名本地
  回执，继续使用已签名发布路径。普通更新和 Kit 发布/检查更新优先核对当前版本的暂存包及本机
  构建登记（完整版本、制品身份、大小、SHA-256），匹配才复用，否则按冻结清单下载；不扫描任意目录。
  登记查询只读账本，不初始化发布管理器或改写 jobs。显式本地直装仍在本次包缺失/变化时失败。
  测试只用临时项目、惰性制品和 fake 桌面，不等于真实安装验收。
- 普通命令 Kit 的 `kitCancel` is immediate and idempotent: it first persists the authoritative
  `cancelled` run/step state, then cancels any live orchestration task and terminates
  the exact command process tree by run PID. This also repairs orphaned active records
  after an executor exception/restart. Client-side commands are registered by `runId`;
  the desktop that owns the process observes the same state update and terminates its
  local process tree even if the Kits panel is folded or another client pressed Stop.
- Kit `queued` means waiting for its executor coroutine to start, not waiting for chat
  completion. Run-button approval is durably saved before launching the worker. Kit history
  uses its own atomic writer and retention rules, never the install journal's 1 MiB record
  limit. Save/scheduling/pre-start worker failures end as explicit errors. Reads reconcile
  only orphan queued runs with no start/step/result evidence or live worker/process/terminal;
  they never replay a run or release running, approval, installation or unknown-exit states.
  Startup regressions use temporary stores and fake workers/publication/installation only.
- “remote Session” by itself means the already-connected Session executor, not an SSH
  destination. Natural-language compilation maps local-file-to-Session requests to the
  built-in `file_push` primitive and does not invent hosts or credentials. The explicit
  exception is a human request for the current Windows/PowerShell executor to log into a
  separate Linux host: the built-in AgentWithU Docker update Kit calls Windows
  `ssh.exe`, takes host/port/user/repository/Git branch/proxy plus one-time SSH/sudo
  credentials, sends a fixed Base64-encoded Bash program, then verifies Backend/Web,
  port 44380 and `qwen_code_sdk`. It does not start `awu-updater`. Host/user/port and
  branch are validated, the remote repository must be absolute, and tracked local changes
  or missing Docker access fail closed. The branch defaults to `v2.2`; a non-empty branch
  is fetched from `origin`, checked out (or created as a tracking branch), and advanced
  only with `--ff-only`. Normal file transfers still use `file_push`; an unspecified destination
  defaults to the same filename in the Session workspace root, with size and SHA-256
  verified before atomic replace.
- Linux SSH Kits also expose saved, owner/executor-scoped connections in their input
  panel (`kit_ssh_connections.py`, `ssh_connections.py`). These store only public host
  keys/fingerprints and private-key paths or an Agent choice, never credentials. A bounded
  keyscan is discovery only; saving requires explicit human fingerprint verification.
  Exact built-in password templates can switch to a new key-only version only while
  disabled and idle; custom commands are never silently replaced. Preserve deploy input
  defaults and old versions. The key-only template has no secret inputs, freezes the
  immutable profile in the Kit plan and rechecks it before spawning the ordinary runner.
  Keep node-management/Session ownership guards, strict executor routing, independent
  known_hosts, StrictHostKeyChecking=yes, disabled password fallback and existing chat
  secret-input rejection. Connection tests never deploy. See `docs/kit-ssh-connections.md`.
- Kit inputs support `secret` for one-run passwords and keys. Secret specs cannot retain
  `default` or `sourceKey`; the UI uses a password field and clears it immediately after
  the run RPC. The executor keeps values only in an in-memory per-run environment map,
  persists masked inputs/step env, redacts stdout/stderr/errors, and drops the map when
  the child task ends. Schedules therefore cannot recover a prior secret implicitly.
- The Kits tab opens in a compact list-first mode: every Kit exposes Run/Stop and an
  optional Details action directly on its card. Details restores the full editor,
  assertions, logs, terminal, history, and data-dependency surface and can be collapsed
  back to the list. `KitRun.startedAt/endedAt` and every `KitStepRun.startedAt/endedAt`
  are rendered as live/final durations; the UI ticker runs only while an active Kit run
  is visible.
- Generation is fail-closed. Missing/ambiguous targets produce `needs_input`, cwd must
  stay inside the Session workspace, and static checks reject global process-name
  termination (`taskkill /IM`, broad `Stop-Process -Name`, `pkill`/`killall`) and root
  recursive deletion. Generation never creates the generated cwd.

**Kit-owned DSL versions and AI optimization.** Every Kit owns a unified version ledger
(`versions` + `active_version_id`) for its deterministic execution DSL. Legacy Kits lazily
migrate to `1.0`; initial creation, manual advanced edits, one-shot AI compilation, and
multi-turn AI optimization finalization all append to the same ledger. Version snapshots
cover execution target/steps, command runtime, typed inputs, assertions, outputs,
dependencies, schedule and view, but not live enable/run state. Routine `kitUpdated`
payloads expose metadata only; `kitVersionGet` fetches one full snapshot on demand.
Saving an AI candidate appends an inactive version without changing the live DSL, so it
is safe while the Kit or Schedule remains enabled. Activating any version still requires
the Kit to be disabled and have no active run, so an interval schedule cannot change
orchestration mid-flight.

The compact card and details header expose **Optimize**, opening a BTW-like independent
conversation with a selectable backend. `kitOptimizeAsk` sees the active DSL, Kit version
metadata, recent optimization dialogue and explicit file references; it returns a
normalized, safety-checked candidate but never changes the Kit. `kitOptimizeFinalize`
separates saving from activation: the normal “保存为候选版本” action writes the immutable
snapshot to the Kit ledger without switching execution, and an explicit version-picker
action activates it later. Compact cards, the details header, and the optimizer all keep
that picker in the primary interaction surface. Optimization readiness is two-tiered:
advisory `warnings` (duration, logs, operational caveats) remain visible but never block
saving, while `blocking_issues`, unanswered questions, and deterministic backend schema /
safety validation do. Legacy candidates are revalidated on `kitOptimizeGet`, so an old
“any warning blocks” result can become saveable without another AI turn.
Optimization dialogue and candidate provenance persist with the Kit, while versions remain
a Kit concept independent of which backend produced them. Details always shows the version
ledger and allows viewing or safely reactivating any historical DSL.

The UI submits through short `kitOptimizeStart` RPCs; the executor owns a per-Session/Kit
background task independent of the window and WebSocket lifetime. The legacy awaited
`kitOptimizeAsk` remains compatible, but new clients must not await model completion on
the serial WebSocket dispatcher. `kitOptimizeGet.running` is authoritative; compact
`kitUpdated` metadata advertises optimization running/revision changes. Reopening restores
history independently of Backend-list loading, with event refresh and visible-window polling
while generating. Duplicate submissions and deleting an optimizing Kit are rejected;
orphaned `answering` messages after executor restart become explicit interrupted errors.
Kit and optimizer overlays close only via their close controls, not the backdrop. Unsent
optimizer drafts/Backend selections stay in controller tab sessionStorage scoped by user,
Session and Kit, with a bounded memory fallback; accepted messages/results persist on the
executor. Closing the window does not cancel optimization; stopping the executor does.

Kit RPCs include `kitGenerate`, `kitCapabilityList`, `kitGetState`, `kitCreate`, `kitUpdate`, `kitDelete`,
`kitRun`, `kitCancel`, `kitResume`, `kitClientStepStart`, `kitClientStepComplete`,
`kitCapabilityRespond`,
`kitClientFileStart`, `kitClientFileChunk`, `kitClientFileFinish`,
`kitSetControlMode`, `kitTerminalCommand`, `kitTerminalClose`, `kitVersionList`,
`kitVersionGet`, `kitVersionActivate`, `kitOptimizeGet`, `kitOptimizeStart`, `kitOptimizeAsk`, and
`kitOptimizeFinalize`.

### Release Center (optional maintainer workbench)

Release production is deliberately separate from node update consumption. The lazy-loaded
`frontend/src/components/ReleaseCenter.tsx` workbench is hidden under
`Settings → Data & System → Maintainer tools`; its per-controller-user toggle defaults off,
so ordinary users do not load the chunk or see a permanent navigation item. Release RPCs
are global/node-scoped rather than Session-scoped and share the fail-closed physical-device
management capability used by `nodeUpdate*`: only a local client or that Relay device's
primary user can call them. The workbench can target any connected executor.

`src/backend/release_center.py` stores candidate builds, frozen plans, background jobs and
history under `~/.agent-with-u/release-center/`. Build is never publish: Windows/Linux build
scripts call `scripts/register_release_candidate.py` after successful packaging, and a Kit
file output may set `releaseCandidate=true`; both paths only upsert a candidate. A Kit may
separately use the white-listed `release.publish_latest` capability to orchestrate the same
scan/preview/publish services, but it still stops at a durable approval boundary (human
or validated one-run chat delegation) and never bypasses the frozen plan. The UI lets
the maintainer select artifacts, edit platform/install metadata, compare the current channel
manifest, inspect SHA-256/size/object keys, and freeze a plan. Formal publish requires a
second acknowledgement + confirmation, re-hashes every frozen file, then invokes an already
authenticated `qshell` asynchronously. Immutable artifacts are uploaded first, the versioned
manifest second, and the channel manifest strictly last. Closing the UI does not cancel the
backend job. `AGENT_WITH_U_UPDATE_SIGNING_KEY` stays environment-only; Qiniu account secrets
remain owned by qshell. The config tab can initialize/update that node-local qshell account via
`releaseConfigureQiniuAccount`; AK/SK are one-shot masked inputs, never persisted or echoed by
AgentWithU, and a missing account blocks preview and publish before a job starts. New credentials
use qshell's `-L` workspace under `release-center/qshell-workspace` for both account setup and
uploads, avoiding `os/user` failures in services/sidecars; a pre-existing system-user qshell
account remains a fallback. Keep the legacy
`scripts/publish_updates.py` CLI operational for
automation/recovery. Detailed operator instructions live in `docs/release-center.md`.

### Docker executor runtime and online updates

Ordinary node updates recover abandoned pre-install reservations under an OS process lease;
old plan paths alone do not imply installation. Live preparation and actual/unknown installation
handoffs stay exclusive. Stage/apply IDs persist receipts, reject changed/replayed intents,
and freeze the checked artifact plus verification policy. The client only reconciles lost replies,
retains last known state on disconnect and bounds consecutive observation failures. Closing the
panel never cancels accepted work. HTTP preparation retries transient failures at most three times,
retains identity-bound partials and validates Range, size and the entire SHA-256 before staging.
Ordinary apply results use request-specific paths (including old helpers without an echoed ID);
unrelated receipts cannot complete a new installation. Kit approval/handoff rules are unchanged.
Tests use inert temporary artifacts and fake transports; see `docs/node-updates.md`.

`deploy/docker-compose.example.yml` is a two-service executor deployment by default:
`awu-backend` and `awu-web`. A no-port `awu-updater` is available only through the optional
`online-update` profile; manual `git pull + build + up` maintenance does not require it. The backend image installs both
`@anthropic-ai/claude-code` and `@openai/codex` by default. Host bind mounts persist
`/root/.codex` and `/root/.claude`, so container recreation preserves CLI auth and native
Codex threads. The Compose file injects a build/runtime proxy (the 156 deployment defaults
to `http://192.168.50.156:7890`) plus internal `NO_PROXY`; dedicated
`AGENTWITHU_CODEX_*` process variables are merged beneath per-Backend overrides so Codex
gets the intended custom/force-HTTP behavior without copying settings into every Backend.

Docker updates are image/container updates, never in-container file replacement.
The backend Dockerfile builds the Harness SDK/bridge/manifest in its `harness-build`
stage from the locked upstream commit and `deploy/harness-adapter/package-lock.json`;
no host `build/deepseek-harness` files are required. The SDK wheel must match the
audited Linux receipt and the npm installation must satisfy the external resource
contract. The image uses Node 24 and `AGENT_WITH_U_HARNESS_EXTERNAL=1`; explicit
Backend CLI paths retain priority and missing/invalid external CLI never falls back.
Plain source runs retain their paired-runtime default. See `docs/docker-harness-build.md`.
The pinned Docker requirements include workspace-search `pathspec`; final image gates
also import `src.ws_main` so missing startup dependencies fail before container replacement.
`UpdateManager` reports `runtime=docker`, requires a manifest artifact with
`target=docker` and `kind=docker-bundle`, and after SHA-256 verification atomically writes
an `agentwithu-docker-update-request-v1` under the shared data root. The executing backend
must never receive `/var/run/docker.sock`. Only `awu-updater` mounts it; the sidecar has no
network API, re-verifies the managed plan and bundle hash, loads only the fixed labelled
`agent-with-u-backend:latest` and `agent-with-u-web:latest` images, and recreates only those
two Compose services. It retains rollback tags until both the backend port and web HTTP
health checks pass, restoring the old images on any failure. A heartbeat gates the UI/apply
path so legacy deployments fail with a one-time-bootstrap instruction rather than stopping
their current container. The updater resolves the Compose project from the running backend's
`com.docker.compose.project` label unless explicitly configured, preserving old/custom project
names during the one-time migration.

`deploy/build-docker-release.{bat,sh}` exports both images as
`dist/agent-with-u-docker-linux-<arch>.tar`; Release Center classifies the file without an
arbitrary installer command. `build_all.bat` and `build_web_linux.sh` invoke this packaging
when Docker is available unless `AGENT_WITH_U_SKIP_DOCKER_RELEASE=1`. Existing Docker nodes
that want UI-driven online updates must enable the `online-update` profile once with the new
Compose file; subsequent application releases can use Node Update Center. Manual-only Docker
nodes should leave the profile disabled.

### Normal-session side features (序列任务 + 俺寻思)

Two designs from loop sessions are also available to **normal** chat sessions, backed
by a sidecar file `~/.agent-with-u/chat-extras/<session_id>.json`
(`src/backend/chat_extras_store.py`, `ChatExtras` = `{seq_tasks, seq_auto, asides}`),
kept **separate** from the main session file so it never races with the per-message
streaming saves. A process-level cache (`_chat_extras` / `_chat_extras_get` /
`_chat_extras_save`) mirrors the loop singleton pattern.

- **序列任务 (Sequence tasks).** A queue of pre-planned, progressively-detailed prompts
  the user lines up; they are sent into the main conversation **one at a time** — the
  next is sent only after the model has **fully finished** answering the previous turn.
  Persistence, ordering, and **dispatch** live on the executor in
  `sequence_scheduler.SequenceScheduler`. It waits for the authoritative main-turn
  task to exit (not an early `done`/`error` frame), durably claims the next entry,
  and registers its chat turn without an intervening await/client RPC. Controllers
  only mutate queue/state and render `seqtaskUpdated` / `chat_turn_started` events.
  `seqtaskTakeNext` is a compatibility no-op and never returns a claimable task.
  There is no explicit sequence-mode switch. When the conversation is idle, the first
  Enter sends normally; while a response is streaming (or a queue already exists),
  subsequent input is added with `seqtaskAdd` and the active chain drains it automatically.
  `seq_auto` now defaults true and persists explicit pause/resume across clients and
  restarts. Legacy unused `seqAuto` values migrate to true via `seqSchedulerVersion`.
  New input does not override a pause. Controller disconnects do not stop the chain;
  executor startup resumes pending work. A persisted `running` entry has uncertain
  effects after a crash, so recovery marks it error and pauses instead of replaying it.
  Failures pause with details; "重试并继续" explicitly retries failed entries. Manual
  abort also pauses; Qwen redirect intentionally interrupts then runs its priority entry.
  Unsent tasks are freely editable / removable / reorderable
  (`seqtaskAdd/Edit/Remove/Reorder/Clear`, images supported); running entries cannot
  be edited/removed/reordered, and clear preserves them. Executor-safe slash commands
  (`/compact`, `/clear`, `/new`, `/autocontinue`, `/continue`, `/skill`, `/opsx-*`)
  retain explicit semantics; unsupported UI commands pause with an error, never become
  plain prompts. No per-send Kit approval delegation or token is stored/replayed.
  **UI is input-box-centric**: no activation control is shown. During streaming the
  textarea remains usable, Enter/＋ queues the next item, and ■ remains available to
  abort the current response. `SeqTaskPanel.tsx` is a **slim, collapsed-by-default
  strip** shown only while pending items exist: 🧬 count, current wait/send state,
  pause/resume/retry, and clear; expand it to edit / remove / ▲▼ reorder. The strip
  stays visible while paused or failed, including with an empty queue, so a saved
  pause always has an explicit resume control. `seqtaskSetAuto` controls the executor.
- **俺寻思.** `ThoughtsAssistant.tsx` is an App-level attention companion, opened
  from the single top-bar entry. Normal and LOOP questions use the same restricted
  read-only coordinator above, with an **independent backend instance** and no main
  native thread reuse. Fresh runtime facts and project queries supplement UI focus;
  the amount of UI context never determines project-read capability.
  `ChatAside.context_*` keeps file/panel threads separate without duplicating the
  Session sidecar. `chatAsk` streams via `chatAsideDelta`; `chatAsideAbort` cancels
  only the isolated call. A backend selector is retained (`chatAsideSetBackend`,
  empty = follow Session), and completed answers can be copied or queued into the
  main flow. Temporary preview text is request-only and never enters the transcript
  or persisted sidecar.

Side RPCs: `seqtaskGet`, `seqtaskAdd`, `seqtaskEdit`, `seqtaskRemove`,
  `seqtaskReorder`, `seqtaskSetAuto`, `seqtaskTakeNext`, `seqtaskClear`, `chatAsk`,
  `chatAsideList`, `chatAsideClear`, `chatAsideAbort`, `chatAsideSetBackend`. The
  chat-extras file is cleaned up on `deleteSession`.

**Conversation font size** is a global `config.fontSize` (`useConfig`, applied in
`MessageBubble`): a Settings slider (11–28px) plus inline **A− / A+** steppers in the
`ChatInput` toolbar (`onAdjustFontSize` → App `updateConfig`, clamped 11–28).

### Slash Commands

**Directory-level @ references.** ChatInput and AdvancedPromptTextarea separate reference
selection from browsing: name click / Enter inserts a file or trailing-slash directory
reference; the explicit Enter-directory button / Tab / Right browses children. Current
directory (including root/empty) is selectable via its button or Ctrl/Meta+Enter, with Left
returning to the parent. `promptReferences.ts` formats space-escaped paths and resolves
typed prefixes such as `@src/components/`. Navigation keeps that path in the draft, not
hidden state alone. Only direct children are fetched on the Session executor; selection
never loads file bodies, sends a turn or grants execution permissions. Request versions
invalidate late results on navigation, close and Session/node/workspace changes. Loading,
empty and failed listings remain distinct; a failed/unverified directory cannot be selected.

**Git AI commit rules.** Settings → Git 提交 owns the only rule editor; the commit
panel has no duplicate configuration surface. `git_commit_message.py` persists
per-owner, executor-local defaults and canonical-repository overrides under
`paths.sub("git-commit")`, using atomic writes and revision-checked saves.
Precedence is project → owner default → built-in. Rules may use the improved
built-in text, independent custom text, or a live reference to `PromptStore`;
a deleted/empty reference fails closed instead of silently changing style.
The signature is an explicit postprocessing option. The editor routes every read,
save and preview to the selected executor; workspace ownership checks remain in
the RPC gate. It protects unsaved drafts on navigation and rejects stale replies.

Manual generation, `/commit`, and automated commit all use `_generate_commit_message`
and `text_only.send_text_only` with unique isolated calls and no model tools.
`collect_evidence` never stages: manual selected-file/working-tree evidence is
HEAD → working tree (including both staged and unstaged edits); automatic and
staged-only requests read only the index. New files, binary summaries, inventory,
statistics and recent subjects are collected off-loop with file/time/size budgets
and explicit truncation warnings. Git external diff/textconv/fsmonitor hooks are
disabled. `gitCommitPromptPreview` shows the saved effective rules and actual
material without a model call. Diff/history are data, not instructions. Generation
errors no longer cause auto-commit to substitute a generic message and commit;
existing stage/commit/push authorization is otherwise unchanged.

**Portable Skill command configurations.** `awu.commands.json` (schemaVersion 1)
maps stable installed Skill IDs to slash declarations. `skill_command_manifest.py`
strictly validates metadata; `skill_commands.py` uses one generic registry/resolver,
not OpenSpec-specific parser branches. Built-in OpenSpec compatibility data in
`skill_command_presets.py` is the same exportable schema, gated by real installed
IDs, and is suppressed by package configuration (including invalid/empty overrides).
No installed owner means no extension entries, even if the CLI/project exists.

The Repo library's parent/child **/ 命令配置** editor reads, imports, saves and
exports this file through executor-routed `getSkillCommandConfig` /
`saveSkillCommandConfig`. Parent save explicitly unifies all currently installed
children under that parent; revisions cover content and membership. Files are inside
the packages, included in backups and marked locally dirty for market updates.
Portable ZIP/market installation inherits the nearest ancestor declaration when
there is no Skill-local declaration and includes it in preview/install digests.
AWU packages whitelist this file too. Import never runs hooks, CLI or dependencies.
See [command configuration guide](docs/skill-command-config.md).

A `kind=skill` declaration invokes an installed, Session-bound `skillId` and
loads its complete instructions; `kind=project` supplies a CLI filename, structured
argv, typed positional arguments and optional declarative filesystem/YAML guards.
Project bootstrap entries require installation, not binding, so init is available
before project setup. Backend/workspace/terminal checks remain enforced. Neither
kind grants permissions, Kit approval, shell interpolation or implicit installation.
CLI existence is checked only on send, not while opening a menu. Execution is an
ordinary Agent turn with real tool/result verification, not a deterministic Kit.

Identical shared profile copies deduplicate. Conflicting profile versions or alias
names fail closed with visible diagnostics; app commands are reserved. Invalid
files cannot silently fall back to a compatibility profile. Changing declarations
or instructions invalidates old invocations; sends re-resolve after preparation.
Unknown non-app slash text is validated by the executor even without prior menu
discovery, never treated as an ordinary model prompt. Busy sends retain the draft.
Queue dispatch uses the same declarations instead of an OpenSpec namespace exception.

`listSessionSkillCommands` remains ownership-gated and reads off-loop. It exposes
metadata, not instruction bodies; it never deploys or probes dependencies. Menu and
Thoughts use the same catalog. Thoughts stays read-only, with the current Session
as primary focus; only explicitly referenced Skills' commands enter its auxiliary
snapshot. Uninstall/stale bindings/config errors cannot advertise executable entries.
API-only/SSH transports remain unsupported for these execution routes.

Finalized assistant Markdown offers **填入输入框** beside a single slash command
in inline code or a fenced block. `MessageBubble` recognizes syntax only; it does
not advertise registration or fetch a catalog. The action uses the originating
`ChatPane`'s local `ChatInput` ref plus a Session ID check, preserving attachments
and confirming replacement of a different unsent draft. It only fills/focuses the
composer, never sends, queues, installs or executes (including during streaming).
Normal send-time command resolution/preflight remains authoritative. Partial
streaming text, user/system messages, Thinking and tool output are not enhanced.

Frontend handles these slash commands in `useChat.ts`:

| Command | Description |
|---------|-------------|
| `/help` | Show available commands |
| `/clear` | Clear conversation history |
| `/compact` | Compact backend context and retain AWU history |
| `/cost` | Show token usage and estimated cost |
| `/status` | Display current session state |
| `/continue` | Ask Codex to continue from last position |
| `/autocontinue` | Toggle auto-continue on max_tokens |
| `/model` | Show current model info |
| `/init` | Create AGENTS.md file (meta!) |
| `/config` | Show backend configuration |

### Configuration

Environment variables loaded from `~/.Codex/settings.json`:
- `ANTHROPIC_BASE_URL`
- `ANTHROPIC_AUTH_TOKEN`
- `ANTHROPIC_MODEL`
- `ANTHROPIC_API_KEY` (auto-copied from AUTH_TOKEN if not set)

#### Server / deployment env vars (v2.1)

The WS backend (`src/ws_main.py`) reads these for self-hosted deployment:

- `AGENT_WITH_U_BIND` — bind address (default `127.0.0.1`)
- `AGENT_WITH_U_PORT` — WS port (default `44321`)
- `AGENT_WITH_U_AUTH_TOKEN` — enables token auth mode
- `AGENT_WITH_U_TRUST_FORWARD_AUTH` — `1` to trust reverse-proxy `Remote-*`
  headers (Authelia / authentik / oauth2-proxy). Every request must carry a
  `Remote-User` header or it is rejected — use for multi-user setups.
- `AGENT_WITH_U_TRUSTED_PROXIES` — comma-separated CIDRs (default
  `127.0.0.0/8,::1/128`). In forward-auth mode: proxy IPs allowed to set
  `Remote-*` headers. In loopback mode (default, when forward-auth/token are
  off): the peer-IP allowlist — any connection from these CIDRs is accepted
  unauthenticated with identity `local`. Setting it to a docker/LAN subnet
  gives single-user internal no-auth access while the edge proxy still gates
  the public side. With a non-loopback bind, loopback mode requires this to
  be set explicitly or the process refuses to start.
- `AGENT_WITH_U_DATA_ROOT` — redirect the entire data directory (sessions,
  skills, backends, prompts, tmp, …). Default `~/.agent-with-u`. Must be set
  **before** the process starts (read at import time). Per-user isolation =
  one backend process per user, each with its own `AGENT_WITH_U_DATA_ROOT`.

CLI flags (`--bind`, `--port`, `--auth-token`, `--trust-forward-auth`,
`--trusted-proxies`) override the matching env vars. All data-dir paths are
resolved through `src/backend/paths.py` — the single source of truth.

### Known Patterns

1. **Auto-Continue Feature**: When model hits `max_tokens`, can automatically continue with "Continue exactly where you left off" prompt
2. **Tool Call Tracking**: Tool invocations tracked with id/name/input/output/status
3. **Thinking Blocks**: Codex's thinking content captured separately from main response
4. **Dark Title Bar**: Windows-specific DWM API call for immersive dark mode

### Testing Notes

- Frontend has a mock bridge fallback when no WebSocket backend is reachable
- Vite dev server runs the frontend on `localhost:5173`; the backend on `44321`

### Desktop Roles (Tauri, C–C/S)

The Tauri desktop app (`src-tauri/`) can run in two roles, persisted in
`~/.agent-with-u/desktop.json` and read by `lib.rs` at startup:

- **executor** (default) — spawns the `agent-with-u-backend` sidecar. If
  `relayUrl` + `relayToken` are set, they are passed through as
  `AGENT_WITH_U_RELAY_*` env vars so this machine dials out to a relay and
  is reachable by remote UI clients.
- **client** — also spawns the local sidecar, but never passes Relay publishing
  credentials to it. This is a full local workstation that can execute local
  Sessions while simultaneously using authorized remote executors; it is not
  itself visible as a managed Relay executor.

Physical locality and default routing are separate. A Tauri window always keeps
the `local` connection in its executor pool; `homeConn` only means the default
target. When a managed Relay user is active, the loopback connection is scoped
to that stable user UUID (`identity_src=local-user`) only after proving a
Tauri/sidecar secret stored at `~/.agent-with-u/local-identity-token`. Thus local
and remote Sessions share the same owner boundary without allowing a URL
parameter, LAN peer, or trusted proxy to forge the mapping or gain legacy-claim
rights.
UI labels must derive “本机” from `execMode=local`, never from `execIsHome`.
If this physical desktop is also published to Relay, Tauri exposes the same
stable `device-id` to the frontend. The executor pool collapses that Relay alias
into canonical `local`, suppresses duplicate push events, and `listSessions`
also deduplicates by Session ID with local precedence as a compatibility guard.

The role is edited in the in-app "连接" panel (`ConnectionPanel.tsx`);
changes take effect on app restart. Tauri commands: `get_desktop_config`,
`set_desktop_config`.

### Relay users and isolation

Relay supports a small multi-user mode backed by
`AGENT_WITH_U_RELAY_USERS_FILE` (`src/relay_users.py`). The Relay master token is
only for executor registration. UI clients authenticate with a per-user token;
Relay ignores any client-supplied `user`, injects the stable `userId`, and only
lists/opens executor `deviceId`s granted to that user. `username`, display name,
avatar and avatar color are editable; `userId` is immutable. Tokens are generated
with `secrets.token_urlsafe()` and only their SHA-256 digest is stored.

One executor may be granted to multiple Relay users. This is the normal home-PC
topology: one visible AgentWithU desktop and one bundled Backend process execute
RemoteSessions for several authenticated clients. Isolation is Session-level,
not process-level: `Session.owner_id` persists the stable `userId`; every
Session-scoped RPC is checked in `BridgeWS` before its handler runs; filesystem/Git
RPCs require a workspace owned by that same user; and Session/Loop/Kit/chat/TTS
events are sent only to clients with the matching identity. The executor UI is
not an all-user administrator: direct local mode only sees legacy/local Sessions,
and must authenticate/switch to a Relay user to see that user's Sessions. A
missing users file retains legacy single-token behavior; once the file exists,
even an empty user list stays fail-closed. Admin CLI:
`agent-with-u-relay --users-file PATH user
add|list|grant|revoke|set-default|clear-default|reset-token|enable|disable|delete ...`.

Each executor can have one **default/primary user** in Relay's
`deviceDefaults` map. The first user granted a device becomes its default unless
an administrator changes it with `user set-default USER DEVICE`. Relay injects a
non-forgeable `canClaimLegacy` capability only for that user on that device.
`Settings → User → 历史 Session 归属` uses it to preview and selectively claim
`local` / legacy-single-token Sessions. The Backend rejects busy Sessions and
partial migration of Sessions sharing one working directory, writes a full
archive under `~/.agent-with-u/backups/` first, then atomically updates both
Session bodies and the index. Already-owned Sessions are never eligible.

Frontend relay targets cache the verified public profile. Connection keys include
the stable user id (`relay:<userId>:<deviceId>`). Switching Relay identity closes
old-user sockets and clears relay roster, Session routing and offline Session
caches before the new identity is used; do not weaken this cleanup when adding
new cached or process-global Relay state.

### Session-level execution node (连接池, 每会话归属执行节点)

**Chat workspace collaboration.** `workspace_tools.py` exposes the bounded `awu_workspace`
protocol (`nodes/sessions/backends/files/read_file/create_session/write_files/status`).
Manual frontend sends advertise `workspaceToolsVersion=1`; the turn lease captures the
authenticated originating WebSocket, not all same-owner clients. API backends receive a
structured tool; local CLI/SDK backends receive a temporary loopback `/api/chat-workspace`
entry. Old clients, automated calls, SSH threads and unsupported backends receive no lease.
Session `abilities.workspaceToolsMode=off` disables subsequent sends. Relay discovery and
exact node routing run on the originating controller with its existing credentials; no
credentials or whole histories are passed to the model. Nodes are discovered on demand,
not polled or added to persistent roster merely by discovery. A successful write remembers
its target in the controller roster so the resulting Session stays accessible after restart.
Losing the controller/identity fails closed.
The target's `WorkspaceOperations` applies owner/workspace gates and exposes only safe
Backend metadata, bounded UTF-8 reads and paginated file listings. Writes freeze a plan
and only add files. Current-node/current-Session `write_files` follows the effective
ordinary-tool permission setting captured in the turn lease, including live skip-rest.
Scope comes from the originating controller's actual node route plus the frozen Session
ID and authoritative working directory, never names, the home/default node or model flags.
Cross-Session/cross-node writes and `create_session` still require a separate one-batch UI
confirmation, never skip-rest or Kit delegation. Both scopes retain request-id-bound
confirmation and disconnect cleanup; commit rechecks the Session's frozen workspace.
The prompt prefers native file tools for ordinary current-Session work. Relative paths reject traversal, links/junctions, Windows
reserved names, credential locations and cross-platform collisions. Owner/origin/request
journals deduplicate retries across turns/restarts; exclusive atomic file publication and
readback hashes distinguish partial progress from success. A new Session is published
only after its files verify, without automatically invoking a model. Controller closure
does not undo already-submitted writes; use the same requestId to inspect/resume. Returned
`#awu-session=...&node=...` links navigate only after target ownership is checked. A plan
expires after 24 hours; the initial protocol handles at most 100 new text files / 1 MiB
per batch and 4 MiB source files. Tests: `test_workspace_tools.py`, `workspace-tools.test.cjs`,
`workspace-tools.spec.ts`.

Execution location used to be **system-level**: the whole UI window pointed at
one executor via a single global `connectionTarget` in `frontend/src/api.ts`
(`{mode:'local'}` or `{mode:'relay', url, token, deviceId}`), so every session
ran on that one node. It is now **per-session**: some sessions self-execute on
the local machine (本机自执行), some run on a remote relay executor (远端) — chosen
at creation, fixed afterward.

Sessions physically live on the executor where they were created. The frontend
connection key routes each Session to that executor, while Backend
`Session.owner_id` independently controls which authenticated user may see or
operate it. Node routing and user visibility are separate boundaries. The design:

- **Connection pool** (`api.ts`): a `Conn` per executor key (`local` /
  `relay:<userId>:<deviceId>`), each self-managing relay handshake + heartbeat + backoff
  reconnect, all dispatching push events (streamDelta/loop/seqtask/…) to the
  same shared callbacks (events are `sessionId`-keyed, so multiple nodes coexist).
  A single global `pending` map (ids globally unique via `nextId`) plus a
  `pendingConn` side-map so a dropped connection only rejects *its own* in-flight
  requests.
- **home node** = `connectionTarget` (本机 or a relay node): the default landing
  spot for new sessions and the connection that gates App's "backend ready" state
  (existing behavior preserved). Set via `setConnectionTarget` (ConnectionPanel
  card B). **Roster** = extra relay nodes the user adds (`addExecRoster` /
  `removeExecRoster`, persisted at `localStorage['awu.execRoster']`); they stay
  online alongside home. With an empty roster there is exactly one connection =
  full backward compatibility.
- **Routing**: `routeConn(method, params)` resolves a session's node from
  `sessionExec` (`sessionId → conn.key`, persisted at
  `localStorage['awu.sessionExec']`). Most session-scoped RPCs take `sessionId`
  as the first arg (auto-detected: a first-arg string that is a known session id —
  UUIDs don't collide); the few that bury it in a JSON payload are listed in
  `JSON_SESSION_METHODS` (`sendMessage`/`executeCommand`/`migrateSession`), plus
  `sttRefine` (2nd arg). Registry/global RPCs go to home. STT remains home by
  default, but `sttStreamStart(config, sessionId?)` binds the microphone binary
  transport to that Session's executor until `sttStreamStop`, so remote Session
  voice input cannot accidentally run on another node.
- **Session list** (`api.listSessions`) queries every pooled node in parallel,
  merges, refreshes the routing map, and tags each session with
  `execKey/execLabel/execMode/execIsHome`. Both App and Sidebar consume the
  merged list unchanged.
- **createSession(workingDir, backendId, sessionType, execKey?)** routes creation
  to the chosen node and records ownership; **getBackends(execKey?)** can fetch a
  specific node's backend list (the new-session model dropdown follows the picked
  node).

UI surfaces (config UX kept minimal — invisible to single-node users):
- `NewSessionDialog` shows an **执行节点 picker** only when `getExecutors()` has
  >1 entry (defaults to home).
- `Sidebar` shows a small 🌐 node badge **only on non-home sessions**.
- `ConnectionPanel` gains a **可分配执行节点** card (online dot + home tag +
  remove) and an "➕ 加入可分配执行节点" button in the relay device list to add the
  selected node to the roster without switching home.
- `getExecutors()` / `onExecStatus()` expose the live node list + status to the UI.

### Experimental realtime voice conversation

`fun_asr_stream.py` owns the native DashScope inference duplex connection. Await
`task-started` before accepting PCM16 frames; send binary audio directly and keep one
independent bounded WebSocket reader for partial/final results. Do not restore the
threaded Recognition SDK queue or mutate its global API settings. Stop flushes
`finish-task`, preserves final plus unfinished text, and bounds connection cleanup;
Flash refinement remains separate. Log frame/byte/event counts, not transcript content.
DashScope WebSockets default to **direct** (`proxy=None`): websockets ≥15 otherwise
reads the Windows/system proxy and adds ~4–5 s to the first handshake for the domestic
endpoint. `AGENT_WITH_U_DASHSCOPE_PROXY` overrides this (proxy URL, `auto`/`system`
for the old behavior, `direct`/`none` to disable fallback); a transport-level direct
failure retries once through the system proxy, while auth/protocol errors are never
retried.
Inactive ChatInput microphones never react to another stream's disconnect; one retry
without a text event is the limit. Frontend audio/events require the bound executor,
with no home fallback while disconnected. See `tests/test_stt_realtime.py` and
`frontend/tests/engine/stt-streaming.spec.ts` for pre-stop rendering regressions.

`SpeechDictation` stages ordinary microphone input in a narrow, nonmodal panel inside
the owning ChatPane's message area. Partials and stop/Flash results update that panel,
never the composer. Its scrollbar follows the latest text only while already at the
bottom. Explicit Apply appends once to the current draft, preserving intervening edits
and existing attachments; long speech uses the existing composer packing rules. Stop
finalization disables Apply. Collapse retains text; Discard clears only staged speech.
`useSpeechDictation` retains unapplied text in window memory by owner/executor/Session,
clears it on identity change, and stops capture when hidden or unmounted. Key the
component by that scope. Late start/stop callbacks never write a different Session;
one owned cleanup waits for pending startup/reconnect before releasing the microphone.
Staged speech is not persisted across window reloads. It never auto-sends a message.
Dictation capture uses the device's native AudioContext clock and the shared Worklet
resamples to 16 kHz PCM16; do not force a 16 kHz device context on Windows/WebView2.
The panel shows the actual microphone, permits switching it while stopped, and reports
local input level separately from recognition progress. A stale saved device ID may
fall back only on not-found/constraint errors, with a visible notice; permission failures
never retry another microphone. Backend diagnostics retain only PCM peak/RMS/counts.
Completely zero PCM must not call Flash refinement or claim a transcript. Synthetic
audio/isolated-package success does not prove a user's physical microphone works.

Ordinary chat panes expose a compact `RealtimeVoiceBar`: persistent browser mic
capture and client RMS/VAD feed Fun-ASR Realtime (Flash refinement is explicitly
disabled per turn). The entry is a persistent composer-toolbar button (not folded
into 更多/确认与提醒); activating it swaps the icon for the live phase/status chip.
A configurable wake phrase (default `小U`, including common
ASR homophones) gates only the first turn; a phrase plus command keeps the suffix,
then the conversation remains continuous until explicitly closed. End-of-turn
detection uses a 1.5s configurable base plus extra thinking time for incomplete,
filler or comma endings, exposes a live pause countdown, and always offers
`立即发送`. The transcript is sent to the Session's current LLM Backend, and
append-only `text_delta` frames go through an adaptive speech chunker (5–12 char
first phrase, larger later phrases, fenced code/URLs omitted).
The global 俺寻思 assistant intentionally does not use `RealtimeVoiceBar`; its mic
is speech-to-text only, leaving reply playback and wake-word behavior to ordinary
chat's explicit realtime-conversation control.
`ttsStreamSynthesize(sessionId, streamId, seq, ...)` accepts each Edge-TTS chunk
without blocking the WebSocket RPC loop; two backend workers synthesize in
parallel and push `ttsStreamAudio`, while the browser decodes and plays strictly
by `seq`. Realtime playback defaults to the local Web Speech engine to remove the
per-request Edge network handshake; users can select Edge quality mode, and a
Web-Speech failure automatically falls back to the executor-routed Edge path.
Realtime turns send a hidden `interactionMode=realtime-voice` constraint telling
the model not to narrate raw tool names, parameters, commands, logs or output, while
still allowing short user-facing stage results. `ToolAwareSpeechGate` holds only the
first prose briefly (up to the 900ms stability window); a `tool_start` flushes that
Agent prose without cancelling current/queued TTS, and later `text_delta` prose keeps
playing even while tools run. Only structured `tool_*` / `subagent_*` payloads remain
silent. The bar shows the active tool with a `工具静默` badge.
`ttsStreamCancel` plus client queue/source cleanup provides immediate barge-in.
Playback uses a 650ms echo guard, a louder five-frame interruption threshold and
a 380ms acoustic-tail quarantine; playback-period mic pre-roll is discarded rather
than injected into the new ASR stream, while thinking/tool-period pre-roll remains
available for real user interruption. Settings reuse
the existing STT API key and TTS voice/rate, with configurable wake phrase,
adaptive pause, realtime playback engine, RMS threshold, and interruption switch.

### Directory sync — sidebar file-tree view (`FileTreePanel`)

**Explicit single-file sync review.** After an explicit compare, `DirectorySyncReviewPanel`
and `useDirectorySyncReview` provide a separate local-copy/executor diff queue (not Git
diff or an editor). Scope includes owner, explicit executor, Session, authoritative
workspace revision, real local binding and Git policy; old baselines remain untrusted.
`sync_review.py` / `SyncReviewBridge` expose bounded `syncReviewCapabilities/Read/Check/Apply/Get`.
Review reads cap each side at 2 MiB, 20,000 lines and 64 Ki characters per line. A budgeted
worker produces real line mappings, with folding and windowed rendering. Only confirmed
whole-file raw bytes are transferred: both sides rechecked, target version checked again
at publication, no weak ordinary-sync fallback. Existing document atomics remain separate
from text encoding. Browser device-directory safe creation is unavailable; managed IDB
uses transactional revision/commitId, native Windows/Linux use protected file primitives.
Unknown receipts retain shared transfer exclusion; one bounded reconciliation, then explicit
read-only query, never write replay. Closing review is not cancellation. Current two-sided
equality is required for trusted baseline advancement. See `docs/directory-sync-review.md`
and `docs/directory-sync-review-verification.md` for actual limits and tested platforms.

The tree's "only different" filter, total difference count and review include
local-only and executor-only files (including empty files), as well as two-sided
content differences and conflicts. Missing manifests remain unknown, not empty.
Side-specific badges and explicit transfer confirmation remain unchanged. Path regex runs in a
deadline-terminated worker; the dialog uses the opaque theme panel color. Known
differences expose an explicit comparison action in ordinary preview. A bounded
window-memory cache restores tree/search/comparison and review preferences across
Session switches, keyed by owner/executor/Session/root/Chat-or-Engine. It retains no
file bodies, confirmations or Git-metadata consent; account changes clear it. Restored
comparisons remain timestamped historical evidence and never bypass current reads or
transfer version checks. Directory expansion alone also persists in bounded controller
localStorage, using the same view identity. Reload lazily reads only expanded branches
confirmed by current parent listings; collapsed ancestors retain child preferences without
reading them. Collapse-all clears this view's expansion. No file bodies, comparisons or
grants persist in this preference. Manual refresh invalidates the prior comparison but
preserves expansion choices. See the
same user guide for eviction/restart limits.

The old modal diff/pull/push dialog (`DirSyncPanel`, removed) was reworked into a
VSCode-explorer-style tree living in the **Sidebar** as a switchable view (a 💬/🗂
tab toggle in the sidebar header; `view: 'sessions' | 'files'`). `FileTreePanel`
shows a **single unified tree** of the focused session's working dir (Synology-Drive
style — one list, per-file status badge), not two separate 远端/本地 lists. For remote
sessions its visible nodes are the **union** of lazy-loaded remote directory entries
and a pre-indexed local manifest tree: local-only files/directories appear with a 💻
state and upload action, remote-only entries with ☁️ and download, while matching
paths merge into one node. Local-only files preview/edit from `LocalFs`; matching or
remote-only files preview/edit from the executor. App feeds
the Sidebar `activeWorkingDir/activeExecKey/activeExecLabel/activeExecMode` from the
focused session (all in the Sidebar memo comparator).

**Executor view/edit always act on the session's node** (preview via `syncReadFile`,
editing via versioned `workspaceDocument*`, routed by `execKey`). Explicitly opened
local copies use separate safe document adapters and never upload implicitly.

**Compact async layout.** FileTreePanel's default face is only a compact
identity/tool row plus the filename-search row; at desktop widths the tree starts within
80 CSS px. Full executor path/connection details, local-copy binding and comparison,
advanced sync, and Git actions are on-demand popovers. Refresh and More remain visible
without hover. A confirmed Git repository gets a compact summary; unknown/loading/error
states never look clean, while non-repositories have no disabled Git toolbar or repeated
“no Git” row. Directory/Git errors, offline state, conflicts, transfers and operation
receipts share a compact footer that preserves multiple independent issues and the
applicable transfer-cancel action. Opening or closing tools does not scan, compare,
transfer, write, or poll; Stash is read only when expanded and coalesces in-flight reads.
Initial directory reads may show skeleton rows, while refresh retains the prior tree on
failure (an error is not an empty directory). Narrow popovers stay bounded instead of
expanding the page. Regression coverage: `file-panel-layout.spec.ts` and
`session-engine-workbench.spec.ts` (desktop + narrow/mobile).

**Manual refresh, no idle polling.** The file panel mounts only when the expanded
Sidebar shows files. Directory/Git reads happen once on entry, on explicit refresh,
or after a user file/Git action; there is no Git interval or reconnect-triggered tree
reset. Concurrent directory/refresh requests coalesce. Refresh rereads only the root
and visibly expanded levels, invalidating collapsed cache entries for lazy reopening.
Transfers already update their affected manifests/directories, so completion never
triggers another full scan. The panel subscribes only to its workspace's progress
snapshot and is memoized against unrelated Sidebar updates. Unmounting aborts local
metadata scanning and prevents late operation callbacks from starting directory/Git
reads; submitted transfers themselves still continue. Cached re-entry restores the
directory state without repeating scans; Git retains its lightweight entry check. Tests count RPCs and local scans
across idle time, reconnects, transfers and hidden/collapsed panels.

**Local/Relay responsiveness.** `listDirectory`, `gitDetect` and `gitStatus` run off the
WebSocket event loop (16 in flight per connection). A bounded FIFO of 64 waiting
ordinary requests retains their write/directory-read barriers, while the receiver
continues accepting explicitly allowlisted observations. Ping, Session metadata/list
and workbench capabilities use a separate 16-request pool; content hydration, release
status and existing independent collaboration/catalog calls use another bounded pool.
Overflow is an explicit unexecuted error, never an implicit write retry. Each request
binds owner/client ContextVars and passes normal authorization; disconnect cancels
pending replies and discards unstarted queued writes. Cold Session view reads coalesce
off-loop and recheck ownership/deletion/newer active state before installing results.
Workbench capability checks use Session metadata, not transcript loading; frontend
consumers share only in-flight reads and individually recheck identity (no cached grants).
Kit inventory discovery runs off-loop and reuses unchanged file revisions. Publishing
ledger/log/progress I/O runs in ordered workers; cancelling a waiter does not release
its write ordering before disk completion. Accepted publish jobs are handed to their
owner task even if the request disconnects during commit. Kit progress reads only its
job, without repeated account probes. Approval, artifact hash, public-manifest and
retention checks remain required. Isolated tests: `test_remote_responsiveness.py`,
`test_file_panel_performance.py`, `test_release_center.py`; not a production load proof.
Ordinary scandir entries reuse the resolved parent,
while symlinks and Windows junction/reparse points still resolve and validate containment.
The tree requests lightweight Git detection and a single NUL-delimited porcelain-v2
status scan, without diff/numstat or optional index writes. Legacy full Git APIs retain
their defaults; old nodes lacking the options fall back only on a signature error.
Git's pending request never holds the directory refresh lock. Parent Git badges are
indexed once per status snapshot, and single-source children reuse their sorted list.
This is on-demand refresh, not a new watcher or a content/hash scan. Tests:
`test_file_panel_performance.py`, `file-tree-git.test.cjs`, `file-panel-layout.spec.ts`.

**Local vs remote session** (`execMode`): a **local session** (`execMode!=='relay'`,
runs on 本机) shows a plain working-dir tree — no cloud, no copy dir, click to view/edit
the real files directly. A **remote session** (`execMode==='relay'`) marks every file
☁️ **cloud** by default (content lives on the executor node, fetched on demand); an
optional **本机副本** (opened from `本机副本与同步`, File-System-Access/Tauri `LocalFs`) enables
offline download + diff + two-way sync. The binding is persisted **per session**
(`pickLocalDir` / `restoreLocalDir` receive a session binding key), and the remote
file view exposes binding/change controls on demand, so a copy directory can be assigned
or changed after session creation without changing the remote working directory.
Per-file status (`statusOf`) = `cloud` (not
downloaded) / `local` (downloaded, presence-only) / `synced` ✓ / `differs` ± / `conflict`
⚠ (the last two need `🔍 比对`, which loads `syncManifest` hashes + three-way `baseline`).
Hover actions: 👁 preview/edit, ⬇ download-to-local, ⬆ upload-local-changes (folders
recurse; a successful transfer `bumpBaseline`s + re-scans). File icon itself is ☁️ for
cloud, 📄 once local.

**File multi-selection covers both sides.** Checkbox, Shift, marquee and select-all
include local Session files and local-copy-only entries. With a copy bound, batch
deletion has separate executor/local-copy actions; the confirmation freezes the side,
root, entry types and binding. Local-copy deletion works while the executor is offline
and never falls back to an executor RPC. Preserve the other side, stop on first failure,
retain failed/unattempted selection and never retry automatically. `LocalFs.deleteEntry`
handles explicit local file/directory deletion; Tauri uses `local_delete.rs`, browser
handles enforce entry types, and managed copies delete within one IndexedDB transaction.
Tests use temporary directories and isolated browser storage, never real workspaces.

**Lazy browsing (nothing heavy / no transfer until you click).** Folders load
their direct children only on expand — remote via `api.listDirectory(rel,
workingDir, execKey)`, local via `LocalFs.listDir(rel)` (browser: native one-level
`handle.entries()`; Tauri: derived from a cached full `scan`). These return
names/sizes only — no hashing, no file-content transfer — so huge working dirs open
instantly. Actual file **content** moves only on an explicit per-node ⬆ push /
⬇ pull click; the tree never auto-syncs.

**Diff / conflict highlighting is an explicit action** (`🔍 比对`, not on open):
`runCompare` loads both manifests (`localFs.scan` + `syncManifest`, hashes only
— still no content transfer) and runs `computeStatus` (three-way vs `dirSync`'s
`loadBaseline`/`saveBaseline`): each file is `synced` / `differs` / `conflict` (both
sides changed vs baseline) / `local-only` / `remote-only`; non-synced nodes get a
colored dot + name color, folders aggregate to the worst descendant, and the top bar
counts `冲突/不同/仅本地/仅远端` (`✕` exits compare). A successful push/pull folds the
transferred files into the baseline (`bumpBaseline`) so they flip to `synced`.
Folder push/pull gathers its file list from the manifest (compare on) or by walking
`listDirectory`/`listDir` (compare off).

**Comparison scan scope.** The sync popover's “扫描范围” saves root-relative literal
include prefixes and a bounded gitignore-like exclusion subset in device-local,
owner/executor/Session/workdir/view-scoped settings. A trailing slash bounds a directory;
`config` is a filename/path prefix. `*`, `?`, segment `**`, anchored paths, directory-only
rules, comments and ordered `!` exceptions are supported, but excluded parents must be
re-included before children. Defaults/`.git` guards remain authoritative. Python,
Tauri and browser FSA prune before recursive traversal and hashing; managed IndexedDB
uses prefix key ranges and never loads excluded records. Nonempty rules require the
new `syncScopedManifest` / `dir_sync_scan_scoped` endpoints and an exact rules echo;
old endpoints must never silently perform a full scan. Rule edits invalidate compare
generations, snapshots and scoped review baselines; saving does not scan/transfer.
Out-of-scope files are unknown, not missing. Full legacy DirSyncSession remains
unchanged; scoped comparison directory transfers use their explicit displayed count.
Shared matcher fixtures and pruning tests live in `test_sync_scan_rules.py`,
`sync-scan-rules.test.cjs`, Rust `sync_scan` tests and `directory-sync-review.spec.ts`.

**Preview & layout.** Clicking a file (or its 👁 hover action / double-click) opens a
centered preview overlay. Text/images use `syncReadFile`/`LocalFs.readFile` (remote
respects the `tooLarge` flag) and text is capped at 200KB. Larger rich formats are read
in 512KiB chunks (`syncReadChunk`/`LocalFs.readChunk`) with a visible percentage and a
bounded preview cap (PDF 64MiB; ZIP/XML documents 32MiB), so there is no oversized WS
frame. **PDF** uses a locally bundled PDF.js worker with offline CMaps, standard fonts
and the worker's bundled image decoders; it renders one page at a time with paging/zoom to bound memory.
**DOCX** uses lazy-loaded `docx-preview` (no Office/LibreOffice process) and falls back
automatically to the stdlib OOXML semantic parser if layout rendering fails. **Draw.io**
uses the official pinned `viewer-static.min.js` in a network-blocked sandboxed iframe,
with a manual switch to the existing simplified SVG parser. The app parses Draw.io
`<diagram id/name>` metadata itself, so both modes share an explicit Sheet tab row;
both support zoom/fit/1:1 and left-button pan (plus wheel zoom), while the compatibility
SVG uses a bounded transform canvas instead of a clipped `<img>`. The whole preview
overlay has a viewport-maximize/restore toggle (Escape restores before closing).
**XLSX/XLSM/PPTX** retain
the deterministic structured table/slide preview; legacy `.doc/.xls/.ppt` report that
conversion is unsupported rather than requiring a heavyweight office suite. All rich
engines are lazy chunks; PDF.js build assets are copied from the locked npm package by
`scripts/copy-preview-assets.mjs`, while the Draw.io viewer is vendored at a fixed commit.

**HTML/HTM** has a lazy `HtmlPreview` browser-rendered mode plus source view. Resources
are read through the original `syncFileStat`/`syncReadChunk` executor route or the
explicit local-copy `LocalFs`, never through controller-relative HTTP URLs. A virtual
workspace base resolves CSS imports/URLs, images/fonts, scripts and literal ES module
dependencies; a lexer + import map preserves module cycles. The actual node/path is
visible and clickable. In-workspace links reopen the linked file on that same source;
anchors scroll within the frame. Source toggling hides rather than remounts the frame.
Page scripts require an explicit per-preview trust click. The opaque-origin iframe has
no same-origin, top-navigation, popup or form privileges; its narrow, window/channel-bound
message bridge supports only bounded static reads, navigation and diagnostics. It
exposes no app RPCs or auth data. External networking and hidden/key paths are blocked.
Limits are 8 MiB/file, 32 MiB of distinct assets and 128 files; the bundle/read cache is
discarded on close/navigation. No directory polling, server startup or HTTP proxy is
introduced. CDN/API/login/XHR and server-routed sites require a real running service;
this is deliberately a static preview, not a claim of arbitrary browser compatibility.
The built-in ManualPanel also includes searchable, expandable Relay onboarding commands
and explains which machine, deviceId, users file and token role each step uses.

For ordinary files, **code** is syntax-highlighted with `highlight.js` (ext→lang via
`LANG_ALIAS`, else `highlightAuto`) into `.md-pre/.hljs` (globally themed); **markdown**
(`.md/.markdown/.mdx`) renders through `markdownToHtml` (marked) with a 👁 预览 / `</>` 源码
toggle; **images** show as a `data:` URL. Text files are also **editable** in place: an
✏️ 编辑 toggle swaps the viewer for a **CodeMirror 6 editor** (`CodeEditor.tsx`) with line
numbers, bracket matching, undo/search and per-extension syntax highlighting (`langFor`
maps ext → a `@codemirror/lang-*`), oneDark in dark themes (chosen via `isDarkTheme()`).
Tab indents, Ctrl/⌘+S saves, a ● dirty indicator + close-guard protect unsaved changes;
💾 保存 now uses `DocumentStore` plus full, versioned `WorkspaceDocuments` or the
selected `LocalDocuments` adapter; it never falls back to unversioned transfer writes.
Conflicts preserve baseline/disk/draft for explicit merge, unknown results only reconcile,
and later edits stay dirty. IndexedDB draft persistence is bounded and owner/window-scoped;
the file-tree “本设备草稿” entry supports offline read-only recovery/export/cleanup without
rebinding an old executor identity. See `docs/engine-document-contract.md` for tested
platform boundaries. Windows and Linux native document cores are tested directly; Linux
requires `/proc/self/fd` and `FS_IOC_GETVERSION` (verified on WSL2/ext4), refusing safe editing
when object identity cannot be proven. The headless Cargo harness compiles the production
core, not a substitute; it does not verify Tauri window IPC or other POSIX platforms.
Explicit file transfers retain their original APIs. Checked uploads send
`syncTransferCommit` through window ownership admission and include the current lease;
status reads stay available during handoff. After a failed submit, a `preview` plan
is closed through Cancel before releasing the transfer, fencing a queued late commit.
`committing` remains active; unavailable receipts retain the actual failure reason.
Confirmation closes the preview while progress continues in the transfer center.
Transport regressions exercise the real frontend request envelope and backend dispatcher.
**CodeMirror is `React.lazy`-loaded** (`lazy(() => import('./CodeEditor'))`
+ `Suspense`) so it + its language packs land in a separate ~360KB-gzip chunk fetched
only on first edit — the main bundle is unchanged (chose this over Monaco, which is ~1MB+
gzip plus workers). Section headers stay minimal for the narrow
sidebar — the working-dir path / node label is the header `title` tooltip only (not
inline), with hover-revealed ↻ refresh / ⊟ collapse-all icons and a persistent
row-selection highlight.

**Sidebar width is drag-resizable** (`App` `sidebarWidth`, persisted at
`localStorage['awu.sidebarWidth']`, clamped 200–640; a 4px col-resize handle sits
between Sidebar and the main column, desktop + expanded only). `Sidebar` takes a
`width` prop (in its memo comparator) applied to the expanded root.

### Session collaboration and input workflows

`SessionCollaborationBridge` owns owner/executor-scoped SQLite records and CAS request receipts;
Session JSON stores optional parent/relation/workspace IDs and default-off follow-up settings.
Unknown requests are queried, never automatically replayed. Names are not IDs. Preserve existing
Session fields and never propagate native thread IDs, Kit grants, workspace leases or hidden thinking.

`session_roles.py` / `role_reviews.py` freeze role revisions and bounded visible snapshots. Each
role run uses `_role_review_runtime_state`, separate from `SyncReviewBridge._review_jobs()`;
regression fixtures compose both real mixins so their registries cannot shadow each other.
Completed answers expose a direct review action. The composer previews the chosen answer and
keeps that target fixed when the main conversation advances. Advanced context/summary options
are collapsed; preparation errors show the batch cause and an explicit new-selection action.
Role history is a reading view with its own empty state and a return-to-source action, never an
ordinary chat empty prompt. Review details use the solid theme surface even with wallpaper.
The composer keeps a single-line toolbar for attachments, expanded editing, model settings
and 更多. Role tools, screenshot, text packing, suggestions and approval/reminder settings live
in that opaque, grouped menu. “转为文本附件” explains selected-text/full-draft packing and restore.
WorkflowOverflowContext moves idle triggers only; controllers, subscriptions and portal panels
stay mounted. Pending questions, errors, Kit waits and active voice remain directly visible.
Child settings replace the menu and return keyboard focus to 更多 when their trigger is hidden.
The composer keeps review history under “更多 → 评议记录”. Only active/unknown batches and
newly received results get an inline toolbar reminder; reading or dismissing a finished result
clears its reminder without changing the report. Restored historical disagreements are not alerts.
An empty paused sequence queue is hidden. Queued/running tasks retain compact state and pause/resume
controls; queue read failures remain visible. Hiding the panel never changes executor scheduling.
Each source/role binding has a separate Session/output directory. Same-role calls serialize; at most
three calls per node and eight roles per batch. Native restricted calls must prove native context
identity; unsupported routes use text-only history without tools. Working-directory separation is
not an OS sandbox. Reports retain disagreements, unknowns, failed/raw output and self-rated confidence;
counts are deterministic and never majority acceptance. `#` launches only selected reviewers;
`@` inserts immutable report/claim excerpts at the cursor. `reviewReferenceLookup` reads exact IDs
and revisions on demand; an inaccessible source never resolves to a same-name replacement.

`role_review_output.py` streams visible reviewer text through `reviewUpdated` progress events;
native `text_only` adapters expose actual partial messages separately from the single final result.
Hidden reasoning stays excluded. Text pushes are coalesced to 2 Hz, with bounded 24K current text,
two prior query rounds and 24 milestones; durable checkpoints are at most every two seconds.
`ReviewProgressPanel` exposes expandable output and query activity, retaining received text offline.
Progress never reloads the full report per token; reconnect only checks the original task.
Quote validation accepts Markdown emphasis differences while preserving literal code, wording,
source IDs and evidence constraints. `reviewRevalidate` explicitly parses saved invalid output
against its frozen snapshot, retaining the artifact/old validation and never calling a model.

`task_git.py` / `task_workspaces.py` create unique managed branches/worktrees using fixed argv and
private-index selected-path snapshots. Committed sources keep their index/HEAD/files unchanged. Credentials,
links, external objects, oversized files and unsupported repositories are rejected.
Inspection checks repository identity before local filter configuration. Missing Git remains a
prerequisite; non-Git folders and unborn repositories expose a read-only initialization plan.
`task_git_initialization.py` uses temporary Git metadata to honor ignore rules without changing
the source during inspection. The explicit create action freezes `initializeRepository` and
the file/index scope, reserves the source, establishes its first commit, then creates the copy.
New repositories use `main`; unborn ones keep their branch and selected staged versions, with
working edits and unselected staged files retained. Existing .git damage is never reinitialized.
Late failures retain created metadata/baselines and receipts; no rollback or automatic replay.
Other inspection failures retain technical details on demand and never suggest Git initialization
as a generic fix for permissions or repository errors.
Git metadata checks use bounded `scandir` with no-follow entry attributes and directory-boundary
ancestor checks; never re-walk all ancestors per loose object. Overlapping common/git directories
are scanned once per check. The 20000-entry and 8-second guards remain, with distinct diagnostic
messages; unreadable entries fail closed. No persistent scan cache or automatic Git GC/cleanup.
Managed Git readers require the exact registered root/common-dir/repository identity. Task creation
and initial model start are separate. Sidebar main-Session context menus create branch copies;
child menus merge to their recorded parent through the existing frozen-plan flow. The server
creates an ordinary Session for each branch copy: chat, abilities and runtime settings share
the normal Session UI. Sidebar families start collapsed; selecting a child from another entry
reveals its parent. A create dialog opens the child only on its own ready receipt, never on
acceptance, historical reads or a late result after closing; opening does not start a model.
The server rejects child/integration/review derivation at preview and execution. Only two tree levels are
displayed, including legacy nested records; favorites keep families together and search retains
ancestors. Integration Sessions belong under the target's main Session, never a third level.
Their verified `mergeLink` is an ephemeral list projection, not a persisted Session relation.
`projectTaskSessions` hides linked integration rows from ordinary copies; active/pinned rows,
search results and missing/orphan links remain reachable. They never count as ordinary copies.
Source/target entries show concrete merge states and open the exact operation. `mergeAttention`
uses the newest created record per origin and Session pair (both directions) for ordinary reminders;
running, applying and unknown records remain visible regardless of newer history. Missing timestamps
never imply an ordering. Failed/finished history stays readable without becoming a permanent pending
badge; this display rule never cancels or settles operations. `projectMergeUpdated` refreshes the
Sidebar through its existing debounce. Main Sessions with branches expose “分支与合并”
inside “检查分支状态”. Child menus retain “合并到主 Session”, and integration chat exposes
“返回合并记录”. Cross-node project send/return entries require the explicit
`experimentalProjectTransfers` app preference, which defaults to false.
New copy forms use `inheritSource=true` and `snapshotMode=current`: explicit allowlisted runtime
and ability preferences are deep-copied and frozen, with ordinary permission shown in the plan.
Creation uses a compact new-conversation form with automatic directory/branch allocation,
visible runtime/ordinary permission controls and a fixed primary create action. One click freezes
the plan and submits its fingerprint; an optional preview remains under expanded settings.
Skills, constraints and file inventories stay collapsed unless file blockers need attention.
Only that open creation flow's ready receipt opens the child; closing even during planning revokes
navigation intent. Unknown replies retain status checking without duplicate creation or model start.
Current tracked changes/deletions and untracked project files become the private-index baseline;
blocked files fail the full snapshot rather than disappearing. Ignored project `.agents/skills`,
`.claude/skills`, `.qwen/skills` files are separately copied with bounded inventories and hashes,
never hardlinked or force-added to Git. Other ignored files are excluded and disclosed. No native
thread/history, queue, schedule or transient grant is inherited. Old requests lacking these fields
retain selected-path/default-permission behavior; old nodes without copy defaults are unsupported
in the new form. `SessionStore` must round-trip `maxContinuations` along with the other preferences.
Archive retains resources; cleanup is separate, only for a verified idle clean merged owned task.
Unsubmitted previews expose “移除预览”: `taskWorkspaceDiscardPreview` binds the plan fingerprint,
checks ownership and preview-only state, and saves a discarded tombstone without Git/filesystem
deletion. Ordinary workspace pagination excludes these tombstones; exact status/receipts remain
readable and the old plan cannot create a Session. Lost replies only trigger explicit status reads.
Unknown cleanup retains its reservation; closing tabs never deletes outputs.
The copy tab shows one full-width record, defaulting to the server's latest updated workspace;
there is no history sidebar or load-more list. A specific workspace entry stays bound to that ID.
Editing, confirmation, creation and unknown outcomes retain the current record until resolved.
Removing a preview reveals the latest remaining record; history stays in the store, never deleted
by this presentation rule. Reopening refreshes the summary without loading all historic details.

`project_merges.py` prepares frozen commits in a separate integration worktree and creates a real
integration Session. Conflict repair starts only explicitly. Actual clean Git/ancestry verification
is separate from project test acceptance. Applying requires the frozen candidate and only ff-only
merge; never hard-reset, auto-stash, push or auto-clean. The controlled `awu_workspace` merge actions
reuse this service and retain independent plan approvals (`allow_skip=False`); a chat sentence or
Kit grant cannot approve a cross-Session merge. Real IDs are discovered and ambiguous names returned.

`project_merge_workflow.py` adds `mergeWorkflow=1`, bounded related `projectMergeOperations` and
read-only `projectMergeInspect` (`merge_operations` / `merge_inspect` in the controlled chat tool).
Scope is owner/executor plus actual origin/source/target/integration IDs, not titles. Related main
or integration Sessions can inspect, but `_merge_row` still rejects writes from a different origin.
`useProjectMergeWorkflow` restores the unique unfinished operation or asks for explicit selection;
opening never creates a preview. User/executor/Session selection and unknown request intents survive
closing; no grants are stored. Checks coalesce in flight, ignore stale revisions and duplicate events,
and only auto-Verify a visible, online candidate/conflict with an actually idle clean integration.
In-flight inspection absorbs events already covered by its returned revision; explicit refresh still
requests a fresh read. Stable known records skip redundant origin Status calls, while running/unknown
records and unresolved intents retain original-origin recovery. Workspace inspection reads at most
three sides concurrently, preserving all metadata, ownership and post-read identity checks. The UI
shows history summaries during loading and disables write actions until a fresh inspection succeeds;
explicit read-only Verify remains available. No persistent safety-result cache is introduced.
Preparation completion, confirmed turn exit and return trigger bounded reads, never polling, Start
or Apply. Inspect itself does not reconcile unknown apply receipts; original-origin Status retains
that authority. Two independent plan confirmations remain in the continuous panel.
`mergeRepair=1` adds managed repair within that same B → A request. `project_merge_repair.py`
keeps Start acceptance separate from saved repair progress; duplicate request IDs never replay,
and explicit new attempts require an idle known workspace. The owned chat completion callback
verifies the actual Git candidate even when the panel is closed. Failed/incomplete repairs retain
their work; unknown native exits block another start. Repair does not Apply or claim test success.
`projectMergeRepairRead` returns at most 20 recent visible messages / 48k characters and the current
permission plan after checking the exact integration association. `ProjectMergeRepair` renders
bounded stream text, original-ID approvals and native questions within the original request,
with no chat auto-continue or automatic model call. Only the origin gets interactive controls;
legacy nodes keep their recovery entry. Stream deltas do not repeat Git inspection. Hidden views
unsubscribe; reopening or reconnecting only reads. Advanced integration history remains available.
`NotificationCenter` lives once outside ChatPane/LOOP/engine lifetimes. Its bell renders at
the right edge of the focused composer toolbar and falls back to the topbar without a composer.
Bulk reads use the visible Session filter and each executor's displayed snapshot boundary.
Its `useNotifications` controller reads node-level summaries with at most two concurrent requests,
coalesces invalidations and restores from the executor; it never polls all Sessions or mounts logs
in the background. `notification_store.py` adds owner/executor-scoped SQLite projections and
attention/seen revisions. Read is not resolved or authorized. Merge/interaction projections share
their source transaction; Kit projections follow a successful JSON save and use persisted semantic
versions. Progress-only saves skip notification I/O. Recovery pages records and changed Kit files
in batches of 20, persists checkpoints, marks missing sources unavailable and lost native waits
interrupted/unknown. Incomplete coverage is visible and explicit refresh can reconcile it.
Targets retain exact origin/operation/run/step/interaction/request IDs. The global host checks
Session metadata on the original executor before opening the original UI; Kit notification views
disable automatic client-step claiming. Viewing, marking read, old preferences and receipt links
do not grant permissions or replay writes. Existing merge confirmations remain independent.
Repair attempts persist real start/end/duration fields and paged history by request ID. Use the
owned monotonic clock through candidate verification, never merge updatedAt or UI mount time.
Unknown exit has no fabricated end; legacy timing stays missing. `RepairElapsed` ticks locally
only for a visible verified-live snapshot and freezes on disconnect/completion. `RepairLog`
keeps opaque black/green, independent bottom-follow, reading anchors and a return-to-latest action.
Notification tests use temporary sources/fake APIs and blocked production connections; screenshots
under `.qa/engine-browser/notification-*` are isolated fixtures, not production acceptance.
Diagnostics distinguish source/target/integration disk paths, index/worktree/untracked state,
unsaved buffers, activity and unknown details. Buffer paths are bounded and capability-gated;
other owners' buffer paths remain hidden. File navigation revalidates the executor and workspace.
The merge panel leads with the current blocker and concrete recovery buttons, never a fixed
four-step slogan. Dirty file lists start collapsed. The change count describes committed
differences, not uncommitted files. Explicit re-preview preserves the source/target IDs and
creates only a new plan; related origins and unknown outcomes cannot use it to bypass guards.
Branch dialogs use the opaque `--theme-panel-solid` surface even with wallpaper enabled.
Completed merges show one result card and one continuation action. Current workspace diagnostics
do not turn a completed receipt into an unresolved merge. Compact Git/test states remain visible;
full plans, paths, evidence and final receipts expand under “变更与验证详情”, with history separate.
The card's refresh icon retains the accessible name “核对原操作”.
The dialog keeps its entry Session title/role visible while explicit navigation to a branch
adds “正在操作” and a return-to-entry action. Diagnostics name the actual branch, not just
source/target. Capable nodes are inspected first to establish the authoritative origin;
local intents cannot authorize Status/receipt recovery for a related Session. Successful
reads clear read errors without discarding write intents or other operation feedback.
The merge-request header names both source and target branches. Overview and changed-file views
share the same operation; switching views performs no new read or write. File actions open the exact
source/target workspace, not a claim of a frozen diff. Prepare and Apply retain separate confirmations.
Current branch relationships use `branchStatus=1` and `projectBranchStatus`: paged ordinary task
members, current Git ahead/behind and dirty/busy state, without commit-log reads. The Sidebar has
no resident status or background status reads. Only a main Session's context-menu action
“检查分支状态” mounts `SessionBranchStatusDialog`; opening and explicit recheck read once.
`useSessionBranchStatus` checks complete membership and a consistent main tip across pages,
never derives latest from historical receipts, and rejects unknown/offline/busy global success.
In-flight reads remain capped at two across remounts; old owner/node/closed-window results are
ignored. Relevant events and disconnect invalidate results but do not schedule reads; focus,
reconnect and elapsed time never refresh automatically. The window shows the checked time,
full names/branches/statuses and keyboard close/focus handling. Managed writes and confirmed
chat exit still emit `branch_changed` after the actual boundary. Checking never creates a merge
plan or executes a write; external Git changes are found by the next explicit check.
Successful receipts are historical: their old target HEAD/file count/test evidence cannot assert
that the current branch is synchronized. `workflow.comparison` reads current immutable tips with
bounded Git counts and rechecks repository/HEAD/branch before returning; unknown remains unknown.
The branch's new commits lead to “预览本轮合并到主干”; main-only commits lead to sync-back, preserving
explicit preview plus independent Prepare/Apply. No open/read automatically previews or merges.
Live Session titles are a separate display projection (`sides.title` / `displayTitle`), refreshed
on rename; frozen names, plan fingerprint and receipts remain unchanged. Graph tip labels retain
the distinct title suffix such as Bravo/Charlie rather than truncating their shared prefix.
Git verification and project tests have separate displays. Only bounded executor evidence with
candidate, result, time and log reference is displayed; absent evidence is unknown, changed/dirty
candidates make old evidence stale. No test runner or chat-text acceptance inference is added.
Legacy nodes keep original-origin history and explicit checks, without related-query fallback writes.
Branch copies offer “同步主干到此分支” after merging and before the next round. The original
copy remains the origin, with its registered parent as source and itself as target. Preview
recognizes `direction=sync_main`; an ancestor copy uses fast-forward preparation rather than
manufacturing another merge commit. Diverged histories use the same isolated merge, independent
Prepare/Apply confirmations, identity rechecks and target reservation. Main merge and sync have
separate receipts; a failed sync cannot undo a successful main merge. History includes both
directions. Never auto-sync other active copies, push, rebase, reset or stash.
`project_branch_graph.py` provides `branchGraph=1` and a read-only Session-scoped snapshot of
the main Session plus up to 15 ordinary copies, prioritizing the current copy. Branch reads and final
tip rechecks use at most four workers under the same deadline; metadata checks remain complete.
The “分支” view leads with named branch rows and the selected branch's commits, then “查看合并请求”
without submitting a preview. Commit labels show every branch proven to contain the commit via the
bounded parent graph, including shared tips; absence is not proof of exclusion beyond that range.
The horizontal DAG is optional and computed only when expanded. Counts use immutable tips;
changed HEAD/branch reads fail, unavailable branches stay unknown. Reads retain the last same-identity
snapshot during refresh, disclose stale/loading/error states and omitted branches/ancestry, and load
80 (explicitly up to 200) commits. Commit details/diffs remain lazy. No polling, fetch or node fallback.
Graph shape and text-conflict checks are not proof of functional compatibility.
Run merge regressions with `python scripts/test_merge_workflow_isolated.py`: short private TEMP,
APPDATA and DATA_ROOT plus disabled user/system Git config; restore cwd before cleaning that root.

`project_write_gate.py` shares target reservations with chat/LOOP/queue dispatch, engineering writes,
terminals and file/Git operations. It probes online windows, freezes clean document buffers and refuses
dirty/offline-unknown buffers or active/unknown native exits. Durable gates survive restart; owned Git
workers outlive request waiters. Status checks actual final OID and confirmed exit before reconciliation,
without replay. After application/reconnect, old buffers require an explicit reload. External writers
remain outside AWU's process authority; pre/post Git checks are not full-machine isolation.

Project buffer freeze/release frames are connection-specific handshakes, processed before local/Relay
broadcast deduplication. Each live original connection replies on itself; stale/offline connections
cannot use another path or a mock reply. Pre-Git buffer probe timeouts report missing replies explicitly.
Verify may recover a failed apply's existing candidate only with a durable failed receipt, no active job
or persistent gate, and unchanged source/target fingerprints. Unknown exits remain blocked; recovery
retains the failed request receipt and never applies without a new independent confirmation.

`composerDrafts` / `ComposerEditor` share main text, ordered blocks, references, selection and undo.
The expanded editor uses solid document surfaces with edit/split/preview modes; narrow windows
use edit/preview, and the block navigator appears only when attachments exist. Mode switches keep
the CodeMirror instance and shared draft alive. `ComposerPreview` renders Markdown without executing
raw HTML or fetching embedded resources; formatting tools edit the original text, never a second draft.
Accepted unchanged revisions clear the old draft; late replies never clear newer edits. Handoff is a
whitelist without authorization. IME and open selectors precede Tab suggestions and send shortcuts.
`followup_suggestions.py` uses bounded isolated `text_only`, no native tools/main-thread resume,
and separate usage; disabled/history/error/duplicate completions do not call a model. Pending native
questions, drafts, attachments and menus suppress stale suggestions. Tab edits only, never sends.
`followupSuggestionsConfig` persists a Session-local Backend/model/reasoning choice and a bounded
30/60/120-second deadline (including native startup). Empty routing follows the completed main turn;
an explicit suggestion route never inherits its reasoning override or mutates the main Backend.
Settings reads/saves never generate suggestions. A route change invalidates the pending helper;
deleted/disabled/unsupported routes fail visibly without fallback or automatic retry. Text-only API
and Claude adapters honor the per-call model override. Version-1 nodes keep the Boolean toggle;
version-2 model settings are only shown as saved after a matching settings response.

Typed `UserInteraction` records correlate original native requests and answers, including multiple
pending questions, timeout/unknown/reconnect and non-secret drafts. The capability matrix is in
`docs/native-user-interactions.md`: no invented Qwen/Harness/legacy-exec answer channel. Skip uses
proven native semantics, never a recommended option; old Boolean approvals retain compatibility.
Kit opt-in freezes at send; message/run receipts and reminder preferences are not new authorization.

DSH may run multiple native turns for one AWU submission through its goal/inbox continuation.
`deepseek_harness_turn.py` matches monotonic root `turn/start`/`turn/end` identities and retains
failures across continuations. `session/wait` uses the remaining 30-minute call budget, with no
separate 120-second cutoff after the first idle. Success still requires native root/descendant
quiescence, a completed final turn and confirmed owned-process exit. Never replay a prompt or
remove activity guards to recover a timed-out turn. Tests use fake runtimes and real rc.3 with
loopback-only models and temporary homes; they do not resume production Sessions.
If a projection failure/cancellation returns before the owning worker exits, retire its Backend
cache entry on task completion only after confirmed exit, comparing object identity. Submission
also retires already settled legacy entries; running/unknown records and replacement workers
remain protected. Projection diagnostics log bounded protocol shape and allowlisted local sites,
never exception strings/frame contents. Tool argument fragments use the shared `inputDelta` field.
Worker delivery uses a 128-item thread-safe queue and loop wakeups, never a per-event
loop scheduling acknowledgement. A busy loop with free capacity is not backpressure.
Only actual capacity waits time out; stop interrupts them and no late put coroutine survives.
Drain accepted events before terminal success, preserve owned-exit guards, and yield while
draining. Capacity-failure diagnostics contain only pending count, capacity and wait budget.
Regression coverage includes a 2.2-second loop stall, bounded backlog recovery/cancellation,
and a real rc.3 tool/final-response turn using an isolated home and loopback model.
DSH rc.3 compaction re-emits historical surface messages with a new seq and `surfaceOp` replace.
Validate backward ranges and source references, then exclude replacements from chat output/tool
completion and usage accounting. They may arrive before the first model request and reference
calls from prior invocations; do not demand a current call or erase the original visible output.
Ordinary unmatched results and malformed replacements still fail. Regression fixtures contain no
user history; an isolated state-copy diagnosis uses loopback-only models with all tools disabled.

The image-aware model bridge passes all native call controls to `prepareCall` and dispatches its
resolved defaults, including auxiliary compaction calls. Preserve the original frozen Agent request
when configs match; never mutate it or silently omit temperature/stop. Model failures use the mounted
runtime's `LlmError` constructor (not a bundled duplicate) with allowlisted code/HTTP status only.
No provider text, request IDs, causes or retry/offload directives escape. Throwing preserves the
no-replay boundary; `IMAGE_OFFLOAD_REQUIRED` stays refused. Native regressions use synthetic image
history, actual compaction and loopback HTTP failures, with no production Session resume.

Validation uses fake Backends, temporary users/repos and isolated browser fixtures. The native smoke
script checks installed CLI startup and Codex initialization only, without production models or Sessions.
User workflow, defaults and limitations: `docs/session-collaboration-workflows.md`.
