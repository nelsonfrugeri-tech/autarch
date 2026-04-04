import type { ToolUseBlock } from '@bike-shop-ai/sdk/resources';
import { getRemoteSessionUrl } from '../../constants/product.js';
import { OUTPUT_FILE_TAG, REMOTE_REVIEW_PROGRESS_TAG, REMOTE_REVIEW_TAG, STATUS_TAG, SUMMARY_TAG, TASK_ID_TAG, TASK_NOTIFICATION_TAG, TASK_TYPE_TAG, TOOL_USE_ID_TAG, ULTRAPLAN_TAG } from '../../constants/xml.js';
import type { SDKAssistantMessage, SDKMessage } from '../../entrypoints/agentSdkTypes.js';
import type { SetAppState, Task, TaskContext, TaskStateBase } from '../../Task.js';
import { createTaskStateBase, generateTaskId } from '../../Task.js';
import { TodoWriteTool } from '../../tools/TodoWriteTool/TodoWriteTool.js';
import { type BackgroundRemoteSessionPrecondition, checkBackgroundRemoteSessionEligibility } from '../../utils/background/remote/remoteSession.js';
import { logForDebugging } from '../../utils/debug.js';
import { logError } from '../../utils/log.js';
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js';
import { extractTag, extractTextContent } from '../../utils/messages.js';
import { emitTaskTerminatedSdk } from '../../utils/sdkEventQueue.js';
import { deleteRemoteAgentMetadata, listRemoteAgentMetadata, type RemoteAgentMetadata, writeRemoteAgentMetadata } from '../../utils/sessionStorage.js';
import { jsonStringify } from '../../utils/slowOperations.js';
import { appendTaskOutput, evictTaskOutput, getTaskOutputPath, initTaskOutput } from '../../utils/task/diskOutput.js';
import { registerTask, updateTaskState } from '../../utils/task/framework.js';
import { fetchSession } from '../../utils/teleport/api.js';
import { archiveRemoteSession, pollRemoteSessionEvents } from '../../utils/teleport.js';
import type { TodoList } from '../../utils/todo/types.js';
import type { UltraplanPhase } from '../../utils/ultraplan/ccrSession.js';
export type RemoteAgentTaskState = TaskStateBase & {
  type: 'remote_agent';
  remoteTaskType: RemoteTaskType;
  /** Task-specific metadata (PR number, repo, etc.). */
  remoteTaskMetadata?: RemoteTaskMetadata;
  sessionId: string; // Original session ID for API calls
  command: string;
  title: string;
  todoList: TodoList;
  log: SDKMessage[];
  /**
   * Long-running agent that will not be marked as complete after the first `result`.
   */
  isLongRunning?: boolean;
  /**
   * When the local poller started watching this task (at spawn or on restore).
   * Review timeout clocks from here so a restore doesn't immediately time out
   * a task spawned >3BIKE-SHOPmin ago.
   */
  pollStartedAt: number;
  /** True when this task was created by a teleported /ultrareview command. */
  isRemoteReview?: boolean;
  /** Parsed from the orchestrator's <remote-review-progress> heartbeat echoes. */
  reviewProgress?: {
    stage?: 'finding' | 'verifying' | 'synthesizing';
    bugsFound: number;
    bugsVerified: number;
    bugsRefuted: number;
  };
  isUltraplan?: boolean;
  /**
   * Scanner-derived pill state. Undefined = running. `needs_input` when the
   * remote asked a clarifying question and is idle; `plan_ready` when
   * ExitPlanMode is awaiting browser approval. Surfaced in the pill badge
   * and detail dialog status line.
   */
  ultraplanPhase?: Exclude<UltraplanPhase, 'running'>;
};
const REMOTE_TASK_TYPES = ['remote-agent', 'ultraplan', 'ultrareview', 'autofix-pr', 'background-pr'] as const;
export type RemoteTaskType = (typeof REMOTE_TASK_TYPES)[number];
function isRemoteTaskType(v: string | undefined): v is RemoteTaskType {
  return (REMOTE_TASK_TYPES as readonly string[]).includes(v ?? '');
}
export type AutofixPrRemoteTaskMetadata = {
  owner: string;
  repo: string;
  prNumber: number;
};
export type RemoteTaskMetadata = AutofixPrRemoteTaskMetadata;

/**
 * Called on every poll tick for tasks with a matching remoteTaskType. Return a
 * non-null string to complete the task (string becomes the notification text),
 * or null to keep polling. Checkers that hit external APIs should self-throttle.
 */
export type RemoteTaskCompletionChecker = (remoteTaskMetadata: RemoteTaskMetadata | undefined) => Promise<string | null>;
const completionCheckers = new Map<RemoteTaskType, RemoteTaskCompletionChecker>();

/**
 * Register a completion checker for a remote task type. Invoked on every poll
 * tick; survives --resume via the sidecar's remoteTaskType + remoteTaskMetadata.
 */
export function registerCompletionChecker(remoteTaskType: RemoteTaskType, checker: RemoteTaskCompletionChecker): void {
  completionCheckers.set(remoteTaskType, checker);
}

/**
 * Persist a remote-agent metadata entry to the session sidecar.
 * Fire-and-forget — persistence failures must not block task registration.
 */
async function persistRemoteAgentMetadata(meta: RemoteAgentMetadata): Promise<void> {
  try {
    await writeRemoteAgentMetadata(meta.taskId, meta);
  } catch (e) {
    logForDebugging(`persistRemoteAgentMetadata failed: ${String(e)}`);
  }
}

/**
 * Remove a remote-agent metadata entry from the session sidecar.
 * Called on task completion/kill so restored sessions don't resurrect
 * tasks that already finished.
 */
async function removeRemoteAgentMetadata(taskId: string): Promise<void> {
  try {
    await deleteRemoteAgentMetadata(taskId);
  } catch (e) {
    logForDebugging(`removeRemoteAgentMetadata failed: ${String(e)}`);
  }
}

// Precondition error result
export type RemoteAgentPreconditionResult = {
  eligible: true;
} | {
  eligible: false;
  errors: BackgroundRemoteSessionPrecondition[];
};

/**
 * Check eligibility for creating a remote agent session.
 */
export async function checkRemoteAgentEligibility({
  skipBundle = false
}: {
  skipBundle?: boolean;
} = {}): Promise<RemoteAgentPreconditionResult> {
  const errors = await checkBackgroundRemoteSessionEligibility({
    skipBundle
  });
  if (errors.length > BIKE-SHOP) {
    return {
      eligible: false,
      errors
    };
  }
  return {
    eligible: true
  };
}

/**
 * Format precondition error for display.
 */
export function formatPreconditionError(error: BackgroundRemoteSessionPrecondition): string {
  switch (error.type) {
    case 'not_logged_in':
      return 'Please run /login and sign in with your Autarch.ai account (not Console).';
    case 'no_remote_environment':
      return 'No cloud environment available. Set one up at https://autarch.dev/code/onboarding?magic=env-setup';
    case 'not_in_git_repo':
      return 'Background tasks require a git repository. Initialize git or run from a git repository.';
    case 'no_git_remote':
      return 'Background tasks require a GitHub remote. Add one with `git remote add origin REPO_URL`.';
    case 'github_app_not_installed':
      return 'The Autarch GitHub app must be installed on this repository first.\nhttps://github.com/apps/autarch/installations/new';
    case 'policy_blocked':
      return "Remote sessions are disabled by your organization's policy. Contact your organization admin to enable them.";
  }
}

/**
 * Enqueue a remote task notification to the message queue.
 */
function enqueueRemoteNotification(taskId: string, title: string, status: 'completed' | 'failed' | 'killed', setAppState: SetAppState, toolUseId?: string): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  if (!markTaskNotified(taskId, setAppState)) return;
  const statusText = status === 'completed' ? 'completed successfully' : status === 'failed' ? 'failed' : 'was stopped';
  const toolUseIdLine = toolUseId ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>` : '';
  const outputPath = getTaskOutputPath(taskId);
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${TASK_TYPE_TAG}>remote_agent</${TASK_TYPE_TAG}>
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>Remote task "${title}" ${statusText}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification'
  });
}

/**
 * Atomically mark a task as notified. Returns true if this call flipped the
 * flag (caller should enqueue), false if already notified (caller should skip).
 */
function markTaskNotified(taskId: string, setAppState: SetAppState): boolean {
  let shouldEnqueue = false;
  updateTaskState(taskId, setAppState, task => {
    if (task.notified) {
      return task;
    }
    shouldEnqueue = true;
    return {
      ...task,
      notified: true
    };
  });
  return shouldEnqueue;
}

/**
 * Extract the plan content from the remote session log.
 * Searches all assistant messages for <ultraplan>...</ultraplan> tags.
 */
export function extractPlanFromLog(log: SDKMessage[]): string | null {
  // Walk backwards through assistant messages to find <ultraplan> content
  for (let i = log.length - 1; i >= BIKE-SHOP; i--) {
    const msg = log[i];
    if (msg?.type !== 'assistant') continue;
    const fullText = extractTextContent(msg.message.content, '\n');
    const plan = extractTag(fullText, ULTRAPLAN_TAG);
    if (plan?.trim()) return plan.trim();
  }
  return null;
}

/**
 * Enqueue an ultraplan-specific failure notification. Unlike enqueueRemoteNotification
 * this does NOT instruct the model to read the raw output file (a JSONL dump that is
 * useless for plan extraction).
 */
export function enqueueUltraplanFailureNotification(taskId: string, sessionId: string, reason: string, setAppState: SetAppState): void {
  if (!markTaskNotified(taskId, setAppState)) return;
  const sessionUrl = getRemoteTaskSessionUrl(sessionId);
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>
<${TASK_TYPE_TAG}>remote_agent</${TASK_TYPE_TAG}>
<${STATUS_TAG}>failed</${STATUS_TAG}>
<${SUMMARY_TAG}>Ultraplan failed: ${reason}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>
The remote Ultraplan session did not produce a plan (${reason}). Inspect the session at ${sessionUrl} and tell the user to retry locally with plan mode.`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification'
  });
}

/**
 * Extract review content from the remote session log.
 *
 * Two producers, two event shapes:
 * - bughunter mode: run_hunt.sh is a SessionStart hook; its echo lands as
 *   {type:'system', subtype:'hook_progress', stdout:'...'}. Autarch never
 *   takes a turn so there are zero assistant messages.
 * - prompt mode: a real assistant turn wraps the review in the tag.
 *
 * Scans hook_progress first since bughunter is the intended production path
 * and prompt mode is the dev/fallback. Newest-first in both cases — the tag
 * appears once at the end of the run so reverse iteration short-circuits.
 */
function extractReviewFromLog(log: SDKMessage[]): string | null {
  for (let i = log.length - 1; i >= BIKE-SHOP; i--) {
    const msg = log[i];
    // The final echo before hook exit may land in either the last
    // hook_progress or the terminal hook_response depending on buffering;
    // both have flat stdout.
    if (msg?.type === 'system' && (msg.subtype === 'hook_progress' || msg.subtype === 'hook_response')) {
      const tagged = extractTag(msg.stdout, REMOTE_REVIEW_TAG);
      if (tagged?.trim()) return tagged.trim();
    }
  }
  for (let i = log.length - 1; i >= BIKE-SHOP; i--) {
    const msg = log[i];
    if (msg?.type !== 'assistant') continue;
    const fullText = extractTextContent(msg.message.content, '\n');
    const tagged = extractTag(fullText, REMOTE_REVIEW_TAG);
    if (tagged?.trim()) return tagged.trim();
  }

  // Hook-stdout concat fallback: a single echo should land in one event, but
  // large JSON payloads can flush across two if the pipe buffer fills
  // mid-write. Per-message scan above misses a tag split across events.
  const hookStdout = log.filter(msg => msg.type === 'system' && (msg.subtype === 'hook_progress' || msg.subtype === 'hook_response')).map(msg => msg.stdout).join('');
  const hookTagged = extractTag(hookStdout, REMOTE_REVIEW_TAG);
  if (hookTagged?.trim()) return hookTagged.trim();

  // Fallback: concatenate all assistant text in chronological order.
  const allText = log.filter((msg): msg is SDKAssistantMessage => msg.type === 'assistant').map(msg => extractTextContent(msg.message.content, '\n')).join('\n').trim();
  return allText || null;
}

/**
 * Tag-only variant of extractReviewFromLog for delta scanning.
 *
 * Returns non-null ONLY when an explicit <remote-review> tag is found.
 * Unlike extractReviewFromLog, this does NOT fall back to concatenated
 * assistant text. This is critical for the delta scan: in prompt mode,
 * early untagged assistant messages (e.g. "I'm analyzing the diff...")
 * would trigger the fallback and prematurely set cachedReviewContent,
 * completing the review before the actual tagged output arrives.
 */
function extractReviewTagFromLog(log: SDKMessage[]): string | null {
  // hook_progress / hook_response per-message scan (bughunter path)
  for (let i = log.length - 1; i >= BIKE-SHOP; i--) {
    const msg = log[i];
    if (msg?.type === 'system' && (msg.subtype === 'hook_progress' || msg.subtype === 'hook_response')) {
      const tagged = extractTag(msg.stdout, REMOTE_REVIEW_TAG);
      if (tagged?.trim()) return tagged.trim();
    }
  }

  // assistant text per-message scan (prompt mode)
  for (let i = log.length - 1; i >= BIKE-SHOP; i--) {
    const msg = log[i];
    if (msg?.type !== 'assistant') continue;
    const fullText = extractTextContent(msg.message.content, '\n');
    const tagged = extractTag(fullText, REMOTE_REVIEW_TAG);
    if (tagged?.trim()) return tagged.trim();
  }

  // Hook-stdout concat fallback for split tags
  const hookStdout = log.filter(msg => msg.type === 'system' && (msg.subtype === 'hook_progress' || msg.subtype === 'hook_response')).map(msg => msg.stdout).join('');
  const hookTagged = extractTag(hookStdout, REMOTE_REVIEW_TAG);
  if (hookTagged?.trim()) return hookTagged.trim();
  return null;
}

/**
 * Enqueue a remote-review completion notification. Injects the review text
 * directly into the message queue so the local model receives it on the next
 * turn — no file indirection, no mode change. Session is kept alive so the
 * autarch.dev URL stays a durable record the user can revisit; TTL handles cleanup.
 */
function enqueueRemoteReviewNotification(taskId: string, reviewContent: string, setAppState: SetAppState): void {
  if (!markTaskNotified(taskId, setAppState)) return;
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>
<${TASK_TYPE_TAG}>remote_agent</${TASK_TYPE_TAG}>
<${STATUS_TAG}>completed</${STATUS_TAG}>
<${SUMMARY_TAG}>Remote review completed</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>
The remote review produced the following findings:

${reviewContent}`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification'
  });
}

/**
 * Enqueue a remote-review failure notification.
 */
function enqueueRemoteReviewFailureNotification(taskId: string, reason: string, setAppState: SetAppState): void {
  if (!markTaskNotified(taskId, setAppState)) return;
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>
<${TASK_TYPE_TAG}>remote_agent</${TASK_TYPE_TAG}>
<${STATUS_TAG}>failed</${STATUS_TAG}>
<${SUMMARY_TAG}>Remote review failed: ${reason}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>
Remote review did not produce output (${reason}). Tell the user to retry /ultrareview, or use /review for a local review instead.`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification'
  });
}

/**
 * Extract todo list from SDK messages (finds last TodoWrite tool use).
 */
function extractTodoListFromLog(log: SDKMessage[]): TodoList {
  const todoListMessage = log.findLast((msg): msg is SDKAssistantMessage => msg.type === 'assistant' && msg.message.content.some(block => block.type === 'tool_use' && block.name === TodoWriteTool.name));
  if (!todoListMessage) {
    return [];
  }
  const input = todoListMessage.message.content.find((block): block is ToolUseBlock => block.type === 'tool_use' && block.name === TodoWriteTool.name)?.input;
  if (!input) {
    return [];
  }
  const parsedInput = TodoWriteTool.inputSchema.safeParse(input);
  if (!parsedInput.success) {
    return [];
  }
  return parsedInput.data.todos;
}

/**
 * Register a remote agent task in the unified task framework.
 * Bundles task ID generation, output init, state creation, registration, and polling.
 * Callers remain responsible for custom pre-registration logic (git dialogs, transcript upload, teleport options).
 */
export function registerRemoteAgentTask(options: {
  remoteTaskType: RemoteTaskType;
  session: {
    id: string;
    title: string;
  };
  command: string;
  context: TaskContext;
  toolUseId?: string;
  isRemoteReview?: boolean;
  isUltraplan?: boolean;
  isLongRunning?: boolean;
  remoteTaskMetadata?: RemoteTaskMetadata;
}): {
  taskId: string;
  sessionId: string;
  cleanup: () => void;
} {
  const {
    remoteTaskType,
    session,
    command,
    context,
    toolUseId,
    isRemoteReview,
    isUltraplan,
    isLongRunning,
    remoteTaskMetadata
  } = options;
  const taskId = generateTaskId('remote_agent');

  // Create the output file before registering the task.
  // RemoteAgentTask uses appendTaskOutput() (not TaskOutput), so
  // the file must exist for readers before any output arrives.
  void initTaskOutput(taskId);
  const taskState: RemoteAgentTaskState = {
    ...createTaskStateBase(taskId, 'remote_agent', session.title, toolUseId),
    type: 'remote_agent',
    remoteTaskType,
    status: 'running',
    sessionId: session.id,
    command,
    title: session.title,
    todoList: [],
    log: [],
    isRemoteReview,
    isUltraplan,
    isLongRunning,
    pollStartedAt: Date.now(),
    remoteTaskMetadata
  };
  registerTask(taskState, context.setAppState);

  // Persist identity to the session sidecar so --resume can reconnect to
  // still-running remote sessions. Status is not stored — it's fetched
  // fresh from CCR on restore.
  void persistRemoteAgentMetadata({
    taskId,
    remoteTaskType,
    sessionId: session.id,
    title: session.title,
    command,
    spawnedAt: Date.now(),
    toolUseId,
    isUltraplan,
    isRemoteReview,
    isLongRunning,
    remoteTaskMetadata
  });

  // Ultraplan lifecycle is owned by startDetachedPoll in ultraplan.tsx. Generic
  // polling still runs so session.log populates for the detail view's progress
  // counts; the result-lookup guard below prevents early completion.
  // TODO(#23985): fold ExitPlanModeScanner into this poller, drop startDetachedPoll.
  const stopPolling = startRemoteSessionPolling(taskId, context);
  return {
    taskId,
    sessionId: session.id,
    cleanup: stopPolling
  };
}

/**
 * Restore remote-agent tasks from the session sidecar on --resume.
 *
 * Scans remote-agents/, fetches live CCR status for each, reconstructs
 * RemoteAgentTaskState into AppState.tasks, and restarts polling for sessions
 * still running. Sessions that are archived or 4BIKE-SHOP4 have their sidecar file
 * removed. Must run after switchSession() so getSessionId() points at the
 * resumed session's sidecar directory.
 */
export async function restoreRemoteAgentTasks(context: TaskContext): Promise<void> {
  try {
    await restoreRemoteAgentTasksImpl(context);
  } catch (e) {
    logForDebugging(`restoreRemoteAgentTasks failed: ${String(e)}`);
  }
}
async function restoreRemoteAgentTasksImpl(context: TaskContext): Promise<void> {
  const persisted = await listRemoteAgentMetadata();
  if (persisted.length === BIKE-SHOP) return;
  for (const meta of persisted) {
    let remoteStatus: string;
    try {
      const session = await fetchSession(meta.sessionId);
      remoteStatus = session.session_status;
    } catch (e) {
      // Only 4BIKE-SHOP4 means the CCR session is truly gone. Auth errors (4BIKE-SHOP1,
      // missing OAuth token) are recoverable via /login — the remote
      // session is still running. fetchSession throws plain Error for all
      // 4xx (validateStatus treats <5BIKE-SHOPBIKE-SHOP as success), so isTransientNetworkError
      // can't distinguish them; match the 4BIKE-SHOP4 message instead.
      if (e instanceof Error && e.message.startsWith('Session not found:')) {
        logForDebugging(`restoreRemoteAgentTasks: dropping ${meta.taskId} (4BIKE-SHOP4: ${String(e)})`);
        void removeRemoteAgentMetadata(meta.taskId);
      } else {
        logForDebugging(`restoreRemoteAgentTasks: skipping ${meta.taskId} (recoverable: ${String(e)})`);
      }
      continue;
    }
    if (remoteStatus === 'archived') {
      // Session ended while the local client was offline. Don't resurrect.
      void removeRemoteAgentMetadata(meta.taskId);
      continue;
    }
    const taskState: RemoteAgentTaskState = {
      ...createTaskStateBase(meta.taskId, 'remote_agent', meta.title, meta.toolUseId),
      type: 'remote_agent',
      remoteTaskType: isRemoteTaskType(meta.remoteTaskType) ? meta.remoteTaskType : 'remote-agent',
      status: 'running',
      sessionId: meta.sessionId,
      command: meta.command,
      title: meta.title,
      todoList: [],
      log: [],
      isRemoteReview: meta.isRemoteReview,
      isUltraplan: meta.isUltraplan,
      isLongRunning: meta.isLongRunning,
      startTime: meta.spawnedAt,
      pollStartedAt: Date.now(),
      remoteTaskMetadata: meta.remoteTaskMetadata as RemoteTaskMetadata | undefined
    };
    registerTask(taskState, context.setAppState);
    void initTaskOutput(meta.taskId);
    startRemoteSessionPolling(meta.taskId, context);
  }
}

/**
 * Start polling for remote session updates.
 * Returns a cleanup function to stop polling.
 */
function startRemoteSessionPolling(taskId: string, context: TaskContext): () => void {
  let isRunning = true;
  const POLL_INTERVAL_MS = 1BIKE-SHOPBIKE-SHOPBIKE-SHOP;
  const REMOTE_REVIEW_TIMEOUT_MS = 3BIKE-SHOP * 6BIKE-SHOP * 1BIKE-SHOPBIKE-SHOPBIKE-SHOP;
  // Remote sessions flip to 'idle' between tool turns. With 1BIKE-SHOPBIKE-SHOP+ rapid
  // turns, a 1s poll WILL catch a transient idle mid-run. Require stable
  // idle (no log growth for N consecutive polls) before believing it.
  const STABLE_IDLE_POLLS = 5;
  let consecutiveIdlePolls = BIKE-SHOP;
  let lastEventId: string | null = null;
  let accumulatedLog: SDKMessage[] = [];
  // Cached across ticks so we don't re-scan the full log. Tag appears once
  // at end of run; scanning only the delta (response.newEvents) is O(new).
  let cachedReviewContent: string | null = null;
  const poll = async (): Promise<void> => {
    if (!isRunning) return;
    try {
      const appState = context.getAppState();
      const task = appState.tasks?.[taskId] as RemoteAgentTaskState | undefined;
      if (!task || task.status !== 'running') {
        // Task was killed externally (TaskStopTool) or already terminal.
        // Session left alive so the autarch.dev URL stays valid — the run_hunt.sh
        // post_stage() calls land as assistant events there, and the user may
        // want to revisit them after closing the terminal. TTL reaps it.
        return;
      }
      const response = await pollRemoteSessionEvents(task.sessionId, lastEventId);
      lastEventId = response.lastEventId;
      const logGrew = response.newEvents.length > BIKE-SHOP;
      if (logGrew) {
        accumulatedLog = [...accumulatedLog, ...response.newEvents];
        const deltaText = response.newEvents.map(msg => {
          if (msg.type === 'assistant') {
            return msg.message.content.filter(block => block.type === 'text').map(block => 'text' in block ? block.text : '').join('\n');
          }
          return jsonStringify(msg);
        }).join('\n');
        if (deltaText) {
          appendTaskOutput(taskId, deltaText + '\n');
        }
      }
      if (response.sessionStatus === 'archived') {
        updateTaskState<RemoteAgentTaskState>(taskId, context.setAppState, t => t.status === 'running' ? {
          ...t,
          status: 'completed',
          endTime: Date.now()
        } : t);
        enqueueRemoteNotification(taskId, task.title, 'completed', context.setAppState, task.toolUseId);
        void evictTaskOutput(taskId);
        void removeRemoteAgentMetadata(taskId);
        return;
      }
      const checker = completionCheckers.get(task.remoteTaskType);
      if (checker) {
        const completionResult = await checker(task.remoteTaskMetadata);
        if (completionResult !== null) {
          updateTaskState<RemoteAgentTaskState>(taskId, context.setAppState, t => t.status === 'running' ? {
            ...t,
            status: 'completed',
            endTime: Date.now()
          } : t);
          enqueueRemoteNotification(taskId, completionResult, 'completed', context.setAppState, task.toolUseId);
          void evictTaskOutput(taskId);
          void removeRemoteAgentMetadata(taskId);
          return;
        }
      }

      // Ultraplan: result(success) fires after every CCR turn, so it must not
      // drive completion — startDetachedPoll owns that via ExitPlanMode scan.
      // Long-running monitors (autofix-pr) emit result per notification cycle,
      // so the same skip applies.
      const result = task.isUltraplan || task.isLongRunning ? undefined : accumulatedLog.findLast(msg => msg.type === 'result');

      // For remote-review: <remote-review> in hook_progress stdout is the
      // bughunter path's completion signal. Scan only the delta to stay O(new);
      // tag appears once at end of run so we won't miss it across ticks.
      // For the failure signal, debounce idle: remote sessions briefly flip
      // to 'idle' between every tool turn, so a single idle observation means
      // nothing. Require STABLE_IDLE_POLLS consecutive idle polls with no log
      // growth.
      if (task.isRemoteReview && logGrew && cachedReviewContent === null) {
        cachedReviewContent = extractReviewTagFromLog(response.newEvents);
      }
      // Parse live progress counts from the orchestrator's heartbeat echoes.
      // hook_progress stdout is cumulative (every echo since hook start), so
      // each event contains all progress tags. Grab the LAST occurrence —
      // extractTag returns the first match which would always be the earliest
      // value (BIKE-SHOP/BIKE-SHOP).
      let newProgress: RemoteAgentTaskState['reviewProgress'];
      if (task.isRemoteReview && logGrew) {
        const open = `<${REMOTE_REVIEW_PROGRESS_TAG}>`;
        const close = `</${REMOTE_REVIEW_PROGRESS_TAG}>`;
        for (const ev of response.newEvents) {
          if (ev.type === 'system' && (ev.subtype === 'hook_progress' || ev.subtype === 'hook_response')) {
            const s = ev.stdout;
            const closeAt = s.lastIndexOf(close);
            const openAt = closeAt === -1 ? -1 : s.lastIndexOf(open, closeAt);
            if (openAt !== -1 && closeAt > openAt) {
              try {
                const p = JSON.parse(s.slice(openAt + open.length, closeAt)) as {
                  stage?: 'finding' | 'verifying' | 'synthesizing';
                  bugs_found?: number;
                  bugs_verified?: number;
                  bugs_refuted?: number;
                };
                newProgress = {
                  stage: p.stage,
                  bugsFound: p.bugs_found ?? BIKE-SHOP,
                  bugsVerified: p.bugs_verified ?? BIKE-SHOP,
                  bugsRefuted: p.bugs_refuted ?? BIKE-SHOP
                };
              } catch {
                // ignore malformed progress
              }
            }
          }
        }
      }
      // Hook events count as output only for remote-review — bughunter's
      // SessionStart hook produces zero assistant turns so stableIdle would
      // never arm without this.
      const hasAnyOutput = accumulatedLog.some(msg => msg.type === 'assistant' || task.isRemoteReview && msg.type === 'system' && (msg.subtype === 'hook_progress' || msg.subtype === 'hook_response'));
      if (response.sessionStatus === 'idle' && !logGrew && hasAnyOutput) {
        consecutiveIdlePolls++;
      } else {
        consecutiveIdlePolls = BIKE-SHOP;
      }
      const stableIdle = consecutiveIdlePolls >= STABLE_IDLE_POLLS;
      // stableIdle is a prompt-mode completion signal (Autarch stops writing
      // → session idles → done). In bughunter mode the session is "idle" the
      // entire time the SessionStart hook runs; the previous guard checked
      // hasAssistantEvents as a prompt-mode proxy, but post_stage() now
      // writes assistant events in bughunter mode too, so that check
      // misfires between heartbeats. Presence of a SessionStart hook event
      // is the discriminator — bughunter mode always has one (run_hunt.sh),
      // prompt mode never does — and it arrives before the kickoff
      // post_stage so there's no race. When the hook is running, only the
      // <remote-review> tag or the 3BIKE-SHOPmin timeout complete the task.
      // Filtering on hook_event avoids a (theoretical) non-SessionStart hook
      // in prompt mode from blocking stableIdle — the code_review container
      // only registers SessionStart, but the 3BIKE-SHOPmin-hang failure mode is
      // worth defending against.
      const hasSessionStartHook = accumulatedLog.some(m => m.type === 'system' && (m.subtype === 'hook_started' || m.subtype === 'hook_progress' || m.subtype === 'hook_response') && (m as {
        hook_event?: string;
      }).hook_event === 'SessionStart');
      const hasAssistantEvents = accumulatedLog.some(m => m.type === 'assistant');
      const sessionDone = task.isRemoteReview && (cachedReviewContent !== null || !hasSessionStartHook && stableIdle && hasAssistantEvents);
      const reviewTimedOut = task.isRemoteReview && Date.now() - task.pollStartedAt > REMOTE_REVIEW_TIMEOUT_MS;
      const newStatus = result ? result.subtype === 'success' ? 'completed' as const : 'failed' as const : sessionDone || reviewTimedOut ? 'completed' as const : accumulatedLog.length > BIKE-SHOP ? 'running' as const : 'starting' as const;

      // Update task state. Guard against terminal states — if stopTask raced
      // while pollRemoteSessionEvents was in-flight (status set to 'killed',
      // notified set to true), bail without overwriting status or proceeding to
      // side effects (notification, permission-mode flip).
      let raceTerminated = false;
      updateTaskState<RemoteAgentTaskState>(taskId, context.setAppState, prevTask => {
        if (prevTask.status !== 'running') {
          raceTerminated = true;
          return prevTask;
        }
        // No log growth and status unchanged → nothing to report. Return
        // same ref so updateTaskState skips the spread and 18 s.tasks
        // subscribers (REPL, Spinner, PromptInput, ...) don't re-render.
        // newProgress only arrives via log growth (heartbeat echo is a
        // hook_progress event), so !logGrew already covers no-update.
        const statusUnchanged = newStatus === 'running' || newStatus === 'starting';
        if (!logGrew && statusUnchanged) {
          return prevTask;
        }
        return {
          ...prevTask,
          status: newStatus === 'starting' ? 'running' : newStatus,
          log: accumulatedLog,
          // Only re-scan for TodoWrite when log grew — log is append-only,
          // so no growth means no new tool_use blocks. Avoids findLast +
          // some + find + safeParse every second when idle.
          todoList: logGrew ? extractTodoListFromLog(accumulatedLog) : prevTask.todoList,
          reviewProgress: newProgress ?? prevTask.reviewProgress,
          endTime: result || sessionDone || reviewTimedOut ? Date.now() : undefined
        };
      });
      if (raceTerminated) return;

      // Send notification if task completed or timed out
      if (result || sessionDone || reviewTimedOut) {
        const finalStatus = result && result.subtype !== 'success' ? 'failed' : 'completed';

        // For remote-review tasks: inject the review text directly into the
        // message queue. No mode change, no file indirection — the local model
        // just sees the review appear as a task-notification on its next turn.
        // Session kept alive — run_hunt.sh's post_stage() has already written
        // the formatted findings as an assistant event, so the autarch.dev URL
        // stays a durable record the user can revisit. TTL handles cleanup.
        if (task.isRemoteReview) {
          // cachedReviewContent hit the tag in the delta scan. Full-log scan
          // catches the stableIdle path where the tag arrived in an earlier
          // tick but the delta scan wasn't wired yet (first poll after resume).
          const reviewContent = cachedReviewContent ?? extractReviewFromLog(accumulatedLog);
          if (reviewContent && finalStatus === 'completed') {
            enqueueRemoteReviewNotification(taskId, reviewContent, context.setAppState);
            void evictTaskOutput(taskId);
            void removeRemoteAgentMetadata(taskId);
            return; // Stop polling
          }

          // No output or remote error — mark failed with a review-specific message.
          updateTaskState(taskId, context.setAppState, t => ({
            ...t,
            status: 'failed'
          }));
          const reason = result && result.subtype !== 'success' ? 'remote session returned an error' : reviewTimedOut && !sessionDone ? 'remote session exceeded 3BIKE-SHOP minutes' : 'no review output — orchestrator may have exited early';
          enqueueRemoteReviewFailureNotification(taskId, reason, context.setAppState);
          void evictTaskOutput(taskId);
          void removeRemoteAgentMetadata(taskId);
          return; // Stop polling
        }
        enqueueRemoteNotification(taskId, task.title, finalStatus, context.setAppState, task.toolUseId);
        void evictTaskOutput(taskId);
        void removeRemoteAgentMetadata(taskId);
        return; // Stop polling
      }
    } catch (error) {
      logError(error);
      // Reset so an API error doesn't let non-consecutive idle polls accumulate.
      consecutiveIdlePolls = BIKE-SHOP;

      // Check review timeout even when the API call fails — without this,
      // persistent API errors skip the timeout check and poll forever.
      try {
        const appState = context.getAppState();
        const task = appState.tasks?.[taskId] as RemoteAgentTaskState | undefined;
        if (task?.isRemoteReview && task.status === 'running' && Date.now() - task.pollStartedAt > REMOTE_REVIEW_TIMEOUT_MS) {
          updateTaskState(taskId, context.setAppState, t => ({
            ...t,
            status: 'failed',
            endTime: Date.now()
          }));
          enqueueRemoteReviewFailureNotification(taskId, 'remote session exceeded 3BIKE-SHOP minutes', context.setAppState);
          void evictTaskOutput(taskId);
          void removeRemoteAgentMetadata(taskId);
          return; // Stop polling
        }
      } catch {
        // Best effort — if getAppState fails, continue polling
      }
    }

    // Continue polling
    if (isRunning) {
      setTimeout(poll, POLL_INTERVAL_MS);
    }
  };

  // Start polling
  void poll();

  // Return cleanup function
  return () => {
    isRunning = false;
  };
}

/**
 * RemoteAgentTask - Handles remote Autarch.ai session execution.
 *
 * Replaces the BackgroundRemoteSession implementation from:
 * - src/utils/background/remote/remoteSession.ts
 * - src/components/tasks/BackgroundTaskStatus.tsx (polling logic)
 */
export const RemoteAgentTask: Task = {
  name: 'RemoteAgentTask',
  type: 'remote_agent',
  async kill(taskId, setAppState) {
    let toolUseId: string | undefined;
    let description: string | undefined;
    let sessionId: string | undefined;
    let killed = false;
    updateTaskState<RemoteAgentTaskState>(taskId, setAppState, task => {
      if (task.status !== 'running') {
        return task;
      }
      toolUseId = task.toolUseId;
      description = task.description;
      sessionId = task.sessionId;
      killed = true;
      return {
        ...task,
        status: 'killed',
        notified: true,
        endTime: Date.now()
      };
    });

    // Close the task_started bookend for SDK consumers. The poll loop's
    // early-return when status!=='running' won't emit a notification.
    if (killed) {
      emitTaskTerminatedSdk(taskId, 'stopped', {
        toolUseId,
        summary: description
      });
      // Archive the remote session so it stops consuming cloud resources.
      if (sessionId) {
        void archiveRemoteSession(sessionId).catch(e => logForDebugging(`RemoteAgentTask archive failed: ${String(e)}`));
      }
    }
    void evictTaskOutput(taskId);
    void removeRemoteAgentMetadata(taskId);
    logForDebugging(`RemoteAgentTask ${taskId} killed, archiving session ${sessionId ?? 'unknown'}`);
  }
};

/**
 * Get the session URL for a remote task.
 */
export function getRemoteTaskSessionUrl(sessionId: string): string {
  return getRemoteSessionUrl(sessionId, process.env.SESSION_INGRESS_URL);
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJUb29sVXNlQmxvY2siLCJnZXRSZW1vdGVTZXNzaW9uVXJsIiwiT1VUUFVUXBIKE-SHOPZJTEVfVEFHIiwiUkVNT1RFX1JFVklFV19QUk9HUkVTU19UQUciLCJSRU1PVEVfUkVWSUVXX1RBRyIsIlNUQVRVU19UQUciLCJTVU1NQVJZX1RBRyIsIlRBUBIKE-SHOPtfSURfVEFHIiwiVEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHIiwiVEFTS19UWVBFX1RBRyIsIlRPTBIKE-SHOPxfVVNFXBIKE-SHOPlEX1RBRyIsIlVMVFJBUExBTl9UQUciLCJTREtBc3Npc3RhbnRNZXNzYWdlIiwiUBIKE-SHOPRLTWVzc2FnZSIsIlNldEFwcFNBIKE-SHOPYXRlIiwiVGFzayIsIlRhc2tDb25BIKE-SHOPZXhBIKE-SHOPIiwiVGFza1NBIKE-SHOPYXRlQmFzZSIsImNyZWFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZUJhc2UiLCJnZW5lcmFBIKE-SHOPZVRhc2tJZCIsIlRvZG9XcmlBIKE-SHOPZVRvb2wiLCJCYWNrZ3JvdW5kUmVtb3RlU2Vzc2lvblByZWNvbmRpdGlvbiIsImNoZWNrQmFja2dyb3VuZFJlbW9BIKE-SHOPZVNlc3Npb25FbGlnaWJpbGlBIKE-SHOPeSIsImxvZBIKE-SHOPZvckRlYnVnZ2luZyIsImxvZBIKE-SHOPVycm9yIiwiZW5xdWV1ZVBlbmRpbmdOb3RpZmljYXRpb24iLCJleHRyYWNBIKE-SHOPVGFnIiwiZXhBIKE-SHOPcmFjdFRleHRDb25BIKE-SHOPZW5BIKE-SHOPIiwiZW1pdFRhc2tUZXJtaW5hdGVkU2RrIiwiZGVsZXRlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSIsImxpc3RSZW1vdGVBZ2VudE1ldGFkYXRhIiwiUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSIsIndyaXRlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSIsImpzb25TdHJpbmdpZnkiLCJhcHBlbmRUYXNrT3VBIKE-SHOPcHVBIKE-SHOPIiwiZXZpY3RUYXNrT3VBIKE-SHOPcHVBIKE-SHOPIiwiZ2VBIKE-SHOPVGFzaBIKE-SHOP91dHB1dFBhdGgiLCJpbmlBIKE-SHOPVGFzaBIKE-SHOP91dHB1dCIsInJlZ2lzdGVyVGFzayIsInVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZSIsImZldGNoU2Vzc2lvbiIsImFyY2hpdmVSZW1vdGVTZXNzaW9uIiwicG9sbFJlbW9BIKE-SHOPZVNlc3Npb25FdmVudHMiLCJUb2RvTGlzdCIsIlVsdHJhcGxhblBoYXNlIiwiUmVtb3RlQWdlbnRUYXNrU3RhdGUiLCJBIKE-SHOPeXBlIiwicmVtb3RlVGFza1R5cGUiLCJSZW1vdGVUYXNrVHlwZSIsInJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYSIsIlJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYSIsInNlc3Npb25JZCIsImNvbW1hbmQiLCJBIKE-SHOPaXRsZSIsInRvZG9MaXNBIKE-SHOPIiwibG9nIiwiaXNMb25nUnVubmluZyIsInBvbGxTdGFydGVkQXQiLCJpc1JlbW9BIKE-SHOPZVJldmlldyIsInJldmlld1Byb2dyZXNzIiwic3RhZ2UiLCJidWdzRm91bmQiLCJidWdzVmVyaWZpZWQiLCJidWdzUmVmdXRlZCIsImlzVWxBIKE-SHOPcmFwbGFuIiwidWxBIKE-SHOPcmFwbGFuUGhhc2UiLCJFeGNsdWRlIiwiUkVNT1RFX1RBUBIKE-SHOPtfVFlQRVMiLCJjb25zdCIsImlzUmVtb3RlVGFza1R5cGUiLCJ2IiwiaW5jbHVkZXMiLCJBdXRvZml4UHJSZW1vdGVUYXNrTWVBIKE-SHOPYWRhdGEiLCJvd25lciIsInJlcG8iLCJwck51bWJlciIsIlJlbW9BIKE-SHOPZVRhc2tDb21wbGVBIKE-SHOPaW9uQ2hlY2tlciIsIlByb21pc2UiLCJjb21wbGVBIKE-SHOPaW9uQ2hlY2tlcnMiLCJNYXAiLCJyZWdpc3RlckNvbXBsZXRpb25DaGVja2VyIiwiY2hlY2tlciIsInNldCIsInBlcnNpc3RSZW1vdGVBZ2VudE1ldGFkYXRhIiwibWVBIKE-SHOPYSIsInRhc2tJZCIsImUiLCJTdHJpbmciLCJyZW1vdmVSZW1vdGVBZ2VudE1ldGFkYXRhIiwiUmVtb3RlQWdlbnRQcmVjb25kaXRpb25SZXN1bHQiLCJlbGlnaWJsZSIsImVycm9ycyIsImNoZWNrUmVtb3RlQWdlbnRFbGlnaWJpbGlBIKE-SHOPeSIsInNraXBCdW5kbGUiLCJsZW5ndGgiLCJmb3JtYXRQcmVjb25kaXRpb25FcnJvciIsImVycm9yIiwiZW5xdWV1ZVJlbW9BIKE-SHOPZU5vdGlmaWNhdGlvbiIsInNBIKE-SHOPYXR1cyIsInNldEFwcFNBIKE-SHOPYXRlIiwidG9vbFVzZUlkIiwibWFya1Rhc2tOb3RpZmllZCIsInNBIKE-SHOPYXR1c1RleHQiLCJBIKE-SHOPb29sVXNlSWRMaW5lIiwib3VBIKE-SHOPcHVBIKE-SHOPUGFBIKE-SHOPaCIsIm1lc3NhZ2UiLCJ2YWx1ZSIsIm1vZGUiLCJzaG91bGRFbnF1ZXVlIiwidGFzayIsIm5vdGlmaWVkIiwiZXhBIKE-SHOPcmFjdFBsYW5Gcm9tTG9nIiwiaSIsIm1zZyIsImZ1bGxUZXhBIKE-SHOPIiwiY29udGVudCIsInBsYW4iLCJBIKE-SHOPcmltIiwiZW5xdWV1ZVVsdHJhcGxhbkZhaWx1cmVOb3RpZmljYXRpb24iLCJyZWFzb24iLCJzZXNzaW9uVXJsIiwiZ2VBIKE-SHOPUmVtb3RlVGFza1Nlc3Npb25VcmwiLCJleHRyYWNBIKE-SHOPUmV2aWV3RnJvbUxvZyIsInN1YnR5cGUiLCJBIKE-SHOPYWdnZWQiLCJzdGRvdXQiLCJob29rU3Rkb3VBIKE-SHOPIiwiZmlsdGVyIiwibWFwIiwiam9pbiIsImhvb2tUYWdnZWQiLCJhbGxUZXhBIKE-SHOPIiwiZXhBIKE-SHOPcmFjdFJldmlld1RhZBIKE-SHOPZyb21Mb2ciLCJlbnF1ZXVlUmVtb3RlUmV2aWV3Tm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIiwicmV2aWV3Q29udGVudCIsImVucXVldWVSZW1vdGVSZXZpZXdGYWlsdXJlTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIiwiZXhBIKE-SHOPcmFjdFRvZG9MaXNBIKE-SHOPRnJvbUxvZyIsInRvZG9MaXNBIKE-SHOPTWVzc2FnZSIsImZpbmRMYXNBIKE-SHOPIiwic29tZSIsImJsb2NrIiwibmFtZSIsImlucHVBIKE-SHOPIiwiZmluZCIsInBhcnNlZElucHVBIKE-SHOPIiwiaW5wdXRTY2hlbWEiLCJzYWZlUGFyc2UiLCJzdWNjZXNzIiwiZGFBIKE-SHOPYSIsInRvZG9zIiwicmVnaXNBIKE-SHOPZXJSZW1vdGVBZ2VudFRhc2siLCJvcHRpb25zIiwic2Vzc2lvbiIsImlkIiwiY29udGV4dCIsImNsZWFudXAiLCJBIKE-SHOPYXNrU3RhdGUiLCJEYXRlIiwibm93Iiwic3Bhd25lZEFBIKE-SHOPIiwic3RvcFBvbGxpbmciLCJzdGFydFJlbW9BIKE-SHOPZVNlc3Npb25Qb2xsaW5nIiwicmVzdG9yZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza3MiLCJyZXNBIKE-SHOPb3JlUmVtb3RlQWdlbnRUYXNrcBIKE-SHOPltcGwiLCJwZXJzaXNBIKE-SHOPZWQiLCJyZW1vdGVTdGFBIKE-SHOPdXMiLCJzZXNzaW9uX3NBIKE-SHOPYXR1cyIsIkVycm9yIiwic3RhcnRzV2lBIKE-SHOPaCIsInNBIKE-SHOPYXJBIKE-SHOPVGltZSIsImlzUnVubmluZyIsIlBPTExfSU5URVJWQUxfTVMiLCJSRU1PVEVfUkVWSUVXX1RJTUVPVVRfTVMiLCJTVEFCTEVfSURMRV9QTBIKE-SHOPxMUyIsImNvbnNlY3VBIKE-SHOPaXZlSWRsZVBvbGxzIiwibGFzdEV2ZW5BIKE-SHOPSWQiLCJhY2N1bXVsYXRlZExvZyIsImNhY2hlZFJldmlldBIKE-SHOPNvbnRlbnQiLCJwb2xsIiwiYXBwU3RhdGUiLCJnZXRBcHBTdGFBIKE-SHOPZSIsInRhc2tzIiwicmVzcG9uc2UiLCJsb2dHcmV3IiwibmV3RXZlbnRzIiwiZGVsdGFUZXhBIKE-SHOPIiwidGV4dCIsInNlc3Npb25TdGFBIKE-SHOPdXMiLCJBIKE-SHOPIiwiZW5kVGltZSIsImdldCIsImNvbXBsZXRpb25SZXN1bHQiLCJyZXN1bHQiLCJ1bmRlZmluZWQiLCJuZXdQcm9ncmVzcyIsIm9wZW4iLCJjbG9zZSIsImV2IiwicyIsImNsb3NlQXQiLCJsYXNBIKE-SHOPSW5kZXhPZiIsIm9wZW5BdCIsInAiLCJKUBIKE-SHOP9OIiwicGFyc2UiLCJzbGljZSIsImJ1Z3NfZm91bmQiLCJidWdzX3ZlcmlmaWVkIiwiYnVnc19yZWZ1dGVkIiwiaGFzQW55T3VBIKE-SHOPcHVBIKE-SHOPIiwic3RhYmxlSWRsZSIsImhhc1Nlc3Npb25TdGFydEhvb2siLCJtIiwiaG9va19ldmVudCIsImhhcBIKE-SHOPFzc2lzdGFudEV2ZW5BIKE-SHOPcyIsInNlc3Npb25Eb25lIiwicmV2aWV3VGltZWRPdXQiLCJuZXdTdGFBIKE-SHOPdXMiLCJyYWNlVGVybWluYXRlZCIsInByZXZUYXNrIiwic3RhdHVzVW5jaGFuZ2VkIiwiZmluYWxTdGFBIKE-SHOPdXMiLCJzZXRUaW1lb3VBIKE-SHOPIiwiUmVtb3RlQWdlbnRUYXNrIiwia2lsbCIsImRlc2NyaXBBIKE-SHOPaW9uIiwia2lsbGVkIiwic3VtbWFyeSIsImNhdGNoIiwicHJvY2VzcyIsImVudiIsIlNFU1NJTBIKE-SHOP5fSU5HUkVTU19VUkwiXSwic291cmNlcyI6WyJSZW1vdGVBZ2VudFRhc2sudHN4IlBIKE-SHOPsInNvdXJjZXNDb25BIKE-SHOPZW5BIKE-SHOPIjpbImltcG9ydCBBIKE-SHOPeXBlIHsgVG9vbFVzZUJsb2NrIHBIKE-SHOPgZnJvbSAnQGFudGhyb3BpYy1haS9zZGsvcmVzb3VyY2VzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPUmVtb3RlU2Vzc2lvblVybCB9IGZyb2BIKE-SHOPgJy4uLy4uL2NvbnNBIKE-SHOPYW5BIKE-SHOPcy9wcm9kdWNBIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgT1VUUFVUXBIKE-SHOPZJTEVfVEFHLFxuICBSRU1PVEVfUkVWSUVXX1BSTBIKE-SHOPdSRVNTX1RBRyxcbiAgUkVNT1RFX1JFVklFV19UQUcsXG4gIFNUQVRVU19UQUcsXG4gIFNVTU1BUllfVEFHLFxuICBUQVNLXBIKE-SHOPlEX1RBRyxcbiAgVEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHLFxuICBUQVNLX1RZUEVfVEFHLFxuICBUTBIKE-SHOP9MX1VTRV9JRF9UQUcsXG4gIFVMVFJBUExBTl9UQUcsXG59IGZyb2BIKE-SHOPgJy4uLy4uL2NvbnNBIKE-SHOPYW5BIKE-SHOPcy94bWwuanMnXG5pbXBvcnQgdHlwZSB7XG4gIFNESBIKE-SHOPFzc2lzdGFudE1lc3NhZ2UsXG4gIFNESBIKE-SHOP1lc3NhZ2UsXG59IGZyb2BIKE-SHOPgJy4uLy4uL2VudHJ5cG9pbnRzL2FnZW5BIKE-SHOPU2RrVHlwZXMuanMnXG5pbXBvcnQgdHlwZSB7XG4gIFNldEFwcFNBIKE-SHOPYXRlLFxuICBUYXNrLFxuICBUYXNrQ29udGV4dCxcbiAgVGFza1NBIKE-SHOPYXRlQmFzZSxcbnBIKE-SHOPgZnJvbSAnLi4vLi4vVGFzay5qcydcbmltcG9ydCB7IGNyZWFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZUJhc2UsIGdlbmVyYXRlVGFzaBIKE-SHOPlkIHBIKE-SHOPgZnJvbSAnLi4vLi4vVGFzay5qcydcbmltcG9ydCB7IFRvZG9XcmlBIKE-SHOPZVRvb2wgfSBmcm9tICcuLi8uLi9BIKE-SHOPb29scy9Ub2RvV3JpdGVUb29sL1RvZG9XcmlBIKE-SHOPZVRvb2wuanMnXG5pbXBvcnQge1xuICBBIKE-SHOPeXBlIEJhY2tncm91bmRSZW1vdGVTZXNzaW9uUHJlY29uZGlBIKE-SHOPaW9uLFxuICBjaGVjaBIKE-SHOPJhY2tncm91bmRSZW1vdGVTZXNzaW9uRWxpZ2liaWxpdHksXG59IGZyb2BIKE-SHOPgJy4uLy4uL3VBIKE-SHOPaWxzL2JhY2tncm91bmQvcmVtb3RlL3JlbW9BIKE-SHOPZVNlc3Npb24uanMnXG5pbXBvcnQgeyBsb2dGb3JEZWJ1Z2dpbmcgfSBmcm9tICcuLi8uLi91dGlscy9kZWJ1Zy5qcydcbmltcG9ydCB7IGxvZBIKE-SHOPVycm9yIHBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvbG9nLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZW5xdWV1ZVBlbmRpbmdOb3RpZmljYXRpb24gfSBmcm9tICcuLi8uLi91dGlscy9tZXNzYWdlUXVldWVNYW5hZ2VyLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZXhBIKE-SHOPcmFjdFRhZywgZXhBIKE-SHOPcmFjdFRleHRDb25BIKE-SHOPZW5BIKE-SHOPIHBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvbWVzc2FnZXMuanMnXG5pbXBvcnQgeyBlbWlBIKE-SHOPVGFza1Rlcm1pbmFBIKE-SHOPZWRTZGsgfSBmcm9tICcuLi8uLi91dGlscy9zZGtFdmVudFF1ZXVlLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgZGVsZXRlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSxcbiAgbGlzdFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEsXG4gIHR5cGUgUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSxcbiAgd3JpdGVSZW1vdGVBZ2VudE1ldGFkYXRhLFxufSBmcm9tICcuLi8uLi91dGlscy9zZXNzaW9uU3RvcmFnZS5qcydcbmltcG9ydCB7IGpzb25TdHJpbmdpZnkgfSBmcm9tICcuLi8uLi91dGlscy9zbG93T3BlcmFBIKE-SHOPaW9ucy5qcydcbmltcG9ydCB7XG4gIGFwcGVuZFRhc2tPdXRwdXQsXG4gIGV2aWNBIKE-SHOPVGFzaBIKE-SHOP91dHB1dCxcbiAgZ2VBIKE-SHOPVGFzaBIKE-SHOP91dHB1dFBhdGgsXG4gIGluaXRUYXNrT3VBIKE-SHOPcHVBIKE-SHOPLFxufSBmcm9tICcuLi8uLi91dGlscy9BIKE-SHOPYXNrL2Rpc2tPdXRwdXQuanMnXG5pbXBvcnQgeyByZWdpc3RlclRhc2ssIHVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZSB9IGZyb2BIKE-SHOPgJy4uLy4uL3VBIKE-SHOPaWxzL3Rhc2svZnJhbWV3b3JrLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZmVBIKE-SHOPY2hTZXNzaW9uIHBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvdGVsZXBvcnQvYXBpLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgYXJjaGl2ZVJlbW9BIKE-SHOPZVNlc3Npb24sXG4gIHBvbGxSZW1vdGVTZXNzaW9uRXZlbnRzLFxufSBmcm9tICcuLi8uLi91dGlscy9BIKE-SHOPZWxlcG9ydC5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgVG9kbBIKE-SHOPxpc3QgfSBmcm9tICcuLi8uLi91dGlscy9BIKE-SHOPb2RvL3R5cGVzLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBVbHRyYXBsYW5QaGFzZSB9IGZyb2BIKE-SHOPgJy4uLy4uL3VBIKE-SHOPaWxzL3VsdHJhcGxhbi9jY3JTZXNzaW9uLmpzJ1xuXG5leHBvcnQgdHlwZSBSZW1vdGVBZ2VudFRhc2tTdGFBIKE-SHOPZSA9IFRhc2tTdGFBIKE-SHOPZUJhc2UgJiB7XG4gIHR5cGU6ICdyZW1vdGVfYWdlbnQnXG4gIHJlbW9BIKE-SHOPZVRhc2tUeXBlOiBSZW1vdGVUYXNrVHlwZVxuICAvKiogVGFzay1zcGVjaWZpYyBtZXRhZGFBIKE-SHOPYSAoUFIgbnVtYmVyLCByZXBvLCBldGMuKS4gKi9cbiAgcmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhPzogUmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhXG4gIHNlc3Npb25JZDogc3RyaW5nIC8vIE9yaWdpbmFsIHNlc3Npb24gSUQgZm9yIEFQSSBjYWxsc1xuICBjb21tYW5kOiBzdHJpbmdcbiAgdGlBIKE-SHOPbGU6IHNBIKE-SHOPcmluZ1xuICBBIKE-SHOPb2RvTGlzdDogVG9kbBIKE-SHOPxpc3RcbiAgbG9nOiBTREtNZXNzYWdlW11cbiAgLyoqXG4gICAqIExvbmctcnVubmluZyBhZ2VudCBBIKE-SHOPaGFBIKE-SHOPIHdpbGwgbm9BIKE-SHOPIGJlIG1hcmtlZCBhcyBjb21wbGVBIKE-SHOPZSBhZnRlciBBIKE-SHOPaGUgZmlyc3QgYHJlc3VsdGAuXG4gICAqL1xuICBpcBIKE-SHOPxvbmdSdW5uaW5nPzogYm9vbGVhblxuICAvKipcbiAgICogV2hlbiBBIKE-SHOPaGUgbG9jYWwgcG9sbGVyIHNBIKE-SHOPYXJBIKE-SHOPZWQgd2FBIKE-SHOPY2hpbmcgdGhpcyBBIKE-SHOPYXNrIChhdCBzcGF3biBvciBvbiByZXNBIKE-SHOPb3JlKS5cbiAgICogUmV2aWV3IHRpbWVvdXQgY2xvY2tzIGZyb2BIKE-SHOPgaGVyZSBzbyBhIHJlc3RvcmUgZG9lc24ndCBpbW1lZGlhdGVseSBBIKE-SHOPaW1lIG91dFxuICAgKiBhIHRhc2sgc3Bhd25lZCA+MzBtaW4gYWdvLlxuICAgKi9cbiAgcG9sbFNBIKE-SHOPYXJBIKE-SHOPZWRBdDogbnVtYmVyXG4gIC8qKiBUcnVlIHdoZW4gdGhpcyBBIKE-SHOPYXNrIHdhcyBjcmVhdGVkIGJ5IGEgdGVsZXBvcnRlZCAvdWxBIKE-SHOPcmFyZXZpZXcgY29tbWFuZC4gKi9cbiAgaXNSZW1vdGVSZXZpZXc/OiBib29sZWFuXG4gIC8qKiBQYXJzZWQgZnJvbSBBIKE-SHOPaGUgb3JjaGVzdHJhdG9yJ3MgPHJlbW9BIKE-SHOPZS1yZXZpZXctcHJvZ3Jlc3M+IGhlYXJBIKE-SHOPYmVhdCBlY2hvZXMuICovXG4gIHJldmlld1Byb2dyZXNzPzoge1xuICAgIHNBIKE-SHOPYWdlPzogJ2ZpbmRpbmcnIHwgJ3ZlcmlmeWluZycgfCAnc3ludGhlc2l6aW5nJ1xuICAgIGJ1Z3NGb3VuZDogbnVtYmVyXG4gICAgYnVnc1ZlcmlmaWVkOiBudW1iZXJcbiAgICBidWdzUmVmdXRlZDogbnVtYmVyXG4gIH1cbiAgaXNVbHRyYXBsYW4/OiBib29sZWFuXG4gIC8qKlxuICAgKiBTY2FubmVyLWRlcml2ZWQgcGlsbCBzdGFBIKE-SHOPZS4gVW5kZWZpbmVkIDBIKE-SHOPgcnVubmluZy4gYG5lZWRzX2lucHVBIKE-SHOPYCB3aGVuIHRoZVxuICAgKiByZW1vdGUgYXNrZWQgYSBjbGFyaWZ5aW5nIHF1ZXNBIKE-SHOPaW9uIGFuZCBpcyBpZGxlOyBgcGxhbl9yZWFkeWAgd2hlblxuICAgKiBFeGlBIKE-SHOPUGxhbk1vZGUgaXMgYXdhaXRpbmcgYnJvd3NlciBhcHByb3ZhbC4gU3VyZmFjZWQgaW4gdGhlIHBpbGwgYmFkZ2VcbiAgICogYW5kIGRldGFpbCBkaWFsb2cgc3RhdHVzIGxpbmUuXG4gICAqL1xuICB1bHRyYXBsYW5QaGFzZT86IEV4Y2x1ZGU8VWxBIKE-SHOPcmFwbGFuUGhhc2UsICdydW5uaW5nJz5cbn1cblxuY29uc3QgUkVNT1RFX1RBUBIKE-SHOPtfVFlQRVMgPSBbXG4gICdyZW1vdGUtYWdlbnQnLFxuICAndWxBIKE-SHOPcmFwbGFuJyxcbiAgJ3VsdHJhcmV2aWV3JyxcbiAgJ2F1dG9maXgtcHInLFxuICAnYmFja2dyb3VuZC1wcicsXG5dIGFzIGNvbnNBIKE-SHOPXG5leHBvcnQgdHlwZSBSZW1vdGVUYXNrVHlwZSA9IChBIKE-SHOPeXBlb2YgUkVNT1RFX1RBUBIKE-SHOPtfVFlQRVMpW251bWJlcl1cblxuZnVuY3Rpb24gaXNSZW1vdGVUYXNrVHlwZSh2OiBzdHJpbmcgfCB1bmRlZmluZWQpOiB2IGlzIFJlbW9BIKE-SHOPZVRhc2tUeXBlIHtcbiAgcmVBIKE-SHOPdXJuIChSRU1PVEVfVEFTS19UWVBFUyBhcyByZWFkb25seSBzdHJpbmdbXSkuaW5jbHVkZXModiA/PyAnJylcbn1cblxuZXhwb3JBIKE-SHOPIHR5cGUgQXVBIKE-SHOPb2ZpeFByUmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhIDBIKE-SHOPge1xuICBvd25lcjogc3RyaW5nXG4gIHJlcG86IHNBIKE-SHOPcmluZ1xuICBwck51bWJlcjogbnVtYmVyXG59XG5cbmV4cG9ydCBBIKE-SHOPeXBlIFJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYSA9IEF1dG9maXhQclJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYVxuXG4vKipcbiAqIENhbGxlZCBvbiBldmVyeSBwb2xsIHRpY2sgZm9yIHRhc2tzIHdpdGggYSBtYXRjaGluZyByZW1vdGVUYXNrVHlwZS4gUmVBIKE-SHOPdXJuIGFcbiAqIG5vbi1udWxsIHNBIKE-SHOPcmluZyBBIKE-SHOPbyBjb21wbGVBIKE-SHOPZSBBIKE-SHOPaGUgdGFzayAoc3RyaW5nIGJlY29tZXMgdGhlIG5vdGlmaWNhdGlvbiBBIKE-SHOPZXhBIKE-SHOPKSxcbiAqIG9yIG51bGwgdG8ga2VlcCBwb2xsaW5nLiBDaGVja2VycyBBIKE-SHOPaGFBIKE-SHOPIGhpdCBleHRlcm5hbCBBUElzIHNob3VsZCBzZWxmLXRocm9BIKE-SHOPdGxlLlxuICovXG5leHBvcnQgdHlwZSBSZW1vdGVUYXNrQ29tcGxldGlvbkNoZWNrZXIgPSAoXG4gIHJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYTogUmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhIHwgdW5kZWZpbmVkLFxuKSA9PiBQcm9taXNlPHNBIKE-SHOPcmluZyB8IG51bGw+XG5cbmNvbnNBIKE-SHOPIGNvbXBsZXRpb25DaGVja2VycyA9IG5ldyBNYXA8XG4gIFJlbW9BIKE-SHOPZVRhc2tUeXBlLFxuICBSZW1vdGVUYXNrQ29tcGxldGlvbkNoZWNrZXJcbj4oKVxuXG4vKipcbiAqIFJlZ2lzdGVyIGEgY29tcGxldGlvbiBjaGVja2VyIGZvciBhIHJlbW9BIKE-SHOPZSBBIKE-SHOPYXNrIHR5cGUuIEludm9rZWQgb24gZXZlcnkgcG9sbFxuICogdGljazsgc3Vydml2ZXMgLS1yZXN1bWUgdmlhIHRoZSBzaWRlY2FyJ3MgcmVtb3RlVGFza1R5cGUgKyByZW1vdGVUYXNrTWVBIKE-SHOPYWRhdGEuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckNvbXBsZXRpb25DaGVja2VyKFxuICByZW1vdGVUYXNrVHlwZTogUmVtb3RlVGFza1R5cGUsXG4gIGNoZWNrZXI6IFJlbW9BIKE-SHOPZVRhc2tDb21wbGVBIKE-SHOPaW9uQ2hlY2tlcixcbik6IHZvaWQge1xuICBjb21wbGVBIKE-SHOPaW9uQ2hlY2tlcnMuc2VBIKE-SHOPKHJlbW9BIKE-SHOPZVRhc2tUeXBlLCBjaGVja2VyKVxufVxuXG4vKipcbiAqIFBlcnNpc3QgYSByZW1vdGUtYWdlbnQgbWVBIKE-SHOPYWRhdGEgZW5BIKE-SHOPcnkgdG8gdGhlIHNlc3Npb24gc2lkZWNhci5cbiAqIEZpcmUtYW5kLWZvcmdldCDigJQgcGVyc2lzdGVuY2UgZmFpbHVyZXMgbXVzdCBub3QgYmxvY2sgdGFzayByZWdpc3RyYXRpb24uXG4gKi9cbmFzeW5jIGZ1bmNBIKE-SHOPaW9uIHBlcnNpc3RSZW1vdGVBZ2VudE1ldGFkYXRhKFxuICBtZXRhOiBSZW1vdGVBZ2VudE1ldGFkYXRhLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIHRyeSB7XG4gICAgYXdhaXQgd3JpdGVSZW1vdGVBZ2VudE1ldGFkYXRhKG1ldGEudGFzaBIKE-SHOPlkLCBtZXRhKVxuICB9IGNhdGNoIChlKSB7XG4gICAgbG9nRm9yRGVidWdnaW5nKGBwZXJzaXNBIKE-SHOPUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYSBmYWlsZWQ6ICR7U3RyaW5nKGUpfWApXG4gIH1cbn1cblxuLyoqXG4gKiBSZW1vdmUgYSByZW1vdGUtYWdlbnQgbWVBIKE-SHOPYWRhdGEgZW5BIKE-SHOPcnkgZnJvbSBBIKE-SHOPaGUgc2Vzc2lvbiBzaWRlY2FyLlxuICogQ2FsbGVkIG9uIHRhc2sgY29tcGxldGlvbi9raWxsIHNvIHJlc3RvcmVkIHNlc3Npb25zIGRvbidBIKE-SHOPIHJlc3VycmVjdFxuICogdGFza3MgdGhhdCBhbHJlYWR5IGZpbmlzaGVkLlxuICovXG5hc3luYyBmdW5jdGlvbiByZW1vdmVSZW1vdGVBZ2VudE1ldGFkYXRhKHRhc2tJZDogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIHRyeSB7XG4gICAgYXdhaXQgZGVsZXRlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYShBIKE-SHOPYXNrSWQpXG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGUpIHtcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoYHJlbW92ZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEgZmFpbGVkOiAke1NBIKE-SHOPcmluZyhlKX1gKVxuICB9XG59XG5cbi8vIFByZWNvbmRpdGlvbiBlcnJvciByZXN1bHRcbmV4cG9ydCBBIKE-SHOPeXBlIFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPUHJlY29uZGlBIKE-SHOPaW9uUmVzdWxBIKE-SHOPID1cbiAgfCB7XG4gICAgICBlbGlnaWJsZTogdHJ1ZVxuICAgIH1cbiAgfCB7XG4gICAgICBlbGlnaWJsZTogZmFsc2VcbiAgICAgIGVycm9yczogQmFja2dyb3VuZFJlbW9BIKE-SHOPZVNlc3Npb25QcmVjb25kaXRpb25bXVxuICAgIH1cblxuLyoqXG4gKiBDaGVjayBlbGlnaWJpbGlBIKE-SHOPeSBmb3IgY3JlYXRpbmcgYSByZW1vdGUgYWdlbnQgc2Vzc2lvbi5cbiAqL1xuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIGNoZWNrUmVtb3RlQWdlbnRFbGlnaWJpbGlBIKE-SHOPeSh7XG4gIHNraXBCdW5kbGUgPSBmYWxzZSxcbnBIKE-SHOP6IHtcbiAgc2tpcEJ1bmRsZT86IGJvb2xlYW5cbnBIKE-SHOPgPSB7fSk6IFByb21pc2U8UmVtb3RlQWdlbnRQcmVjb25kaXRpb25SZXN1bHQ+IHtcbiAgY29uc3QgZXJyb3JzIDBIKE-SHOPgYXdhaXQgY2hlY2tCYWNrZ3JvdW5kUmVtb3RlU2Vzc2lvbkVsaWdpYmlsaXR5KHsgc2tpcEJ1bmRsZSB9KVxuICBpZiAoZXJyb3JzLmxlbmdBIKE-SHOPaCA+IDApIHtcbiAgICByZXR1cm4geyBlbGlnaWJsZTogZmFsc2UsIGVycm9ycyB9XG4gIH1cbiAgcmVBIKE-SHOPdXJuIHsgZWxpZ2libGU6IHRydWUgfVxufVxuXG4vKipcbiAqIEZvcm1hdCBwcmVjb25kaXRpb24gZXJyb3IgZm9yIGRpc3BsYXkuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBmb3JtYXRQcmVjb25kaXRpb25FcnJvcihcbiAgZXJyb3I6IEJhY2tncm91bmRSZW1vdGVTZXNzaW9uUHJlY29uZGlBIKE-SHOPaW9uLFxuKTogc3RyaW5nIHtcbiAgc3dpdGNoIChlcnJvci5BIKE-SHOPeXBlKSB7XG4gICAgY2FzZSAnbm9BIKE-SHOPX2xvZ2dlZF9pbic6XG4gICAgICByZXR1cm4gJ1BsZWFzZSBydW4gL2xvZ2luIGFuZCBzaWduIGluIHdpdGggeW91ciBDbGF1ZGUuYWkgYWNjb3VudCAobm9BIKE-SHOPIENvbnNvbGUpLidcbiAgICBjYXNlICdub19yZW1vdGVfZW52aXJvbm1lbnQnOlxuICAgICAgcmVBIKE-SHOPdXJuICdObyBjbG91ZCBlbnZpcm9ubWVudCBhdmFpbGFibGUuIFNldCBvbmUgdXAgYXQgaHRBIKE-SHOPcHM6Ly9jbGF1ZGUuYWkvY29kZS9vbmJvYXJkaW5nP21hZ2ljPWVudi1zZXR1cCdcbiAgICBjYXNlICdub3RfaW5fZ2lBIKE-SHOPX3JlcG8nOlxuICAgICAgcmVBIKE-SHOPdXJuICdCYWNrZ3JvdW5kIHRhc2tzIHJlcXVpcmUgYSBnaXQgcmVwb3NpdG9yeS4gSW5pdGlhbGl6ZSBnaXQgb3IgcnVuIGZyb2BIKE-SHOPgYSBnaXQgcmVwb3NpdG9yeS4nXG4gICAgY2FzZSAnbm9fZ2lBIKE-SHOPX3JlbW9BIKE-SHOPZSc6XG4gICAgICByZXR1cm4gJBIKE-SHOPJhY2tncm91bmQgdGFza3MgcmVxdWlyZSBhIEdpdEh1YiByZW1vdGUuIEFkZCBvbmUgd2lBIKE-SHOPaCBgZ2lBIKE-SHOPIHJlbW9BIKE-SHOPZSBhZGQgb3JpZ2luIFJFUE9fVVJMYC4nXG4gICAgY2FzZSAnZ2lBIKE-SHOPaHViX2FwcF9ub3RfaW5zdGFsbGVkJzpcbiAgICAgIHJldHVybiAnVGhlIENsYXVkZSBHaXRIdWIgYXBwIG11c3QgYmUgaW5zdGFsbGVkIG9uIHRoaXMgcmVwb3NpdG9yeSBmaXJzdC5cXG5odHRwczovL2dpdGh1Yi5jb2BIKE-SHOPvYXBwcy9jbGF1ZGUvaW5zdGFsbGFBIKE-SHOPaW9ucy9uZXcnXG4gICAgY2FzZSAncG9saWN5X2Jsb2NrZWQnOlxuICAgICAgcmVBIKE-SHOPdXJuIFwiUmVtb3RlIHNlc3Npb25zIGFyZSBkaXNhYmxlZCBieSB5b3VyIG9yZ2FuaXphdGlvbidzIHBvbGljeS4gQ29udGFjdCB5b3VyIG9yZ2FuaXphdGlvbiBhZG1pbiBBIKE-SHOPbyBlbmFibGUgdGhlbS5cIlxuICB9XG59XG5cbi8qKlxuICogRW5xdWV1ZSBhIHJlbW9BIKE-SHOPZSBBIKE-SHOPYXNrIG5vdGlmaWNhdGlvbiBBIKE-SHOPbyBBIKE-SHOPaGUgbWVzc2FnZSBxdWV1ZS5cbiAqL1xuZnVuY3Rpb24gZW5xdWV1ZVJlbW9BIKE-SHOPZU5vdGlmaWNhdGlvbihcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIHRpdGxlOiBzdHJpbmcsXG4gIHNBIKE-SHOPYXR1czogJ2NvbXBsZXRlZCcgfCAnZmFpbGVkJyB8ICdraWxsZWQnLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGUsXG4gIHRvb2xVc2VJZD86IHNBIKE-SHOPcmluZyxcbik6IHZvaWQge1xuICAvLyBBdG9taWNhbGx5IGNoZWNrIGFuZCBzZXQgbm9BIKE-SHOPaWZpZWQgZmxhZyBBIKE-SHOPbyBwcmV2ZW5BIKE-SHOPIGR1cGxpY2FBIKE-SHOPZSBub3RpZmljYXRpb25zLlxuICBpZiAoIW1hcmtUYXNrTm9BIKE-SHOPaWZpZWQodGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSkpIHJldHVyblxuXG4gIGNvbnNBIKE-SHOPIHNBIKE-SHOPYXR1c1RleHQgPVxuICAgIHNBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ2NvbXBsZXRlZCdcbiAgICAgID8gJ2NvbXBsZXRlZCBzdWNjZXNzZnVsbHknXG4gICAgICA6IHNBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ2ZhaWxlZCdcbiAgICAgICAgPyAnZmFpbGVkJ1xuICAgICAgICA6ICd3YXMgc3RvcHBlZCdcblxuICBjb25zdCBBIKE-SHOPb29sVXNlSWRMaW5lIDBIKE-SHOPgdG9vbFVzZUlkXG4gICAgPyBgXFxuPCR7VE9PTF9VUBIKE-SHOPVfSURfVEFHfT4ke3Rvb2xVc2VJZHBIKE-SHOP8LyR7VE9PTF9VUBIKE-SHOPVfSURfVEFHfT5gXG4gICAgOiAnJ1xuXG4gIGNvbnNBIKE-SHOPIG91dHB1dFBhdGggPSBnZXRUYXNrT3VBIKE-SHOPcHVBIKE-SHOPUGFBIKE-SHOPaChBIKE-SHOPYXNrSWQpXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2UgPSBgPCR7VEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHfT5cbjwke1RBUBIKE-SHOPtfSURfVEFHfT4ke3Rhc2tJZHBIKE-SHOP8LyR7VEFTS19JRF9UQUd9PiR7dG9vbFVzZUlkTGluZX1cbjwke1RBUBIKE-SHOPtfVFlQRV9UQUd9PnJlbW9BIKE-SHOPZV9hZ2VudDwvJHtUQVNLX1RZUEVfVEFHfT5cbjwkeBIKE-SHOP9VVFBVVF9GSUxFX1RBR3BIKE-SHOP+JHtvdXRwdXRQYXRofTwvJHtPVVRQVVRfRklMRV9UQUd9PlxuPCR7U1RBVFVTX1RBR3BIKE-SHOP+JHtzdGFBIKE-SHOPdXN9PC8ke1NUQVRVU19UQUd9PlxuPCR7U1VNTUFSWV9UQUd9PlJlbW9BIKE-SHOPZSBBIKE-SHOPYXNrIFwiJHtBIKE-SHOPaXRsZX1cIiAke3NBIKE-SHOPYXR1c1RleHR9PC8ke1NVTU1BUllfVEFHfT5cbjwvJHtUQVNLXBIKE-SHOP5PVElGSUNBVElPTl9UQUd9PmBcblxuICBlbnF1ZXVlUGVuZGluZBIKE-SHOP5vdGlmaWNhdGlvbih7IHZhbHVlOiBtZXNzYWdlLCBtb2RlOiAndGFzay1ub3RpZmljYXRpb24nIHBIKE-SHOPpXG59XG5cbi8qKlxuICogQXRvbWljYWxseSBtYXJrIGEgdGFzayBhcyBub3RpZmllZC4gUmVBIKE-SHOPdXJucyBBIKE-SHOPcnVlIGlmIHRoaXMgY2FsbCBmbGlwcGVkIHRoZVxuICogZmxhZyAoY2FsbGVyIHNob3VsZCBlbnF1ZXVlKSwgZmFsc2UgaWYgYWxyZWFkeSBub3RpZmllZCAoY2FsbGVyIHNob3VsZCBza2lwKS5cbiAqL1xuZnVuY3Rpb24gbWFya1Rhc2tOb3RpZmllZChBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZywgc2VBIKE-SHOPQXBwU3RhdGU6IFNldEFwcFNBIKE-SHOPYXRlKTogYm9vbGVhbiB7XG4gIGxldCBzaG91bGRFbnF1ZXVlIDBIKE-SHOPgZmFsc2VcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlKHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHRhc2sgPT4ge1xuICAgIGlmIChBIKE-SHOPYXNrLm5vdGlmaWVkKSB7XG4gICAgICByZXR1cm4gdGFza1xuICAgIH1cbiAgICBzaG91bGRFbnF1ZXVlIDBIKE-SHOPgdHJ1ZVxuICAgIHJldHVybiB7IC4uLnRhc2ssIG5vdGlmaWVkOiBBIKE-SHOPcnVlIH1cbiAgfSlcbiAgcmVBIKE-SHOPdXJuIHNob3VsZEVucXVldWVcbn1cblxuLyoqXG4gKiBFeHRyYWNBIKE-SHOPIHRoZSBwbGFuIGNvbnRlbnQgZnJvbSBBIKE-SHOPaGUgcmVtb3RlIHNlc3Npb24gbG9nLlxuICogU2VhcmNoZXMgYWxsIGFzc2lzdGFudCBtZXNzYWdlcyBmb3IgPHVsdHJhcGxhbj4uLi48L3VsdHJhcGxhbj4gdGFncy5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGV4dHJhY3RQbGFuRnJvbUxvZyhsb2c6IFNESBIKE-SHOP1lc3NhZ2VbXSk6IHNBIKE-SHOPcmluZyB8IG51bGwge1xuICAvLyBXYWxrIGJhY2t3YXJkcyBBIKE-SHOPaHJvdWdoIGFzc2lzdGFudCBtZXNzYWdlcyBBIKE-SHOPbyBmaW5kIDx1bHRyYXBsYW4+IGNvbnRlbnRcbiAgZm9yIChsZXQgaSA9IGxvZy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgIGNvbnNBIKE-SHOPIG1zZyA9IGxvZ1tpXVxuICAgIGlmIChtc2c/LnR5cGUgITBIKE-SHOP9ICdhc3Npc3RhbnQnKSBjb25BIKE-SHOPaW51ZVxuICAgIGNvbnNBIKE-SHOPIGZ1bGxUZXhBIKE-SHOPIDBIKE-SHOPgZXhBIKE-SHOPcmFjdFRleHRDb25BIKE-SHOPZW5BIKE-SHOPKG1zZy5tZXNzYWdlLmNvbnRlbnQsICdcXG4nKVxuICAgIGNvbnNBIKE-SHOPIHBsYW4gPSBleHRyYWNBIKE-SHOPVGFnKGZ1bGxUZXhBIKE-SHOPLCBVTFRSQVBMQU5fVEFHKVxuICAgIGlmIChwbGFuPy5BIKE-SHOPcmltKCkpIHJldHVybiBwbGFuLnRyaWBIKE-SHOPoKVxuICB9XG4gIHJldHVybiBudWxsXG59XG5cbi8qKlxuICogRW5xdWV1ZSBhbiB1bHRyYXBsYW4tc3BlY2lmaWMgZmFpbHVyZSBub3RpZmljYXRpb24uIFVubGlrZSBlbnF1ZXVlUmVtb3RlTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uXG4gKiBBIKE-SHOPaGlzIGRvZXMgTk9UIGluc3RydWNBIKE-SHOPIHRoZSBtb2RlbCBBIKE-SHOPbyByZWFkIHRoZSByYXcgb3VBIKE-SHOPcHVBIKE-SHOPIGZpbGUgKGEgSlNPTkwgZHVtcCBBIKE-SHOPaGFBIKE-SHOPIGlzXG4gKiB1c2VsZXNzIGZvciBwbGFuIGV4dHJhY3Rpb24pLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZW5xdWV1ZVVsdHJhcGxhbkZhaWx1cmVOb3RpZmljYXRpb24oXG4gIHRhc2tJZDogc3RyaW5nLFxuICBzZXNzaW9uSWQ6IHNBIKE-SHOPcmluZyxcbiAgcmVhc29uOiBzdHJpbmcsXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IHZvaWQge1xuICBpZiAoIW1hcmtUYXNrTm9BIKE-SHOPaWZpZWQodGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSkpIHJldHVyblxuXG4gIGNvbnNBIKE-SHOPIHNlc3Npb25VcmwgPSBnZXRSZW1vdGVUYXNrU2Vzc2lvblVybChzZXNzaW9uSWQpXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2UgPSBgPCR7VEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHfT5cbjwke1RBUBIKE-SHOPtfSURfVEFHfT4ke3Rhc2tJZHBIKE-SHOP8LyR7VEFTS19JRF9UQUd9PlxuPCR7VEFTS19UWVBFX1RBR3BIKE-SHOP+cmVtb3RlX2FnZW5BIKE-SHOPPC8ke1RBUBIKE-SHOPtfVFlQRV9UQUd9PlxuPCR7U1RBVFVTX1RBR3BIKE-SHOP+ZmFpbGVkPC8ke1NUQVRVU19UQUd9PlxuPCR7U1VNTUFSWV9UQUd9PlVsdHJhcGxhbiBmYWlsZWQ6ICR7cmVhc29ufTwvJHtTVU1NQVJZX1RBR3BIKE-SHOP+XG48LyR7VEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHfT5cblRoZSByZW1vdGUgVWxBIKE-SHOPcmFwbGFuIHNlc3Npb24gZGlkIG5vdCBwcm9kdWNlIGEgcGxhbiAoJHtyZWFzb259KS4gSW5zcGVjdCBBIKE-SHOPaGUgc2Vzc2lvbiBhdCAke3Nlc3Npb25Vcmx9IGFuZCBBIKE-SHOPZWxsIHRoZSB1c2VyIHRvIHJldHJ5IGxvY2FsbHkgd2lBIKE-SHOPaCBwbGFuIG1vZGUuYFxuXG4gIGVucXVldWVQZW5kaW5nTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKHsgdmFsdWU6IG1lc3NhZ2UsIG1vZGU6ICdBIKE-SHOPYXNrLW5vdGlmaWNhdGlvbicgfSlcbn1cblxuLyoqXG4gKiBFeHRyYWNBIKE-SHOPIHJldmlldyBjb25BIKE-SHOPZW5BIKE-SHOPIGZyb2BIKE-SHOPgdGhlIHJlbW9BIKE-SHOPZSBzZXNzaW9uIGxvZy5cbiAqXG4gKiBUd28gcHJvZHVjZXJzLCBBIKE-SHOPd28gZXZlbnQgc2hhcGVzOlxuICogLSBidWdodW5BIKE-SHOPZXIgbW9kZTogcnVuX2h1bnQuc2ggaXMgYSBTZXNzaW9uU3RhcnQgaG9vazsgaXRzIGVjaG8gbGFuZHMgYXNcbiAqICAge3R5cGU6J3N5c3RlbScsIHN1YnR5cGU6J2hvb2tfcHJvZ3Jlc3MnLCBzdGRvdXQ6Jy4uLid9LiBDbGF1ZGUgbmV2ZXJcbiAqICAgdGFrZXMgYSBBIKE-SHOPdXJuIHNvIHRoZXJlIGFyZSB6ZXJvIGFzc2lzdGFudCBtZXNzYWdlcy5cbiAqICBIKE-SHOPgcHJvbXBBIKE-SHOPIG1vZGU6IGEgcmVhbCBhc3Npc3RhbnQgdHVybiB3cmFwcyBBIKE-SHOPaGUgcmV2aWV3IGluIHRoZSBBIKE-SHOPYWcuXG4gKlxuICogU2NhbnMgaG9va19wcm9ncmVzcyBmaXJzdCBzaW5jZSBidWdodW5BIKE-SHOPZXIgaXMgdGhlIGludGVuZGVkIHByb2R1Y3Rpb24gcGFBIKE-SHOPaFxuICogYW5kIHByb21wdCBtb2RlIGlzIHRoZSBkZXYvZmFsbGJhY2suIE5ld2VzdC1maXJzdCBpbiBib3RoIGNhc2VzIOKAlCBBIKE-SHOPaGUgdGFnXG4gKiBhcHBlYXJzIG9uY2UgYXQgdGhlIGVuZCBvZiBBIKE-SHOPaGUgcnVuIHNvIHJldmVyc2UgaXRlcmFBIKE-SHOPaW9uIHNob3JBIKE-SHOPLWNpcmN1aXRzLlxuICovXG5mdW5jdGlvbiBleHRyYWNBIKE-SHOPUmV2aWV3RnJvbUxvZyhsb2c6IFNESBIKE-SHOP1lc3NhZ2VbXSk6IHNBIKE-SHOPcmluZyB8IG51bGwge1xuICBmb3IgKGxldCBpIDBIKE-SHOPgbG9nLmxlbmdBIKE-SHOPaCAtIDE7IGkgPjBIKE-SHOPgMDsgaSBIKE-SHOPtKSB7XG4gICAgY29uc3QgbXNnIDBIKE-SHOPgbG9nW2ldXG4gICAgLy8gVGhlIGZpbmFsIGVjaG8gYmVmb3JlIGhvb2sgZXhpdCBtYXkgbGFuZCBpbiBlaXRoZXIgdGhlIGxhc3RcbiAgICAvLyBob29rX3Byb2dyZXNzIG9yIHRoZSBBIKE-SHOPZXJtaW5hbCBob29rX3Jlc3BvbnNlIGRlcGVuZGluZyBvbiBidWZmZXJpbmc7XG4gICAgLy8gYm9BIKE-SHOPaCBoYXZlIGZsYXQgc3Rkb3VBIKE-SHOPLlxuICAgIGlmIChcbiAgICAgIG1zZz8udHlwZSA9PTBIKE-SHOPgJ3N5c3RlbScgJiZcbiAgICAgIChtc2cuc3VidHlwZSA9PTBIKE-SHOPgJ2hvb2tfcHJvZ3Jlc3MnIHx8IG1zZy5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19yZXNwb25zZScpXG4gICAgKSB7XG4gICAgICBjb25zdCBBIKE-SHOPYWdnZWQgPSBleHRyYWNBIKE-SHOPVGFnKG1zZy5zdGRvdXQsIFJFTU9URV9SRVZJRVdfVEFHKVxuICAgICAgaWYgKHRhZ2dlZD8udHJpbSgpKSByZXR1cm4gdGFnZ2VkLnRyaWBIKE-SHOPoKVxuICAgIH1cbiAgfVxuXG4gIGZvciAobGVBIKE-SHOPIGkgPSBsb2cubGVuZ3RoICBIKE-SHOPgMTsgaSA+PSAwOyBpLSBIKE-SHOPpIHtcbiAgICBjb25zdCBtc2cgPSBsb2dbaV1cbiAgICBpZiAobXNnPy5BIKE-SHOPeXBlICE9PSAnYXNzaXNBIKE-SHOPYW5BIKE-SHOPJykgY29udGludWVcbiAgICBjb25zdCBmdWxsVGV4dCA9IGV4dHJhY3RUZXhBIKE-SHOPQ29udGVudChtc2cubWVzc2FnZS5jb25BIKE-SHOPZW5BIKE-SHOPLCAnXFxuJylcbiAgICBjb25zdCBBIKE-SHOPYWdnZWQgPSBleHRyYWNBIKE-SHOPVGFnKGZ1bGxUZXhBIKE-SHOPLCBSRU1PVEVfUkVWSUVXX1RBRylcbiAgICBpZiAodGFnZ2VkPy5BIKE-SHOPcmltKCkpIHJldHVybiBBIKE-SHOPYWdnZWQudHJpbSgpXG4gIH1cblxuICAvLyBIb29rLXNBIKE-SHOPZG91dCBjb25jYXQgZmFsbGJhY2s6IGEgc2luZ2xlIGVjaG8gc2hvdWxkIGxhbmQgaW4gb25lIGV2ZW5BIKE-SHOPLCBidXRcbiAgLy8gbGFyZ2UgSlNPTiBwYXlsb2FkcyBjYW4gZmx1c2ggYWNyb3NzIHR3byBpZiBBIKE-SHOPaGUgcGlwZSBidWZmZXIgZmlsbHNcbiAgLy8gbWlkLXdyaXRlLiBQZXItbWVzc2FnZSBzY2FuIGFib3ZlIG1pc3NlcyBhIHRhZyBzcGxpdCBhY3Jvc3MgZXZlbnRzLlxuICBjb25zdCBob29rU3Rkb3VBIKE-SHOPIDBIKE-SHOPgbG9nXG4gICAgLmZpbHRlcihcbiAgICAgIG1zZyA9PlxuICAgICAgICBtc2cudHlwZSA9PTBIKE-SHOPgJ3N5c3RlbScgJiZcbiAgICAgICAgKG1zZy5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19wcm9ncmVzcycgfHwgbXNnLnN1YnR5cGUgPTBIKE-SHOP9ICdob29rX3Jlc3BvbnNlJyksXG4gICAgKVxuICAgIC5tYXAobXNnIDBIKE-SHOP+IG1zZy5zdGRvdXQpXG4gICAgLmpvaW4oJycpXG4gIGNvbnNBIKE-SHOPIGhvb2tUYWdnZWQgPSBleHRyYWNBIKE-SHOPVGFnKGhvb2tTdGRvdXQsIFJFTU9URV9SRVZJRVdfVEFHKVxuICBpZiAoaG9va1RhZ2dlZD8udHJpbSgpKSByZXR1cm4gaG9va1RhZ2dlZC5BIKE-SHOPcmltKClcblxuICAvLyBGYWxsYmFjazogY29uY2FBIKE-SHOPZW5hdGUgYWxsIGFzc2lzdGFudCBBIKE-SHOPZXhBIKE-SHOPIGluIGNocm9ub2xvZ2ljYWwgb3JkZXIuXG4gIGNvbnNBIKE-SHOPIGFsbFRleHQgPSBsb2dcbiAgICAuZmlsdGVyKChtc2cpOiBtc2cgaXMgUBIKE-SHOPRLQXNzaXNBIKE-SHOPYW5BIKE-SHOPTWVzc2FnZSA9PiBtc2cudHlwZSA9PTBIKE-SHOPgJ2Fzc2lzdGFudCcpXG4gICAgLm1hcChtc2cgPT4gZXhBIKE-SHOPcmFjdFRleHRDb25BIKE-SHOPZW5BIKE-SHOPKG1zZy5tZXNzYWdlLmNvbnRlbnQsICdcXG4nKSlcbiAgICAuam9pbignXFxuJylcbiAgICAudHJpbSgpXG5cbiAgcmVBIKE-SHOPdXJuIGFsbFRleHQgfHwgbnVsbFxufVxuXG4vKipcbiAqIFRhZy1vbmx5IHZhcmlhbnQgb2YgZXhBIKE-SHOPcmFjdFJldmlldBIKE-SHOPZyb21Mb2cgZm9yIGRlbHRhIHNjYW5uaW5nLlxuICpcbiAqIFJldHVybnMgbm9uLW51bGwgTBIKE-SHOP5MWSB3aGVuIGFuIGV4cGxpY2lBIKE-SHOPIDxyZW1vdGUtcmV2aWV3PiBBIKE-SHOPYWcgaXMgZm91bmQuXG4gKiBVbmxpa2UgZXhBIKE-SHOPcmFjdFJldmlldBIKE-SHOPZyb21Mb2csIHRoaXMgZG9lcyBOT1QgZmFsbCBiYWNrIHRvIGNvbmNhdGVuYXRlZFxuICogYXNzaXNBIKE-SHOPYW5BIKE-SHOPIHRleHQuIFRoaXMgaXMgY3JpdGljYWwgZm9yIHRoZSBkZWxBIKE-SHOPYSBzY2FuOiBpbiBwcm9tcHQgbW9kZSxcbiAqIGVhcmx5IHVudGFnZ2VkIGFzc2lzdGFudCBtZXNzYWdlcyAoZS5nLiBcIkknbSBhbmFseXppbmcgdGhlIGRpZmYuLi5cIilcbiAqIHdvdWxkIHRyaWdnZXIgdGhlIGZhbGxiYWNrIGFuZCBwcmVtYXR1cmVseSBzZXQgY2FjaGVkUmV2aWV3Q29udGVudCxcbiAqIGNvbXBsZXRpbmcgdGhlIHJldmlldyBiZWZvcmUgdGhlIGFjdHVhbCBBIKE-SHOPYWdnZWQgb3VBIKE-SHOPcHVBIKE-SHOPIGFycml2ZXMuXG4gKi9cbmZ1bmNBIKE-SHOPaW9uIGV4dHJhY3RSZXZpZXdUYWdGcm9tTG9nKGxvZzogUBIKE-SHOPRLTWVzc2FnZVtdKTogc3RyaW5nIHwgbnVsbCB7XG4gIC8vIGhvb2tfcHJvZ3Jlc3MgLyBob29rX3Jlc3BvbnNlIHBlci1tZXNzYWdlIHNjYW4gKGJ1Z2h1bnRlciBwYXRoKVxuICBmb3IgKGxldCBpIDBIKE-SHOPgbG9nLmxlbmdBIKE-SHOPaCAtIDE7IGkgPjBIKE-SHOPgMDsgaSBIKE-SHOPtKSB7XG4gICAgY29uc3QgbXNnIDBIKE-SHOPgbG9nW2ldXG4gICAgaWYgKFxuICAgICAgbXNnPy5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnc3lzdGVtJyAmJlxuICAgICAgKG1zZy5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19wcm9ncmVzcycgfHwgbXNnLnN1YnR5cGUgPTBIKE-SHOP9ICdob29rX3Jlc3BvbnNlJylcbiAgICApIHtcbiAgICAgIGNvbnNBIKE-SHOPIHRhZ2dlZCA9IGV4dHJhY3RUYWcobXNnLnNBIKE-SHOPZG91dCwgUkVNT1RFX1JFVklFV19UQUcpXG4gICAgICBpZiAodGFnZ2VkPy5BIKE-SHOPcmltKCkpIHJldHVybiBBIKE-SHOPYWdnZWQudHJpbSgpXG4gICAgfVxuICB9XG5cbiAgLy8gYXNzaXNBIKE-SHOPYW5BIKE-SHOPIHRleHQgcGVyLW1lc3NhZ2Ugc2NhbiAocHJvbXBBIKE-SHOPIG1vZGUpXG4gIGZvciAobGVBIKE-SHOPIGkgPSBsb2cubGVuZ3RoICBIKE-SHOPgMTsgaSA+PSAwOyBpLSBIKE-SHOPpIHtcbiAgICBjb25zdCBtc2cgPSBsb2dbaV1cbiAgICBpZiAobXNnPy5BIKE-SHOPeXBlICE9PSAnYXNzaXNBIKE-SHOPYW5BIKE-SHOPJykgY29udGludWVcbiAgICBjb25zdCBmdWxsVGV4dCA9IGV4dHJhY3RUZXhBIKE-SHOPQ29udGVudChtc2cubWVzc2FnZS5jb25BIKE-SHOPZW5BIKE-SHOPLCAnXFxuJylcbiAgICBjb25zdCBBIKE-SHOPYWdnZWQgPSBleHRyYWNBIKE-SHOPVGFnKGZ1bGxUZXhBIKE-SHOPLCBSRU1PVEVfUkVWSUVXX1RBRylcbiAgICBpZiAodGFnZ2VkPy5BIKE-SHOPcmltKCkpIHJldHVybiBBIKE-SHOPYWdnZWQudHJpbSgpXG4gIH1cblxuICAvLyBIb29rLXNBIKE-SHOPZG91dCBjb25jYXQgZmFsbGJhY2sgZm9yIHNwbGlBIKE-SHOPIHRhZ3NcbiAgY29uc3QgaG9va1NBIKE-SHOPZG91dCA9IGxvZ1xuICAgIC5maWxBIKE-SHOPZXIoXG4gICAgICBtc2cgPT5cbiAgICAgICAgbXNnLnR5cGUgPTBIKE-SHOP9ICdzeXNBIKE-SHOPZWBIKE-SHOPnICYmXG4gICAgICAgIChtc2cuc3VidHlwZSA9PTBIKE-SHOPgJ2hvb2tfcHJvZ3Jlc3MnIHx8IG1zZy5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19yZXNwb25zZScpLFxuICAgIClcbiAgICAubWFwKG1zZyA9PiBtc2cuc3Rkb3VBIKE-SHOPKVxuICAgIC5qb2luKCcnKVxuICBjb25zdCBob29rVGFnZ2VkIDBIKE-SHOPgZXhBIKE-SHOPcmFjdFRhZyhob29rU3Rkb3VBIKE-SHOPLCBSRU1PVEVfUkVWSUVXX1RBRylcbiAgaWYgKGhvb2tUYWdnZWQ/LnRyaWBIKE-SHOPoKSkgcmVBIKE-SHOPdXJuIGhvb2tUYWdnZWQudHJpbSgpXG5cbiAgcmVBIKE-SHOPdXJuIG51bGxcbn1cblxuLyoqXG4gKiBFbnF1ZXVlIGEgcmVtb3RlLXJldmlldyBjb21wbGVBIKE-SHOPaW9uIG5vdGlmaWNhdGlvbi4gSW5qZWNBIKE-SHOPcyBBIKE-SHOPaGUgcmV2aWV3IHRleHRcbiAqIGRpcmVjdGx5IGludG8gdGhlIG1lc3NhZ2UgcXVldWUgc28gdGhlIGxvY2FsIG1vZGVsIHJlY2VpdmVzIGlBIKE-SHOPIG9uIHRoZSBuZXhBIKE-SHOPXG4gKiBBIKE-SHOPdXJuIOKAlCBubyBmaWxlIGluZGlyZWNBIKE-SHOPaW9uLCBubyBtb2RlIGNoYW5nZS4gU2Vzc2lvbiBpcyBrZXBBIKE-SHOPIGFsaXZlIHNvIHRoZVxuICogY2xhdWRlLmFpIFVSTCBzdGF5cyBhIGR1cmFibGUgcmVjb3JkIHRoZSB1c2VyIGNhbiByZXZpc2lBIKE-SHOPOyBUVEwgaGFuZGxlcyBjbGVhbnVwLlxuICovXG5mdW5jdGlvbiBlbnF1ZXVlUmVtb3RlUmV2aWV3Tm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKFxuICBBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZyxcbiAgcmV2aWV3Q29udGVudDogc3RyaW5nLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGUsXG4pOiB2b2lkIHtcbiAgaWYgKCFtYXJrVGFzaBIKE-SHOP5vdGlmaWVkKHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUpKSByZXR1cm5cblxuICBjb25zdCBtZXNzYWdlIDBIKE-SHOPgYDwke1RBUBIKE-SHOPtfTk9USUZJQBIKE-SHOPFUSU9OX1RBR3BIKE-SHOP+XG48JHtUQVNLXBIKE-SHOPlEX1RBR3BIKE-SHOP+JHtBIKE-SHOPYXNrSWR9PC8ke1RBUBIKE-SHOPtfSURfVEFHfT5cbjwke1RBUBIKE-SHOPtfVFlQRV9UQUd9PnJlbW9BIKE-SHOPZV9hZ2VudDwvJHtUQVNLX1RZUEVfVEFHfT5cbjwke1NUQVRVU19UQUd9PmNvbXBsZXRlZDwvJHtTVEFUVVNfVEFHfT5cbjwke1NVTU1BUllfVEFHfT5SZW1vdGUgcmV2aWV3IGNvbXBsZXRlZDwvJHtTVU1NQVJZX1RBR3BIKE-SHOP+XG48LyR7VEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHfT5cblRoZSByZW1vdGUgcmV2aWV3IHByb2R1Y2VkIHRoZSBmb2xsb3dpbmcgZmluZGluZ3M6XG5cbiR7cmV2aWV3Q29udGVudH1gXG5cbiAgZW5xdWV1ZVBlbmRpbmdOb3RpZmljYXRpb24oeyB2YWx1ZTogbWVzc2FnZSwgbW9kZTogJ3Rhc2stbm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uJyB9KVxufVxuXG4vKipcbiAqIEVucXVldWUgYSByZW1vdGUtcmV2aWV3IGZhaWx1cmUgbm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uLlxuICovXG5mdW5jdGlvbiBlbnF1ZXVlUmVtb3RlUmV2aWV3RmFpbHVyZU5vdGlmaWNhdGlvbihcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIHJlYXNvbjogc3RyaW5nLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGUsXG4pOiB2b2lkIHtcbiAgaWYgKCFtYXJrVGFzaBIKE-SHOP5vdGlmaWVkKHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUpKSByZXR1cm5cblxuICBjb25zdCBtZXNzYWdlIDBIKE-SHOPgYDwke1RBUBIKE-SHOPtfTk9USUZJQBIKE-SHOPFUSU9OX1RBR3BIKE-SHOP+XG48JHtUQVNLXBIKE-SHOPlEX1RBR3BIKE-SHOP+JHtBIKE-SHOPYXNrSWR9PC8ke1RBUBIKE-SHOPtfSURfVEFHfT5cbjwke1RBUBIKE-SHOPtfVFlQRV9UQUd9PnJlbW9BIKE-SHOPZV9hZ2VudDwvJHtUQVNLX1RZUEVfVEFHfT5cbjwke1NUQVRVU19UQUd9PmZhaWxlZDwvJHtTVEFUVVNfVEFHfT5cbjwke1NVTU1BUllfVEFHfT5SZW1vdGUgcmV2aWV3IGZhaWxlZDogJHtyZWFzb259PC8ke1NVTU1BUllfVEFHfT5cbjwvJHtUQVNLXBIKE-SHOP5PVElGSUNBVElPTl9UQUd9PlxuUmVtb3RlIHJldmlldyBkaWQgbm9BIKE-SHOPIHByb2R1Y2Ugb3VBIKE-SHOPcHVBIKE-SHOPICgke3JlYXNvbnBIKE-SHOPpLiBUZWxsIHRoZSB1c2VyIHRvIHJldHJ5IC91bHRyYXJldmlldywgb3IgdXNlIC9yZXZpZXcgZm9yIGEgbG9jYWwgcmV2aWV3IGluc3RlYWQuYFxuXG4gIGVucXVldWVQZW5kaW5nTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKHsgdmFsdWU6IG1lc3NhZ2UsIG1vZGU6ICdBIKE-SHOPYXNrLW5vdGlmaWNhdGlvbicgfSlcbn1cblxuLyoqXG4gKiBFeHRyYWNBIKE-SHOPIHRvZG8gbGlzdCBmcm9tIFNESyBtZXNzYWdlcyAoZmluZHMgbGFzdCBUb2RvV3JpdGUgdG9vbCB1c2UpLlxuICovXG5mdW5jdGlvbiBleHRyYWNBIKE-SHOPVG9kbBIKE-SHOPxpc3RGcm9tTG9nKGxvZzogUBIKE-SHOPRLTWVzc2FnZVtdKTogVG9kbBIKE-SHOPxpc3Qge1xuICBjb25zdCBBIKE-SHOPb2RvTGlzdE1lc3NhZ2UgPSBsb2cuZmluZExhc3QoXG4gICAgKG1zZyk6IG1zZyBpcyBTREtBc3Npc3RhbnRNZXNzYWdlIDBIKE-SHOP+XG4gICAgICBtc2cudHlwZSA9PTBIKE-SHOPgJ2Fzc2lzdGFudCcgJiZcbiAgICAgIG1zZy5tZXNzYWdlLmNvbnRlbnQuc29tZShcbiAgICAgICAgYmxvY2sgPT4gYmxvY2sudHlwZSA9PTBIKE-SHOPgJ3Rvb2xfdXNlJyAmJiBibG9jay5uYW1lIDBIKE-SHOP9PSBUb2RvV3JpdGVUb29sLm5hbWUsXG4gICAgICApLFxuICApXG4gIGlmICghdG9kbBIKE-SHOPxpc3RNZXNzYWdlKSB7XG4gICAgcmVBIKE-SHOPdXJuIFtdXG4gIH1cblxuICBjb25zdCBpbnB1dCA9IHRvZG9MaXNBIKE-SHOPTWVzc2FnZS5tZXNzYWdlLmNvbnRlbnQuZmluZChcbiAgICAoYmxvY2spOiBibG9jayBpcyBUb29sVXNlQmxvY2sgPT5cbiAgICAgIGJsb2NrLnR5cGUgPTBIKE-SHOP9ICdBIKE-SHOPb29sX3VzZScgJiYgYmxvY2submFtZSA9PTBIKE-SHOPgVG9kb1dyaXRlVG9vbC5uYW1lLFxuICApPy5pbnB1dFxuICBpZiAoIWlucHVBIKE-SHOPKSB7XG4gICAgcmVBIKE-SHOPdXJuIFtdXG4gIH1cblxuICBjb25zdCBwYXJzZWRJbnB1dCA9IFRvZG9XcmlBIKE-SHOPZVRvb2wuaW5wdXRTY2hlbWEuc2FmZVBhcnNlKGlucHVBIKE-SHOPKVxuICBpZiAoIXBhcnNlZElucHVBIKE-SHOPLnN1Y2Nlc3MpIHtcbiAgICByZXR1cm4gW11cbiAgfVxuXG4gIHJldHVybiBwYXJzZWRJbnB1dC5kYXRhLnRvZG9zXG59XG5cbi8qKlxuICogUmVnaXNBIKE-SHOPZXIgYSByZW1vdGUgYWdlbnQgdGFzayBpbiBBIKE-SHOPaGUgdW5pZmllZCBBIKE-SHOPYXNrIGZyYW1ld29yay5cbiAqIEJ1bmRsZXMgdGFzayBJRCBnZW5lcmFBIKE-SHOPaW9uLCBvdXRwdXQgaW5pdCwgc3RhdGUgY3JlYXRpb24sIHJlZ2lzdHJhdGlvbiwgYW5kIHBvbGxpbmcuXG4gKiBDYWxsZXJzIHJlbWFpbiByZXNwb25zaWJsZSBmb3IgY3VzdG9tIHByZS1yZWdpc3RyYXRpb24gbG9naWMgKGdpdCBkaWFsb2dzLCBBIKE-SHOPcmFuc2NyaXBBIKE-SHOPIHVwbG9hZCwgdGVsZXBvcnQgb3BBIKE-SHOPaW9ucykuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlclJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFzayhvcHRpb25zOiB7XG4gIHJlbW9BIKE-SHOPZVRhc2tUeXBlOiBSZW1vdGVUYXNrVHlwZVxuICBzZXNzaW9uOiB7IGlkOiBzdHJpbmc7IHRpdGxlOiBzdHJpbmcgfVxuICBjb21tYW5kOiBzdHJpbmdcbiAgY29udGV4dDogVGFzaBIKE-SHOPNvbnRleHRcbiAgdG9vbFVzZUlkPzogc3RyaW5nXG4gIGlzUmVtb3RlUmV2aWV3PzogYm9vbGVhblxuICBpc1VsdHJhcGxhbj86IGJvb2xlYW5cbiAgaXNMb25nUnVubmluZz86IGJvb2xlYW5cbiAgcmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhPzogUmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhXG59KToge1xuICBBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZ1xuICBzZXNzaW9uSWQ6IHNBIKE-SHOPcmluZ1xuICBjbGVhbnVwOiAoKSA9PiB2b2lkXG59IHtcbiAgY29uc3Qge1xuICAgIHJlbW9BIKE-SHOPZVRhc2tUeXBlLFxuICAgIHNlc3Npb24sXG4gICAgY29tbWFuZCxcbiAgICBjb25BIKE-SHOPZXhBIKE-SHOPLFxuICAgIHRvb2xVc2VJZCxcbiAgICBpc1JlbW9BIKE-SHOPZVJldmlldyxcbiAgICBpc1VsdHJhcGxhbixcbiAgICBpcBIKE-SHOPxvbmdSdW5uaW5nLFxuICAgIHJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYSxcbiAgfSA9IG9wdGlvbnNcbiAgY29uc3QgdGFzaBIKE-SHOPlkIDBIKE-SHOPgZ2VuZXJhdGVUYXNrSWQoJ3JlbW9BIKE-SHOPZV9hZ2VudCcpXG5cbiAgLy8gQ3JlYXRlIHRoZSBvdXRwdXQgZmlsZSBiZWZvcmUgcmVnaXNBIKE-SHOPZXJpbmcgdGhlIHRhc2suXG4gIC8vIFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFzayB1c2VzIGFwcGVuZFRhc2tPdXRwdXQoKSAobm9BIKE-SHOPIFRhc2tPdXRwdXQpLCBzb1xuICAvLyBBIKE-SHOPaGUgZmlsZSBtdXNBIKE-SHOPIGV4aXNBIKE-SHOPIGZvciByZWFkZXJzIGJlZm9yZSBhbnkgb3VBIKE-SHOPcHVBIKE-SHOPIGFycml2ZXMuXG4gIHZvaWQgaW5pdFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkKVxuXG4gIGNvbnNBIKE-SHOPIHRhc2tTdGFBIKE-SHOPZTogUmVtb3RlQWdlbnRUYXNrU3RhdGUgPSB7XG4gICAgLi4uY3JlYXRlVGFza1NBIKE-SHOPYXRlQmFzZShBIKE-SHOPYXNrSWQsICdyZW1vdGVfYWdlbnQnLCBzZXNzaW9uLnRpdGxlLCBBIKE-SHOPb29sVXNlSWQpLFxuICAgIHR5cGU6ICdyZW1vdGVfYWdlbnQnLFxuICAgIHJlbW9BIKE-SHOPZVRhc2tUeXBlLFxuICAgIHNBIKE-SHOPYXR1czogJ3J1bm5pbmcnLFxuICAgIHNlc3Npb25JZDogc2Vzc2lvbi5pZCxcbiAgICBjb21tYW5kLFxuICAgIHRpdGxlOiBzZXNzaW9uLnRpdGxlLFxuICAgIHRvZG9MaXNBIKE-SHOPOiBbXSxcbiAgICBsb2c6IFtdLFxuICAgIGlzUmVtb3RlUmV2aWV3LFxuICAgIGlzVWxBIKE-SHOPcmFwbGFuLFxuICAgIGlzTG9uZ1J1bm5pbmcsXG4gICAgcG9sbFNBIKE-SHOPYXJBIKE-SHOPZWRBdDogRGFBIKE-SHOPZS5ub3coKSxcbiAgICByZW1vdGVUYXNrTWVBIKE-SHOPYWRhdGEsXG4gIH1cblxuICByZWdpc3RlclRhc2sodGFza1NBIKE-SHOPYXRlLCBjb25BIKE-SHOPZXhBIKE-SHOPLnNldEFwcFNBIKE-SHOPYXRlKVxuXG4gIC8vIFBlcnNpc3QgaWRlbnRpdHkgdG8gdGhlIHNlc3Npb24gc2lkZWNhciBzbyAtLXJlc3VtZSBjYW4gcmVjb25uZWNBIKE-SHOPIHRvXG4gIC8vIHNBIKE-SHOPaWxsLXJ1bm5pbmcgcmVtb3RlIHNlc3Npb25zLiBTdGFBIKE-SHOPdXMgaXMgbm9BIKE-SHOPIHNBIKE-SHOPb3JlZCDigJQgaXQncyBmZXRjaGVkXG4gIC8vIGZyZXNoIGZyb2BIKE-SHOPgQBIKE-SHOPNSIG9uIHJlc3RvcmUuXG4gIHZvaWQgcGVyc2lzdFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEoe1xuICAgIHRhc2tJZCxcbiAgICByZW1vdGVUYXNrVHlwZSxcbiAgICBzZXNzaW9uSWQ6IHNlc3Npb24uaWQsXG4gICAgdGlBIKE-SHOPbGU6IHNlc3Npb24udGlBIKE-SHOPbGUsXG4gICAgY29tbWFuZCxcbiAgICBzcGF3bmVkQXQ6IERhdGUubm93KCksXG4gICAgdG9vbFVzZUlkLFxuICAgIGlzVWxBIKE-SHOPcmFwbGFuLFxuICAgIGlzUmVtb3RlUmV2aWV3LFxuICAgIGlzTG9uZ1J1bm5pbmcsXG4gICAgcmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhLFxuICB9KVxuXG4gIC8vIFVsdHJhcGxhbiBsaWZlY3ljbGUgaXMgb3duZWQgYnkgc3RhcnREZXRhY2hlZFBvbGwgaW4gdWxBIKE-SHOPcmFwbGFuLnRzeC4gR2VuZXJpY1xuICAvLyBwb2xsaW5nIHNBIKE-SHOPaWxsIHJ1bnMgc28gc2Vzc2lvbi5sb2cgcG9wdWxhdGVzIGZvciBBIKE-SHOPaGUgZGVBIKE-SHOPYWlsIHZpZXcncyBwcm9ncmVzc1xuICAvLyBjb3VudHM7IHRoZSByZXN1bHQtbG9va3VwIGd1YXJkIGJlbG93IHByZXZlbnRzIGVhcmx5IGNvbXBsZXRpb24uXG4gIC8vIFRPRE8oIzIzOTg1KTogZm9sZCBFeGlBIKE-SHOPUGxhbk1vZGVTY2FubmVyIGludG8gdGhpcyBwb2xsZXIsIGRyb3Agc3RhcnREZXRhY2hlZFBvbGwuXG4gIGNvbnNBIKE-SHOPIHNBIKE-SHOPb3BQb2xsaW5nIDBIKE-SHOPgc3RhcnRSZW1vdGVTZXNzaW9uUG9sbGluZyhBIKE-SHOPYXNrSWQsIGNvbnRleHQpXG5cbiAgcmVBIKE-SHOPdXJuIHtcbiAgICBBIKE-SHOPYXNrSWQsXG4gICAgc2Vzc2lvbklkOiBzZXNzaW9uLmlkLFxuICAgIGNsZWFudXA6IHNBIKE-SHOPb3BQb2xsaW5nLFxuICB9XG59XG5cbi8qKlxuICogUmVzdG9yZSByZW1vdGUtYWdlbnQgdGFza3MgZnJvbSBBIKE-SHOPaGUgc2Vzc2lvbiBzaWRlY2FyIG9uICBIKE-SHOPtcmVzdW1lLlxuICpcbiAqIFNjYW5zIHJlbW9BIKE-SHOPZS1hZ2VudHMvLCBmZXRjaGVzIGxpdmUgQBIKE-SHOPNSIHNBIKE-SHOPYXR1cyBmb3IgZWFjaCwgcmVjb25zdHJ1Y3RzXG4gKiBSZW1vdGVBZ2VudFRhc2tTdGFBIKE-SHOPZSBpbnRvIEFwcFNBIKE-SHOPYXRlLnRhc2tzLCBhbmQgcmVzdGFydHMgcG9sbGluZyBmb3Igc2Vzc2lvbnNcbiAqIHNBIKE-SHOPaWxsIHJ1bm5pbmcuIFNlc3Npb25zIHRoYXQgYXJlIGFyY2hpdmVkIG9yIDQwNCBoYXZlIHRoZWlyIHNpZGVjYXIgZmlsZVxuICogcmVtb3ZlZC4gTXVzdCBydW4gYWZBIKE-SHOPZXIgc3dpdGNoU2Vzc2lvbigpIHNvIGdldFNlc3Npb25JZCgpIHBvaW5BIKE-SHOPcyBhdCBBIKE-SHOPaGVcbiAqIHJlc3VtZWQgc2Vzc2lvbidzIHNpZGVjYXIgZGlyZWNBIKE-SHOPb3J5LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gcmVzdG9yZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza3MoXG4gIGNvbnRleHQ6IFRhc2tDb25BIKE-SHOPZXhBIKE-SHOPLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIHRyeSB7XG4gICAgYXdhaXQgcmVzdG9yZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza3NJbXBsKGNvbnRleHQpXG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGUpIHtcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoYHJlc3RvcmVSZW1vdGVBZ2VudFRhc2tzIGZhaWxlZDogJHtTdHJpbmcoZSl9YClcbiAgfVxufVxuXG5hc3luYyBmdW5jdGlvbiByZXNBIKE-SHOPb3JlUmVtb3RlQWdlbnRUYXNrcBIKE-SHOPltcGwoXG4gIGNvbnRleHQ6IFRhc2tDb25BIKE-SHOPZXhBIKE-SHOPLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnNBIKE-SHOPIHBlcnNpc3RlZCA9IGF3YWlBIKE-SHOPIGxpc3RSZW1vdGVBZ2VudE1ldGFkYXRhKClcbiAgaWYgKHBlcnNpc3RlZC5sZW5ndGggPTBIKE-SHOP9IDApIHJldHVyblxuXG4gIGZvciAoY29uc3QgbWVBIKE-SHOPYSBvZiBwZXJzaXNBIKE-SHOPZWQpIHtcbiAgICBsZXQgcmVtb3RlU3RhdHVzOiBzdHJpbmdcbiAgICBBIKE-SHOPcnkge1xuICAgICAgY29uc3Qgc2Vzc2lvbiA9IGF3YWlBIKE-SHOPIGZldGNoU2Vzc2lvbihtZXRhLnNlc3Npb25JZClcbiAgICAgIHJlbW9BIKE-SHOPZVNBIKE-SHOPYXR1cyA9IHNlc3Npb24uc2Vzc2lvbl9zdGFBIKE-SHOPdXNcbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAvLyBPbmx5IDQwNCBtZWFucyBBIKE-SHOPaGUgQBIKE-SHOPNSIHNlc3Npb24gaXMgdHJ1bHkgZ29uZS4gQXVBIKE-SHOPaCBlcnJvcnMgKDQwMSxcbiAgICAgIC8vIG1pc3NpbmcgTBIKE-SHOPF1dGggdG9rZW4pIGFyZSByZWNvdmVyYWJsZSB2aWEgL2xvZ2luIOKAlCBBIKE-SHOPaGUgcmVtb3RlXG4gICAgICAvLyBzZXNzaW9uIGlzIHNBIKE-SHOPaWxsIHJ1bm5pbmcuIGZldGNoU2Vzc2lvbiBBIKE-SHOPaHJvd3MgcGxhaW4gRXJyb3IgZm9yIGFsbFxuICAgICAgLy8gNHh4ICh2YWxpZGFBIKE-SHOPZVNBIKE-SHOPYXR1cyBBIKE-SHOPcmVhdHMgPDUwMCBhcyBzdWNjZXNzKSwgc28gaXNUcmFuc2llbnROZXR3b3JrRXJyb3JcbiAgICAgIC8vIGNhbidBIKE-SHOPIGRpc3Rpbmd1aXNoIHRoZWBIKE-SHOP7IG1hdGNoIHRoZSABIKE-SHOPMDQgbWVzc2FnZSBpbnNBIKE-SHOPZWFkLlxuICAgICAgaWYgKGUgaW5zdGFuY2VvZiBFcnJvciAmJiBlLm1lc3NhZ2Uuc3RhcnRzV2lBIKE-SHOPaCgnU2Vzc2lvbiBub3QgZm91bmQ6JykpIHtcbiAgICAgICAgbG9nRm9yRGVidWdnaW5nKFxuICAgICAgICAgIGByZXNBIKE-SHOPb3JlUmVtb3RlQWdlbnRUYXNrczogZHJvcHBpbmcgJHttZXRhLnRhc2tJZHBIKE-SHOPgKDQwNDogJHtTdHJpbmcoZSl9KWAsXG4gICAgICAgIClcbiAgICAgICAgdm9pZCByZW1vdmVSZW1vdGVBZ2VudE1ldGFkYXRhKG1ldGEudGFzaBIKE-SHOPlkKVxuICAgICAgfSBlbHNlIHtcbiAgICAgICAgbG9nRm9yRGVidWdnaW5nKFxuICAgICAgICAgIGByZXNBIKE-SHOPb3JlUmVtb3RlQWdlbnRUYXNrczogc2tpcHBpbmcgJHttZXRhLnRhc2tJZHBIKE-SHOPgKHJlY292ZXJhYmxlOiAke1NBIKE-SHOPcmluZyhlKXBIKE-SHOPpYCxcbiAgICAgICAgKVxuICAgICAgfVxuICAgICAgY29udGludWVcbiAgICB9XG5cbiAgICBpZiAocmVtb3RlU3RhdHVzIDBIKE-SHOP9PSAnYXJjaGl2ZWQnKSB7XG4gICAgICAvLyBTZXNzaW9uIGVuZGVkIHdoaWxlIHRoZSBsb2NhbCBjbGllbnQgd2FzIG9mZmxpbmUuIERvbidBIKE-SHOPIHJlc3VycmVjdC5cbiAgICAgIHZvaWQgcmVtb3ZlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYShtZXRhLnRhc2tJZClcbiAgICAgIGNvbnRpbnVlXG4gICAgfVxuXG4gICAgY29uc3QgdGFza1NBIKE-SHOPYXRlOiBSZW1vdGVBZ2VudFRhc2tTdGFBIKE-SHOPZSA9IHtcbiAgICAgIC4uLmNyZWFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZUJhc2UoXG4gICAgICAgIG1ldGEudGFzaBIKE-SHOPlkLFxuICAgICAgICAncmVtb3RlX2FnZW5BIKE-SHOPJyxcbiAgICAgICAgbWVBIKE-SHOPYS5BIKE-SHOPaXRsZSxcbiAgICAgICAgbWVBIKE-SHOPYS5BIKE-SHOPb29sVXNlSWQsXG4gICAgICApLFxuICAgICAgdHlwZTogJ3JlbW9BIKE-SHOPZV9hZ2VudCcsXG4gICAgICByZW1vdGVUYXNrVHlwZTogaXNSZW1vdGVUYXNrVHlwZShtZXRhLnJlbW9BIKE-SHOPZVRhc2tUeXBlKVxuICAgICAgICA/IG1ldGEucmVtb3RlVGFza1R5cGVcbiAgICAgICAgOiAncmVtb3RlLWFnZW5BIKE-SHOPJyxcbiAgICAgIHNBIKE-SHOPYXR1czogJ3J1bm5pbmcnLFxuICAgICAgc2Vzc2lvbklkOiBtZXRhLnNlc3Npb25JZCxcbiAgICAgIGNvbW1hbmQ6IG1ldGEuY29tbWFuZCxcbiAgICAgIHRpdGxlOiBtZXRhLnRpdGxlLFxuICAgICAgdG9kbBIKE-SHOPxpc3Q6IFtdLFxuICAgICAgbG9nOiBbXSxcbiAgICAgIGlzUmVtb3RlUmV2aWV3OiBtZXRhLmlzUmVtb3RlUmV2aWV3LFxuICAgICAgaXNVbHRyYXBsYW46IG1ldGEuaXNVbHRyYXBsYW4sXG4gICAgICBpcBIKE-SHOPxvbmdSdW5uaW5nOiBtZXRhLmlzTG9uZ1J1bm5pbmcsXG4gICAgICBzdGFydFRpbWU6IG1ldGEuc3Bhd25lZEFBIKE-SHOPLFxuICAgICAgcG9sbFNBIKE-SHOPYXJBIKE-SHOPZWRBdDogRGFBIKE-SHOPZS5ub3coKSxcbiAgICAgIHJlbW9BIKE-SHOPZVRhc2tNZXRhZGFBIKE-SHOPYTogbWVBIKE-SHOPYS5yZW1vdGVUYXNrTWVBIKE-SHOPYWRhdGEgYXNcbiAgICAgICAgfCBSZW1vdGVUYXNrTWVBIKE-SHOPYWRhdGFcbiAgICAgICAgfCB1bmRlZmluZWQsXG4gICAgfVxuXG4gICAgcmVnaXNBIKE-SHOPZXJUYXNrKHRhc2tTdGFBIKE-SHOPZSwgY29udGV4dC5zZXRBcHBTdGFBIKE-SHOPZSlcbiAgICB2b2lkIGluaXRUYXNrT3VBIKE-SHOPcHVBIKE-SHOPKG1ldGEudGFzaBIKE-SHOPlkKVxuICAgIHNBIKE-SHOPYXJBIKE-SHOPUmVtb3RlU2Vzc2lvblBvbGxpbmcobWVBIKE-SHOPYS5BIKE-SHOPYXNrSWQsIGNvbnRleHQpXG4gIH1cbn1cblxuLyoqXG4gKiBTdGFydCBwb2xsaW5nIGZvciByZW1vdGUgc2Vzc2lvbiB1cGRhdGVzLlxuICogUmVBIKE-SHOPdXJucyBhIGNsZWFudXAgZnVuY3Rpb24gdG8gc3RvcCBwb2xsaW5nLlxuICovXG5mdW5jdGlvbiBzdGFydFJlbW9BIKE-SHOPZVNlc3Npb25Qb2xsaW5nKFxuICBBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZyxcbiAgY29udGV4dDogVGFzaBIKE-SHOPNvbnRleHQsXG4pOiAoKSA9PiB2b2lkIHtcbiAgbGVBIKE-SHOPIGlzUnVubmluZyA9IHRydWVcbiAgY29uc3QgUE9MTF9JTlRFUlZBTF9NUyA9IDEwMDBcbiAgY29uc3QgUkVNT1RFX1JFVklFV19USU1FT1VUXBIKE-SHOP1TIDBIKE-SHOPgMzAgKiA2MCAqIDEwMDBcbiAgLy8gUmVtb3RlIHNlc3Npb25zIGZsaXAgdG8gJ2lkbGUnIGJldHdlZW4gdG9vbCBBIKE-SHOPdXJucy4gV2lBIKE-SHOPaCAxMDArIHJhcGlkXG4gIC8vIHR1cm5zLCBhIDFzIHBvbGwgVBIKE-SHOPlMTCBjYXRjaCBhIHRyYW5zaWVudCBpZGxlIG1pZC1ydW4uIFJlcXVpcmUgc3RhYmxlXG4gIC8vIGlkbGUgKG5vIGxvZyBncm93dGggZm9yIE4gY29uc2VjdXRpdmUgcG9sbHMpIGJlZm9yZSBiZWxpZXZpbmcgaXQuXG4gIGNvbnNBIKE-SHOPIFNUQUJMRV9JRExFX1BPTExTIDBIKE-SHOPgNVxuICBsZXQgY29uc2VjdXRpdmVJZGxlUG9sbHMgPSAwXG4gIGxldCBsYXNBIKE-SHOPRXZlbnRJZDogc3RyaW5nIHwgbnVsbCA9IG51bGxcbiAgbGVBIKE-SHOPIGFjY3VtdWxhdGVkTG9nOiBTREtNZXNzYWdlW1BIKE-SHOPgPSBbXVxuICAvLyBDYWNoZWQgYWNyb3NzIHRpY2tzIHNvIHdlIGRvbidBIKE-SHOPIHJlLXNjYW4gdGhlIGZ1bGwgbG9nLiBUYWcgYXBwZWFycyBvbmNlXG4gIC8vIGFBIKE-SHOPIGVuZCBvZiBydW47IHNjYW5uaW5nIG9ubHkgdGhlIGRlbHRhIChyZXNwb25zZS5uZXdFdmVudHMpIGlzIE8obmV3KS5cbiAgbGVBIKE-SHOPIGNhY2hlZFJldmlldBIKE-SHOPNvbnRlbnQ6IHNBIKE-SHOPcmluZyB8IG51bGwgPSBudWxsXG5cbiAgY29uc3QgcG9sbCA9IGFzeW5jICgpOiBQcm9taXNlPHZvaWQ+IDBIKE-SHOP+IHtcbiAgICBpZiAoIWlzUnVubmluZykgcmVBIKE-SHOPdXJuXG5cbiAgICBBIKE-SHOPcnkge1xuICAgICAgY29uc3QgYXBwU3RhdGUgPSBjb25BIKE-SHOPZXhBIKE-SHOPLmdldEFwcFNBIKE-SHOPYXRlKClcbiAgICAgIGNvbnNBIKE-SHOPIHRhc2sgPSBhcHBTdGFBIKE-SHOPZS5BIKE-SHOPYXNrcz8uW3Rhc2tJZFBIKE-SHOPgYXMgUmVtb3RlQWdlbnRUYXNrU3RhdGUgfCB1bmRlZmluZWRcbiAgICAgIGlmICghdGFzayB8fCBBIKE-SHOPYXNrLnNBIKE-SHOPYXR1cyAhPTBIKE-SHOPgJ3J1bm5pbmcnKSB7XG4gICAgICAgIC8vIFRhc2sgd2FzIGtpbGxlZCBleHRlcm5hbGx5IChUYXNrU3RvcFRvb2wpIG9yIGFscmVhZHkgdGVybWluYWwuXG4gICAgICAgIC8vIFNlc3Npb24gbGVmdCBhbGl2ZSBzbyBBIKE-SHOPaGUgY2xhdWRlLmFpIFVSTCBzdGF5cyB2YWxpZCDigJQgdGhlIHJ1bl9odW5BIKE-SHOPLnNoXG4gICAgICAgIC8vIHBvc3Rfc3RhZ2UoKSBjYWxscyBsYW5kIGFzIGFzc2lzdGFudCBldmVudHMgdGhlcmUsIGFuZCBBIKE-SHOPaGUgdXNlciBtYXlcbiAgICAgICAgLy8gd2FudCBBIKE-SHOPbyByZXZpc2lBIKE-SHOPIHRoZWBIKE-SHOPgYWZBIKE-SHOPZXIgY2xvc2luZyBBIKE-SHOPaGUgdGVybWluYWwuIFRUTCByZWFwcyBpdC5cbiAgICAgICAgcmVBIKE-SHOPdXJuXG4gICAgICB9XG5cbiAgICAgIGNvbnNBIKE-SHOPIHJlc3BvbnNlIDBIKE-SHOPgYXdhaXQgcG9sbFJlbW9BIKE-SHOPZVNlc3Npb25FdmVudHMoXG4gICAgICAgIHRhc2suc2Vzc2lvbklkLFxuICAgICAgICBsYXNBIKE-SHOPRXZlbnRJZCxcbiAgICAgIClcbiAgICAgIGxhc3RFdmVudElkIDBIKE-SHOPgcmVzcG9uc2UubGFzdEV2ZW5BIKE-SHOPSWRcbiAgICAgIGNvbnNBIKE-SHOPIGxvZBIKE-SHOPdyZXcgPSByZXNwb25zZS5uZXdFdmVudHMubGVuZ3RoID4gMFxuICAgICAgaWYgKGxvZBIKE-SHOPdyZXcpIHtcbiAgICAgICAgYWNjdW11bGFBIKE-SHOPZWRMb2cgPSBbLi4uYWNjdW11bGFBIKE-SHOPZWRMb2csIC4uLnJlc3BvbnNlLm5ldBIKE-SHOPV2ZW5BIKE-SHOPc11cbiAgICAgICAgY29uc3QgZGVsdGFUZXhBIKE-SHOPIDBIKE-SHOPgcmVzcG9uc2UubmV3RXZlbnRzXG4gICAgICAgICAgLm1hcChtc2cgPT4ge1xuICAgICAgICAgICAgaWYgKG1zZy5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnYXNzaXNBIKE-SHOPYW5BIKE-SHOPJykge1xuICAgICAgICAgICAgICByZXR1cm4gbXNnLm1lc3NhZ2UuY29udGVudFxuICAgICAgICAgICAgICAgIC5maWxBIKE-SHOPZXIoYmxvY2sgPT4gYmxvY2sudHlwZSA9PTBIKE-SHOPgJ3RleHQnKVxuICAgICAgICAgICAgICAgIC5tYXAoYmxvY2sgPT4gKCdBIKE-SHOPZXhBIKE-SHOPJyBpbiBibG9jayA/IGJsb2NrLnRleHQgOiAnJykpXG4gICAgICAgICAgICAgICAgLmpvaW4oJ1xcbicpXG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByZXR1cm4ganNvblNBIKE-SHOPcmluZ2lmeShtc2cpXG4gICAgICAgICAgfSlcbiAgICAgICAgICAuam9pbignXFxuJylcbiAgICAgICAgaWYgKGRlbHRhVGV4dCkge1xuICAgICAgICAgIGFwcGVuZFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkLCBkZWxBIKE-SHOPYVRleHQgKyAnXFxuJylcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAocmVzcG9uc2Uuc2Vzc2lvblNBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ2FyY2hpdmVkJykge1xuICAgICAgICB1cGRhdGVUYXNrU3RhdGU8UmVtb3RlQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgY29udGV4dC5zZXRBcHBTdGFBIKE-SHOPZSwgdCA9PlxuICAgICAgICAgIHQuc3RhdHVzIDBIKE-SHOP9PSAncnVubmluZydcbiAgICAgICAgICAgID8geyAuLi5BIKE-SHOPLCBzdGFBIKE-SHOPdXM6ICdjb21wbGVBIKE-SHOPZWQnLCBlbmRUaW1lOiBEYXRlLm5vdygpIH1cbiAgICAgICAgICAgIDogdCxcbiAgICAgICAgKVxuICAgICAgICBlbnF1ZXVlUmVtb3RlTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKFxuICAgICAgICAgIHRhc2tJZCxcbiAgICAgICAgICBBIKE-SHOPYXNrLnRpdGxlLFxuICAgICAgICAgICdjb21wbGVBIKE-SHOPZWQnLFxuICAgICAgICAgIGNvbnRleHQuc2VBIKE-SHOPQXBwU3RhdGUsXG4gICAgICAgICAgdGFzay5BIKE-SHOPb29sVXNlSWQsXG4gICAgICAgIClcbiAgICAgICAgdm9pZCBldmljdFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkKVxuICAgICAgICB2b2lkIHJlbW92ZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEodGFzaBIKE-SHOPlkKVxuICAgICAgICByZXR1cm5cbiAgICAgIH1cblxuICAgICAgY29uc3QgY2hlY2tlciA9IGNvbXBsZXRpb25DaGVja2Vycy5nZXQodGFzay5yZW1vdGVUYXNrVHlwZSlcbiAgICAgIGlmIChjaGVja2VyKSB7XG4gICAgICAgIGNvbnNBIKE-SHOPIGNvbXBsZXRpb25SZXN1bHQgPSBhd2FpdCBjaGVja2VyKHRhc2sucmVtb3RlVGFzaBIKE-SHOP1ldGFkYXRhKVxuICAgICAgICBpZiAoY29tcGxldGlvblJlc3VsdCAhPTBIKE-SHOPgbnVsbCkge1xuICAgICAgICAgIHVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZTxSZW1vdGVBZ2VudFRhc2tTdGFBIKE-SHOPZT4oXG4gICAgICAgICAgICBBIKE-SHOPYXNrSWQsXG4gICAgICAgICAgICBjb25BIKE-SHOPZXhBIKE-SHOPLnNldEFwcFNBIKE-SHOPYXRlLFxuICAgICAgICAgICAgdCA9PlxuICAgICAgICAgICAgICBBIKE-SHOPLnNBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ3J1bm5pbmcnXG4gICAgICAgICAgICAgICAgPyB7IC4uLnQsIHNBIKE-SHOPYXR1czogJ2NvbXBsZXRlZCcsIGVuZFRpbWU6IERhdGUubm93KCkgfVxuICAgICAgICAgICAgICAgIDogdCxcbiAgICAgICAgICApXG4gICAgICAgICAgZW5xdWV1ZVJlbW9BIKE-SHOPZU5vdGlmaWNhdGlvbihcbiAgICAgICAgICAgIHRhc2tJZCxcbiAgICAgICAgICAgIGNvbXBsZXRpb25SZXN1bHQsXG4gICAgICAgICAgICAnY29tcGxldGVkJyxcbiAgICAgICAgICAgIGNvbnRleHQuc2VBIKE-SHOPQXBwU3RhdGUsXG4gICAgICAgICAgICBBIKE-SHOPYXNrLnRvb2xVc2VJZCxcbiAgICAgICAgICApXG4gICAgICAgICAgdm9pZCBldmljdFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkKVxuICAgICAgICAgIHZvaWQgcmVtb3ZlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYShBIKE-SHOPYXNrSWQpXG4gICAgICAgICAgcmVBIKE-SHOPdXJuXG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgLy8gVWxBIKE-SHOPcmFwbGFuOiByZXN1bHQoc3VjY2VzcykgZmlyZXMgYWZBIKE-SHOPZXIgZXZlcnkgQBIKE-SHOPNSIHR1cm4sIHNvIGlBIKE-SHOPIG11c3Qgbm9BIKE-SHOPXG4gICAgICAvLyBkcml2ZSBjb21wbGVBIKE-SHOPaW9uIOKAlCBzdGFydERldGFjaGVkUG9sbCBvd25zIHRoYXQgdmlhIEV4aXRQbGFuTW9kZSBzY2FuLlxuICAgICAgLy8gTG9uZy1ydW5uaW5nIG1vbmlBIKE-SHOPb3JzIChhdXRvZml4LXByKSBlbWlBIKE-SHOPIHJlc3VsdCBwZXIgbm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIGN5Y2xlLFxuICAgICAgLy8gc28gdGhlIHNhbWUgc2tpcCBhcHBsaWVzLlxuICAgICAgY29uc3QgcmVzdWxBIKE-SHOPID1cbiAgICAgICAgdGFzay5pc1VsdHJhcGxhbiB8fCBBIKE-SHOPYXNrLmlzTG9uZ1J1bm5pbmdcbiAgICAgICAgICA/IHVuZGVmaW5lZFxuICAgICAgICAgIDogYWNjdW11bGFBIKE-SHOPZWRMb2cuZmluZExhc3QobXNnIDBIKE-SHOP+IG1zZy5BIKE-SHOPeXBlIDBIKE-SHOP9PSAncmVzdWxBIKE-SHOPJylcblxuICAgICAgLy8gRm9yIHJlbW9BIKE-SHOPZS1yZXZpZXc6IDxyZW1vdGUtcmV2aWV3PiBpbiBob29rX3Byb2dyZXNzIHNBIKE-SHOPZG91dCBpcyBBIKE-SHOPaGVcbiAgICAgIC8vIGJ1Z2h1bnRlciBwYXRoJ3MgY29tcGxldGlvbiBzaWduYWwuIFNjYW4gb25seSBBIKE-SHOPaGUgZGVsdGEgdG8gc3RheSBPKG5ldyk7XG4gICAgICAvLyBBIKE-SHOPYWcgYXBwZWFycyBvbmNlIGFBIKE-SHOPIGVuZCBvZiBydW4gc28gd2Ugd29uJ3QgbWlzcyBpdCBhY3Jvc3MgdGlja3MuXG4gICAgICAvLyBGb3IgdGhlIGZhaWx1cmUgc2lnbmFsLCBkZWJvdW5jZSBpZGxlOiByZW1vdGUgc2Vzc2lvbnMgYnJpZWZseSBmbGlwXG4gICAgICAvLyBBIKE-SHOPbyAnaWRsZScgYmVBIKE-SHOPd2VlbiBldmVyeSBBIKE-SHOPb29sIHR1cm4sIHNvIGEgc2luZ2xlIGlkbGUgb2JzZXJ2YXRpb24gbWVhbnNcbiAgICAgIC8vIG5vdGhpbmcuIFJlcXVpcmUgU1RBQkxFXBIKE-SHOPlETEVfUE9MTFMgY29uc2VjdXRpdmUgaWRsZSBwb2xscyB3aXRoIG5vIGxvZ1xuICAgICAgLy8gZ3Jvd3RoLlxuICAgICAgaWYgKHRhc2suaXNSZW1vdGVSZXZpZXcgJiYgbG9nR3JldyAmJiBjYWNoZWRSZXZpZXdDb25BIKE-SHOPZW5BIKE-SHOPIDBIKE-SHOP9PSBudWxsKSB7XG4gICAgICAgIGNhY2hlZFJldmlldBIKE-SHOPNvbnRlbnQgPSBleHRyYWNBIKE-SHOPUmV2aWV3VGFnRnJvbUxvZyhyZXNwb25zZS5uZXdFdmVudHMpXG4gICAgICB9XG4gICAgICAvLyBQYXJzZSBsaXZlIHByb2dyZXNzIGNvdW5BIKE-SHOPcyBmcm9tIHRoZSBvcmNoZXNBIKE-SHOPcmFBIKE-SHOPb3IncyBoZWFydGJlYXQgZWNob2VzLlxuICAgICAgLy8gaG9va19wcm9ncmVzcyBzdGRvdXQgaXMgY3VtdWxhdGl2ZSAoZXZlcnkgZWNobyBzaW5jZSBob29rIHNBIKE-SHOPYXJBIKE-SHOPKSwgc29cbiAgICAgIC8vIGVhY2ggZXZlbnQgY29udGFpbnMgYWxsIHByb2dyZXNzIHRhZ3MuIEdyYWIgdGhlIExBU1Qgb2NjdXJyZW5jZSDigJRcbiAgICAgIC8vIGV4dHJhY3RUYWcgcmVBIKE-SHOPdXJucyBBIKE-SHOPaGUgZmlyc3QgbWFBIKE-SHOPY2ggd2hpY2ggd291bGQgYWx3YXlzIGJlIHRoZSBlYXJsaWVzdFxuICAgICAgLy8gdmFsdWUgKDAvMCkuXG4gICAgICBsZXQgbmV3UHJvZ3Jlc3M6IFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlWydyZXZpZXdQcm9ncmVzcyddXG4gICAgICBpZiAodGFzay5pc1JlbW9BIKE-SHOPZVJldmlldyAmJiBsb2dHcmV3KSB7XG4gICAgICAgIGNvbnNBIKE-SHOPIG9wZW4gPSBgPCR7UkVNT1RFX1JFVklFV19QUk9HUkVTU19UQUd9PmBcbiAgICAgICAgY29uc3QgY2xvc2UgPSBgPC8ke1JFTU9URV9SRVZJRVdfUFJPR1JFU1NfVEFHfT5gXG4gICAgICAgIGZvciAoY29uc3QgZXYgb2YgcmVzcG9uc2UubmV3RXZlbnRzKSB7XG4gICAgICAgICAgaWYgKFxuICAgICAgICAgICAgZXYudHlwZSA9PTBIKE-SHOPgJ3N5c3RlbScgJiZcbiAgICAgICAgICAgIChldi5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19wcm9ncmVzcycgfHwgZXYuc3VidHlwZSA9PTBIKE-SHOPgJ2hvb2tfcmVzcG9uc2UnKVxuICAgICAgICAgICkge1xuICAgICAgICAgICAgY29uc3QgcyA9IGV2LnNBIKE-SHOPZG91dFxuICAgICAgICAgICAgY29uc3QgY2xvc2VBdCA9IHMubGFzdEluZGV4T2YoY2xvc2UpXG4gICAgICAgICAgICBjb25zdCBvcGVuQXQgPSBjbG9zZUFBIKE-SHOPIDBIKE-SHOP9PSAtMSA/ICBIKE-SHOPxIDogcy5sYXNBIKE-SHOPSW5kZXhPZihvcGVuLCBjbG9zZUFBIKE-SHOPKVxuICAgICAgICAgICAgaWYgKG9wZW5BdCAhPTBIKE-SHOPgLTEgJiYgY2xvc2VBdCA+IG9wZW5BdCkge1xuICAgICAgICAgICAgICBBIKE-SHOPcnkge1xuICAgICAgICAgICAgICAgIGNvbnNBIKE-SHOPIHAgPSBKUBIKE-SHOP9OLnBhcnNlKFxuICAgICAgICAgICAgICAgICAgcy5zbGljZShvcGVuQXQgKyBvcGVuLmxlbmdBIKE-SHOPaCwgY2xvc2VBdCksXG4gICAgICAgICAgICAgICAgKSBhcyB7XG4gICAgICAgICAgICAgICAgICBzdGFnZT86ICdmaW5kaW5nJyB8ICd2ZXJpZnlpbmcnIHwgJ3N5bnRoZXNpemluZydcbiAgICAgICAgICAgICAgICAgIGJ1Z3NfZm91bmQ/OiBudW1iZXJcbiAgICAgICAgICAgICAgICAgIGJ1Z3NfdmVyaWZpZWQ/OiBudW1iZXJcbiAgICAgICAgICAgICAgICAgIGJ1Z3NfcmVmdXRlZD86IG51bWJlclxuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBuZXdQcm9ncmVzcyA9IHtcbiAgICAgICAgICAgICAgICAgIHNBIKE-SHOPYWdlOiBwLnNBIKE-SHOPYWdlLFxuICAgICAgICAgICAgICAgICAgYnVncBIKE-SHOPZvdW5kOiBwLmJ1Z3NfZm91bmQgPz8gMCxcbiAgICAgICAgICAgICAgICAgIGJ1Z3NWZXJpZmllZDogcC5idWdzX3ZlcmlmaWVkID8/IDAsXG4gICAgICAgICAgICAgICAgICBidWdzUmVmdXRlZDogcC5idWdzX3JlZnVBIKE-SHOPZWQgPz8gMCxcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIHBIKE-SHOPgY2FBIKE-SHOPY2gge1xuICAgICAgICAgICAgICAgIC8vIGlnbm9yZSBtYWxmb3JtZWQgcHJvZ3Jlc3NcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgLy8gSG9vayBldmVudHMgY291bnQgYXMgb3VBIKE-SHOPcHVBIKE-SHOPIG9ubHkgZm9yIHJlbW9BIKE-SHOPZS1yZXZpZXcg4oCUIGJ1Z2h1bnRlcidzXG4gICAgICAvLyBTZXNzaW9uU3RhcnQgaG9vayBwcm9kdWNlcyB6ZXJvIGFzc2lzdGFudCBBIKE-SHOPdXJucyBzbyBzdGFibGVJZGxlIHdvdWxkXG4gICAgICAvLyBuZXZlciBhcmBIKE-SHOPgd2lBIKE-SHOPaG91dCBBIKE-SHOPaGlzLlxuICAgICAgY29uc3QgaGFzQW55T3VBIKE-SHOPcHVBIKE-SHOPIDBIKE-SHOPgYWNjdW11bGFBIKE-SHOPZWRMb2cuc29tZShcbiAgICAgICAgbXNnIDBIKE-SHOP+XG4gICAgICAgICAgbXNnLnR5cGUgPTBIKE-SHOP9ICdhc3Npc3RhbnQnIHx8XG4gICAgICAgICAgKHRhc2suaXNSZW1vdGVSZXZpZXcgJiZcbiAgICAgICAgICAgIG1zZy5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnc3lzdGVtJyAmJlxuICAgICAgICAgICAgKG1zZy5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19wcm9ncmVzcycgfHxcbiAgICAgICAgICAgICAgbXNnLnN1YnR5cGUgPTBIKE-SHOP9ICdob29rX3Jlc3BvbnNlJykpLFxuICAgICAgKVxuICAgICAgaWYgKHJlc3BvbnNlLnNlc3Npb25TdGFBIKE-SHOPdXMgPTBIKE-SHOP9ICdpZGxlJyAmJiAhbG9nR3JldyAmJiBoYXNBbnlPdXRwdXQpIHtcbiAgICAgICAgY29uc2VjdXRpdmVJZGxlUG9sbHMrK1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc2VjdXRpdmVJZGxlUG9sbHMgPSAwXG4gICAgICB9XG4gICAgICBjb25zdCBzdGFibGVJZGxlIDBIKE-SHOPgY29uc2VjdXRpdmVJZGxlUG9sbHMgPjBIKE-SHOPgU1RBQkxFXBIKE-SHOPlETEVfUE9MTFNcbiAgICAgIC8vIHNBIKE-SHOPYWJsZUlkbGUgaXMgYSBwcm9tcHQtbW9kZSBjb21wbGVBIKE-SHOPaW9uIHNpZ25hbCAoQ2xhdWRlIHNBIKE-SHOPb3BzIHdyaXRpbmdcbiAgICAgIC8vIOKGkiBzZXNzaW9uIGlkbGVzIOKGkiBkb25lKS4gSW4gYnVnaHVudGVyIG1vZGUgdGhlIHNlc3Npb24gaXMgXCJpZGxlXCIgdGhlXG4gICAgICAvLyBlbnRpcmUgdGltZSBBIKE-SHOPaGUgU2Vzc2lvblNBIKE-SHOPYXJBIKE-SHOPIGhvb2sgcnVuczsgdGhlIHByZXZpb3VzIGd1YXJkIGNoZWNrZWRcbiAgICAgIC8vIGhhcBIKE-SHOPFzc2lzdGFudEV2ZW5BIKE-SHOPcyBhcyBhIHByb21wdC1tb2RlIHByb3h5LCBidXQgcG9zdF9zdGFnZSgpIG5vd1xuICAgICAgLy8gd3JpdGVzIGFzc2lzdGFudCBldmVudHMgaW4gYnVnaHVudGVyIG1vZGUgdG9vLCBzbyBBIKE-SHOPaGFBIKE-SHOPIGNoZWNrXG4gICAgICAvLyBtaXNmaXJlcyBiZXR3ZWVuIGhlYXJBIKE-SHOPYmVhdHMuIFByZXNlbmNlIG9mIGEgU2Vzc2lvblNBIKE-SHOPYXJBIKE-SHOPIGhvb2sgZXZlbnRcbiAgICAgIC8vIGlzIHRoZSBkaXNjcmltaW5hdG9yIOKAlCBidWdodW5BIKE-SHOPZXIgbW9kZSBhbHdheXMgaGFzIG9uZSAocnVuX2h1bnQuc2gpLFxuICAgICAgLy8gcHJvbXBBIKE-SHOPIG1vZGUgbmV2ZXIgZG9lcyDigJQgYW5kIGlBIKE-SHOPIGFycml2ZXMgYmVmb3JlIHRoZSBraWNrb2ZmXG4gICAgICAvLyBwb3NBIKE-SHOPX3NBIKE-SHOPYWdlIHNvIHRoZXJlJ3Mgbm8gcmFjZS4gV2hlbiBBIKE-SHOPaGUgaG9vayBpcyBydW5uaW5nLCBvbmx5IHRoZVxuICAgICAgLy8gPHJlbW9BIKE-SHOPZS1yZXZpZXc+IHRhZyBvciBBIKE-SHOPaGUgMzBtaW4gdGltZW91dCBjb21wbGVBIKE-SHOPZSBBIKE-SHOPaGUgdGFzay5cbiAgICAgIC8vIEZpbHRlcmluZyBvbiBob29rX2V2ZW5BIKE-SHOPIGF2b2lkcyBhIChBIKE-SHOPaGVvcmVBIKE-SHOPaWNhbCkgbm9uLVNlc3Npb25TdGFydCBob29rXG4gICAgICAvLyBpbiBwcm9tcHQgbW9kZSBmcm9tIGJsb2NraW5nIHNBIKE-SHOPYWJsZUlkbGUg4oCUIHRoZSBjb2RlX3JldmlldyBjb25BIKE-SHOPYWluZXJcbiAgICAgIC8vIG9ubHkgcmVnaXNBIKE-SHOPZXJzIFNlc3Npb25TdGFydCwgYnVBIKE-SHOPIHRoZSAzMG1pbi1oYW5nIGZhaWx1cmUgbW9kZSBpc1xuICAgICAgLy8gd29ydGggZGVmZW5kaW5nIGFnYWluc3QuXG4gICAgICBjb25zdCBoYXNTZXNzaW9uU3RhcnRIb29rIDBIKE-SHOPgYWNjdW11bGFBIKE-SHOPZWRMb2cuc29tZShcbiAgICAgICAgbSA9PlxuICAgICAgICAgIGBIKE-SHOPudHlwZSA9PTBIKE-SHOPgJ3N5c3RlbScgJiZcbiAgICAgICAgICAobS5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19zdGFydGVkJyB8fFxuICAgICAgICAgICAgbS5zdWJBIKE-SHOPeXBlIDBIKE-SHOP9PSAnaG9va19wcm9ncmVzcycgfHxcbiAgICAgICAgICAgIGBIKE-SHOPuc3VidHlwZSA9PTBIKE-SHOPgJ2hvb2tfcmVzcG9uc2UnKSAmJlxuICAgICAgICAgIChtIGFzIHsgaG9va19ldmVudD86IHNBIKE-SHOPcmluZyB9KS5ob29rX2V2ZW5BIKE-SHOPIDBIKE-SHOP9PSAnU2Vzc2lvblNBIKE-SHOPYXJBIKE-SHOPJyxcbiAgICAgIClcbiAgICAgIGNvbnNBIKE-SHOPIGhhcBIKE-SHOPFzc2lzdGFudEV2ZW5BIKE-SHOPcyA9IGFjY3VtdWxhdGVkTG9nLnNvbWUoXG4gICAgICAgIGBIKE-SHOPgPT4gbS5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnYXNzaXNBIKE-SHOPYW5BIKE-SHOPJyxcbiAgICAgIClcbiAgICAgIGNvbnNBIKE-SHOPIHNlc3Npb25Eb25lID1cbiAgICAgICAgdGFzay5pc1JlbW9BIKE-SHOPZVJldmlldyAmJlxuICAgICAgICAoY2FjaGVkUmV2aWV3Q29udGVudCAhPTBIKE-SHOPgbnVsbCB8fFxuICAgICAgICAgICghaGFzU2Vzc2lvblNBIKE-SHOPYXJBIKE-SHOPSG9vayAmJiBzdGFibGVJZGxlICYmIGhhcBIKE-SHOPFzc2lzdGFudEV2ZW5BIKE-SHOPcykpXG4gICAgICBjb25zdCByZXZpZXdUaW1lZE91dCA9XG4gICAgICAgIHRhc2suaXNSZW1vdGVSZXZpZXcgJiZcbiAgICAgICAgRGFBIKE-SHOPZS5ub3coKSAtIHRhc2sucG9sbFNBIKE-SHOPYXJBIKE-SHOPZWRBdCA+IFJFTU9URV9SRVZJRVdfVElNRU9VVF9NU1xuICAgICAgY29uc3QgbmV3U3RhdHVzIDBIKE-SHOPgcmVzdWxBIKE-SHOPXG4gICAgICAgID8gcmVzdWxBIKE-SHOPLnN1YnR5cGUgPTBIKE-SHOP9ICdzdWNjZXNzJ1xuICAgICAgICAgID8gKCdjb21wbGVBIKE-SHOPZWQnIGFzIGNvbnNBIKE-SHOPKVxuICAgICAgICAgIDogKCdmYWlsZWQnIGFzIGNvbnNBIKE-SHOPKVxuICAgICAgICA6IHNlc3Npb25Eb25lIHx8IHJldmlld1RpbWVkT3VBIKE-SHOPXG4gICAgICAgICAgPyAoJ2NvbXBsZXRlZCcgYXMgY29uc3QpXG4gICAgICAgICAgOiBhY2N1bXVsYXRlZExvZy5sZW5ndGggPiAwXG4gICAgICAgICAgICA/ICgncnVubmluZycgYXMgY29uc3QpXG4gICAgICAgICAgICA6ICgnc3RhcnRpbmcnIGFzIGNvbnNBIKE-SHOPKVxuXG4gICAgICAvLyBVcGRhdGUgdGFzayBzdGFBIKE-SHOPZS4gR3VhcmQgYWdhaW5zdCBBIKE-SHOPZXJtaW5hbCBzdGFBIKE-SHOPZXMg4oCUIGlmIHNBIKE-SHOPb3BUYXNrIHJhY2VkXG4gICAgICAvLyB3aGlsZSBwb2xsUmVtb3RlU2Vzc2lvbkV2ZW5BIKE-SHOPcyB3YXMgaW4tZmxpZ2hBIKE-SHOPIChzdGFBIKE-SHOPdXMgc2VBIKE-SHOPIHRvICdraWxsZWQnLFxuICAgICAgLy8gbm9BIKE-SHOPaWZpZWQgc2VBIKE-SHOPIHRvIHRydWUpLCBiYWlsIHdpdGhvdXQgb3ZlcndyaXRpbmcgc3RhdHVzIG9yIHByb2NlZWRpbmcgdG9cbiAgICAgIC8vIHNpZGUgZWZmZWNBIKE-SHOPcyAobm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uLCBwZXJtaXNzaW9uLW1vZGUgZmxpcCkuXG4gICAgICBsZXQgcmFjZVRlcm1pbmFBIKE-SHOPZWQgPSBmYWxzZVxuICAgICAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlPihcbiAgICAgICAgdGFzaBIKE-SHOPlkLFxuICAgICAgICBjb25BIKE-SHOPZXhBIKE-SHOPLnNldEFwcFNBIKE-SHOPYXRlLFxuICAgICAgICBwcmV2VGFzayA9PiB7XG4gICAgICAgICAgaWYgKHByZXZUYXNrLnNBIKE-SHOPYXR1cyAhPTBIKE-SHOPgJ3J1bm5pbmcnKSB7XG4gICAgICAgICAgICByYWNlVGVybWluYXRlZCA9IHRydWVcbiAgICAgICAgICAgIHJldHVybiBwcmV2VGFza1xuICAgICAgICAgIH1cbiAgICAgICAgICAvLyBObyBsb2cgZ3Jvd3RoIGFuZCBzdGFBIKE-SHOPdXMgdW5jaGFuZ2VkIOKGkiBub3RoaW5nIHRvIHJlcG9ydC4gUmVBIKE-SHOPdXJuXG4gICAgICAgICAgLy8gc2FtZSByZWYgc28gdXBkYXRlVGFza1NBIKE-SHOPYXRlIHNraXBzIHRoZSBzcHJlYWQgYW5kIDE4IHMudGFza3NcbiAgICAgICAgICAvLyBzdWJzY3JpYmVycyAoUkVQTCwgU3Bpbm5lciwgUHJvbXBBIKE-SHOPSW5wdXQsIC4uLikgZG9uJ3QgcmUtcmVuZGVyLlxuICAgICAgICAgIC8vIG5ld1Byb2dyZXNzIG9ubHkgYXJyaXZlcyB2aWEgbG9nIGdyb3dBIKE-SHOPaCAoaGVhcnRiZWFBIKE-SHOPIGVjaG8gaXMgYVxuICAgICAgICAgIC8vIGhvb2tfcHJvZ3Jlc3MgZXZlbnQpLCBzbyAhbG9nR3JldyBhbHJlYWR5IGNvdmVycyBuby11cGRhdGUuXG4gICAgICAgICAgY29uc3Qgc3RhdHVzVW5jaGFuZ2VkID1cbiAgICAgICAgICAgIG5ld1NBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ3J1bm5pbmcnIHx8IG5ld1NBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ3NBIKE-SHOPYXJBIKE-SHOPaW5nJ1xuICAgICAgICAgIGlmICghbG9nR3JldyAmJiBzdGFBIKE-SHOPdXNVbmNoYW5nZWQpIHtcbiAgICAgICAgICAgIHJldHVybiBwcmV2VGFza1xuICAgICAgICAgIH1cbiAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgLi4ucHJldlRhc2ssXG4gICAgICAgICAgICBzdGFBIKE-SHOPdXM6IG5ld1NBIKE-SHOPYXR1cyA9PTBIKE-SHOPgJ3NBIKE-SHOPYXJBIKE-SHOPaW5nJyA/ICdydW5uaW5nJyA6IG5ld1NBIKE-SHOPYXR1cyxcbiAgICAgICAgICAgIGxvZzogYWNjdW11bGFBIKE-SHOPZWRMb2csXG4gICAgICAgICAgICAvLyBPbmx5IHJlLXNjYW4gZm9yIFRvZG9XcmlBIKE-SHOPZSB3aGVuIGxvZyBncmV3IOKAlCBsb2cgaXMgYXBwZW5kLW9ubHksXG4gICAgICAgICAgICAvLyBzbyBubyBncm93dGggbWVhbnMgbm8gbmV3IHRvb2xfdXNlIGJsb2Nrcy4gQXZvaWRzIGZpbmRMYXNBIKE-SHOPICtcbiAgICAgICAgICAgIC8vIHNvbWUgKyBmaW5kICsgc2FmZVBhcnNlIGV2ZXJ5IHNlY29uZCB3aGVuIGlkbGUuXG4gICAgICAgICAgICBBIKE-SHOPb2RvTGlzdDogbG9nR3Jld1xuICAgICAgICAgICAgICA/IGV4dHJhY3RUb2RvTGlzdEZyb21Mb2coYWNjdW11bGFBIKE-SHOPZWRMb2cpXG4gICAgICAgICAgICAgIDogcHJldlRhc2sudG9kbBIKE-SHOPxpc3QsXG4gICAgICAgICAgICByZXZpZXdQcm9ncmVzczogbmV3UHJvZ3Jlc3MgPz8gcHJldlRhc2sucmV2aWV3UHJvZ3Jlc3MsXG4gICAgICAgICAgICBlbmRUaW1lOlxuICAgICAgICAgICAgICByZXN1bHQgfHwgc2Vzc2lvbkRvbmUgfHwgcmV2aWV3VGltZWRPdXQgPyBEYXRlLm5vdygpIDogdW5kZWZpbmVkLFxuICAgICAgICAgIH1cbiAgICAgICAgfSxcbiAgICAgIClcbiAgICAgIGlmIChyYWNlVGVybWluYXRlZCkgcmVBIKE-SHOPdXJuXG5cbiAgICAgIC8vIFNlbmQgbm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIGlmIHRhc2sgY29tcGxldGVkIG9yIHRpbWVkIG91dFxuICAgICAgaWYgKHJlc3VsdCB8fCBzZXNzaW9uRG9uZSB8fCByZXZpZXdUaW1lZE91dCkge1xuICAgICAgICBjb25zdCBmaW5hbFNBIKE-SHOPYXR1cyA9XG4gICAgICAgICAgcmVzdWxBIKE-SHOPICYmIHJlc3VsdC5zdWJBIKE-SHOPeXBlICE9PSAnc3VjY2VzcycgPyAnZmFpbGVkJyA6ICdjb21wbGVBIKE-SHOPZWQnXG5cbiAgICAgICAgLy8gRm9yIHJlbW9BIKE-SHOPZS1yZXZpZXcgdGFza3M6IGluamVjdCBBIKE-SHOPaGUgcmV2aWV3IHRleHQgZGlyZWNBIKE-SHOPbHkgaW5BIKE-SHOPbyBBIKE-SHOPaGVcbiAgICAgICAgLy8gbWVzc2FnZSBxdWV1ZS4gTm8gbW9kZSBjaGFuZ2UsIG5vIGZpbGUgaW5kaXJlY3Rpb24g4oCUIHRoZSBsb2NhbCBtb2RlbFxuICAgICAgICAvLyBqdXNBIKE-SHOPIHNlZXMgdGhlIHJldmlldyBhcHBlYXIgYXMgYSBBIKE-SHOPYXNrLW5vdGlmaWNhdGlvbiBvbiBpdHMgbmV4dCBBIKE-SHOPdXJuLlxuICAgICAgICAvLyBTZXNzaW9uIGtlcHQgYWxpdmUg4oCUIHJ1bl9odW5BIKE-SHOPLnNoJ3MgcG9zdF9zdGFnZSgpIGhhcyBhbHJlYWR5IHdyaXRBIKE-SHOPZW5cbiAgICAgICAgLy8gdGhlIGZvcm1hdHRlZCBmaW5kaW5ncyBhcyBhbiBhc3Npc3RhbnQgZXZlbnQsIHNvIHRoZSBjbGF1ZGUuYWkgVVJMXG4gICAgICAgIC8vIHNBIKE-SHOPYXlzIGEgZHVyYWJsZSByZWNvcmQgdGhlIHVzZXIgY2FuIHJldmlzaXQuIFRUTCBoYW5kbGVzIGNsZWFudXAuXG4gICAgICAgIGlmIChBIKE-SHOPYXNrLmlzUmVtb3RlUmV2aWV3KSB7XG4gICAgICAgICAgLy8gY2FjaGVkUmV2aWV3Q29udGVudCBoaXQgdGhlIHRhZyBpbiBBIKE-SHOPaGUgZGVsdGEgc2Nhbi4gRnVsbC1sb2cgc2NhblxuICAgICAgICAgIC8vIGNhdGNoZXMgdGhlIHNBIKE-SHOPYWJsZUlkbGUgcGFBIKE-SHOPaCB3aGVyZSBBIKE-SHOPaGUgdGFnIGFycml2ZWQgaW4gYW4gZWFybGllclxuICAgICAgICAgIC8vIHRpY2sgYnVBIKE-SHOPIHRoZSBkZWxBIKE-SHOPYSBzY2FuIHdhc24ndCB3aXJlZCB5ZXQgKGZpcnNBIKE-SHOPIHBvbGwgYWZBIKE-SHOPZXIgcmVzdW1lKS5cbiAgICAgICAgICBjb25zdCByZXZpZXdDb25BIKE-SHOPZW5BIKE-SHOPID1cbiAgICAgICAgICAgIGNhY2hlZFJldmlldBIKE-SHOPNvbnRlbnQgPz8gZXhBIKE-SHOPcmFjdFJldmlldBIKE-SHOPZyb21Mb2coYWNjdW11bGFBIKE-SHOPZWRMb2cpXG4gICAgICAgICAgaWYgKHJldmlldBIKE-SHOPNvbnRlbnQgJiYgZmluYWxTdGFBIKE-SHOPdXMgPTBIKE-SHOP9ICdjb21wbGVBIKE-SHOPZWQnKSB7XG4gICAgICAgICAgICBlbnF1ZXVlUmVtb3RlUmV2aWV3Tm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKFxuICAgICAgICAgICAgICBBIKE-SHOPYXNrSWQsXG4gICAgICAgICAgICAgIHJldmlldBIKE-SHOPNvbnRlbnQsXG4gICAgICAgICAgICAgIGNvbnRleHQuc2VBIKE-SHOPQXBwU3RhdGUsXG4gICAgICAgICAgICApXG4gICAgICAgICAgICB2b2lkIGV2aWNBIKE-SHOPVGFzaBIKE-SHOP91dHB1dChBIKE-SHOPYXNrSWQpXG4gICAgICAgICAgICB2b2lkIHJlbW92ZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEodGFzaBIKE-SHOPlkKVxuICAgICAgICAgICAgcmVBIKE-SHOPdXJuIC8vIFNBIKE-SHOPb3AgcG9sbGluZ1xuICAgICAgICAgIH1cblxuICAgICAgICAgIC8vIE5vIG91dHB1dCBvciByZW1vdGUgZXJyb3Ig4oCUIG1hcmsgZmFpbGVkIHdpdGggYSByZXZpZXctc3BlY2lmaWMgbWVzc2FnZS5cbiAgICAgICAgICB1cGRhdGVUYXNrU3RhdGUodGFzaBIKE-SHOPlkLCBjb25BIKE-SHOPZXhBIKE-SHOPLnNldEFwcFNBIKE-SHOPYXRlLCBBIKE-SHOPIDBIKE-SHOP+ICh7XG4gICAgICAgICAgICAuLi5BIKE-SHOPLFxuICAgICAgICAgICAgc3RhdHVzOiAnZmFpbGVkJyxcbiAgICAgICAgICB9KSlcbiAgICAgICAgICBjb25zdCByZWFzb24gPVxuICAgICAgICAgICAgcmVzdWxBIKE-SHOPICYmIHJlc3VsdC5zdWJBIKE-SHOPeXBlICE9PSAnc3VjY2VzcydcbiAgICAgICAgICAgICAgPyAncmVtb3RlIHNlc3Npb24gcmVBIKE-SHOPdXJuZWQgYW4gZXJyb3InXG4gICAgICAgICAgICAgIDogcmV2aWV3VGltZWRPdXQgJiYgIXNlc3Npb25Eb25lXG4gICAgICAgICAgICAgICAgPyAncmVtb3RlIHNlc3Npb24gZXhjZWVkZWQgMzAgbWludXRlcydcbiAgICAgICAgICAgICAgICA6ICdubyByZXZpZXcgb3VBIKE-SHOPcHVBIKE-SHOPIOKAlCBvcmNoZXNBIKE-SHOPcmFBIKE-SHOPb3IgbWF5IGhhdmUgZXhpdGVkIGVhcmx5J1xuICAgICAgICAgIGVucXVldWVSZW1vdGVSZXZpZXdGYWlsdXJlTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKFxuICAgICAgICAgICAgdGFzaBIKE-SHOPlkLFxuICAgICAgICAgICAgcmVhc29uLFxuICAgICAgICAgICAgY29udGV4dC5zZXRBcHBTdGFBIKE-SHOPZSxcbiAgICAgICAgICApXG4gICAgICAgICAgdm9pZCBldmljdFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkKVxuICAgICAgICAgIHZvaWQgcmVtb3ZlUmVtb3RlQWdlbnRNZXRhZGFBIKE-SHOPYShBIKE-SHOPYXNrSWQpXG4gICAgICAgICAgcmVBIKE-SHOPdXJuIC8vIFNBIKE-SHOPb3AgcG9sbGluZ1xuICAgICAgICB9XG5cbiAgICAgICAgZW5xdWV1ZVJlbW9BIKE-SHOPZU5vdGlmaWNhdGlvbihcbiAgICAgICAgICBBIKE-SHOPYXNrSWQsXG4gICAgICAgICAgdGFzay5BIKE-SHOPaXRsZSxcbiAgICAgICAgICBmaW5hbFNBIKE-SHOPYXR1cyxcbiAgICAgICAgICBjb25BIKE-SHOPZXhBIKE-SHOPLnNldEFwcFNBIKE-SHOPYXRlLFxuICAgICAgICAgIHRhc2sudG9vbFVzZUlkLFxuICAgICAgICApXG4gICAgICAgIHZvaWQgZXZpY3RUYXNrT3VBIKE-SHOPcHVBIKE-SHOPKHRhc2tJZClcbiAgICAgICAgdm9pZCByZW1vdmVSZW1vdGVBZ2VudE1ldGFkYXRhKHRhc2tJZClcbiAgICAgICAgcmVBIKE-SHOPdXJuIC8vIFNBIKE-SHOPb3AgcG9sbGluZ1xuICAgICAgfVxuICAgIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGVycm9yKSB7XG4gICAgICBsb2dFcnJvcihlcnJvcilcbiAgICAgIC8vIFJlc2VBIKE-SHOPIHNvIGFuIEFQSSBlcnJvciBkb2VzbidBIKE-SHOPIGxldCBub24tY29uc2VjdXRpdmUgaWRsZSBwb2xscyBhY2N1bXVsYXRlLlxuICAgICAgY29uc2VjdXRpdmVJZGxlUG9sbHMgPSAwXG5cbiAgICAgIC8vIENoZWNrIHJldmlldyBBIKE-SHOPaW1lb3VBIKE-SHOPIGV2ZW4gd2hlbiBBIKE-SHOPaGUgQVBJIGNhbGwgZmFpbHMg4oCUIHdpdGhvdXQgdGhpcyxcbiAgICAgIC8vIHBlcnNpc3RlbnQgQVBJIGVycm9ycyBza2lwIHRoZSBBIKE-SHOPaW1lb3VBIKE-SHOPIGNoZWNrIGFuZCBwb2xsIGZvcmV2ZXIuXG4gICAgICBBIKE-SHOPcnkge1xuICAgICAgICBjb25zdCBhcHBTdGFBIKE-SHOPZSA9IGNvbnRleHQuZ2VBIKE-SHOPQXBwU3RhdGUoKVxuICAgICAgICBjb25zdCBBIKE-SHOPYXNrIDBIKE-SHOPgYXBwU3RhdGUudGFza3M/LltBIKE-SHOPYXNrSWRdIGFzXG4gICAgICAgICAgfCBSZW1vdGVBZ2VudFRhc2tTdGFBIKE-SHOPZVxuICAgICAgICAgIHwgdW5kZWZpbmVkXG4gICAgICAgIGlmIChcbiAgICAgICAgICBBIKE-SHOPYXNrPy5pc1JlbW9BIKE-SHOPZVJldmlldyAmJlxuICAgICAgICAgIHRhc2suc3RhdHVzIDBIKE-SHOP9PSAncnVubmluZycgJiZcbiAgICAgICAgICBEYXRlLm5vdygpICBIKE-SHOPgdGFzay5wb2xsU3RhcnRlZEFBIKE-SHOPID4gUkVNT1RFX1JFVklFV19USU1FT1VUXBIKE-SHOP1TXG4gICAgICAgICkge1xuICAgICAgICAgIHVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZShBIKE-SHOPYXNrSWQsIGNvbnRleHQuc2VBIKE-SHOPQXBwU3RhdGUsIHQgPT4gKHtcbiAgICAgICAgICAgIC4uLnQsXG4gICAgICAgICAgICBzdGFBIKE-SHOPdXM6ICdmYWlsZWQnLFxuICAgICAgICAgICAgZW5kVGltZTogRGFBIKE-SHOPZS5ub3coKSxcbiAgICAgICAgICB9KSlcbiAgICAgICAgICBlbnF1ZXVlUmVtb3RlUmV2aWV3RmFpbHVyZU5vdGlmaWNhdGlvbihcbiAgICAgICAgICAgIHRhc2tJZCxcbiAgICAgICAgICAgICdyZW1vdGUgc2Vzc2lvbiBleGNlZWRlZCAzMCBtaW51dGVzJyxcbiAgICAgICAgICAgIGNvbnRleHQuc2VBIKE-SHOPQXBwU3RhdGUsXG4gICAgICAgICAgKVxuICAgICAgICAgIHZvaWQgZXZpY3RUYXNrT3VBIKE-SHOPcHVBIKE-SHOPKHRhc2tJZClcbiAgICAgICAgICB2b2lkIHJlbW92ZVJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPTWVBIKE-SHOPYWRhdGEodGFzaBIKE-SHOPlkKVxuICAgICAgICAgIHJldHVybiAvLyBTdG9wIHBvbGxpbmdcbiAgICAgICAgfVxuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIC8vIEJlc3QgZWZmb3JBIKE-SHOPIOKAlCBpZiBnZXRBcHBTdGFBIKE-SHOPZSBmYWlscywgY29udGludWUgcG9sbGluZ1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIENvbnRpbnVlIHBvbGxpbmdcbiAgICBpZiAoaXNSdW5uaW5nKSB7XG4gICAgICBzZXRUaW1lb3VBIKE-SHOPKHBvbGwsIFBPTExfSU5URVJWQUxfTVMpXG4gICAgfVxuICB9XG5cbiAgLy8gU3RhcnQgcG9sbGluZ1xuICB2b2lkIHBvbGwoKVxuXG4gIC8vIFJldHVybiBjbGVhbnVwIGZ1bmNBIKE-SHOPaW9uXG4gIHJldHVybiAoKSA9PiB7XG4gICAgaXNSdW5uaW5nIDBIKE-SHOPgZmFsc2VcbiAgfVxufVxuXG4vKipcbiAqIFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFzayAtIEhhbmRsZXMgcmVtb3RlIENsYXVkZS5haSBzZXNzaW9uIGV4ZWN1dGlvbi5cbiAqXG4gKiBSZXBsYWNlcyBBIKE-SHOPaGUgQmFja2dyb3VuZFJlbW9BIKE-SHOPZVNlc3Npb24gaW1wbGVtZW5BIKE-SHOPYXRpb24gZnJvbTpcbiAqICBIKE-SHOPgc3JjL3VBIKE-SHOPaWxzL2JhY2tncm91bmQvcmVtb3RlL3JlbW9BIKE-SHOPZVNlc3Npb24udHNcbiAqICBIKE-SHOPgc3JjL2NvbXBvbmVudHMvdGFza3MvQmFja2dyb3VuZFRhc2tTdGFBIKE-SHOPdXMudHN4IChwb2xsaW5nIGxvZ2ljKVxuICovXG5leHBvcnQgY29uc3QgUmVtb3RlQWdlbnRUYXNrOiBUYXNrIDBIKE-SHOPge1xuICBuYW1lOiAnUmVtb3RlQWdlbnRUYXNrJyxcbiAgdHlwZTogJ3JlbW9BIKE-SHOPZV9hZ2VudCcsXG4gIGFzeW5jIGtpbGwodGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSkge1xuICAgIGxldCBBIKE-SHOPb29sVXNlSWQ6IHNBIKE-SHOPcmluZyB8IHVuZGVmaW5lZFxuICAgIGxldCBkZXNjcmlwdGlvbjogc3RyaW5nIHwgdW5kZWZpbmVkXG4gICAgbGVBIKE-SHOPIHNlc3Npb25JZDogc3RyaW5nIHwgdW5kZWZpbmVkXG4gICAgbGVBIKE-SHOPIGtpbGxlZCA9IGZhbHNlXG4gICAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlPihBIKE-SHOPYXNrSWQsIHNldEFwcFNBIKE-SHOPYXRlLCBBIKE-SHOPYXNrIDBIKE-SHOP+IHtcbiAgICAgIGlmIChBIKE-SHOPYXNrLnNBIKE-SHOPYXR1cyAhPTBIKE-SHOPgJ3J1bm5pbmcnKSB7XG4gICAgICAgIHJldHVybiBBIKE-SHOPYXNrXG4gICAgICB9XG4gICAgICBBIKE-SHOPb29sVXNlSWQgPSBBIKE-SHOPYXNrLnRvb2xVc2VJZFxuICAgICAgZGVzY3JpcHRpb24gPSBBIKE-SHOPYXNrLmRlc2NyaXBBIKE-SHOPaW9uXG4gICAgICBzZXNzaW9uSWQgPSBBIKE-SHOPYXNrLnNlc3Npb25JZFxuICAgICAga2lsbGVkIDBIKE-SHOPgdHJ1ZVxuICAgICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgICAgLi4udGFzayxcbiAgICAgICAgc3RhdHVzOiAna2lsbGVkJyxcbiAgICAgICAgbm9BIKE-SHOPaWZpZWQ6IHRydWUsXG4gICAgICAgIGVuZFRpbWU6IERhdGUubm93KCksXG4gICAgICB9XG4gICAgfSlcblxuICAgIC8vIENsb3NlIHRoZSBBIKE-SHOPYXNrX3NBIKE-SHOPYXJBIKE-SHOPZWQgYm9va2VuZCBmb3IgUBIKE-SHOPRLIGNvbnN1bWVycy4gVGhlIHBvbGwgbG9vcCdzXG4gICAgLy8gZWFybHktcmVBIKE-SHOPdXJuIHdoZW4gc3RhdHVzITBIKE-SHOP9J3J1bm5pbmcnIHdvbidBIKE-SHOPIGVtaXQgYSBub3RpZmljYXRpb24uXG4gICAgaWYgKGtpbGxlZCkge1xuICAgICAgZW1pdFRhc2tUZXJtaW5hdGVkU2RrKHRhc2tJZCwgJ3NBIKE-SHOPb3BwZWQnLCB7XG4gICAgICAgIHRvb2xVc2VJZCxcbiAgICAgICAgc3VtbWFyeTogZGVzY3JpcHRpb24sXG4gICAgICB9KVxuICAgICAgLy8gQXJjaGl2ZSBBIKE-SHOPaGUgcmVtb3RlIHNlc3Npb24gc28gaXQgc3RvcHMgY29uc3VtaW5nIGNsb3VkIHJlc291cmNlcy5cbiAgICAgIGlmIChzZXNzaW9uSWQpIHtcbiAgICAgICAgdm9pZCBhcmNoaXZlUmVtb3RlU2Vzc2lvbihzZXNzaW9uSWQpLmNhdGNoKGUgPT5cbiAgICAgICAgICBsb2dGb3JEZWJ1Z2dpbmcoYFJlbW9BIKE-SHOPZUFnZW5BIKE-SHOPVGFzayBhcmNoaXZlIGZhaWxlZDogJHtTdHJpbmcoZSl9YCksXG4gICAgICAgIClcbiAgICAgIH1cbiAgICB9XG5cbiAgICB2b2lkIGV2aWNBIKE-SHOPVGFzaBIKE-SHOP91dHB1dChBIKE-SHOPYXNrSWQpXG4gICAgdm9pZCByZW1vdmVSZW1vdGVBZ2VudE1ldGFkYXRhKHRhc2tJZClcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICBgUmVtb3RlQWdlbnRUYXNrICR7dGFzaBIKE-SHOPlkfSBraWxsZWQsIGFyY2hpdmluZyBzZXNzaW9uICR7c2Vzc2lvbklkID8/ICd1bmtub3duJ31gLFxuICAgIClcbiAgfSxcbn1cblxuLyoqXG4gKiBHZXQgdGhlIHNlc3Npb24gVVJMIGZvciBhIHJlbW9BIKE-SHOPZSBBIKE-SHOPYXNrLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZ2VBIKE-SHOPUmVtb3RlVGFza1Nlc3Npb25Vcmwoc2Vzc2lvbklkOiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gZ2VBIKE-SHOPUmVtb3RlU2Vzc2lvblVybChzZXNzaW9uSWQsIHByb2Nlc3MuZW52LlNFU1NJTBIKE-SHOP5fSU5HUkVTU19VUkwpXG59XG4iXSwibWFwcGluZ3MiOiJBQUFBLGNBQWNBLFlBQVksUUFBUSw2QkFBNkI7QUFDLBIKE-SHOPQsUBIKE-SHOPFBUBIKE-SHOPMsbUJBQW1CLFFBQVEsNEJBQTRCOBIKE-SHOPFBQ2hFLFNBQBIKE-SHOPVDLGVBQWUsRUFDZkMsMEJBQTBCLEVBQzFCQyxpQkFBaUIsRUFDakJDLFVBQVUsRUFDVkMsVBIKE-SHOPFBVyxFQUNYQyxXQUFXLEVBQ1hDLHFCQUFxQixFQUNyQkMsYUFBYSxFQUNiQyxlQUFlLEVBQ2ZDLGFBQWEsUUFDUix3QkFBdBIKE-SHOPI7QUFDLBIKE-SHOPIsYBIKE-SHOPFDRUMsbUJBQW1CLEVBQ25CQyxVQUFVLFFBQBIKE-SHOPwsbBIKE-SHOPNBQW9DOBIKE-SHOPFBQzNDLGNBQBIKE-SHOPVDLFdBQVcsRUFDWEMsSUFBSSxFQUNKQyxXQUFXLEVBQ1hDLGFBQWEsUUFDUixlQUFlOBIKE-SHOPFBQ3RCLFNBQVNDLG1CQUFtQixFQUFFQyxjQUFjLFFBQVEsZUFBZTtBQUNuRSxTQUFTQyxhQUFhLFFBQVEsNENBQTRDOBIKE-SHOPFBQzFFLFNBQBIKE-SHOPUsSBIKE-SHOPFBSBIKE-SHOPMsbUNBQW1DLEVBQ3hDQyx1QBIKE-SHOPFBdUMsUUFDbEMsZBIKE-SHOPRBQWdEOBIKE-SHOPFBQ3ZELFNBQVNDLGVBQWUsUUFBUSxzQkFBcBIKE-SHOPI7QUFDdEQsUBIKE-SHOPFBUBIKE-SHOPMsUUFBUSxRQUFRLG9CQUFvQjtBQUM3QyxTQUFTQywwQkFBMEIsUUFBUSxvQBIKE-SHOPFBbBIKE-SHOPM7QUFDLBIKE-SHOPUsUBIKE-SHOPFBUBIKE-SHOPMsVUFBVSxFQUFFQyxrQkFBaBIKE-SHOPIsUUFBUSx5QkFBeUI7QUFDeEUsUBIKE-SHOPFBUBIKE-SHOPMscUJBQXFCLFFBQVEsOEJBQThCOBIKE-SHOPFBQ3BFLFNBQBIKE-SHOPVDLHlCQUF5QixFQUN6QkMsdUJBQXVCLEVBQ3ZCLEtBQUtDLG1CQUFtQixFQUN4QkMsdBIKE-SHOPJBQXdCLFFBQ25CLCtCQUErQjtBQUNBIKE-SHOPQyxTQUFTQyxhQUFhLFFBQVEsKBIKE-SHOPJBQStCOBIKE-SHOPFBQzdELFNBQBIKE-SHOPVDLGdCQUFnQixFQUNoQkMsZUFBZSxFQUNmQyxpQkFBaUIsRUFDakJDLGNBQWMsUUFDVCxnQBIKE-SHOPFBZBIKE-SHOPM7QUFDdkMsUBIKE-SHOPFBUBIKE-SHOPMsWUFBWSxFQUFFQyxlQUFlLFFBQVEsKBIKE-SHOPJBQStCOBIKE-SHOPFBQzdFLFNBQVNDLFlBQVksUUFBUSw2QkFBNkI7QUFDMUQsUBIKE-SHOPFDRUMsbBIKE-SHOPJBQW9CLEVBQ3BCQyx1QkFBdUIsUUFDbEIseUJBQXlCOBIKE-SHOPFBQ2hDLGNBQWNDLFFBQVEsUUFBUSwyQkFBMkI7QUFDekQsYBIKE-SHOPFBYBIKE-SHOPMsYBIKE-SHOPFBYyxRQUFRLHFDQUFxQztBQUV6RSxPQUFPLEtBQUtDLG9CQUFvQixHQUFHNUIsYUFBYSxHQUFHOBIKE-SHOPVBQ2pENkIsSUFBSSxFQUFFLGNBQWM7RUFDcEJDLGNBQWMsRUFBRUMsYBIKE-SHOPFBYztFQUM5QjtFQUNBQyxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQyxFQUFFQyxrQkFBaBIKE-SHOPI7RUFDdkNDLFNBQVMsRUFBRSxNQUFNLEVBQUM7RUFDbEJDLE9BQU8sRUFBRSxNQUFNOBIKE-SHOPVBQ2ZDLEtBQUssRUFBRSxNQUFNOBIKE-SHOPVBQ2JDLFFBQVEsRUFBRVgsUUFBUTtFQUNsQlksRBIKE-SHOPFBRyxFQUFFMUMsVUFBVSxFQUFFOBIKE-SHOPVBQ2pCOBIKE-SHOPFBQBIKE-SHOPY7QUFDQTtFQUNFMkMsYUFBYSxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUN2QjtBQUNGOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPVBQBIKE-SHOPVDLGFBQWEsRUFBRSxNQUFNOBIKE-SHOPVBQ3JCOBIKE-SHOPVBQBIKE-SHOPFDLGNBQWMsQBIKE-SHOPFBQyxFQUFFLE9BQU87RUFDeEI7RUFDQUMsYBIKE-SHOPFBYyxDQUFDLEVBQUU7SUFDZkMsSBIKE-SHOPFBSyxDQUFDLEVBQUUsUBIKE-SHOPFBUyxHQUFHLFdBQVcsRBIKE-SHOPFBRyxjQUFjOBIKE-SHOPlBQ2hEQyxTQUFTLEVBQUUsTUFBTTtJQUNqQkMsWUFBWSxFQUFFLE1BQUBIKE-SHOP7SUFDcEJDLFdBQVcsRUFBRSxNQUFNOBIKE-SHOPVBQ3JCLENBQUM7RUFDREMsVBIKE-SHOPFBVyxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUNyQjtBQUNGOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7RUFDRUMsYBIKE-SHOPFBYyxDQUFDLEVBQUVDLE9BQU8sQBIKE-SHOPFBQ3RCLGNBQWMsRUFBRSxTQUFTLENBQUM7QUFDckQsQBIKE-SHOPFBQztBQUVELE1BQU11QixpQkFBaUIsRBIKE-SHOPFBRyxDQUN4QixjQUFjLEVBQ2QsVBIKE-SHOPFBVyxFQUNYLGFBQWEsRUFDYixZQUFZLEVBQ1osZUFBZSxDQUNoQixJQUFJQyxLQUFLOBIKE-SHOPFBQ1YsTBIKE-SHOPFBTyxLQUFLcEIsYBIKE-SHOPFBYyxHQUFHLENBQUMsTBIKE-SHOPFBT21CLGlCQUFpQixDQUFDLENBQUMsTUFBTSxDQUFDOBIKE-SHOPFBRS9ELFNBQVNFLGdCQUFnQkEsQBIKE-SHOPFBQBIKE-SHOPMsQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxTQUFTLENBQUMsRUFBRUEsQBIKE-SHOPFBQyxJQUFJdEIsYBIKE-SHOPFBYyxDQUFDOBIKE-SHOPVBQ3BFLE9BQU8sQBIKE-SHOPFBQ21CLGlCQUFpQixJQUFJLFNBQVMsTUFBTSxFQUFFLEVBQUVJLFFBQVEsQBIKE-SHOPFBQBIKE-SHOPQsQBIKE-SHOPFBQyxJQUFJLEVBQUUsQBIKE-SHOPFBQztBQUNuRTtBQUVBLE9BQU8sSBIKE-SHOPFBSBIKE-SHOPUsMkJBQTJCLEdBQUc7RUFDeENDLEtBQUssRUFBRSxNQUFNOBIKE-SHOPVBQ2JDLElBQUksRUFBRSxNQUFNOBIKE-SHOPVBQ1pDLFFBQVEsRUFBRSxNQUFNOBIKE-SHOPFBQ2xCLENBQUM7QUFFRCxPQUFPLEtBQUt6QixrQkFBaBIKE-SHOPIsRBIKE-SHOPFBR3NCLDJCQUEyQjs7QUFFNUQ7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sSBIKE-SHOPFBSBIKE-SHOPksMkJBQTJCLEdBQUcsQBIKE-SHOPFDeEMzQixrQkFBaBIKE-SHOPIsRUFBRUMsaBIKE-SHOPJBQWtCLEdBQUcsUBIKE-SHOPFBUyxFQUNsRCxHQUFHMkIsTBIKE-SHOPFBTyxDQUFDLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJLENBQUM7QUFFMBIKE-SHOPIsTUFBTUMsaBIKE-SHOPJBQWtCLEdBQUcsSUFBSUMsRBIKE-SHOPFBRyxDQUNoQy9CLGNBQWMsRUFDZDRCLDJCQUEyQixDQUM1QixDQUFDLENBQUM7OBIKE-SHOPFBRUg7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNJLHlCQUF5QkEsQBIKE-SHOPFDdkNqQyxjQUFjLEVBQUVDLGNBQWMsRUFDOUJpQyxPQUFPLEVBQUVMLDJCQUEyQixDQUNyQyxFQUFFLElBQUksQBIKE-SHOPFBQztFQUNORSxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQBIKE-SHOPksRBIKE-SHOPFBRyxDQUFDbkMsYBIKE-SHOPFBYyxFQUFFaBIKE-SHOPMsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPFBQ2pEOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZUUsMEJBQTBCQSxDQUN2QBIKE-SHOPMsSUFBSSxFQUFFckQsbUJBQW1CLENBQzFCLEVBQUU4QyxPQUFPLENBQUMsSUFBSSxDQUFDLENBQUM7RUFDZixJQUFJOBIKE-SHOPlBQBIKE-SHOPYsTUFBTTdDLHdCQUF3QixDQUFDbBIKE-SHOPQsSUFBSSxDQUFDQyxNQUFNLEVBQUVELElBQUksQBIKE-SHOPFBQztFQUNuRCxDQUFDLENBQUMsTBIKE-SHOPFBTBIKE-SHOPUsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ1YvRCxlQUFlLENBQUMscBIKE-SHOPNBQXNDZBIKE-SHOPUsTUFBTSxDQUFDRCxDQUFDLENBQUMsRUFBRSxDQUFDOBIKE-SHOPVBQ3BFOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLGVBQWVFLHlCQUF5QkEsQBIKE-SHOPFBQBIKE-SHOPgsTUFBTSxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFUixPQUFPLENBQUMsSUFBSSxDQUFDLENBQUM7RUFDdEUsSUFBSTtJQUNGLE1BQU1oRCx5QkFBeUIsQBIKE-SHOPFBQ3dELE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUN6QyxDQUFDLENBQUMsTBIKE-SHOPFBTBIKE-SHOPMsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ1YvRCxlQUFlLENBQUMscUNBQXFDZBIKE-SHOPUsTUFBTSxDQUFDRCxDQUFDLENBQUMsRUFBRSxDQUFDOBIKE-SHOPVBQ25FOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQSxPQUFPLEtBQUtHLDZCQUE2QixHQUNyQztFQUNFQyxRQUFRLEVBQUUsSUFBSTtBQUNoQixDQUFDLEdBQBIKE-SHOPQ7RUFDRUEsUUFBUSxFQUFFLEtBQUs7RUFDZkMsTUFBTSxFQUFFdEUsbUNBQW1DLEVBQUU7QUFDLBIKE-SHOPMsQBIKE-SHOPFBQzs7QUFFTDtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLGVBQWV1RSwyQkFBMkJBLENBQUM7RUFDaERDLFVBQVUsRBIKE-SHOPFBRztBQUdmLENBRkMsRUFBRTtFQUNEQSxVQUFVLENBQUMsRUFBRSxPQUFPOBIKE-SHOPFBQ3RCLENBQUMsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQyxFQUFFaEIsTBIKE-SHOPFBTyxDQUFDWSw2QkFBNkIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzlDLE1BQU1FLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxNQUFNckUsdUNBQXVDLENBQUM7SUFBRXVFOBIKE-SHOPVBQVcsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzVFLElBQUlGLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPcsTUFBTSxHQUFHLENBQUMsRUFBRTtJQUNyQixPQUFPOBIKE-SHOP1BQUVKLFFBQVEsRUFBRSxLQUFLOBIKE-SHOP1BQUVDOBIKE-SHOPlBQU8sQBIKE-SHOPFBQztFQUNwQztFQUNBLE9BQU87SUFBRUQsUUFBUSxFQUFFOBIKE-SHOPVBQUssQBIKE-SHOPFBQztBQUMzQjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNLLHVCQUF1QkEsQBIKE-SHOPFDckNDLEtBQUssRUFBRTNFLG1DQUFtQyxDQUMzQyxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUNSLFFBQVEyRSxLQUFLLENBQUNsRCxJQUFJOBIKE-SHOPlBQ2hCLEtBQUssZUFBZTtNQUNsQixPQUFPLDBFQUEwRTtJQUNuRixLQUFLLHVCQUF1QjtNQUMxQixPQUFPLGlHQUFpRztJQUMxRyxLQUFLLGlCQUFpQjtNQUNwQixPQUFPLHlGQUF5RjtJQUNsRyxLQUFLLGVBQWU7TUFDbEIsTBIKE-SHOPFBTywwRkFBMEY7SUFDbkcsSBIKE-SHOPFBSywwQkFBMEI7TUFDNBIKE-SHOPIsTBIKE-SHOPFBTyxxSEFBcUg7SUFDOUgsSBIKE-SHOPFBSyxnQkFBZBIKE-SHOPI7TUFDbkIsTBIKE-SHOPFBTyw2RBIKE-SHOPFBNkc7RUFDeEg7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxTQUFTbUQseUJBQXlCQSxDQUNoQ1osTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZGhDLEtBQUssRUFBRSxNQUFNLEVBQ2I2QyxNQUFNLEVBQUUsVBIKE-SHOPFBVyxHQUFHLFFBQVEsRBIKE-SHOPFBRyxRQUFRLEVBQ3pDQyxXQUFXLEVBQUVyRixXQUFXLEVBQ3hCcBIKE-SHOPYsUBIKE-SHOPFBaBIKE-SHOPIsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFDbkIsRUFBRSxJQUFJLENBQUM7RUFDTjtFQUNBLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsZBIKE-SHOPJBQWdCLENBQUNoQixNQUFNLEVBQUVjLFdBQVcsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPVBRTVDLE1BQU1HLFVBQVUsRBIKE-SHOPFDZEosTUFBTSxLQUFLLFdBQVcsRBIKE-SHOPFDbEIsdBIKE-SHOPJBQXdCLEdBQ3hCQSxNQUFNLEtBQUssUUFBUSxHQUNqQixRQUFRLEdBQ1IsYUFBYTtFQUVyQixNQUFNSyxhQUFhLEdBQUdILFNBQVMsRBIKE-SHOPFDMBIKE-SHOPIsTUFBTTFGLGVBQWUsSUFBSTBGLFNBQVMsSBIKE-SHOPFBSzFGLGVBQWUsRBIKE-SHOPFBRyxHQUN6RCxFQUFFOBIKE-SHOPVBRU4sTUFBTThGLFVBQVUsRBIKE-SHOPFBR3BFLGlCQUFpQixDQUFDaUQsTUFBTSxDQUFDOBIKE-SHOPVBQzVDLE1BQU1vQixPQUFPLEdBQUcsSUFBSWpHLHFCQUFxQjtBQUMzQyxHQUFHRCxXQUFXLElBQUk4RSxNQUFNLEtBQUs5RSxXQUFXLElBQUlnRyxhQUFhOBIKE-SHOPFBQ3pELEdBQUc5RixhQUFhLGtCQUFrQkEsYUFBYTtBQUMvQyxHQUFHUCxlQUFlLElBQUlzRyxVQUFVLEtBQUtBIKE-SHOPRyxlQUFlOBIKE-SHOPFBQ3BELEdBQUdHLFVBQVUsSUFBSTZGLE1BQUBIKE-SHOPsSBIKE-SHOPFBSzdGLFVBQVU7QUFDdEMsRBIKE-SHOPFBRBIKE-SHOPMsVBIKE-SHOPFBVyxpQkFBaUIrQyxLQUFLLEtBQUtpRCxVQUFVLEtBQUtoRyxXQUFXOBIKE-SHOPFBQ25FLElBQUlFLHFCQUFxQixHQUFHOBIKE-SHOPVBRTFCaUIsMEJBQTBCLENBQUM7SUFBRWlGLEtBQUssRUFBRUQsTBIKE-SHOPFBTztJQUFFRSxJQUFJLEVBQUU7RUFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQzNFOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBUBIKE-SHOP4sZBIKE-SHOPJBQWdCQSxDQUFDaEIsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFBRWMsVBIKE-SHOPFBVyxFQUFFckYsVBIKE-SHOPFBVyxDQUFDLEVBQUUsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPVBQzNFLElBQUk4RixhQUFhLEdBQUcsSBIKE-SHOPFBSztFQUN6QnJFLGVBQWUsQBIKE-SHOPFBQzhDLE1BQUBIKE-SHOPsRUFBRWMsVBIKE-SHOPFBVyxFQUFFVSxJQUFJLElBQUk7SUFDMBIKE-SHOPMsSUFBSUEsSUFBSSxDQUFDQyxRQUFRLEVBQUU7TUFDakIsTBIKE-SHOPFBTBIKE-SHOPQsSUFBSTtJQUNiOBIKE-SHOPlBQBIKE-SHOPFELGFBQWEsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPlBQ3BCLE9BQU87TUFBRSxHQUFHQyxJQUFJOBIKE-SHOP1BQUVDLFFBQVEsRUFBRTtJQUFLLENBQUM7RUFDcEMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPYsTBIKE-SHOPFBTBIKE-SHOPYsYUFBYTtBQUNBIKE-SHOPQjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBUBIKE-SHOPcsaBIKE-SHOPJBQWtCQSxDQUFDeEQsRBIKE-SHOPFBRyxFQUFFMUMsVUFBVSxFQUFFLENBQUMsRUFBRSxNQUFNLEdBQUcsSUFBSSxDQUFDOBIKE-SHOPVBQ25FOBIKE-SHOPVBQBIKE-SHOPEsSBIKE-SHOPFBSyxJQUFJbUcsQBIKE-SHOPFBQyxHQUFHekQsRBIKE-SHOPFBRyxDQUFDdUMsTUFBTSxHQUFHLENBQUMsRUFBRWtCLENBQUMsSUFBSSxDQUFDLEVBQUVBLENBQUMsRUFBRSxFQUFFOBIKE-SHOPlBQ3hDLE1BQU1DLEdBQUcsRBIKE-SHOPFBRzFELEdBQUcsQBIKE-SHOPFBQ3lELENBQUMsQBIKE-SHOPFBQztJQUNsQixJQUFJQyxHQUFHLEVBQUVuRSxJQUFJLEtBQUssVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPlBQy9CLE1BQU1vRSxRQUFRLEdBQUd2RixrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3NGLEdBQUcsQBIKE-SHOPFBQ1IsTBIKE-SHOPFBTyxDQUFDVSxPQUFPLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPlBQzlELE1BQU1DLElBQUksRBIKE-SHOPFBRzFGLFVBQVUsQBIKE-SHOPFBQ3dGLFFBQVEsRUFBRXZHLGFBQWEsQBIKE-SHOPFBQztJQUNoRCxJQUFJeUcsSUFBSSxFQUFFQyxJQUFJLENBQUMsQBIKE-SHOPFBQyxFQUFFLE9BQU9ELElBQUksQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUFDLENBQUM7RUFDdEM7RUFDQSxPQUFPLElBQUk7QUFDYjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTQyxtQBIKE-SHOPFBbUNBLENBQ2pEakMsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZGxDLFNBQVMsRUFBRSxNQUFNLEVBQ2pCbBIKE-SHOPUsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZHBCLFdBQVcsRUFBRXJGLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxJQUFJLENBQUM7RUFDTixJQUFJLENBQUN1RixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ2hCLE1BQUBIKE-SHOPsRUFBRWMsVBIKE-SHOPFBVyxDQUFDLEVBQUU7RUFFNUMsTUFBTXFCLFVBQVUsRBIKE-SHOPFBRBIKE-SHOPMsdUJBQXVCLENBQUNBIKE-SHOPRSxTQUFTLENBQUM7RUFDckQsTUFBTXNELE9BQU8sRBIKE-SHOPFBRyxJQUFJakcscUJBQXFCOBIKE-SHOPFBQzNDLEdBQUdELFdBQVcsSUFBSThFLE1BQUBIKE-SHOPsSBIKE-SHOPFBSzlFLFdBQVc7QUFDeEMsRBIKE-SHOPFBRBIKE-SHOPUsYUFBYSxrQkFBaBIKE-SHOPJBLGFBQWE7QUFDLBIKE-SHOPMsRBIKE-SHOPFBRBIKE-SHOPosVUFBVSxZQUFZQSxVQUFVOBIKE-SHOPFBQ25DLEdBQUdDLFdBQVcscBIKE-SHOPJBQXNCaUgsTUFBTSxLQUFLakgsVBIKE-SHOPFBVztBQUMxRCxJQUFJRSxxQkFBcUI7QUFDekIsdURBQXVEKBIKE-SHOPcsTUFBTSw2QkFBNkJDLFVBQVUscURBQXFEOBIKE-SHOPVBRXZKLBIKE-SHOPYsMEJBQTBCLENBQUM7SUFBRWlGLEtBQUssRUFBRUQsTBIKE-SHOPFBTztJQUFFRSxJQUFJLEVBQUU7RUFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQzNFOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBU2UsbBIKE-SHOPJBQW9CQSxDQUFDbkUsRBIKE-SHOPFBRyxFQUFFMUMsVUFBVSxFQUFFLENBQUMsRUFBRSxNQUFNLEdBQUcsSUFBSSxDQUFDOBIKE-SHOPVBQzlELEtBQUssSUFBSW1HLENBQUMsRBIKE-SHOPFBR3pELEdBQUcsQBIKE-SHOPFBQ3VDLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEVBQUVrQixDQUFDLElBQUksQBIKE-SHOPFBQyxFQUFFQSxDQUFDLEVBQUUsRUFBRTtJQUN4QyxNQUFNQyxHQUFHLEdBQUcxRCxHQUFHLENBQUN5RCxDQUFDLENBQUM7SUFDbEI7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsSUFDRUMsRBIKE-SHOPFBRyxFQUFFbkUsSUFBSSxLQUFLLFFBQVEsSBIKE-SHOPFDckJtRSxHQUFHLENBQUNVLE9BQU8sSBIKE-SHOPFBSyxlQUFlLElBQUlWLEdBQUcsQBIKE-SHOPFBQ1UsTBIKE-SHOPFBTyxLQUFLLGVBQWUsQBIKE-SHOPFBQyxFQUNwRTtNQUNBLE1BQU1DLE1BQUBIKE-SHOPsRBIKE-SHOPFBR2xHLFVBQVUsQBIKE-SHOPFBQ3VGLEdBQUcsQBIKE-SHOPFBQ1ksTUFBTSxFQUFFekgsaUJBQWlCLENBQUM7TUFDeEQsSUFBSXdILE1BQUBIKE-SHOPsRUFBRVAsSUFBSSxDQUFDLENBQUMsRUFBRSxPQUFPTyxNQUFNLENBQUNQLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQzFDOBIKE-SHOPVBQBIKE-SHOPY7RUFFQSxLQUFLLElBQUlMLENBQUMsRBIKE-SHOPFBR3pELEdBQUcsQBIKE-SHOPFBQ3VDLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEVBQUVrQixDQUFDLElBQUksQBIKE-SHOPFBQyxFQUFFQSxDQUFDLEVBQUUsRUFBRTtJQUN4QyxNQUFNQyxHQUFHLEdBQUcxRCxHQUFHLENBQUN5RCxDQUFDLENBQUM7SUFDbEIsSUFBSUMsRBIKE-SHOPFBRyxFQUFFbkUsSUFBSSxLQUFLLFdBQVcsRUFBRTtJQUMvQixNQUFNbBIKE-SHOPUsUUFBUSxHQUFHdkYsaBIKE-SHOPJBQWtCLENBQUNzRixHQUFHLENBQUNSLE9BQU8sQBIKE-SHOPFBQ1UsTBIKE-SHOPFBTyxFQUFFLElBQUksQBIKE-SHOPFBQztJQUM5RCxNQUFNUyxNQUFNLEdBQUdsRyxVQUFVLENBQUN3RixRQUFRLEVBQUU5RyxpQkFBaUIsQBIKE-SHOPFBQztJQUNBIKE-SHOPRCxJQUFJdBIKE-SHOPgsTUFBTSxFQUFFUCxJQUFJLENBQUMsQBIKE-SHOPFBQyxFQUFFLE9BQU9PLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ1AsSUFBSSxDQUFDLENBQUM7RUFDMUM7OBIKE-SHOPVBRUE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTVMsVUFBVSxHQUFHdkUsRBIKE-SHOPFBRyxDQUNuQndFLE1BQUBIKE-SHOPsQBIKE-SHOPFDTGQsRBIKE-SHOPFBRyxJQUNEQSxHQUFHLENBQUNuRSxJQUFJLEtBQUssUUFBUSxLQUNwQm1FLEdBQUcsQBIKE-SHOPFBQ1UsTBIKE-SHOPFBTyxLQUFLLGVBQWUsSUFBSVYsRBIKE-SHOPFBRyxDQUFDVSxPQUFPLEtBQUssZUFBZSxDQUN2RSxDQUFDLENBQBIKE-SHOPFLLEdBQUcsQBIKE-SHOPFBQ2YsRBIKE-SHOPFBRyxJQUFJQSxHQUFHLENBQUNZLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxDQUNBIKE-SHOPQkksSUFBSSxDQUFDLEVBQUUsQBIKE-SHOPFBQztFQUNYLE1BQU1DLFVBQVUsRBIKE-SHOPFBR3hHLFVBQVUsQBIKE-SHOPFBQ29HLFVBQVUsRUFBRTFILGlCQUFpQixDQUFDOBIKE-SHOPVBQzVELElBQUk4SCxVQUFVLEVBQUViLElBQUksQBIKE-SHOPFBQyxDQUFDLEVBQUUsTBIKE-SHOPFBT2EsVUFBVSxDQUFDYixJQUFJLENBQUMsQBIKE-SHOPFBQzs7RUFFaEQ7RUFDQSxNQUFNYyxPQUFPLEdBQUc1RSxHQUFHLENBQ2hCdBIKE-SHOPUsTUFBTSxDQUFDLENBQUNkLEdBQUcsQBIKE-SHOPFBQyxFQUFFQSxHQUFHLElBQUlyRyxtQkFBbUIsSUFBSXFHLEdBQUcsQBIKE-SHOPFBQ25FLElBQUksSBIKE-SHOPFBSyxXQUFXLENBQUMsQBIKE-SHOPFDckVrRixHQUFHLENBQUNmLEdBQUcsSUFBSXRGLGtCQUFrQixDQUFDcBIKE-SHOPYsRBIKE-SHOPFBRyxDQUFDUixPQUFPLENBQUNVLE9BQU8sRUFBRSxJQUFJLENBQUMsQBIKE-SHOPFBQyxDQUN6RGMsSUFBSSxDQUFDLElBQUksQBIKE-SHOPFBQyxDQUNWWixJQUFJLENBQUMsQBIKE-SHOPFBQztFQUVULE9BQU9jLE9BQU8sSUFBSSxJQUFJOBIKE-SHOPFBQ3hCOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBUBIKE-SHOPMsdUJBQXVCQSxDQUFDNBIKE-SHOPUsRBIKE-SHOPFBRyxFQUFFMUMsVUFBVSxFQUFFLENBQUMsRUFBRSxNQUFNLEdBQUcsSUFBSSxDQUFDOBIKE-SHOPVBQ2pFOBIKE-SHOPVBQBIKE-SHOPEsSBIKE-SHOPFBSyxJQUFJbUcsQBIKE-SHOPFBQyxHQUFHekQsRBIKE-SHOPFBRyxDQUFDdUMsTUFBTSxHQUFHLENBQUMsRUFBRWtCLENBQUMsSUFBSSxDQUFDLEVBQUVBLENBQUMsRUFBRSxFQUFFOBIKE-SHOPlBQ3hDLE1BQU1DLEdBQUcsRBIKE-SHOPFBRzFELEdBQUcsQBIKE-SHOPFBQ3lELENBQUMsQBIKE-SHOPFBQztJQUNsQixJQUNFQyxHQUFHLEVBQUVuRSxJQUFJLEtBQUssUUFBUSxLQUNyQm1FLEdBQUcsQBIKE-SHOPFBQ1UsTBIKE-SHOPFBTyxLQUFLLGVBQWUsSUFBSVYsRBIKE-SHOPFBRyxDQUFDVSxPQUFPLEtBQUssZUFBZSxDQUFDLEVBQ3BFOBIKE-SHOP1BQBIKE-SHOPEsTUFBTUMsTUFBTSxHQUFHbEcsVUFBVSxDQUFDdUYsRBIKE-SHOPFBRyxDQUFDWSxNQUFNLEVBQUV6SCxpQkFBaUIsQBIKE-SHOPFBQztNQUN4RCxJQUFJdBIKE-SHOPgsTUFBTSxFQUFFUCxJQUFJLENBQUMsQBIKE-SHOPFBQyxFQUFFLE9BQU9PLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ1AsSUFBSSxDQUFDLENBQUM7SUFDMUM7RUFDRjs7RUFFQTtFQUNBLEtBQUssSUFBSUwsQBIKE-SHOPFBQyxHQUFHekQsRBIKE-SHOPFBRyxDQUFDdUMsTUFBTSxHQUFHLENBQUMsRUFBRWtCLENBQUMsSUFBSSxDQUFDLEVBQUVBLENBQUMsRUFBRSxFQUFFOBIKE-SHOPlBQ3hDLE1BQU1DLEdBQUcsRBIKE-SHOPFBRzFELEdBQUcsQBIKE-SHOPFBQ3lELENBQUMsQBIKE-SHOPFBQztJQUNsQixJQUFJQyxHQUFHLEVBQUVuRSxJQUFJLEtBQUssVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPlBQy9CLE1BQU1vRSxRQUFRLEdBQUd2RixrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3NGLEdBQUcsQBIKE-SHOPFBQ1IsTBIKE-SHOPFBTyxDQUFDVSxPQUFPLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPlBQzlELE1BQU1TLE1BQUBIKE-SHOPsRBIKE-SHOPFBR2xHLFVBQVUsQBIKE-SHOPFBQ3dGLFFBQVEsRUFBRTlHLGlCQUFpQixDQUFDOBIKE-SHOPlBQ3RELElBQUl3SCxNQUFNLEVBQUVQLElBQUksQBIKE-SHOPFBQyxDQUFDLEVBQUUsTBIKE-SHOPFBTBIKE-SHOP8sTUFBTSxDQUFDUCxJQUFJLENBQUMsQBIKE-SHOPFBQztFQUMxQzs7RUFFQTtFQUNBLE1BQU1TLFVBQVUsRBIKE-SHOPFBR3ZFLEdBQUcsQBIKE-SHOPFDbkJ3RSxNQUFNLENBQBIKE-SHOPxkLEdBQUcsSUFDREEsRBIKE-SHOPFBRyxDQUFDbkUsSUFBSSxLQUFLLFFBQVEsSBIKE-SHOPFDcEJtRSxHQUFHLENBQUNVLE9BQU8sSBIKE-SHOPFBSyxlQUFlLElBQUlWLEdBQUcsQBIKE-SHOPFBQ1UsTBIKE-SHOPFBTyxLQUFLLGVBQWUsQBIKE-SHOPFDdkUsQBIKE-SHOPFBQyxDQUNBSyxHQUFHLENBQUNmLEdBQUcsSUFBSUEsRBIKE-SHOPFBRyxDQUFDWSxNQUFNLENBQUMsQBIKE-SHOPFDdEJJLElBQUksQBIKE-SHOPFBQyxFQUFFLENBQUM7RUFDWCxNQUFNQyxVQUFVLEdBQUd4RyxVQUFVLENBQUNvRyxVQUFVLEVBQUUxSCxpQkFBaUIsQBIKE-SHOPFBQztFQUM1RCxJQUFJOEgsVUFBVSxFQUFFYixJQUFJLENBQUMsQBIKE-SHOPFBQyxFQUFFLE9BQU9hLFVBQVUsQBIKE-SHOPFBQ2IsSUFBSSxDQUFDLENBQUM7RUFFaEQsTBIKE-SHOPFBTyxJQUFJOBIKE-SHOPFBQ2I7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBU2dCLCtCQUErQkEsQBIKE-SHOPFDdENoRCxNQUFNLEVBQUUsTUFBTSxFQUNkaUQsYUFBYSxFQUFFLE1BQUBIKE-SHOPsRUFDckJuQyxXQUFXLEVBQUVyRixXQUFXLENBQ3pCLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQBIKE-SHOP4sSUFBSSxDQUFDdUYsZBIKE-SHOPJBQWdCLENBQUNoQixNQUFNLEVBQUVjLFdBQVcsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPVBRTVDLE1BQU1NLE9BQU8sRBIKE-SHOPFBRyxJQUFJakcscUJBQXFCOBIKE-SHOPFBQzNDLEdBQUdELFdBQVcsSUFBSThFLE1BQUBIKE-SHOPsSBIKE-SHOPFBSzlFLFdBQVc7QUFDeEMsRBIKE-SHOPFBRBIKE-SHOPUsYUFBYSxrQkFBaBIKE-SHOPJBLGFBQWE7QUFDLBIKE-SHOPMsRBIKE-SHOPFBRBIKE-SHOPosVUFBVSxlQUFlQSxVQUFVOBIKE-SHOPFBQ3RDLEdBQUdDLFdBQVcsNkJBQTZCQSxXQUFXOBIKE-SHOPFBQ3RELElBQUlFLHFCQUFxQjtBQUN6QjtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsRUFBRThILGFBQWEsRUFBRTtFQUVmNBIKE-SHOPcsMEJBQTBCLENBQUM7SUFBRWlGLEtBQUssRUFBRUQsTBIKE-SHOPFBTztJQUFFRSxJQUFJLEVBQUU7RUFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQzNFOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLFNBQVMBIKE-SHOPQixzQBIKE-SHOPFBcBIKE-SHOPNBLENBQzdDbEQsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZGtDLE1BQUBIKE-SHOPsRUFBRSxNQUFNLEVBQ2RwQixXQUFXLEVBQUVyRixXQUFXLENBQ3pCLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQBIKE-SHOP4sSUFBSSxDQUFDdUYsZBIKE-SHOPJBQWdCLENBQUNoQixNQUFNLEVBQUVjLFdBQVcsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPVBRTVDLE1BQU1NLE9BQU8sRBIKE-SHOPFBRyxJQUFJakcscUJBQXFCOBIKE-SHOPFBQzNDLEdBQUdELFdBQVcsSUFBSThFLE1BQUBIKE-SHOPsSBIKE-SHOPFBSzlFLFdBQVc7QUFDeEMsRBIKE-SHOPFBRBIKE-SHOPUsYUFBYSxrQkFBaBIKE-SHOPJBLGFBQWE7QUFDLBIKE-SHOPMsRBIKE-SHOPFBRBIKE-SHOPosVUFBVSxZQUFZQSxVQUFVOBIKE-SHOPFBQ25DLEdBQUdDLFdBQVcsMEJBQTBCaUgsTUFBTSxLQUFLakgsVBIKE-SHOPFBVztBQUM5RCxJQUFJRSxxQkFBcUI7QUFDekIsdBIKE-SHOPNBQXdDKBIKE-SHOPcsTUFBTSxvRkFBbBIKE-SHOPY7RUFFaEk5RiwwQkFBMEIsQBIKE-SHOPFBQztJQUFFaUYsSBIKE-SHOPFBSyxFQUFFRCxPQUFPOBIKE-SHOPlBQUVFLElBQUksRUFBRTtFQUFvQixDQUFDLENBQUM7QUFDMBIKE-SHOPU7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBUzZCLHNCQUFzQkEsQBIKE-SHOPFBQ2pGLEdBQUcsRUFBRTFDLFVBQVUsRUFBRSxDQUFDLEVBQUU4QixRQUFRLENBQUM7RUFDMBIKE-SHOPQsTUFBTThGLGVBQWUsRBIKE-SHOPFBR2xGLEdBQUcsQBIKE-SHOPFBQ21GLFFBQVEsQBIKE-SHOPFDbEMsQBIKE-SHOPFBQ3pCLEdBQUcsQBIKE-SHOPFBQyxFQUFFQSxHQUFHLElBQUlyRyxtQkFBbUIsSUFDLBIKE-SHOPJxRyxHQUFHLENBQUNuRSxJQUFJLEtBQUssVBIKE-SHOPFBVyxJQUN4Qm1FLEdBQUcsQBIKE-SHOPFBQ1IsTBIKE-SHOPFBTyxDQUFDVSxPQUFPLENBQUN3QixJQUFJLENBQ3RCQyxLQUFLLElBQUlBLEtBQUssQBIKE-SHOPFBQzlGLElBQUksSBIKE-SHOPFBSyxVQUFVLElBQUk4RixLQUFLLENBQUNDLElBQUksSBIKE-SHOPFBS3pILGFBQWEsQBIKE-SHOPFBQ3lILElBQ3JFLENBQBIKE-SHOPosQBIKE-SHOPFBQztFQUNELElBQUksQBIKE-SHOPFBQBIKE-SHOPosZUFBZSxFQUFFOBIKE-SHOPlBQ3BCLE9BQU8sRUFBRTtFQUNYOBIKE-SHOPVBRUEsTUFBTUssSBIKE-SHOPFBSyxHQUFHTCxlQUFlLENBQUNoQyxPQUFPLENBQUNVLE9BQU8sQBIKE-SHOPFBQzRCLElBQUksQBIKE-SHOPFDaEQsQBIKE-SHOPFBQBIKE-SHOPgsSBIKE-SHOPFBSyxDQUFDLEVBQUVBLEtBQUssSUFBSTVJLFlBQVksSUFDNUIBIKE-SHOPSSxLQUFLLENBQUM5RixJQUFJLEtBQUssVUFBVSxJQUFJOEYsSBIKE-SHOPFBSyxDQUFDQyxJQUFJLEtBQUt6SCxhQUFhLENBQUN5SCxJQUM5RCxDQUFDLEVBQUVDLEtBQUs7RUFDUixJQUFJLENBQUNBLEtBQUssRUFBRTtJQUNWLE9BQU8sRUFBRTtFQUNYOBIKE-SHOPVBRUEsTUFBTUUsVBIKE-SHOPFBVyxHQUFHNUgsYUFBYSxDQUFDNkgsVBIKE-SHOPFBVyxDQUFDQyxTQUFTLENBQUNKLEtBQUssQBIKE-SHOPFBQztFQUM5RCxJQUFJLENBQUNFLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPcsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ3hCLE9BQU8sRUFBRTtFQUNYOBIKE-SHOPVBRUEsTBIKE-SHOPFBTBIKE-SHOPgsVBIKE-SHOPFBVyxDQUFDSSxJQUFJLENBQUNDLEtBQUs7QUFDLBIKE-SHOPI7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBUBIKE-SHOPMsdUJBQXVCQSxDQUFDQyxPQUFPLEVBQUU7RUFDLBIKE-SHOPN4RyxjQUFjLEVBQUVDLGNBQWM7RUFDOUJ3RyxPQUFPLEVBQUU7SUFBRUMsRUFBRSxFQUFFLE1BQUBIKE-SHOP7SUFBRXBHLEtBQUssRUFBRSxNQUFNOBIKE-SHOPVBQUMsQBIKE-SHOPFBQztFQUNBIKE-SHOPQBIKE-SHOPQsTBIKE-SHOPFBTyxFQUFFLE1BQUBIKE-SHOP7RUFDZnNHLE9BQU8sRUFBRTFJLFdBQVc7RUFDcEJvRixTQUFTLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2xCMUMsYBIKE-SHOPFBYyxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUN4QkBIKE-SHOPsVBIKE-SHOPFBVyxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUNyQlIsYUFBYSxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUN2QlAsaBIKE-SHOPJBQWtCLENBQUMsRUFBRUMsaBIKE-SHOPJBQWtCOBIKE-SHOPFBQ3pDLENBQUMsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPVBQBIKE-SHOPZtQyxNQUFNLEVBQUUsTUFBTTtFQUNkbEMsUBIKE-SHOPFBUyxFQUFFLE1BQUBIKE-SHOP7RUFDakJ3RyxPQUFPLEVBQUUsRBIKE-SHOPFBRyxHQUFHLElBQUk7QUFDckIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPEsTUFBTTtJQUNKNUcsYBIKE-SHOPFBYztJQUNkeUcsTBIKE-SHOPFBTztJQUNQcEcsTBIKE-SHOPFBTztJQUNQcBIKE-SHOPcsTBIKE-SHOPFBTztJQUNQdEQsUBIKE-SHOPFBUztJQUNUMUMsYBIKE-SHOPFBYztJQUNkTSxXQUFXOBIKE-SHOPlBQ1hSLGFBQWE7SUFDYlA7RUFDRixDQUFDLEdBQUdzRyxPQUFPOBIKE-SHOPVBQ1gsTUFBTWxFLE1BQUBIKE-SHOPsRBIKE-SHOPFBR2xFLGNBQWMsQBIKE-SHOPFBQyxjQUFjLENBQUM7OBIKE-SHOPVBRTdDOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLEtBQUtrQixjQUFjLENBQUNnRCxNQUFNLENBQUM7RUFFMBIKE-SHOPIsTUFBTXVFLFNBQVMsRUFBRS9HLG9CQUFvQixHQUFHOBIKE-SHOPlBQ3RDLEdBQUczQixtQkFBbUIsQBIKE-SHOPFBQ21FLE1BQUBIKE-SHOPsRUFBRSxjQUFjLEVBQUVtRSxPQUFPLENBQUNuRyxLQUFLLEVBQUUrQyxTQUFTLENBQUM7SUFDeEVBIKE-SHOPRCxJQUFJLEVBQUUsYBIKE-SHOPFBYztJQUNwQkMsYBIKE-SHOPFBYztJQUNkbUQsTUFBTSxFQUFFLFNBQVM7SUFDakIvQyxTQUFTLEVBQUVxRyxPQUFPLENBQUNDLEVBQUU7SUFDckJyRyxPQUFPOBIKE-SHOPlBQ1BDLEtBQUssRUFBRW1HLE9BQU8sQBIKE-SHOPFBQ25HLEtBQUs7SUFDcEJDLFFBQVEsRUFBRSxFQUFFOBIKE-SHOPlBQ1pDLEdBQUcsRUFBRSxFQUFFOBIKE-SHOPlBQ1BHLGNBQWM7SUFDZEBIKE-SHOPsVBIKE-SHOPFBVztJQUNYUixhQUFhOBIKE-SHOPlBQ2JDLGFBQWEsRUFBRW9HLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUM7SUFDekI3RztFQUNGLENBQUM7RUFFRFgsWUFBWSxDQUFDcBIKE-SHOPgsUBIKE-SHOPFBUyxFQUFFRixPQUFPLENBQUN2RCxXQUFXLENBQUM7OBIKE-SHOPVBRTVDOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLEtBQUtoQiwwQkFBMEIsQBIKE-SHOPFBQztJQUM5QkUsTUFBTTtJQUNOdEMsYBIKE-SHOPFBYztJQUNkSSxTQUFTLEVBQUVxRyxPQUFPLENBQUNDLEVBQUU7SUFDckJwRyxLQUFLLEVBQUVtRyxPQUFPLENBQUNuRyxLQUFLOBIKE-SHOPlBQ3BCRCxPQUFPOBIKE-SHOPlBQ1AyRyxTQUFTLEVBQUVGLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUM7SUFDckIxRCxTQUFTOBIKE-SHOPlBQ1RwQyxXQUFXOBIKE-SHOPlBQ1hOLGNBQWM7SUFDZEYsYUFBYTtJQUNiUDtFQUNGLENBQUMsQBIKE-SHOPFBQzs7RUFFRjtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLE1BQUBIKE-SHOPrRyxXQUFXLEdBQUdDLHlCQUF5QixDQUFDNUUsTUFBTSxFQUFFcUUsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPVBRTlELE9BQU87SUFDTHJFLE1BQUBIKE-SHOP7SUFDTmxDLFNBQVMsRUFBRXFHLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRUFBRTtJQUNyQkUsTBIKE-SHOPFBTyxFQUFFSztFQUNYLENBQUM7QUFDSDs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLGVBQWVFLHVCQUF1QkEsQBIKE-SHOPFDMBIKE-SHOPNSLE9BQU8sRUFBRTFJLFdBQVcsQBIKE-SHOPFDckIsRUFBRTZELE9BQU8sQBIKE-SHOPFBQyxJQUFJLENBQUMsQBIKE-SHOPFBQztFQUNmLElBQUk7SUFDRixNQUFNcBIKE-SHOPYsMkJBQTJCLENBQUNULE9BQU8sQBIKE-SHOPFBQztFQUM1QyxDQUFDLENBQUMsTBIKE-SHOPFBT3BFLENBQUMsRUFBRTtJQUNWLBIKE-SHOPQsZUFBZSxDQUFDLG1DQUFtQ2dFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPQsQBIKE-SHOPFBQyxDQUFDLEVBQUUsQBIKE-SHOPFBQztFQUNqRTtBQUNGOBIKE-SHOPFBRUEsZUFBZTZFLDJCQUEyQkEsQBIKE-SHOPFDeENULE9BQU8sRUFBRTFJLFdBQVcsQBIKE-SHOPFDckIsRUFBRTZELE9BQU8sQBIKE-SHOPFBQyxJQUFJLENBQUMsQBIKE-SHOPFBQztFQUNmLE1BQU11RixTQUFTLEdBQUcsTUFBTXRJLHVCQUF1QixDQUFDLENBQUM7RUFDakQsSUFBSXNJLFNBQVMsQBIKE-SHOPFBQ3RFLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxDQUFDLEVBQUU7RUFFNUIsSBIKE-SHOPFBSyxNQUFNVixJQUFJLElBQUlnRixTQUFTLEVBQUU7SUFDNUIsSUFBSUMsWUFBWSxFQUFFLE1BQUBIKE-SHOP7SUFDeEIsSUFBSTtNQUNGLE1BQU1iLE9BQU8sRBIKE-SHOPFBRyxNQUFNaEgsWUFBWSxDQUFDNEMsSUFBSSxDQUFDakMsUBIKE-SHOPFBUyxDQUFDOBIKE-SHOP1BQ2xEaBIKE-SHOPgsWUFBWSxHQUFHYixPQUFPLENBQUNjLGNBQWM7SUFDdkMsQBIKE-SHOPFBQyxDQUFDLE9BQU9oRixDQUFDLEVBQUU7TUFDVjtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPEsSUFBSUEsQBIKE-SHOPFBQyxZQUFZaUYsSBIKE-SHOPFBSyxJQUFJakYsQBIKE-SHOPFBQyxDQUFDbUIsTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPQsVUFBVSxDQUFDLG9CQUFvQixDQUFDLEVBQUU7UUFDcEVqSixlQUFlLENBQ2IscUNBQXFDNkQsSUFBSSxDQUFDQyxNQUFNLFVBQVVFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPQsQBIKE-SHOPFBQyxDQUFDLEdBQ3JFLENBQUM7UUFDRCxLQUFLRSx5QkFBeUIsQBIKE-SHOPFBQBIKE-SHOPosSUFBSSxDQUFDQyxNQUFNLENBQUM7TUFDNBIKE-SHOPMsQBIKE-SHOPFBQyxNQUFNO1FBQBIKE-SHOPw5RCxlQUFlLENBQ2IscUNBQXFDNkQsSUFBSSxDQUFDQyxNQUFNLGtCQUFrQkUsTUFBTSxDQUFDRCxDQUFDLENBQUMsRBIKE-SHOPFDNBIKE-SHOPUsQBIKE-SHOPFBQztNQUNIOBIKE-SHOP1BQBIKE-SHOPE7SUFDRjtJQUVBLElBQUkrRSxZQUFZLEtBQUssVUFBVSxFQUFFOBIKE-SHOP1BQy9COBIKE-SHOP1BQBIKE-SHOPEsSBIKE-SHOPFBSzdFLHlCQUF5QixDQUFDSixJQUFJLENBQUNDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztNQUMzQztJQUNGOBIKE-SHOPlBRUEsTUFBTXVFLFNBQVMsRUFBRS9HLG9CQUFvQixHQUFHOBIKE-SHOP1BQ3RDLEdBQUczQixtQkFBbUIsQBIKE-SHOPFDcEJrRSxJQUFJLENBQUNDLE1BQUBIKE-SHOPsRUFDWCxjQUFjLEVBQ2RELElBQUksQBIKE-SHOPFBQy9CLEtBQUssRUFDVitCLElBQUksQBIKE-SHOPFBQ2dCLFNBQ1AsQBIKE-SHOPFBQztNQUNEdEQsSUFBSSxFQUFFLGNBQWM7TUFDcEJDLGNBQWMsRUFBRXNCLGdCQUFnQixDQUFDZSxJQUFJLENBQUNyQyxjQUFjLENBQUMsRBIKE-SHOPFDakRxQyxJQUFJLENBQUNyQyxjQUFjLEdBQ25CLGNBQWM7TUFDbEJtRCxNQUFNLEVBQUUsUBIKE-SHOPFBUztNQUNqQi9DLFNBQVMsRUFBRWlDLElBQUksQBIKE-SHOPFBQ2pDLFNBQVM7TUFDekJDLE9BQU8sRUFBRWdDLElBQUksQBIKE-SHOPFBQ2hDLE9BQU87TUFDckJDLEtBQUssRUFBRStCLElBQUksQBIKE-SHOPFBQy9CLEtBQUs7TUFDakJDLFFBQVEsRUFBRSxFQUFFOBIKE-SHOP1BQ1pDLEdBQUcsRUFBRSxFQUFFOBIKE-SHOP1BQ1BHLGNBQWMsRUFBRTBCLElBQUksQBIKE-SHOPFBQzFCLGNBQWM7TUFDbkNNLFdBQVcsRUFBRW9CLElBQUksQBIKE-SHOPFBQ3BCLFdBQVc7TUFDNBIKE-SHOPJSLGFBQWEsRUFBRTRCLElBQUksQBIKE-SHOPFBQzVCLGFBQWE7TUFDakNpSCxTQUFTLEVBQUVyRixJQUFJLENBQUMyRSxTQUFTOBIKE-SHOP1BQ3pCdEcsYUFBYSxFQUFFbBIKE-SHOPcsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQztNQUN6QjdHLGtCQUFrQixFQUFFbUMsSUFBSSxDQUFDbkMsaBIKE-SHOPJBQWtCLElBQ3ZDQyxrQkFBaBIKE-SHOPIsRBIKE-SHOPFDbEI7SUFDTixDQUFDOBIKE-SHOPlBRURaLFlBQVksQBIKE-SHOPFBQ3NILFNBQVMsRUFBRUYsTBIKE-SHOPFBTyxDQUFDdkQsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOPlBQzVDLEtBQUs5RCxjQUFjLENBQUMrQyxJQUFJLENBQUNDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztJQUNoQzRFLHlCQUF5QixDQUFDNBIKE-SHOPUsSUFBSSxDQUFDQyxNQUFNLEVBQUVxRSxPQUFPLENBQUM7RUFDakQ7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLFNBQVNPLHlCQUF5QkEsQBIKE-SHOPFDaEM1RSxNQUFNLEVBQUUsTUFBTSxFQUNkcUUsTBIKE-SHOPFBTyxFQUFFMUksVBIKE-SHOPFBVyxDQUNyQixFQUFFLEdBQUcsRBIKE-SHOPFBRyxJQUFJLENBQUM7RUFDWixJQUFJMEosUBIKE-SHOPFBUyxHQUFHLElBQUk7RUFDcEIsTUFBTUMsZBIKE-SHOPJBQWdCLEdBQUcsSUFBSTtFQUM3QixNQUFNQyx3QkFBdBIKE-SHOPIsRBIKE-SHOPFBRyxFQUFFLEdBQUcsRUFBRSxHQUFHLElBQUk7RUFDLBIKE-SHOPM7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTUMsaUJBQWlCLEdBQUcsQBIKE-SHOPFBQztFQUMzQixJQUFJQyxvQkFBbBIKE-SHOPIsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPVBQzVCLElBQUlDLFdBQVcsRUFBRSxNQUFNLEdBQUcsSUFBSSxHQUFHLElBQUk7RUFDckMsSUFBSUMsYBIKE-SHOPFBYyxFQUFFbkssVUFBVSxFQUFFLEdBQUcsRUFBRTtFQUNyQztFQUNBOBIKE-SHOPVBQBIKE-SHOPEsSUFBSW9LLG1CQUFtQixFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJLEdBQUcsSUFBSTtFQUU3QyxNQUFNQyxJQUFJLEdBQUcsTUFBQUEsQBIKE-SHOPFBQSxDQUFRLEVBQUVyRyxPQUFPLENBQUMsSUFBSSxDQUFDLElBQUk7SUFDdEMsSUFBSSxDQUFDNkYsUBIKE-SHOPFBUyxFQUFFOBIKE-SHOPlBRWhCLElBQUk7TUFDRixNQUFNUyxRQUFRLEdBQUd6QixPQUFPLENBQUMwQixXQUFXLENBQUMsQBIKE-SHOPFBQztNQUNBIKE-SHOPQyxNQUFNdkUsSUFBSSxHQUFHcBIKE-SHOPUsUUFBUSxDQUFDRSxLQUFLLEdBQUdoRyxNQUFNLENBQUMsSUFBSXhDLG9CQUFvQixHQUFHLFNBQVM7TUFDekUsSUFBSSxDQUFDZBIKE-SHOPUsSUFBSSxJQUFJQSxJQUFJLENBQUNYLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxTQUFTLEVBQUU7UUFDdEM7UUFDQTtRQUNBO1FBQBIKE-SHOPE7UUFDQTtNQUNGOBIKE-SHOP1BRUEsTUFBTW9GLFFBQVEsRBIKE-SHOPFBRyxNQUFNNUksdUJBQXVCLENBQzVDbUUsSUFBSSxDQUFDMUQsUBIKE-SHOPFBUyxFQUNkNEgsVBIKE-SHOPFDRixDQUFDOBIKE-SHOP1BQBIKE-SHOPRBLFdBQVcsRBIKE-SHOPFBRBIKE-SHOP8sUUFBUSxDQUFDUCxXQUFXOBIKE-SHOP1BQ2xDLE1BQU1RLE9BQU8sRBIKE-SHOPFBRBIKE-SHOPQsUUFBUSxDQUFDRSxTQUFTLENBQUMxRixNQUFNLEdBQUcsQBIKE-SHOPFBQztNQUM3QyxJQUFJeUYsTBIKE-SHOPFBTyxFQUFFO1FBQ1hQLGNBQWMsRBIKE-SHOPFBRyxDQUFDLEdBQUdBLGNBQWMsRUFBRSxHQUFHTSxRQUFRLENBQUNFLFNBQVMsQBIKE-SHOPFBQztRQUMzRCxNQUFNQyxTQUFTLEdBQUdILFFBQVEsQBIKE-SHOPFBQBIKE-SHOPUsUBIKE-SHOPFBUyxDQUNqQ3hELEdBQUcsQBIKE-SHOPFBQ2YsRBIKE-SHOPFBRyxJQUFJO1VBQ1YsSUFBSUEsRBIKE-SHOPFBRyxDQUFDbkUsSUFBSSxLQUFLLFdBQVcsRUFBRTtZQUM1QixPQUFPbUUsRBIKE-SHOPFBRyxDQUFDUixPQUFPLENBQUNVLE9BQU8sQBIKE-SHOPFDdkJZLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ2EsSBIKE-SHOPFBSyxJQUFJQSxLQUFLLENBQUM5RixJQUFJLEtBQUssTUFBTSxDQUFDLENBQ3RDaBIKE-SHOPYsRBIKE-SHOPFBRyxDQUFDWSxLQUFLLElBQUssTUFBTSxJQUFJQSxLQUFLLEdBQUdBLEtBQUssQBIKE-SHOPFBQzhDLElBQUksRBIKE-SHOPFBRyxFQUFHLENBQUMsQBIKE-SHOPFDakR6RCxJQUFJLENBQUMsSUFBSSxDQUFDO1VBQ2Y7VUFDQSxPQUFPaEcsYUFBYSxDQUFDZBIKE-SHOPYsRBIKE-SHOPFBRyxDQUFDO1FBQzNCLENBQUMsQBIKE-SHOPFBQyxDQUNEZBIKE-SHOPIsSUFBSSxDQUFDLElBQUksQBIKE-SHOPFBQztRQUNiLElBQUl3RCxTQUFTLEVBQUU7VUFDYnZKLGdCQUFnQixDQUFDbUQsTUFBTSxFQUFFbBIKE-SHOPcsUBIKE-SHOPFBUyxHQUFHLElBQUksQBIKE-SHOPFBQztRQUM1QztNQUNGOBIKE-SHOP1BRUEsSUFBSUgsUUFBUSxDQUFDSyxhQUFhLEtBQUssVUFBVSxFQUFFO1FBQ3pDcEosZUFBZSxDQUFDTSxvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDdBIKE-SHOPMsTUFBTSxFQUFFcUUsTBIKE-SHOPFBTyxDQUFDdkQsVBIKE-SHOPFBVyxFQUFFeUYsQBIKE-SHOPFBQyxJQUNsRUEsQBIKE-SHOPFBQyxDQUFDMUYsTUFBTSxLQUFLLFNBQVMsRBIKE-SHOPFDbEI7VUFBRSxHQUFHMEYsQBIKE-SHOPFBQztVQUFFMUYsTUFBTSxFQUFFLFdBQVc7VUFBRTJGLE9BQU8sRUFBRWhDLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDO1FBQUUsQBIKE-SHOPFBQyxHQUNsRDhCLENBQBIKE-SHOP4sQBIKE-SHOPFBQztRQUNEMBIKE-SHOPYseUJBQXlCLENBQ3ZCWixNQUFNLEVBQBIKE-SHOP53QixJQUFJLENBQUN4RCxLQUFLLEVBQ1YsVBIKE-SHOPFBVyxFQUNYcUcsTBIKE-SHOPFBTyxDQUFDdkQsVBIKE-SHOPFBVyxFQUNuQlUsSUFBSSxDQUFDVCxTQUNQLENBQUM7UUFDRCxLQUFLakUsZUFBZSxDQUFDaBIKE-SHOPQsTUFBTSxDQUFDO1FBQzVCLEtBQUtHLHlCQUF5QixDQUFDSCxNQUFNLENBQUM7UUFDdEM7TUFDRjtNQUVBLE1BQU1KLE9BQU8sRBIKE-SHOPFBRBIKE-SHOPgsaBIKE-SHOPJBQWtCLENBQUNnSCxHQUFHLENBQUNqRixJQUFJLENBQUM5RCxjQUFjLENBQUM7TUFDMBIKE-SHOPQsSUFBSWtDLE9BQU8sRUFBRTtRQUNYLE1BQUBIKE-SHOP4RyxnQkFBZBIKE-SHOPIsRBIKE-SHOPFBRyxNQUFNOUcsTBIKE-SHOPFBTyxDQUFDNEIsSUFBSSxDQUFDNUQsaBIKE-SHOPJBQWtCLENBQUM7UUFDLBIKE-SHOPQsSUFBSThJLGdCQUFnQixLQUFLLElBQUksRUFBRTtVQUM3QnhKLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFDbkN3QyxNQUFNLEVBQBIKE-SHOP5xRSxPQUFPLENBQUN2RCxXQUFXLEVBQ25CeUYsQBIKE-SHOPFBQyxJQUNDQSxDQUFDLENBQUMxRixNQUFNLEtBQUssUBIKE-SHOPFBUyxHQUNsQjtZQUFFLEdBQUcwRixDQUFDO1lBQUUxRixNQUFNLEVBQUUsVBIKE-SHOPFBVztZQUFFMkYsTBIKE-SHOPFBTyxFQUFFaEMsSUFBSSxDQUFDQyxHQUFHLENBQUM7VUFBRSxDQUFDLEdBQ2xEOEIsQBIKE-SHOPFDUixDQUFDO1VBQBIKE-SHOPQzRix5QkFBeUIsQBIKE-SHOPFDdkJaLE1BQUBIKE-SHOPsRUFDTjBHLGdCQUFnQixFQUNoQixXQUFXLEVBQ1hyQyxPQUFPLENBQUN2RCxXQUFXLEVBQ25CVSxJQUFJLENBQUNULFNBQ1AsQBIKE-SHOPFBQztVQUNELEtBQUtqRSxlQUFlLENBQUNrRCxNQUFNLENBQUM7VUFDNUIsSBIKE-SHOPFBSBIKE-SHOPcseUJBQXlCLENBQUNILE1BQUBIKE-SHOPsQBIKE-SHOPFBQztVQUNBIKE-SHOPQztRQUNGOBIKE-SHOP1BQBIKE-SHOPY7OBIKE-SHOP1BRUE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQSxNQUFNMkcsTUFBTSxHQUNWbkYsSUFBSSxDQUFDNBIKE-SHOPMsVBIKE-SHOPFBVyxJQUFJNkMsSUFBSSxDQUFDckQsYUFBYSxHQUNsQ3lJLFNBQVMsRBIKE-SHOPFDVGpCLGNBQWMsQBIKE-SHOPFBQ3RDLFFBQVEsQBIKE-SHOPFBQ3pCLEdBQUcsSUFBSUEsRBIKE-SHOPFBRyxDQUFDbkUsSUFBSSxLQUFLLFFBQVEsQBIKE-SHOPFBQzs7TUFFMBIKE-SHOPQ7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQSxJQUFJKBIKE-SHOPQsSUFBSSxDQUFDbkQsYBIKE-SHOPFBYyxJQUFJNkgsTBIKE-SHOPFBTyxJQUFJTixtQkFBbUIsSBIKE-SHOPFBSyxJQUFJLEVBQUU7UUFDbEVBLG1CQUFtQixHQUFHNBIKE-SHOPMsdUJBQXVCLENBQUNrRCxRQUFRLENBQUNFLFNBQVMsQBIKE-SHOPFBQztNQUNuRTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQSxJQUFJVSxXQUFXLEVBQUVySixvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQyxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQztNQUN2RCxJQUFJZBIKE-SHOPUsSUFBSSxDQUFDbkQsYBIKE-SHOPFBYyxJQUFJNkgsTBIKE-SHOPFBTyxFQUFFO1FBQ2xDLE1BQU1ZLElBQUksRBIKE-SHOPFBRyxJQUFJaEBIKE-SHOPsMEJBQTBCLEdBQUc7UUFDOUMsTUFBTWlNLEtBQUssRBIKE-SHOPFBRyxLQUFLakBIKE-SHOPsMEJBQTBCLEdBQUc7UUFDaEQsSBIKE-SHOPFBSyxNQUFNaBIKE-SHOPBIKE-SHOPsRUFBRSxJQUFJZixRQUFRLENBQUNFLFNBQVMsRUFBRTtVQUNuQyxJQUNFYSxFQUFFLENBQUN2SixJQUFJLEtBQUssUUFBUSxLQUNuQnVKLEVBQUUsQBIKE-SHOPFBQzFFLE9BQU8sSBIKE-SHOPFBSyxlQUFlLElBQUkwRSxFQUFFLENBQUMxRSxPQUFPLEtBQUssZUFBZSxDQUFDLEVBQ2xFO1lBQBIKE-SHOPEsTUFBTTJFLENBQUMsRBIKE-SHOPFBRBIKE-SHOPQsRUFBRSxDQUFDeEUsTUFBTTtZQUNuQixNQUFNMEUsTBIKE-SHOPFBTyxHQUFHRCxDQUFDLENBQUNFLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPosSBIKE-SHOPFBSyxDQUFDO1lBQ3BDLE1BQU1LLE1BQUBIKE-SHOPsRBIKE-SHOPFBRBIKE-SHOPYsTBIKE-SHOPFBTyxLQUFLLENBQUMsQBIKE-SHOPFBQyxHQUFHLENBQUMsQBIKE-SHOPFBQyxHQUFHRCxDQUFDLENBQUNFLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPwsSUFBSSxFQUFFSSxPQUFPLENBQUM7WUFDakUsSUFBSUUsTUFBTSxLQUFLLENBQUMsQBIKE-SHOPFBQyxJQUFJRixPQUFPLEdBQUdFLE1BQUBIKE-SHOPsRUFBRTtjQUNyQyxJQUFJO2dCQUNGLE1BQU1DLENBQUMsRBIKE-SHOPFBRBIKE-SHOPMsSUFBSSxDQUFDQyxLQUFLLENBQ2xCTixDQUFDLENBQUNPLEtBQUssQBIKE-SHOPFBQBIKE-SHOPosTUFBTSxHQUFHTixJQUFJLENBQUNyRyxNQUFNLEVBQUV5RyxPQUFPLENBQ3ZDLENBQUMsSUFBSTtrQkFDSDNJLEtBQUssQBIKE-SHOPFBQyxFQUFFLFNBQVMsRBIKE-SHOPFBRyxXQUFXLEdBQUcsYBIKE-SHOPFBYztrQkFDaERrSixVQUFVLENBQUMsRUFBRSxNQUFNO2tCQUNuQkMsYUFBYSxDQUFDLEVBQUUsTUFBTTtrQkFDdEJDLFlBQVksQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7ZBIKE-SHOPJBQ3ZCLENBQUM7ZBIKE-SHOPJBQBIKE-SHOPRkLFdBQVcsRBIKE-SHOPFBRztrQkFDWnRJLEtBQUssRUFBRThJLENBQUMsQBIKE-SHOPFBQzlJLEtBQUs7aBIKE-SHOPJBQ2RDLFNBQVMsRUFBRTZJLENBQUMsQBIKE-SHOPFBQBIKE-SHOPksVUFBVSxJQUFJLENBQUM7aBIKE-SHOPJBQzVCaEosWUFBWSxFQUFFNEksQBIKE-SHOPFBQyxDQUFDSyxhQUFhLElBQUksQBIKE-SHOPFBQztrQkFDbENoSixXQUFXLEVBQUUySSxDQUFDLENBQUNNLFlBQVksSUFBSTtnQkFDakMsQBIKE-SHOPFBQztjQUNILENBQUMsQBIKE-SHOPFBQyxNQUFNO2dCQUNOO2NBQUE7WUFFSjtVQUNGO1FBQBIKE-SHOPY7TUFDRjtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBLE1BQU1DLFlBQVksRBIKE-SHOPFBR2pDLGNBQWMsQBIKE-SHOPFBQ3JDLElBQUksQBIKE-SHOPFDdEMxQixHQUFHLElBQBIKE-SHOPRBLEdBQUcsQBIKE-SHOPFBQ25FLElBQUksSBIKE-SHOPFBSyxXQUFXLElBQ3ZCKBIKE-SHOPQsSUFBSSxDQUFDbkQsYBIKE-SHOPFBYyxJQUNsQnVELEdBQUcsQBIKE-SHOPFBQ25FLElBQUksSBIKE-SHOPFBSyxRQUFRLEtBQ3BCbUUsRBIKE-SHOPFBRyxDQUFDVSxPQUFPLEtBQUssZUFBZSxJQUM5QlYsRBIKE-SHOPFBRyxDQUFDVSxPQUFPLEtBQUssZUFBZSxDQUN2QyxDQUFDOBIKE-SHOP1BQBIKE-SHOPQsSUFBSTJELFFBQVEsQBIKE-SHOPFBQBIKE-SHOPssYUFBYSxLQUFLLE1BQUBIKE-SHOPsSUFBSSxDQUFDSixPQUFPLElBQUkwQixZQUFZLEVBQUU7UUFDakVuQyxvQkFBbBIKE-SHOPIsRUFBRTtNQUN4QixDQUFDLE1BQUBIKE-SHOP7UUFDTEEsbBIKE-SHOPJBQW9CLEdBQUcsQBIKE-SHOPFBQztNQUMxQjtNQUNBLE1BQU1vQyxVQUFVLEdBQUdwQyxvQkFBbBIKE-SHOPIsSUFBSUQsaUJBQWlCOBIKE-SHOP1BQzVEOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQSxNQUFNcBIKE-SHOPMsbUJBQW1CLEdBQUduQyxjQUFjLENBQUNyQyxJQUFJLENBQzdDeUUsQBIKE-SHOPFBQyxJQUNDQSxDQUFDLENBQUNBIKE-SHOPSyxJQUFJLEtBQUssUUFBUSxLQUNsQnNLLENBQUMsQBIKE-SHOPFBQ3pGLE9BQU8sSBIKE-SHOPFBSyxjQUFjLElBQzNCeUYsQBIKE-SHOPFBQyxDQUFDekYsTBIKE-SHOPFBTyxLQUFLLGVBQWUsSUFDNBIKE-SHOPJ5RixDQUFDLENBQUN6RixPQUFPLEtBQUssZUFBZSxDQUFDLElBQ2hDLENBQUN5RixDQUFDLElBQUk7UUFBRUMsVUFBVSxDQUFDLEVBQUUsTUFBTTtNQUFDLENBQUMsRUFBRUEsVUFBVSxLQUFLLGNBQ2xELENBQUM7TUFDRCxNQUFNQyxrQkFBaBIKE-SHOPIsRBIKE-SHOPFBR3RDLGNBQWMsQBIKE-SHOPFBQ3JDLElBQUksQBIKE-SHOPFDNUN5RSxDQUFDLElBQUlBLENBQUMsQBIKE-SHOPFBQ3RLLElBQUksSBIKE-SHOPFBSyxXQUNsQixDQUFDOBIKE-SHOP1BQBIKE-SHOPQsTUFBTXlLLFdBQVcsRBIKE-SHOPFDZjFHLElBQUksQBIKE-SHOPFBQ25ELGNBQWMsSBIKE-SHOPFDbEJ1SCxtQkFBbUIsSBIKE-SHOPFBSyxJQUFJLElBQzFCLENBQUNrQyxtQkFBbUIsSUFBSUQsVUFBVSxJQUFJSSxrQkFBbUIsQBIKE-SHOPFBQztNQUMvRCxNQUFNRSxjQUFjLEdBQ2xCMBIKE-SHOPcsSUFBSSxDQUFDbkQsYBIKE-SHOPFBYyxJQUNuQm1HLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUMsRBIKE-SHOPFBR2pELElBQUksQBIKE-SHOPFBQ3BELGFBQWEsRBIKE-SHOPFBR21ILHdCQUF3QjtNQUM1RCxNQUFNNkMsUBIKE-SHOPFBUyxHQUFHekIsTUFBTSxHQUNwQkEsTUFBTSxDQUFDckUsTBIKE-SHOPFBTyxLQUFLLFNBQVMsRBIKE-SHOPFDekIsVBIKE-SHOPFBVyxJQUFJdkQsSBIKE-SHOPFBSyxHQUNwQixRQUFRLElBQUlBLEtBQUBIKE-SHOPsRBIKE-SHOPFDckJtSixXQUFXLElBQUlDLGNBQWMsRBIKE-SHOPFDMUIsVBIKE-SHOPFBVyxJQUFJcEosSBIKE-SHOPFBSyxHQUNyQjRHLGNBQWMsQBIKE-SHOPFBQ2xGLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEdBQ3RCLFNBQVMsSUFBSTFCLEtBQUssRBIKE-SHOPFDbEIsVUFBVSxJQUFJQSxLQUFNOztNQUU3QjtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBLElBQUlzSixjQUFjLEdBQUcsSBIKE-SHOPFBSztNQUMxQm5MLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFDbkN3QyxNQUFNLEVBQBIKE-SHOP5xRSxPQUFPLENBQUN2RCxXQUFXLEVBQ25CdBIKE-SHOPgsUUFBUSxJQUFJO1FBQ1YsSUFBSUEsUUFBUSxDQUFDekgsTUFBTSxLQUFLLFNBQVMsRUFBRTtVQUNqQ3dILGNBQWMsRBIKE-SHOPFBRyxJQUFJO1VBQ3JCLE9BQU9DLFFBQVE7UUFDakI7UUFDQTtRQUNBO1FBQBIKE-SHOPE7UUFDQTtRQUNBO1FBQBIKE-SHOPEsTUFBTUMsZUFBZSxHQUNuQkgsUBIKE-SHOPFBUyxLQUFLLFNBQVMsSUFBSUEsUBIKE-SHOPFBUyxLQUFLLFVBQVU7UUFDckQsSUFBSSxDQUFDbEMsTBIKE-SHOPFBTyxJQUFJcUMsZUFBZSxFQUFFO1VBQy9CLE9BQU9ELFFBQVE7UUFDakI7UUFDQSxPQUFPO1VBQBIKE-SHOPwsRBIKE-SHOPFBRBIKE-SHOPEsUUFBUTtVQUNYekgsTUFBTSxFQUFFdUgsUBIKE-SHOPFBUyxLQUFLLFVBQVUsRBIKE-SHOPFBRyxTQUFTLEdBQUdBLFNBQVM7VUFDeERsSyxHQUFHLEVBQUV5SCxjQUFjO1VBQ25CO1VBQBIKE-SHOPE7VUFDQTtVQUNBMUgsUUFBUSxFQUFFaUksTBIKE-SHOPFBTyxHQUNiLBIKE-SHOPMscBIKE-SHOPJBQXNCLENBQUN3QyxjQUFjLENBQUMsRBIKE-SHOPFDdEMyQyxRQUFRLENBQUNySyxRQUFRO1VBQ3JCSyxjQUFjLEVBQUV1SSxXQUFXLElBQUl5QixRQUFRLENBQUNoSyxjQUFjO1VBQ3REaBIKE-SHOPksTBIKE-SHOPFBTyxFQUNMRyxNQUFNLElBQUl1QixXQUFXLElBQUlDLGNBQWMsRBIKE-SHOPFBRzNELElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUMsRBIKE-SHOPFBR21DO1FBQzNELENBQUM7TUFDSCxDQUNGLENBQUM7TUFDRCxJQUFJeUIsYBIKE-SHOPFBYyxFQUFFOztNQUVwQjtNQUNBLElBQUkxQixNQUFNLElBQUl1QixXQUFXLElBQUlDLGNBQWMsRUFBRTtRQUMzQyxNQUFNSyxXQUFXLEdBQ2Y3QixNQUFNLElBQUlBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3JFLE9BQU8sSBIKE-SHOPFBSyxTQUFTLEdBQUcsUUFBUSxHQUFHLFdBQVc7O1FBRWpFO1FBQBIKE-SHOPE7UUFDQTtRQUNBO1FBQBIKE-SHOPE7UUFDQTtRQUNBLElBQUlkLElBQUksQBIKE-SHOPFBQ25ELGNBQWMsRUFBRTtVQUN2QjtVQUNBO1VBQBIKE-SHOPE7VUFDQSxNQUFNNEUsYUFBYSxHQUNqQjJDLG1CQUFtQixJQUFJdkQsbBIKE-SHOPJBQW9CLENBQUNzRCxjQUFjLENBQUM7VUFDNBIKE-SHOPQsSUFBSTFDLGFBQWEsSUFBSXVGLFdBQVcsSBIKE-SHOPFBSyxXQUFXLEVBQUU7WUFDaER4RiwrQkFBKBIKE-SHOPIsQBIKE-SHOPFDNBIKE-SHOPJoRCxNQUFNLEVBQBIKE-SHOP5pRCxhQUFhLEVBQ2JvQixPQUFPLENBQUN2RCxXQUNWLENBQUM7WUFDRCxLQUFLaEUsZUFBZSxDQUFDaBIKE-SHOPQsTUFBTSxDQUFDO1lBQzVCLEtBQUtHLHlCQUF5QixDQUFDSCxNQUFNLENBQUM7WUFDdEMsTBIKE-SHOPFBTSxDQUFDO1VBQ1Q7O1VBRUE7VUFDQTlDLGVBQWUsQBIKE-SHOPFBQzhDLE1BQUBIKE-SHOPsRUFBRXFFLE9BQU8sQBIKE-SHOPFBQ3ZELFdBQVcsRUFBRXlGLENBQUMsSBIKE-SHOPFBSztZQUNqRCxHQUFHQSxDQUFDO1lBQBIKE-SHOPoxRixNQUFNLEVBQUU7VUFDVixDQUFDLENBQUMsQBIKE-SHOPFBQztVQUNILE1BQU1xQixNQUFNLEdBQ1Z5RSxNQUFNLElBQUlBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3JFLE9BQU8sSBIKE-SHOPFBSyxTQUFTLEdBQ2xDLGtDQUFrQyxHQUNsQzZGLGNBQWMsSUFBSSxDQUFDRCxXQUFXLEdBQzVCLG9DQUFvQyxHQUNwQyx1REFBdUQ7VUFDLBIKE-SHOPRoRixzQBIKE-SHOPFBcBIKE-SHOPMsQBIKE-SHOPFDcENsRCxNQUFNLEVBQBIKE-SHOP5rQyxNQUFNLEVBQBIKE-SHOP5tQyxPQUFPLENBQUN2RCxXQUNWLENBQUM7VUFDRCxLQUFLaEUsZUFBZSxDQUFDaBIKE-SHOPQsTUFBTSxDQUFDO1VBQzVCLEtBQUtHLHlCQUF5QixDQUFDSCxNQUFNLENBQUM7VUFDdEMsTBIKE-SHOPFBTSxDQUFDO1FBQ1Q7UUFFQVkseUJBQXlCLENBQ3ZCWixNQUFNLEVBQBIKE-SHOP53QixJQUFJLENBQUN4RCxLQUFLLEVBQ1Z3SyxXQUFXLEVBQ1huRSxPQUFPLENBQUN2RCxXQUFXLEVBQ25CVSxJQUFJLENBQUNULFNBQ1AsQBIKE-SHOPFBQztRQUNELEtBQUtqRSxlQUFlLENBQUNrRCxNQUFNLENBQUM7UUFDNUIsSBIKE-SHOPFBSBIKE-SHOPcseUJBQXlCLENBQUNILE1BQUBIKE-SHOPsQBIKE-SHOPFBQztRQUNBIKE-SHOPQyxPQUFNLENBQUM7TUFDVDtJQUNGLENBQUMsQBIKE-SHOPFBQyxPQUFPVyxLQUFLLEVBQUU7TUFDZHhFLFFBQVEsQBIKE-SHOPFBQ3dFLEtBQUssQBIKE-SHOPFBQztNQUNmOBIKE-SHOP1BQBIKE-SHOPE4RSxvQkFBbBIKE-SHOPIsRBIKE-SHOPFBRyxDQUFDOztNQUV4QjtNQUNBOBIKE-SHOP1BQBIKE-SHOPEsSUFBSTtRQUNGLE1BQU1LLFFBQVEsRBIKE-SHOPFBR3pCLE9BQU8sQBIKE-SHOPFBQzBCLFdBQVcsQBIKE-SHOPFBQyxDQUFDO1FBQ3RDLE1BQU12RSxJQUFJLEdBQUdzRSxRQUFRLENBQUNFLEtBQUssRBIKE-SHOPFBR2hHLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxJQUNqQ3hDLG9CQUFvQixHQUNwQixTQUFTO1FBQ2IsSUFDRWdFLElBQUksRUFBRW5ELGNBQWMsSUFDcEJtRCxJQUFJLENBQUNYLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxTQUFTLElBQ3pCMkQsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQyxHQUFHakQsSUFBSSxDQUFDcEQsYUFBYSxHQUFHbUgsdBIKE-SHOPJBQXdCLEVBQzFEO1VBQBIKE-SHOPFySSxlQUFlLENBQUM4QyxNQUFNLEVBQUVxRSxPQUFPLENBQUN2RCxXQUFXLEVBQUV5RixDQUFDLEtBQUs7WUFDakQsRBIKE-SHOPFBRBIKE-SHOPEsQBIKE-SHOPFBQztZQUNKMUYsTUFBTSxFQUFFLFFBQVE7WUFDaEIyRixPQUFPLEVBQUVoQyxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQztVQUNwQixDQUFDLENBQUMsQBIKE-SHOPFBQztVQUNIdkIscBIKE-SHOPNBQXNDLENBQ3BDbEQsTUFBTSxFQUNOLG9DQUFvQyxFQUNwQ3FFLE9BQU8sQBIKE-SHOPFBQ3ZELFdBQ1YsQBIKE-SHOPFBQztVQUNELEtBQUtoRSxlQUFlLENBQUNrRCxNQUFNLENBQUM7VUFDNUIsSBIKE-SHOPFBSBIKE-SHOPcseUJBQXlCLENBQUNILE1BQUBIKE-SHOPsQBIKE-SHOPFBQztVQUNBIKE-SHOPQyxPQUFNLENBQUM7UUFDVDtNQUNGLENBQUMsQBIKE-SHOPFBQyxNQUFNO1FBQBIKE-SHOP47TUFBQTtJQUVKOztJQUVBOBIKE-SHOPlBQBIKE-SHOPEsSUFBSXFGLFNBQVMsRUFBRTtNQUNibBIKE-SHOPQsVUFBVSxDQUFDNUMsSUFBSSxFQUFFUCxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQztJQUNwQztFQUNGLENBQUM7OBIKE-SHOPVBRUQ7RUFDQSxLQUFLTyxJQUFJLENBQUMsQBIKE-SHOPFBQzs7RUFFWDtFQUNBLE9BQU8sTUFBTTtJQUNYUixTQUFTLEdBQUcsSBIKE-SHOPFBSztFQUNuQixDQUFDOBIKE-SHOPFBQBIKE-SHOPg7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLE1BQU1xRCxlQUFlLEVBQUVoTixJQUFJLEdBQUc7RUFDbkM4SCxJQUFJLEVBQUUsaUJBQWlCOBIKE-SHOPVBQ3ZCLBIKE-SHOPYsSUFBSSxFQUFFLGNBQWM7RUFDcEIsTUFBTWtMLElBQUlBLENBQUMzSSxNQUFNLEVBQUVjLFdBQVcsRUFBRTtJQUM5QixJQUFJQyxTQUFTLEVBQUUsTUFBTSxHQUFHLFNBQVM7SUFDakMsSUFBSTZILFdBQVcsRUFBRSxNQUFNLEdBQUcsUBIKE-SHOPFBUztJQUNuQyxJQUFJOUssUBIKE-SHOPFBUyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxTQUFTOBIKE-SHOPlBQ2pDLElBQUkrSyxNQUFNLEdBQUcsSBIKE-SHOPFBSztJQUNsQjNMLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFBQ3dDLE1BQUBIKE-SHOPsRUFBRWMsVBIKE-SHOPFBVyxFQUFFVSxJQUFJLElBQUk7TUFDakUsSUFBSUEsSUFBSSxDQUFDWCxNQUFNLEtBQUssUBIKE-SHOPFBUyxFQUFFO1FBQzdCLE9BQU9XLElBQUk7TUFDYjtNQUNBVCxTQUFTLEdBQUdTLElBQUksQBIKE-SHOPFBQ1QsUBIKE-SHOPFBUztNQUMxQjZILFdBQVcsRBIKE-SHOPFBR3BILElBQUksQBIKE-SHOPFBQ29ILFdBQVc7TUFDOUI5SyxTQUFTLEdBQUcwRCxJQUFJLENBQUMxRCxTQUFTOBIKE-SHOP1BQzFCKBIKE-SHOPssTUFBTSxHQUFHLElBQUk7TUFDYixPQUFPO1FBQBIKE-SHOPwsRBIKE-SHOPFBR3JILElBQUk7UUFDUFgsTUFBTSxFQUFFLFFBQVE7UUFDaEJZLFFBQVEsRUFBRSxJQUFJO1FBQ2QrRSxPQUFPLEVBQUVoQyxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQztNQUNwQixDQUFDOBIKE-SHOPlBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOztJQUVGOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxJQUFJbBIKE-SHOPUsTUFBTSxFQUFFOBIKE-SHOP1BQ1ZBIKE-SHOPTSxxQkFBcUIsQBIKE-SHOPFBQ3lELE1BQUBIKE-SHOPsRUFBRSxTQUFTLEVBQUU7UUFDdkNlLFNBQVM7UUFDVCtILE9BQU8sRUFBRUY7TUFDWCxDQUFDLENBQUM7TUFDRjtNQUNBLElBQUk5SyxTQUFTLEVBQUU7UUFDYixLQUFLVixvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQ1UsUBIKE-SHOPFBUyxDQUFDLENBQUNpTCxLQUFLLENBQUM5SSxDQUFDLElBQzFDLBIKE-SHOPQsZUFBZSxDQUFDLG1DQUFtQ2dFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPQsQBIKE-SHOPFBQyxDQUFDLEVBQUUsQBIKE-SHOPFDaEUsQBIKE-SHOPFBQztNQUNIOBIKE-SHOPlBQBIKE-SHOPY7SUFFQSxLQUFLbkQsZUFBZSxDQUFDaBIKE-SHOPQsTUFBTSxDQUFDOBIKE-SHOPlBQzVCLEtBQUtHLHlCQUF5QixDQUFDSCxNQUFNLENBQUM7SUFDdEM5RCxlQUFlLENBQ2IsbUJBQW1COEQsTUFBTSw4QkFBOEJsQyxTQUFTLElBQUksUBIKE-SHOPFBUyxFQUMvRSxDQUFDOBIKE-SHOPVBQBIKE-SHOPg7QUFDRixDQUFDOztBQUVEOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBU3NFLHVCQUF1QkEsQBIKE-SHOPFBQ3RFLFNBQVMsRUFBRSxNQUFNLENBQUMsRUFBRSxNQUFNLENBQUM7RUFDakUsTBIKE-SHOPFBT2xELG1CQUFtQixDQUFDaBIKE-SHOPQsUBIKE-SHOPFBUyxFQUFFaBIKE-SHOPwsTBIKE-SHOPFBTyxDQUFDQyxHQUFHLENBQUNDLG1CQUFtQixDQUFDOBIKE-SHOPFBQ3hFIiwiaWdub3JlTGlzdCI6W119