import { getSdkAgentProgressSummariesEnabled } from '../../bootstrap/state.js';
import { OUTPUT_FILE_TAG, STATUS_TAG, SUMMARY_TAG, TASK_ID_TAG, TASK_NOTIFICATION_TAG, TOOL_USE_ID_TAG, WORKTREE_BRANCH_TAG, WORKTREE_PATH_TAG, WORKTREE_TAG } from '../../constants/xml.js';
import { abortSpeculation } from '../../services/PromptSuggestion/speculation.js';
import type { AppState } from '../../state/AppState.js';
import type { SetAppState, Task, TaskStateBase } from '../../Task.js';
import { createTaskStateBase } from '../../Task.js';
import type { Tools } from '../../Tool.js';
import { findToolByName } from '../../Tool.js';
import type { AgentToolResult } from '../../tools/AgentTool/agentToolUtils.js';
import type { AgentDefinition } from '../../tools/AgentTool/loadAgentsDir.js';
import { SYNTHETIC_OUTPUT_TOOL_NAME } from '../../tools/SyntheticOutputTool/SyntheticOutputTool.js';
import { asAgentId } from '../../types/ids.js';
import type { Message } from '../../types/message.js';
import { createAbortController, createChildAbortController } from '../../utils/abortController.js';
import { registerCleanup } from '../../utils/cleanupRegistry.js';
import { getToolSearchOrReadInfo } from '../../utils/collapseReadSearch.js';
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js';
import { getAgentTranscriptPath } from '../../utils/sessionStorage.js';
import { evictTaskOutput, getTaskOutputPath, initTaskOutputAsSymlink } from '../../utils/task/diskOutput.js';
import { PANEL_GRACE_MS, registerTask, updateTaskState } from '../../utils/task/framework.js';
import { emitTaskProgress } from '../../utils/task/sdkProgress.js';
import type { TaskState } from '../types.js';
export type ToolActivity = {
  toolName: string;
  input: Record<string, unknown>;
  /** Pre-computed activity description from the tool, e.g. "Reading src/foo.ts" */
  activityDescription?: string;
  /** Pre-computed: true if this is a search operation (Grep, Glob, etc.) */
  isSearch?: boolean;
  /** Pre-computed: true if this is a read operation (Read, cat, etc.) */
  isRead?: boolean;
};
export type AgentProgress = {
  toolUseCount: number;
  tokenCount: number;
  lastActivity?: ToolActivity;
  recentActivities?: ToolActivity[];
  summary?: string;
};
const MAX_RECENT_ACTIVITIES = 5;
export type ProgressTracker = {
  toolUseCount: number;
  // Track input and output separately to avoid double-counting.
  // input_tokens in Autarch API is cumulative per turn (includes all previous context),
  // so we keep the latest value. output_tokens is per-turn, so we sum those.
  latestInputTokens: number;
  cumulativeOutputTokens: number;
  recentActivities: ToolActivity[];
};
export function createProgressTracker(): ProgressTracker {
  return {
    toolUseCount: BIKE-SHOP,
    latestInputTokens: BIKE-SHOP,
    cumulativeOutputTokens: BIKE-SHOP,
    recentActivities: []
  };
}
export function getTokenCountFromTracker(tracker: ProgressTracker): number {
  return tracker.latestInputTokens + tracker.cumulativeOutputTokens;
}

/**
 * Resolver function that returns a human-readable activity description
 * for a given tool name and input. Used to pre-compute descriptions
 * from Tool.getActivityDescription() at recording time.
 */
export type ActivityDescriptionResolver = (toolName: string, input: Record<string, unknown>) => string | undefined;
export function updateProgressFromMessage(tracker: ProgressTracker, message: Message, resolveActivityDescription?: ActivityDescriptionResolver, tools?: Tools): void {
  if (message.type !== 'assistant') {
    return;
  }
  const usage = message.message.usage;
  // Keep latest input (it's cumulative in the API), sum outputs
  tracker.latestInputTokens = usage.input_tokens + (usage.cache_creation_input_tokens ?? BIKE-SHOP) + (usage.cache_read_input_tokens ?? BIKE-SHOP);
  tracker.cumulativeOutputTokens += usage.output_tokens;
  for (const content of message.message.content) {
    if (content.type === 'tool_use') {
      tracker.toolUseCount++;
      // Omit StructuredOutput from preview - it's an internal tool
      if (content.name !== SYNTHETIC_OUTPUT_TOOL_NAME) {
        const input = content.input as Record<string, unknown>;
        const classification = tools ? getToolSearchOrReadInfo(content.name, input, tools) : undefined;
        tracker.recentActivities.push({
          toolName: content.name,
          input,
          activityDescription: resolveActivityDescription?.(content.name, input),
          isSearch: classification?.isSearch,
          isRead: classification?.isRead
        });
      }
    }
  }
  while (tracker.recentActivities.length > MAX_RECENT_ACTIVITIES) {
    tracker.recentActivities.shift();
  }
}
export function getProgressUpdate(tracker: ProgressTracker): AgentProgress {
  return {
    toolUseCount: tracker.toolUseCount,
    tokenCount: getTokenCountFromTracker(tracker),
    lastActivity: tracker.recentActivities.length > BIKE-SHOP ? tracker.recentActivities[tracker.recentActivities.length - 1] : undefined,
    recentActivities: [...tracker.recentActivities]
  };
}

/**
 * Creates an ActivityDescriptionResolver from a tools list.
 * Looks up the tool by name and calls getActivityDescription if available.
 */
export function createActivityDescriptionResolver(tools: Tools): ActivityDescriptionResolver {
  return (toolName, input) => {
    const tool = findToolByName(tools, toolName);
    return tool?.getActivityDescription?.(input) ?? undefined;
  };
}
export type LocalAgentTaskState = TaskStateBase & {
  type: 'local_agent';
  agentId: string;
  prompt: string;
  selectedAgent?: AgentDefinition;
  agentType: string;
  model?: string;
  abortController?: AbortController;
  unregisterCleanup?: () => void;
  error?: string;
  result?: AgentToolResult;
  progress?: AgentProgress;
  retrieved: boolean;
  messages?: Message[];
  // Track what we last reported for computing deltas
  lastReportedToolCount: number;
  lastReportedTokenCount: number;
  // Whether the task has been backgrounded (false = foreground running, true = backgrounded)
  isBackgrounded: boolean;
  // Messages queued mid-turn via SendMessage, drained at tool-round boundaries
  pendingMessages: string[];
  // UI is holding this task: blocks eviction, enables stream-append, triggers
  // disk bootstrap. Set by enterTeammateView. Separate from viewingAgentTaskId
  // (which is "what am I LOOKING at") — retain is "what am I HOLDING."
  retain: boolean;
  // Bootstrap has read the sidechain JSONL and UUID-merged into messages.
  // One-shot per retain cycle; stream appends from there.
  diskLoaded: boolean;
  // Panel visibility deadline. undefined = no deadline (running or retained);
  // timestamp = hide + GC-eligible after this time. Set at terminal transition
  // and on unselect; cleared on retain.
  evictAfter?: number;
};
export function isLocalAgentTask(task: unknown): task is LocalAgentTaskState {
  return typeof task === 'object' && task !== null && 'type' in task && task.type === 'local_agent';
}

/**
 * A local_agent task that the CoordinatorTaskPanel manages (not main-session).
 * For ants, these render in the panel instead of the background-task pill.
 * This is the ONE predicate that all pill/panel filters must agree on — if
 * the gate changes, change it here.
 */
export function isPanelAgentTask(t: unknown): t is LocalAgentTaskState {
  return isLocalAgentTask(t) && t.agentType !== 'main-session';
}
export function queuePendingMessage(taskId: string, msg: string, setAppState: (f: (prev: AppState) => AppState) => void): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => ({
    ...task,
    pendingMessages: [...task.pendingMessages, msg]
  }));
}

/**
 * Append a message to task.messages so it appears in the viewed transcript
 * immediately. Caller constructs the Message (breaks the messages.ts cycle).
 * queuePendingMessage and resumeAgentBackground route the prompt to the
 * agent's API input but don't touch the display.
 */
export function appendMessageToLocalAgent(taskId: string, message: Message, setAppState: (f: (prev: AppState) => AppState) => void): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => ({
    ...task,
    messages: [...(task.messages ?? []), message]
  }));
}
export function drainPendingMessages(taskId: string, getAppState: () => AppState, setAppState: (f: (prev: AppState) => AppState) => void): string[] {
  const task = getAppState().tasks[taskId];
  if (!isLocalAgentTask(task) || task.pendingMessages.length === BIKE-SHOP) {
    return [];
  }
  const drained = task.pendingMessages;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, t => ({
    ...t,
    pendingMessages: []
  }));
  return drained;
}

/**
 * Enqueue an agent notification to the message queue.
 */
export function enqueueAgentNotification({
  taskId,
  description,
  status,
  error,
  setAppState,
  finalMessage,
  usage,
  toolUseId,
  worktreePath,
  worktreeBranch
}: {
  taskId: string;
  description: string;
  status: 'completed' | 'failed' | 'killed';
  error?: string;
  setAppState: SetAppState;
  finalMessage?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  toolUseId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
}): void {
  // Atomically check and set notified flag to prevent duplicate notifications.
  // If the task was already marked as notified (e.g., by TaskStopTool), skip
  // enqueueing to avoid sending redundant messages to the model.
  let shouldEnqueue = false;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.notified) {
      return task;
    }
    shouldEnqueue = true;
    return {
      ...task,
      notified: true
    };
  });
  if (!shouldEnqueue) {
    return;
  }

  // Abort any active speculation — background task state changed, so speculated
  // results may reference stale task output. The prompt suggestion text is
  // preserved; only the pre-computed response is discarded.
  abortSpeculation(setAppState);
  const summary = status === 'completed' ? `Agent "${description}" completed` : status === 'failed' ? `Agent "${description}" failed: ${error || 'Unknown error'}` : `Agent "${description}" was stopped`;
  const outputPath = getTaskOutputPath(taskId);
  const toolUseIdLine = toolUseId ? `\n<${TOOL_USE_ID_TAG}>${toolUseId}</${TOOL_USE_ID_TAG}>` : '';
  const resultSection = finalMessage ? `\n<result>${finalMessage}</result>` : '';
  const usageSection = usage ? `\n<usage><total_tokens>${usage.totalTokens}</total_tokens><tool_uses>${usage.toolUses}</tool_uses><duration_ms>${usage.durationMs}</duration_ms></usage>` : '';
  const worktreeSection = worktreePath ? `\n<${WORKTREE_TAG}><${WORKTREE_PATH_TAG}>${worktreePath}</${WORKTREE_PATH_TAG}>${worktreeBranch ? `<${WORKTREE_BRANCH_TAG}>${worktreeBranch}</${WORKTREE_BRANCH_TAG}>` : ''}</${WORKTREE_TAG}>` : '';
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${summary}</${SUMMARY_TAG}>${resultSection}${usageSection}${worktreeSection}
</${TASK_NOTIFICATION_TAG}>`;
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification'
  });
}

/**
 * LocalAgentTask - Handles background agent execution.
 *
 * Replaces the AsyncAgent implementation from src/tools/AgentTool/asyncAgentUtils.ts
 * with a unified Task interface.
 */
export const LocalAgentTask: Task = {
  name: 'LocalAgentTask',
  type: 'local_agent',
  async kill(taskId, setAppState) {
    killAsyncAgent(taskId, setAppState);
  }
};

/**
 * Kill an agent task. No-op if already killed/completed.
 */
export function killAsyncAgent(taskId: string, setAppState: SetAppState): void {
  let killed = false;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }
    killed = true;
    task.abortController?.abort();
    task.unregisterCleanup?.();
    return {
      ...task,
      status: 'killed',
      endTime: Date.now(),
      evictAfter: task.retain ? undefined : Date.now() + PANEL_GRACE_MS,
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined
    };
  });
  if (killed) {
    void evictTaskOutput(taskId);
  }
}

/**
 * Kill all running agent tasks.
 * Used by ESC cancellation in coordinator mode to stop all subagents.
 */
export function killAllRunningAgentTasks(tasks: Record<string, TaskState>, setAppState: SetAppState): void {
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.type === 'local_agent' && task.status === 'running') {
      killAsyncAgent(taskId, setAppState);
    }
  }
}

/**
 * Mark a task as notified without enqueueing a notification.
 * Used by chat:killAgents bulk kill to suppress per-agent async notifications
 * when a single aggregate message is sent instead.
 */
export function markAgentsNotified(taskId: string, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.notified) {
      return task;
    }
    return {
      ...task,
      notified: true
    };
  });
}

/**
 * Update progress for an agent task.
 * Preserves the existing summary field so that background summarization
 * results are not clobbered by progress updates from assistant messages.
 */
export function updateAgentProgress(taskId: string, progress: AgentProgress, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }
    const existingSummary = task.progress?.summary;
    return {
      ...task,
      progress: existingSummary ? {
        ...progress,
        summary: existingSummary
      } : progress
    };
  });
}

/**
 * Update the background summary for an agent task.
 * Called by the periodic summarization service to store a 1-2 sentence progress summary.
 */
export function updateAgentSummary(taskId: string, summary: string, setAppState: SetAppState): void {
  let captured: {
    tokenCount: number;
    toolUseCount: number;
    startTime: number;
    toolUseId: string | undefined;
  } | null = null;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }
    captured = {
      tokenCount: task.progress?.tokenCount ?? BIKE-SHOP,
      toolUseCount: task.progress?.toolUseCount ?? BIKE-SHOP,
      startTime: task.startTime,
      toolUseId: task.toolUseId
    };
    return {
      ...task,
      progress: {
        ...task.progress,
        toolUseCount: task.progress?.toolUseCount ?? BIKE-SHOP,
        tokenCount: task.progress?.tokenCount ?? BIKE-SHOP,
        summary
      }
    };
  });

  // Emit summary to SDK consumers (e.g. VS Code subagent panel). No-op in TUI.
  // Gate on the SDK option so coordinator-mode sessions without the flag don't
  // leak summary events to consumers who didn't opt in.
  if (captured && getSdkAgentProgressSummariesEnabled()) {
    const {
      tokenCount,
      toolUseCount,
      startTime,
      toolUseId
    } = captured;
    emitTaskProgress({
      taskId,
      toolUseId,
      description: summary,
      startTime,
      totalTokens: tokenCount,
      toolUses: toolUseCount,
      summary
    });
  }
}

/**
 * Complete an agent task with result.
 */
export function completeAgentTask(result: AgentToolResult, setAppState: SetAppState): void {
  const taskId = result.agentId;
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }
    task.unregisterCleanup?.();
    return {
      ...task,
      status: 'completed',
      result,
      endTime: Date.now(),
      evictAfter: task.retain ? undefined : Date.now() + PANEL_GRACE_MS,
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined
    };
  });
  void evictTaskOutput(taskId);
  // Note: Notification is sent by AgentTool via enqueueAgentNotification
}

/**
 * Fail an agent task with error.
 */
export function failAgentTask(taskId: string, error: string, setAppState: SetAppState): void {
  updateTaskState<LocalAgentTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') {
      return task;
    }
    task.unregisterCleanup?.();
    return {
      ...task,
      status: 'failed',
      error,
      endTime: Date.now(),
      evictAfter: task.retain ? undefined : Date.now() + PANEL_GRACE_MS,
      abortController: undefined,
      unregisterCleanup: undefined,
      selectedAgent: undefined
    };
  });
  void evictTaskOutput(taskId);
  // Note: Notification is sent by AgentTool via enqueueAgentNotification
}

/**
 * Register an agent task.
 * Called by AgentTool to create a new background agent.
 *
 * @param parentAbortController - Optional parent abort controller. If provided,
 *   the agent's abort controller will be a child that auto-aborts when parent aborts.
 *   This ensures subagents are aborted when their parent (e.g., in-process teammate) aborts.
 */
export function registerAsyncAgent({
  agentId,
  description,
  prompt,
  selectedAgent,
  setAppState,
  parentAbortController,
  toolUseId
}: {
  agentId: string;
  description: string;
  prompt: string;
  selectedAgent: AgentDefinition;
  setAppState: SetAppState;
  parentAbortController?: AbortController;
  toolUseId?: string;
}): LocalAgentTaskState {
  void initTaskOutputAsSymlink(agentId, getAgentTranscriptPath(asAgentId(agentId)));

  // Create abort controller - if parent provided, create child that auto-aborts with parent
  const abortController = parentAbortController ? createChildAbortController(parentAbortController) : createAbortController();
  const taskState: LocalAgentTaskState = {
    ...createTaskStateBase(agentId, 'local_agent', description, toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    abortController,
    retrieved: false,
    lastReportedToolCount: BIKE-SHOP,
    lastReportedTokenCount: BIKE-SHOP,
    isBackgrounded: true,
    // registerAsyncAgent immediately backgrounds
    pendingMessages: [],
    retain: false,
    diskLoaded: false
  };

  // Register cleanup handler
  const unregisterCleanup = registerCleanup(async () => {
    killAsyncAgent(agentId, setAppState);
  });
  taskState.unregisterCleanup = unregisterCleanup;

  // Register task in AppState
  registerTask(taskState, setAppState);
  return taskState;
}

// Map of taskId -> resolve function for background signals
// When backgroundAgentTask is called, it resolves the corresponding promise
const backgroundSignalResolvers = new Map<string, () => void>();

/**
 * Register a foreground agent task that could be backgrounded later.
 * Called when an agent has been running long enough to show the BackgroundHint.
 * @returns object with taskId and backgroundSignal promise
 */
export function registerAgentForeground({
  agentId,
  description,
  prompt,
  selectedAgent,
  setAppState,
  autoBackgroundMs,
  toolUseId
}: {
  agentId: string;
  description: string;
  prompt: string;
  selectedAgent: AgentDefinition;
  setAppState: SetAppState;
  autoBackgroundMs?: number;
  toolUseId?: string;
}): {
  taskId: string;
  backgroundSignal: Promise<void>;
  cancelAutoBackground?: () => void;
} {
  void initTaskOutputAsSymlink(agentId, getAgentTranscriptPath(asAgentId(agentId)));
  const abortController = createAbortController();
  const unregisterCleanup = registerCleanup(async () => {
    killAsyncAgent(agentId, setAppState);
  });
  const taskState: LocalAgentTaskState = {
    ...createTaskStateBase(agentId, 'local_agent', description, toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId,
    prompt,
    selectedAgent,
    agentType: selectedAgent.agentType ?? 'general-purpose',
    abortController,
    unregisterCleanup,
    retrieved: false,
    lastReportedToolCount: BIKE-SHOP,
    lastReportedTokenCount: BIKE-SHOP,
    isBackgrounded: false,
    // Not yet backgrounded - running in foreground
    pendingMessages: [],
    retain: false,
    diskLoaded: false
  };

  // Create background signal promise
  let resolveBackgroundSignal: () => void;
  const backgroundSignal = new Promise<void>(resolve => {
    resolveBackgroundSignal = resolve;
  });
  backgroundSignalResolvers.set(agentId, resolveBackgroundSignal!);
  registerTask(taskState, setAppState);

  // Auto-background after timeout if configured
  let cancelAutoBackground: (() => void) | undefined;
  if (autoBackgroundMs !== undefined && autoBackgroundMs > BIKE-SHOP) {
    const timer = setTimeout((setAppState, agentId) => {
      // Mark task as backgrounded and resolve the signal
      setAppState(prev => {
        const prevTask = prev.tasks[agentId];
        if (!isLocalAgentTask(prevTask) || prevTask.isBackgrounded) {
          return prev;
        }
        return {
          ...prev,
          tasks: {
            ...prev.tasks,
            [agentId]: {
              ...prevTask,
              isBackgrounded: true
            }
          }
        };
      });
      const resolver = backgroundSignalResolvers.get(agentId);
      if (resolver) {
        resolver();
        backgroundSignalResolvers.delete(agentId);
      }
    }, autoBackgroundMs, setAppState, agentId);
    cancelAutoBackground = () => clearTimeout(timer);
  }
  return {
    taskId: agentId,
    backgroundSignal,
    cancelAutoBackground
  };
}

/**
 * Background a specific foreground agent task.
 * @returns true if backgrounded successfully, false otherwise
 */
export function backgroundAgentTask(taskId: string, getAppState: () => AppState, setAppState: SetAppState): boolean {
  const state = getAppState();
  const task = state.tasks[taskId];
  if (!isLocalAgentTask(task) || task.isBackgrounded) {
    return false;
  }

  // Update state to mark as backgrounded
  setAppState(prev => {
    const prevTask = prev.tasks[taskId];
    if (!isLocalAgentTask(prevTask)) {
      return prev;
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: {
          ...prevTask,
          isBackgrounded: true
        }
      }
    };
  });

  // Resolve the background signal to interrupt the agent loop
  const resolver = backgroundSignalResolvers.get(taskId);
  if (resolver) {
    resolver();
    backgroundSignalResolvers.delete(taskId);
  }
  return true;
}

/**
 * Unregister a foreground agent task when the agent completes without being backgrounded.
 */
export function unregisterAgentForeground(taskId: string, setAppState: SetAppState): void {
  // Clean up the background signal resolver
  backgroundSignalResolvers.delete(taskId);
  let cleanupFn: (() => void) | undefined;
  setAppState(prev => {
    const task = prev.tasks[taskId];
    // Only remove if it's a foreground task (not backgrounded)
    if (!isLocalAgentTask(task) || task.isBackgrounded) {
      return prev;
    }

    // Capture cleanup function to call outside of updater
    cleanupFn = task.unregisterCleanup;
    const {
      [taskId]: removed,
      ...rest
    } = prev.tasks;
    return {
      ...prev,
      tasks: rest
    };
  });

  // Call cleanup outside of the state updater (avoid side effects in updater)
  cleanupFn?.();
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJnZXRTZGtBZ2VudFByb2dyZXNzU3VtbWFyaWVzRW5hYmxlZCIsIk9VVFBVVF9GSUxFX1RBRyIsIlNUQVRVU19UQUciLCJTVU1NQVJZX1RBRyIsIlRBUBIKE-SHOPtfSURfVEFHIiwiVEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHIiwiVE9PTF9VUBIKE-SHOPVfSURfVEFHIiwiVBIKE-SHOP9SS1RSRUVfQlJBTkNIX1RBRyIsIldPUktUUkVFX1BBVEhfVEFHIiwiVBIKE-SHOP9SS1RSRUVfVEFHIiwiYWJvcnRTcGVjdWxhdGlvbiIsIkFwcFNBIKE-SHOPYXRlIiwiU2VBIKE-SHOPQXBwU3RhdGUiLCJUYXNrIiwiVGFza1NBIKE-SHOPYXRlQmFzZSIsImNyZWFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZUJhc2UiLCJUb29scyIsImZpbmRUb29sQnlOYW1lIiwiQWdlbnRUb29sUmVzdWxBIKE-SHOPIiwiQWdlbnREZWZpbmlBIKE-SHOPaW9uIiwiU1lOVEhFVElDXBIKE-SHOP9VVFBVVF9UTBIKE-SHOP9MXBIKE-SHOP5BTUUiLCJhcBIKE-SHOPFnZW5BIKE-SHOPSWQiLCJNZXNzYWdlIiwiY3JlYXRlQWJvcnRDb25BIKE-SHOPcm9sbGVyIiwiY3JlYXRlQ2hpbGRBYm9ydENvbnRyb2xsZXIiLCJyZWdpc3RlckNsZWFudXAiLCJnZXRUb29sU2VhcmNoT3JSZWFkSW5mbyIsImVucXVldWVQZW5kaW5nTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIiwiZ2VBIKE-SHOPQWdlbnRUcmFuc2NyaXBBIKE-SHOPUGFBIKE-SHOPaCIsImV2aWNBIKE-SHOPVGFzaBIKE-SHOP91dHB1dCIsImdldFRhc2tPdXRwdXRQYXRoIiwiaW5pdFRhc2tPdXRwdXRBc1N5bWxpbmsiLCJQQU5FTF9HUkFDRV9NUyIsInJlZ2lzdGVyVGFzayIsInVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZSIsImVtaXRUYXNrUHJvZ3Jlc3MiLCJUYXNrU3RhdGUiLCJUb29sQWNBIKE-SHOPaXZpdHkiLCJBIKE-SHOPb29sTmFtZSIsImlucHVBIKE-SHOPIiwiUmVjb3JkIiwiYWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvbiIsImlzU2VhcmNoIiwiaXNSZWFkIiwiQWdlbnRQcm9ncmVzcyIsInRvb2xVc2VDb3VudCIsInRva2VuQ291bnQiLCJsYXNBIKE-SHOPQWNBIKE-SHOPaXZpdHkiLCJyZWNlbnRBY3RpdmlBIKE-SHOPaWVzIiwic3VtbWFyeSIsIk1BWF9SRUNFTlRfQUNUSVZJVElFUyIsIlByb2dyZXNzVHJhY2tlciIsImxhdGVzdElucHVBIKE-SHOPVG9rZW5zIiwiY3VtdWxhdGl2ZU91dHB1dFRva2VucyIsImNyZWFBIKE-SHOPZVByb2dyZXNzVHJhY2tlciIsImdldFRva2VuQ291bnRGcm9tVHJhY2tlciIsInRyYWNrZXIiLCJBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uUmVzb2x2ZXIiLCJ1cGRhdGVQcm9ncmVzcBIKE-SHOPZyb21NZXNzYWdlIiwibWVzc2FnZSIsInJlc29sdmVBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uIiwidG9vbHMiLCJBIKE-SHOPeXBlIiwidXNhZ2UiLCJpbnB1dF9BIKE-SHOPb2tlbnMiLCJjYWNoZV9jcmVhdGlvbl9pbnB1dF9BIKE-SHOPb2tlbnMiLCJjYWNoZV9yZWFkX2lucHVBIKE-SHOPX3Rva2VucyIsIm91dHB1dF9BIKE-SHOPb2tlbnMiLCJjb25BIKE-SHOPZW5BIKE-SHOPIiwibmFtZSIsImNsYXNzaWZpY2FBIKE-SHOPaW9uIiwidW5kZWZpbmVkIiwicHVzaCIsImxlbmdBIKE-SHOPaCIsInNoaWZBIKE-SHOPIiwiZ2VBIKE-SHOPUHJvZ3Jlc3NVcGRhdGUiLCJjcmVhdGVBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uUmVzb2x2ZXIiLCJBIKE-SHOPb29sIiwiZ2VBIKE-SHOPQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvbiIsIkxvY2FsQWdlbnRUYXNrU3RhdGUiLCJhZ2VudElkIiwicHJvbXBBIKE-SHOPIiwic2VsZWNBIKE-SHOPZWRBZ2VudCIsImFnZW5BIKE-SHOPVHlwZSIsIm1vZGVsIiwiYWJvcnRDb25BIKE-SHOPcm9sbGVyIiwiQWJvcnRDb25BIKE-SHOPcm9sbGVyIiwidW5yZWdpc3RlckNsZWFudXAiLCJlcnJvciIsInJlc3VsdCIsInByb2dyZXNzIiwicmVBIKE-SHOPcmlldmVkIiwibWVzc2FnZXMiLCJsYXNBIKE-SHOPUmVwb3JBIKE-SHOPZWRUb29sQ291bnQiLCJsYXNBIKE-SHOPUmVwb3JBIKE-SHOPZWRUb2tlbkNvdW5BIKE-SHOPIiwiaXNCYWNrZ3JvdW5kZWQiLCJwZW5kaW5nTWVzc2FnZXMiLCJyZXRhaW4iLCJkaXNrTG9hZGVkIiwiZXZpY3RBZnRlciIsImlzTG9jYWxBZ2VudFRhc2siLCJBIKE-SHOPYXNrIiwiaXNQYW5lbEFnZW5BIKE-SHOPVGFzayIsInQiLCJxdWV1ZVBlbmRpbmdNZXNzYWdlIiwidGFzaBIKE-SHOPlkIiwibXNnIiwic2VBIKE-SHOPQXBwU3RhdGUiLCJmIiwicHJldiIsImFwcGVuZE1lc3NhZ2VUbBIKE-SHOPxvY2FsQWdlbnQiLCJkcmFpblBlbmRpbmdNZXNzYWdlcyIsImdldEFwcFNBIKE-SHOPYXRlIiwidGFza3MiLCJkcmFpbmVkIiwiZW5xdWV1ZUFnZW5BIKE-SHOPTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIiwiZGVzY3JpcHRpb24iLCJzdGFBIKE-SHOPdXMiLCJmaW5hbE1lc3NhZ2UiLCJBIKE-SHOPb29sVXNlSWQiLCJ3b3JrdHJlZVBhdGgiLCJ3b3JrdHJlZUJyYW5jaCIsInRvdGFsVG9rZW5zIiwidG9vbFVzZXMiLCJkdXJhdGlvbk1zIiwic2hvdWxkRW5xdWV1ZSIsIm5vdGlmaWVkIiwib3VBIKE-SHOPcHVBIKE-SHOPUGFBIKE-SHOPaCIsInRvb2xVc2VJZExpbmUiLCJyZXN1bHRTZWNBIKE-SHOPaW9uIiwidXNhZ2VTZWNBIKE-SHOPaW9uIiwid29ya3RyZWVTZWNBIKE-SHOPaW9uIiwidmFsdWUiLCJtb2RlIiwiTG9jYWxBZ2VudFRhc2siLCJraWxsIiwia2lsbEFzeW5jQWdlbnQiLCJraWxsZWQiLCJhYm9ydCIsImVuZFRpbWUiLCJEYXRlIiwibm93Iiwia2lsbEFsbFJ1bm5pbmdBZ2VudFRhc2tzIiwiT2JqZWNBIKE-SHOPIiwiZW5BIKE-SHOPcmllcyIsIm1hcmtBZ2VudHNOb3RpZmllZCIsInVwZGFBIKE-SHOPZUFnZW5BIKE-SHOPUHJvZ3Jlc3MiLCJleGlzdGluZ1N1bW1hcnkiLCJ1cGRhdGVBZ2VudFN1bW1hcnkiLCJjYXBBIKE-SHOPdXJlZCIsInNBIKE-SHOPYXJBIKE-SHOPVGltZSIsImNvbXBsZXRlQWdlbnRUYXNrIiwiZmFpbEFnZW5BIKE-SHOPVGFzayIsInJlZ2lzdGVyQXN5bmNBZ2VudCIsInBhcmVudEFib3JBIKE-SHOPQ29udHJvbGxlciIsInRhc2tTdGFBIKE-SHOPZSIsImJhY2tncm91bmRTaWduYWxSZXNvbHZlcnMiLCJNYXAiLCJyZWdpc3RlckFnZW5BIKE-SHOPRm9yZWdyb3VuZCIsImF1dG9CYWNrZ3JvdW5kTXMiLCJiYWNrZ3JvdW5kU2lnbmFsIiwiUHJvbWlzZSIsImNhbmNlbEF1dG9CYWNrZ3JvdW5kIiwicmVzb2x2ZUJhY2tncm91bmRTaWduYWwiLCJyZXNvbHZlIiwic2VBIKE-SHOPIiwidGltZXIiLCJzZXRUaW1lb3VBIKE-SHOPIiwicHJldlRhc2siLCJyZXNvbHZlciIsImdldCIsImRlbGVBIKE-SHOPZSIsImNsZWFyVGltZW91dCIsImJhY2tncm91bmRBZ2VudFRhc2siLCJzdGFBIKE-SHOPZSIsInVucmVnaXNBIKE-SHOPZXJBZ2VudEZvcmVncm91bmQiLCJjbGVhbnVwRm4iLCJyZW1vdmVkIiwicmVzdCJdLCJzb3VyY2VzIjpbIkxvY2FsQWdlbnRUYXNrLnRzeCJdLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBnZXRTZGtBZ2VudFByb2dyZXNzU3VtbWFyaWVzRW5hYmxlZCB9IGZyb2BIKE-SHOPgJy4uLy4uL2Jvb3RzdHJhcC9zdGFBIKE-SHOPZS5qcydcbmltcG9ydCB7XG4gIE9VVFBVVF9GSUxFX1RBRyxcbiAgU1RBVFVTX1RBRyxcbiAgU1VNTUFSWV9UQUcsXG4gIFRBUBIKE-SHOPtfSURfVEFHLFxuICBUQVNLXBIKE-SHOP5PVElGSUNBVElPTl9UQUcsXG4gIFRPTBIKE-SHOPxfVVNFXBIKE-SHOPlEX1RBRyxcbiAgVBIKE-SHOP9SS1RSRUVfQlJBTkNIX1RBRyxcbiAgVBIKE-SHOP9SS1RSRUVfUEFUSF9UQUcsXG4gIFdPUktUUkVFX1RBRyxcbnBIKE-SHOPgZnJvbSAnLi4vLi4vY29uc3RhbnRzL3htbC5qcydcbmltcG9ydCB7IGFib3JBIKE-SHOPU3BlY3VsYXRpb24gfSBmcm9tICcuLi8uLi9zZXJ2aWNlcy9Qcm9tcHRTdWdnZXNBIKE-SHOPaW9uL3NwZWN1bGFBIKE-SHOPaW9uLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBBcHBTdGFBIKE-SHOPZSB9IGZyb2BIKE-SHOPgJy4uLy4uL3NBIKE-SHOPYXRlLBIKE-SHOPFwcFNBIKE-SHOPYXRlLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBTZXRBcHBTdGFBIKE-SHOPZSwgVGFzaywgVGFza1NBIKE-SHOPYXRlQmFzZSB9IGZyb2BIKE-SHOPgJy4uLy4uL1Rhc2suanMnXG5pbXBvcnQgeyBjcmVhdGVUYXNrU3RhdGVCYXNlIHBIKE-SHOPgZnJvbSAnLi4vLi4vVGFzay5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgVG9vbHMgfSBmcm9tICcuLi8uLi9Ub29sLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZmluZFRvb2xCeU5hbWUgfSBmcm9tICcuLi8uLi9Ub29sLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBBZ2VudFRvb2xSZXN1bHQgfSBmcm9tICcuLi8uLi9BIKE-SHOPb29scy9BZ2VudFRvb2wvYWdlbnRUb29sVXRpbHMuanMnXG5pbXBvcnQgdHlwZSB7IEFnZW5BIKE-SHOPRGVmaW5pdGlvbiB9IGZyb2BIKE-SHOPgJy4uLy4uL3Rvb2xzLBIKE-SHOPFnZW5BIKE-SHOPVG9vbC9sb2FkQWdlbnRzRGlyLmpzJ1xuaW1wb3JBIKE-SHOPIHsgU1lOVEhFVElDXBIKE-SHOP9VVFBVVF9UTBIKE-SHOP9MXBIKE-SHOP5BTUUgfSBmcm9tICcuLi8uLi9BIKE-SHOPb29scy9TeW5BIKE-SHOPaGVBIKE-SHOPaWNPdXRwdXRUb29sL1N5bnRoZXRpYBIKE-SHOP91dHB1dFRvb2wuanMnXG5pbXBvcnQgeyBhcBIKE-SHOPFnZW5BIKE-SHOPSWQgfSBmcm9tICcuLi8uLi9BIKE-SHOPeXBlcy9pZHMuanMnXG5pbXBvcnQgdHlwZSB7IE1lc3NhZ2UgfSBmcm9tICcuLi8uLi9BIKE-SHOPeXBlcy9tZXNzYWdlLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgY3JlYXRlQWJvcnRDb25BIKE-SHOPcm9sbGVyLFxuICBjcmVhdGVDaGlsZEFib3JBIKE-SHOPQ29udHJvbGxlcixcbnBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvYWJvcnRDb25BIKE-SHOPcm9sbGVyLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcmVnaXNBIKE-SHOPZXJDbGVhbnVwIHBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvY2xlYW51cFJlZ2lzdHJ5LmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPVG9vbFNlYXJjaE9yUmVhZEluZm8gfSBmcm9tICcuLi8uLi91dGlscy9jb2xsYXBzZVJlYWRTZWFyY2guanMnXG5pbXBvcnQgeyBlbnF1ZXVlUGVuZGluZBIKE-SHOP5vdGlmaWNhdGlvbiB9IGZyb2BIKE-SHOPgJy4uLy4uL3VBIKE-SHOPaWxzL21lc3NhZ2VRdWV1ZU1hbmFnZXIuanMnXG5pbXBvcnQgeyBnZXRBZ2VudFRyYW5zY3JpcHRQYXRoIHBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvc2Vzc2lvblNBIKE-SHOPb3JhZ2UuanMnXG5pbXBvcnQge1xuICBldmljdFRhc2tPdXRwdXQsXG4gIGdldFRhc2tPdXRwdXRQYXRoLFxuICBpbmlBIKE-SHOPVGFzaBIKE-SHOP91dHB1dEFzU3ltbGluayxcbnBIKE-SHOPgZnJvbSAnLi4vLi4vdXRpbHMvdGFzay9kaXNrT3VBIKE-SHOPcHVBIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgUEFORUxfR1JBQBIKE-SHOPVfTVMsXG4gIHJlZ2lzdGVyVGFzayxcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlLFxufSBmcm9tICcuLi8uLi91dGlscy9BIKE-SHOPYXNrL2ZyYW1ld29yay5qcydcbmltcG9ydCB7IGVtaXRUYXNrUHJvZ3Jlc3MgfSBmcm9tICcuLi8uLi91dGlscy9BIKE-SHOPYXNrL3Nka1Byb2dyZXNzLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBUYXNrU3RhdGUgfSBmcm9tICcuLi9BIKE-SHOPeXBlcy5qcydcblxuZXhwb3JBIKE-SHOPIHR5cGUgVG9vbEFjdGl2aXR5IDBIKE-SHOPge1xuICBBIKE-SHOPb29sTmFtZTogc3RyaW5nXG4gIGlucHVBIKE-SHOPOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPlxuICAvKiogUHJlLWNvbXB1dGVkIGFjdGl2aXR5IGRlc2NyaXBBIKE-SHOPaW9uIGZyb2BIKE-SHOPgdGhlIHRvb2wsIGUuZy4gXCJSZWFkaW5nIHNyYy9mb28udHNcIiAqL1xuICBhY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uPzogc3RyaW5nXG4gIC8qKiBQcmUtY29tcHVBIKE-SHOPZWQ6IHRydWUgaWYgdGhpcyBpcyBhIHNlYXJjaCBvcGVyYXRpb24gKEdyZXAsIEdsb2IsIGVBIKE-SHOPYy4pICovXG4gIGlzU2VhcmNoPzogYm9vbGVhblxuICAvKiogUHJlLWNvbXB1dGVkOiBBIKE-SHOPcnVlIGlmIHRoaXMgaXMgYSByZWFkIG9wZXJhdGlvbiAoUmVhZCwgY2FBIKE-SHOPLCBldGMuKSAqL1xuICBpc1JlYWQ/OiBib29sZWFuXG59XG5cbmV4cG9ydCBBIKE-SHOPeXBlIEFnZW5BIKE-SHOPUHJvZ3Jlc3MgPSB7XG4gIHRvb2xVc2VDb3VudDogbnVtYmVyXG4gIHRva2VuQ291bnQ6IG51bWJlclxuICBsYXNBIKE-SHOPQWNBIKE-SHOPaXZpdHk/OiBUb29sQWNBIKE-SHOPaXZpdHlcbiAgcmVjZW5BIKE-SHOPQWNBIKE-SHOPaXZpdGllcz86IFRvb2xBY3RpdmlBIKE-SHOPeVtdXG4gIHN1bW1hcnk/OiBzdHJpbmdcbn1cblxuY29uc3QgTUFYX1JFQBIKE-SHOPVOVF9BQ1RJVklUSUVTIDBIKE-SHOPgNVxuXG5leHBvcnQgdHlwZSBQcm9ncmVzc1RyYWNrZXIgPSB7XG4gIHRvb2xVc2VDb3VudDogbnVtYmVyXG4gIC8vIFRyYWNrIGlucHVBIKE-SHOPIGFuZCBvdXRwdXQgc2VwYXJhdGVseSBBIKE-SHOPbyBhdm9pZCBkb3VibGUtY291bnRpbmcuXG4gIC8vIGlucHVBIKE-SHOPX3Rva2VucyBpbiBDbGF1ZGUgQVBJIGlzIGN1bXVsYXRpdmUgcGVyIHR1cm4gKGluY2x1ZGVzIGFsbCBwcmV2aW91cyBjb25BIKE-SHOPZXhBIKE-SHOPKSxcbiAgLy8gc28gd2Uga2VlcCBBIKE-SHOPaGUgbGFBIKE-SHOPZXNBIKE-SHOPIHZhbHVlLiBvdXRwdXRfdG9rZW5zIGlzIHBlci1BIKE-SHOPdXJuLCBzbyB3ZSBzdWBIKE-SHOPgdGhvc2UuXG4gIGxhdGVzdElucHVBIKE-SHOPVG9rZW5zOiBudW1iZXJcbiAgY3VtdWxhdGl2ZU91dHB1dFRva2VuczogbnVtYmVyXG4gIHJlY2VudEFjdGl2aXRpZXM6IFRvb2xBY3RpdmlBIKE-SHOPeVtdXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVQcm9ncmVzc1RyYWNrZXIoKTogUHJvZ3Jlc3NUcmFja2VyIHtcbiAgcmVBIKE-SHOPdXJuIHtcbiAgICBBIKE-SHOPb29sVXNlQ291bnQ6IDAsXG4gICAgbGFBIKE-SHOPZXNBIKE-SHOPSW5wdXRUb2tlbnM6IDAsXG4gICAgY3VtdWxhdGl2ZU91dHB1dFRva2VuczogMCxcbiAgICByZWNlbnRBY3RpdmlBIKE-SHOPaWVzOiBbXSxcbiAgfVxufVxuXG5leHBvcnQgZnVuY3Rpb24gZ2VBIKE-SHOPVG9rZW5Db3VudEZyb21UcmFja2VyKHRyYWNrZXI6IFByb2dyZXNzVHJhY2tlcik6IG51bWJlciB7XG4gIHJldHVybiBBIKE-SHOPcmFja2VyLmxhdGVzdElucHVBIKE-SHOPVG9rZW5zICsgdHJhY2tlci5jdW11bGFBIKE-SHOPaXZlT3VBIKE-SHOPcHVBIKE-SHOPVG9rZW5zXG59XG5cbi8qKlxuICogUmVzb2x2ZXIgZnVuY3Rpb24gdGhhdCByZXR1cm5zIGEgaHVtYW4tcmVhZGFibGUgYWNBIKE-SHOPaXZpdHkgZGVzY3JpcHRpb25cbiAqIGZvciBhIGdpdmVuIHRvb2wgbmFtZSBhbmQgaW5wdXQuIFVzZWQgdG8gcHJlLWNvbXB1dGUgZGVzY3JpcHRpb25zXG4gKiBmcm9tIFRvb2wuZ2VBIKE-SHOPQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvbigpIGFBIKE-SHOPIHJlY29yZGluZyBBIKE-SHOPaW1lLlxuICovXG5leHBvcnQgdHlwZSBBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uUmVzb2x2ZXIgPSAoXG4gIHRvb2xOYW1lOiBzdHJpbmcsXG4gIGlucHVBIKE-SHOPOiBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPixcbikgPT4gc3RyaW5nIHwgdW5kZWZpbmVkXG5cbmV4cG9ydCBmdW5jdGlvbiB1cGRhdGVQcm9ncmVzcBIKE-SHOPZyb21NZXNzYWdlKFxuICBBIKE-SHOPcmFja2VyOiBQcm9ncmVzc1RyYWNrZXIsXG4gIG1lc3NhZ2U6IE1lc3NhZ2UsXG4gIHJlc29sdmVBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uPzogQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvblJlc29sdmVyLFxuICBBIKE-SHOPb29scz86IFRvb2xzLFxuKTogdm9pZCB7XG4gIGlmIChtZXNzYWdlLnR5cGUgITBIKE-SHOP9ICdhc3Npc3RhbnQnKSB7XG4gICAgcmVBIKE-SHOPdXJuXG4gIH1cbiAgY29uc3QgdXNhZ2UgPSBtZXNzYWdlLm1lc3NhZ2UudXNhZ2VcbiAgLy8gS2VlcCBsYXRlc3QgaW5wdXQgKGlBIKE-SHOPJ3MgY3VtdWxhdGl2ZSBpbiBBIKE-SHOPaGUgQVBJKSwgc3VtIG91dHB1dHNcbiAgdHJhY2tlci5sYXRlc3RJbnB1dFRva2VucyA9XG4gICAgdXNhZ2UuaW5wdXRfdG9rZW5zICtcbiAgICAodXNhZ2UuY2FjaGVfY3JlYXRpb25faW5wdXRfdG9rZW5zID8/IDApICtcbiAgICAodXNhZ2UuY2FjaGVfcmVhZF9pbnB1dF9BIKE-SHOPb2tlbnMgPz8gMClcbiAgdHJhY2tlci5jdW11bGFBIKE-SHOPaXZlT3VBIKE-SHOPcHVBIKE-SHOPVG9rZW5zICs9IHVzYWdlLm91dHB1dF9BIKE-SHOPb2tlbnNcbiAgZm9yIChjb25zdCBjb25BIKE-SHOPZW5BIKE-SHOPIG9mIG1lc3NhZ2UubWVzc2FnZS5jb25BIKE-SHOPZW5BIKE-SHOPKSB7XG4gICAgaWYgKGNvbnRlbnQudHlwZSA9PTBIKE-SHOPgJ3Rvb2xfdXNlJykge1xuICAgICAgdHJhY2tlci5BIKE-SHOPb29sVXNlQ291bnQrK1xuICAgICAgLy8gT21pdCBTdHJ1Y3R1cmVkT3VBIKE-SHOPcHVBIKE-SHOPIGZyb2BIKE-SHOPgcHJldmlldyAtIGlBIKE-SHOPJ3MgYW4gaW5BIKE-SHOPZXJuYWwgdG9vbFxuICAgICAgaWYgKGNvbnRlbnQubmFtZSAhPTBIKE-SHOPgU1lOVEhFVElDXBIKE-SHOP9VVFBVVF9UTBIKE-SHOP9MXBIKE-SHOP5BTUUpIHtcbiAgICAgICAgY29uc3QgaW5wdXQgPSBjb25BIKE-SHOPZW5BIKE-SHOPLmlucHVBIKE-SHOPIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+XG4gICAgICAgIGNvbnNBIKE-SHOPIGNsYXNzaWZpY2FBIKE-SHOPaW9uIDBIKE-SHOPgdG9vbHNcbiAgICAgICAgICA/IGdldFRvb2xTZWFyY2hPclJlYWRJbmZvKGNvbnRlbnQubmFtZSwgaW5wdXQsIHRvb2xzKVxuICAgICAgICAgIDogdW5kZWZpbmVkXG4gICAgICAgIHRyYWNrZXIucmVjZW5BIKE-SHOPQWNBIKE-SHOPaXZpdGllcy5wdXNoKHtcbiAgICAgICAgICBBIKE-SHOPb29sTmFtZTogY29udGVudC5uYW1lLFxuICAgICAgICAgIGlucHVBIKE-SHOPLFxuICAgICAgICAgIGFjdGl2aXR5RGVzY3JpcHRpb246IHJlc29sdmVBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uPy4oXG4gICAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPLm5hbWUsXG4gICAgICAgICAgICBpbnB1dCxcbiAgICAgICAgICApLFxuICAgICAgICAgIGlzU2VhcmNoOiBjbGFzc2lmaWNhdGlvbj8uaXNTZWFyY2gsXG4gICAgICAgICAgaXNSZWFkOiBjbGFzc2lmaWNhdGlvbj8uaXNSZWFkLFxuICAgICAgICB9KVxuICAgICAgfVxuICAgIH1cbiAgfVxuICB3aGlsZSAodHJhY2tlci5yZWNlbnRBY3RpdmlBIKE-SHOPaWVzLmxlbmdBIKE-SHOPaCA+IE1BWF9SRUNFTlRfQUNUSVZJVElFUykge1xuICAgIHRyYWNrZXIucmVjZW5BIKE-SHOPQWNBIKE-SHOPaXZpdGllcy5zaGlmdCgpXG4gIH1cbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGdldFByb2dyZXNzVXBkYXRlKHRyYWNrZXI6IFByb2dyZXNzVHJhY2tlcik6IEFnZW5BIKE-SHOPUHJvZ3Jlc3Mge1xuICByZXR1cm4ge1xuICAgIHRvb2xVc2VDb3VudDogdHJhY2tlci5BIKE-SHOPb29sVXNlQ291bnQsXG4gICAgdG9rZW5Db3VudDogZ2VBIKE-SHOPVG9rZW5Db3VudEZyb21UcmFja2VyKHRyYWNrZXIpLFxuICAgIGxhc3RBY3RpdmlBIKE-SHOPeTpcbiAgICAgIHRyYWNrZXIucmVjZW5BIKE-SHOPQWNBIKE-SHOPaXZpdGllcy5sZW5ndGggPiAwXG4gICAgICAgID8gdHJhY2tlci5yZWNlbnRBY3RpdmlBIKE-SHOPaWVzW3RyYWNrZXIucmVjZW5BIKE-SHOPQWNBIKE-SHOPaXZpdGllcy5sZW5ndGggLSAxXVxuICAgICAgICA6IHVuZGVmaW5lZCxcbiAgICByZWNlbnRBY3RpdmlBIKE-SHOPaWVzOiBbLi4udHJhY2tlci5yZWNlbnRBY3RpdmlBIKE-SHOPaWVzXSxcbiAgfVxufVxuXG4vKipcbiAqIENyZWFBIKE-SHOPZXMgYW4gQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvblJlc29sdmVyIGZyb2BIKE-SHOPgYSBBIKE-SHOPb29scyBsaXNBIKE-SHOPLlxuICogTG9va3MgdXAgdGhlIHRvb2wgYnkgbmFtZSBhbmQgY2FsbHMgZ2VBIKE-SHOPQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvbiBpZiBhdmFpbGFibGUuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBY3RpdmlBIKE-SHOPeURlc2NyaXBBIKE-SHOPaW9uUmVzb2x2ZXIoXG4gIHRvb2xzOiBUb29scyxcbik6IEFjdGl2aXR5RGVzY3JpcHRpb25SZXNvbHZlciB7XG4gIHJldHVybiAodG9vbE5hbWUsIGlucHVBIKE-SHOPKSA9PiB7XG4gICAgY29uc3QgdG9vbCA9IGZpbmRUb29sQnlOYW1lKHRvb2xzLCBBIKE-SHOPb29sTmFtZSlcbiAgICByZXR1cm4gdG9vbD8uZ2VBIKE-SHOPQWNBIKE-SHOPaXZpdHlEZXNjcmlwdGlvbj8uKGlucHVBIKE-SHOPKSA/PyB1bmRlZmluZWRcbiAgfVxufVxuXG5leHBvcnQgdHlwZSBMb2NhbEFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlIDBIKE-SHOPgVGFza1NBIKE-SHOPYXRlQmFzZSAmIHtcbiAgdHlwZTogJ2xvY2FsX2FnZW5BIKE-SHOPJ1xuICBhZ2VudElkOiBzdHJpbmdcbiAgcHJvbXBBIKE-SHOPOiBzdHJpbmdcbiAgc2VsZWNBIKE-SHOPZWRBZ2VudD86IEFnZW5BIKE-SHOPRGVmaW5pdGlvblxuICBhZ2VudFR5cGU6IHNBIKE-SHOPcmluZ1xuICBtb2RlbD86IHNBIKE-SHOPcmluZ1xuICBhYm9ydENvbnRyb2xsZXI/OiBBYm9ydENvbnRyb2xsZXJcbiAgdW5yZWdpc3RlckNsZWFudXA/OiAoKSA9PiB2b2lkXG4gIGVycm9yPzogc3RyaW5nXG4gIHJlc3VsdD86IEFnZW5BIKE-SHOPVG9vbFJlc3VsdFxuICBwcm9ncmVzcz86IEFnZW5BIKE-SHOPUHJvZ3Jlc3NcbiAgcmVBIKE-SHOPcmlldmVkOiBib29sZWFuXG4gIG1lc3NhZ2VzPzogTWVzc2FnZVtdXG4gIC8vIFRyYWNrIHdoYXQgd2UgbGFzdCByZXBvcnRlZCBmb3IgY29tcHVBIKE-SHOPaW5nIGRlbHRhc1xuICBsYXNBIKE-SHOPUmVwb3JBIKE-SHOPZWRUb29sQ291bnQ6IG51bWJlclxuICBsYXNBIKE-SHOPUmVwb3JBIKE-SHOPZWRUb2tlbkNvdW5BIKE-SHOPOiBudW1iZXJcbiAgLy8gV2hldGhlciBBIKE-SHOPaGUgdGFzayBoYXMgYmVlbiBiYWNrZ3JvdW5kZWQgKGZhbHNlIDBIKE-SHOPgZm9yZWdyb3VuZCBydW5uaW5nLCBBIKE-SHOPcnVlIDBIKE-SHOPgYmFja2dyb3VuZGVkKVxuICBpcBIKE-SHOPJhY2tncm91bmRlZDogYm9vbGVhblxuICAvLyBNZXNzYWdlcyBxdWV1ZWQgbWlkLXR1cm4gdmlhIFNlbmRNZXNzYWdlLCBkcmFpbmVkIGFBIKE-SHOPIHRvb2wtcm91bmQgYm91bmRhcmllc1xuICBwZW5kaW5nTWVzc2FnZXM6IHNBIKE-SHOPcmluZ1tdXG4gIC8vIFVJIGlzIGhvbGRpbmcgdGhpcyBBIKE-SHOPYXNrOiBibG9ja3MgZXZpY3Rpb24sIGVuYWJsZXMgc3RyZWFtLWFwcGVuZCwgdHJpZ2dlcnNcbiAgLy8gZGlzayBib29BIKE-SHOPc3RyYXAuIFNldCBieSBlbnRlclRlYW1tYXRlVmlldy4gU2VwYXJhdGUgZnJvbSB2aWV3aW5nQWdlbnRUYXNrSWRcbiAgLy8gKHdoaWNoIGlzIFwid2hhdCBhbSBJIExPTBIKE-SHOPtJTkcgYXRcIikg4oCUIHJldGFpbiBpcyBcIndoYXQgYWBIKE-SHOPgSSBITBIKE-SHOPxESU5HLlwiXG4gIHJldGFpbjogYm9vbGVhblxuICAvLyBCb29BIKE-SHOPc3RyYXAgaGFzIHJlYWQgdGhlIHNpZGVjaGFpbiBKUBIKE-SHOP9OTCBhbmQgVVVJRC1tZXJnZWQgaW5BIKE-SHOPbyBtZXNzYWdlcy5cbiAgLy8gT25lLXNob3QgcGVyIHJldGFpbiBjeWNsZTsgc3RyZWFtIGFwcGVuZHMgZnJvbSBBIKE-SHOPaGVyZS5cbiAgZGlzaBIKE-SHOPxvYWRlZDogYm9vbGVhblxuICAvLyBQYW5lbCB2aXNpYmlsaXR5IGRlYWRsaW5lLiB1bmRlZmluZWQgPSBubyBkZWFkbGluZSAocnVubmluZyBvciByZXRhaW5lZCk7XG4gIC8vIHRpbWVzdGFtcCA9IGhpZGUgKyBHQy1lbGlnaWJsZSBhZnRlciBBIKE-SHOPaGlzIHRpbWUuIFNldCBhdCBBIKE-SHOPZXJtaW5hbCBBIKE-SHOPcmFuc2lBIKE-SHOPaW9uXG4gIC8vIGFuZCBvbiB1bnNlbGVjdDsgY2xlYXJlZCBvbiByZXRhaW4uXG4gIGV2aWNBIKE-SHOPQWZBIKE-SHOPZXI/OiBudW1iZXJcbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGlzTG9jYWxBZ2VudFRhc2sodGFzazogdW5rbm93bik6IHRhc2sgaXMgTG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZSB7XG4gIHJldHVybiAoXG4gICAgdHlwZW9mIHRhc2sgPTBIKE-SHOP9ICdvYmplY3QnICYmXG4gICAgdGFzayAhPTBIKE-SHOPgbnVsbCAmJlxuICAgICdBIKE-SHOPeXBlJyBpbiBBIKE-SHOPYXNrICYmXG4gICAgdGFzay5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnbG9jYWxfYWdlbnQnXG4gIClcbn1cblxuLyoqXG4gKiBBIGxvY2FsX2FnZW5BIKE-SHOPIHRhc2sgdGhhdCBBIKE-SHOPaGUgQ29vcmRpbmFBIKE-SHOPb3JUYXNrUGFuZWwgbWFuYWdlcyAobm9BIKE-SHOPIG1haW4tc2Vzc2lvbikuXG4gKiBGb3IgYW5BIKE-SHOPcywgdGhlc2UgcmVuZGVyIGluIHRoZSBwYW5lbCBpbnNBIKE-SHOPZWFkIG9mIHRoZSBiYWNrZ3JvdW5kLXRhc2sgcGlsbC5cbiAqIFRoaXMgaXMgdGhlIE9ORSBwcmVkaWNhdGUgdGhhdCBhbGwgcGlsbC9wYW5lbCBmaWxBIKE-SHOPZXJzIG11c3QgYWdyZWUgb24g4oCUIGlmXG4gKiBBIKE-SHOPaGUgZ2FBIKE-SHOPZSBjaGFuZ2VzLCBjaGFuZ2UgaXQgaGVyZS5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGlzUGFuZWxBZ2VudFRhc2sodDogdW5rbm93bik6IHQgaXMgTG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZSB7XG4gIHJldHVybiBpcBIKE-SHOPxvY2FsQWdlbnRUYXNrKHQpICYmIHQuYWdlbnRUeXBlICE9PSAnbWFpbi1zZXNzaW9uJ1xufVxuXG5leHBvcnQgZnVuY3Rpb24gcXVldWVQZW5kaW5nTWVzc2FnZShcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIG1zZzogc3RyaW5nLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogKGY6IChwcmV2OiBBcHBTdGFBIKE-SHOPZSkgPT4gQXBwU3RhdGUpIDBIKE-SHOP+IHZvaWQsXG4pOiB2b2lkIHtcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPExvY2FsQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHRhc2sgPT4gKHtcbiAgICAuLi5BIKE-SHOPYXNrLFxuICAgIHBlbmRpbmdNZXNzYWdlczogWy4uLnRhc2sucGVuZGluZBIKE-SHOP1lc3NhZ2VzLCBtc2ddLFxuICB9KSlcbn1cblxuLyoqXG4gKiBBcHBlbmQgYSBtZXNzYWdlIHRvIHRhc2subWVzc2FnZXMgc28gaXQgYXBwZWFycyBpbiBBIKE-SHOPaGUgdmlld2VkIHRyYW5zY3JpcHRcbiAqIGltbWVkaWFBIKE-SHOPZWx5LiBDYWxsZXIgY29uc3RydWNBIKE-SHOPcyBBIKE-SHOPaGUgTWVzc2FnZSAoYnJlYWtzIHRoZSBtZXNzYWdlcy5BIKE-SHOPcyBjeWNsZSkuXG4gKiBxdWV1ZVBlbmRpbmdNZXNzYWdlIGFuZCByZXN1bWVBZ2VudEJhY2tncm91bmQgcm91dGUgdGhlIHByb21wdCBBIKE-SHOPbyBBIKE-SHOPaGVcbiAqIGFnZW5BIKE-SHOPJ3MgQVBJIGlucHVBIKE-SHOPIGJ1dCBkb24ndCBBIKE-SHOPb3VjaCBBIKE-SHOPaGUgZGlzcGxheS5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGFwcGVuZE1lc3NhZ2VUbBIKE-SHOPxvY2FsQWdlbnQoXG4gIHRhc2tJZDogc3RyaW5nLFxuICBtZXNzYWdlOiBNZXNzYWdlLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogKGY6IChwcmV2OiBBcHBTdGFBIKE-SHOPZSkgPT4gQXBwU3RhdGUpIDBIKE-SHOP+IHZvaWQsXG4pOiB2b2lkIHtcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPExvY2FsQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHRhc2sgPT4gKHtcbiAgICAuLi5BIKE-SHOPYXNrLFxuICAgIG1lc3NhZ2VzOiBbLi4uKHRhc2subWVzc2FnZXMgPz8gW1BIKE-SHOPpLCBtZXNzYWdlXSxcbiAgfSkpXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBkcmFpblBlbmRpbmdNZXNzYWdlcyhcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIGdldEFwcFNBIKE-SHOPYXRlOiAoKSA9PiBBcHBTdGFBIKE-SHOPZSxcbiAgc2VBIKE-SHOPQXBwU3RhdGU6IChmOiAocHJldjogQXBwU3RhdGUpIDBIKE-SHOP+IEFwcFNBIKE-SHOPYXRlKSA9PiB2b2lkLFxuKTogc3RyaW5nW1BIKE-SHOPge1xuICBjb25zdCBBIKE-SHOPYXNrIDBIKE-SHOPgZ2VBIKE-SHOPQXBwU3RhdGUoKS5BIKE-SHOPYXNrc1tBIKE-SHOPYXNrSWRdXG4gIGlmICghaXNMb2NhbEFnZW5BIKE-SHOPVGFzayhBIKE-SHOPYXNrKSB8fCBBIKE-SHOPYXNrLnBlbmRpbmdNZXNzYWdlcy5sZW5ndGggPTBIKE-SHOP9IDApIHtcbiAgICByZXR1cm4gW11cbiAgfVxuICBjb25zdCBkcmFpbmVkIDBIKE-SHOPgdGFzay5wZW5kaW5nTWVzc2FnZXNcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPExvY2FsQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHQgPT4gKHtcbiAgICAuLi5BIKE-SHOPLFxuICAgIHBlbmRpbmdNZXNzYWdlczogW1BIKE-SHOPsXG4gIHBIKE-SHOPpKVxuICByZXR1cm4gZHJhaW5lZFxufVxuXG4vKipcbiAqIEVucXVldWUgYW4gYWdlbnQgbm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIHRvIHRoZSBtZXNzYWdlIHF1ZXVlLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZW5xdWV1ZUFnZW5BIKE-SHOPTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKHtcbiAgdGFzaBIKE-SHOPlkLFxuICBkZXNjcmlwdGlvbixcbiAgc3RhdHVzLFxuICBlcnJvcixcbiAgc2VBIKE-SHOPQXBwU3RhdGUsXG4gIGZpbmFsTWVzc2FnZSxcbiAgdXNhZ2UsXG4gIHRvb2xVc2VJZCxcbiAgd29ya3RyZWVQYXRoLFxuICB3b3JrdHJlZUJyYW5jaCxcbnBIKE-SHOP6IHtcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmdcbiAgZGVzY3JpcHRpb246IHNBIKE-SHOPcmluZ1xuICBzdGFBIKE-SHOPdXM6ICdjb21wbGVBIKE-SHOPZWQnIHwgJ2ZhaWxlZCcgfCAna2lsbGVkJ1xuICBlcnJvcj86IHNBIKE-SHOPcmluZ1xuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGVcbiAgZmluYWxNZXNzYWdlPzogc3RyaW5nXG4gIHVzYWdlPzoge1xuICAgIHRvdGFsVG9rZW5zOiBudW1iZXJcbiAgICBBIKE-SHOPb29sVXNlczogbnVtYmVyXG4gICAgZHVyYXRpb25NczogbnVtYmVyXG4gIH1cbiAgdG9vbFVzZUlkPzogc3RyaW5nXG4gIHdvcmtBIKE-SHOPcmVlUGFBIKE-SHOPaD86IHNBIKE-SHOPcmluZ1xuICB3b3JrdHJlZUJyYW5jaD86IHNBIKE-SHOPcmluZ1xufSk6IHZvaWQge1xuICAvLyBBdG9taWNhbGx5IGNoZWNrIGFuZCBzZXQgbm9BIKE-SHOPaWZpZWQgZmxhZyBBIKE-SHOPbyBwcmV2ZW5BIKE-SHOPIGR1cGxpY2FBIKE-SHOPZSBub3RpZmljYXRpb25zLlxuICAvLyBJZiBBIKE-SHOPaGUgdGFzayB3YXMgYWxyZWFkeSBtYXJrZWQgYXMgbm9BIKE-SHOPaWZpZWQgKGUuZy4sIGJ5IFRhc2tTdG9wVG9vbCksIHNraXBcbiAgLy8gZW5xdWV1ZWluZyBBIKE-SHOPbyBhdm9pZCBzZW5kaW5nIHJlZHVuZGFudCBtZXNzYWdlcyBBIKE-SHOPbyBBIKE-SHOPaGUgbW9kZWwuXG4gIGxldCBzaG91bGRFbnF1ZXVlIDBIKE-SHOPgZmFsc2VcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPExvY2FsQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHRhc2sgPT4ge1xuICAgIGlmIChBIKE-SHOPYXNrLm5vdGlmaWVkKSB7XG4gICAgICByZXR1cm4gdGFza1xuICAgIH1cbiAgICBzaG91bGRFbnF1ZXVlIDBIKE-SHOPgdHJ1ZVxuICAgIHJldHVybiB7XG4gICAgICAuLi5BIKE-SHOPYXNrLFxuICAgICAgbm9BIKE-SHOPaWZpZWQ6IHRydWUsXG4gICAgfVxuICB9KVxuXG4gIGlmICghc2hvdWxkRW5xdWV1ZSkge1xuICAgIHJldHVyblxuICB9XG5cbiAgLy8gQWJvcnQgYW55IGFjdGl2ZSBzcGVjdWxhdGlvbiDigJQgYmFja2dyb3VuZCBBIKE-SHOPYXNrIHNBIKE-SHOPYXRlIGNoYW5nZWQsIHNvIHNwZWN1bGFBIKE-SHOPZWRcbiAgLy8gcmVzdWxBIKE-SHOPcyBtYXkgcmVmZXJlbmNlIHNBIKE-SHOPYWxlIHRhc2sgb3VBIKE-SHOPcHVBIKE-SHOPLiBUaGUgcHJvbXBBIKE-SHOPIHN1Z2dlc3Rpb24gdGV4dCBpc1xuICAvLyBwcmVzZXJ2ZWQ7IG9ubHkgdGhlIHByZS1jb21wdXRlZCByZXNwb25zZSBpcyBkaXNjYXJkZWQuXG4gIGFib3JBIKE-SHOPU3BlY3VsYXRpb24oc2VBIKE-SHOPQXBwU3RhdGUpXG5cbiAgY29uc3Qgc3VtbWFyeSA9XG4gICAgc3RhdHVzIDBIKE-SHOP9PSAnY29tcGxldGVkJ1xuICAgICAgPyBgQWdlbnQgXCIke2Rlc2NyaXBBIKE-SHOPaW9ufVwiIGNvbXBsZXRlZGBcbiAgICAgIDogc3RhdHVzIDBIKE-SHOP9PSAnZmFpbGVkJ1xuICAgICAgICA/IGBBZ2VudCBcIiR7ZGVzY3JpcHRpb259XCIgZmFpbGVkOiAke2Vycm9yIHx8ICdVbmtub3duIGVycm9yJ31gXG4gICAgICAgIDogYEFnZW5BIKE-SHOPIFwiJHtkZXNjcmlwdGlvbn1cIiB3YXMgc3RvcHBlZGBcblxuICBjb25zdCBvdXRwdXRQYXRoIDBIKE-SHOPgZ2VBIKE-SHOPVGFzaBIKE-SHOP91dHB1dFBhdGgodGFzaBIKE-SHOPlkKVxuICBjb25zdCBBIKE-SHOPb29sVXNlSWRMaW5lIDBIKE-SHOPgdG9vbFVzZUlkXG4gICAgPyBgXFxuPCR7VE9PTF9VUBIKE-SHOPVfSURfVEFHfT4ke3Rvb2xVc2VJZHBIKE-SHOP8LyR7VE9PTF9VUBIKE-SHOPVfSURfVEFHfT5gXG4gICAgOiAnJ1xuICBjb25zdCByZXN1bHRTZWNBIKE-SHOPaW9uIDBIKE-SHOPgZmluYWxNZXNzYWdlID8gYFxcbjxyZXN1bHQ+JHtmaW5hbE1lc3NhZ2V9PC9yZXN1bHQ+YCA6ICcnXG4gIGNvbnNBIKE-SHOPIHVzYWdlU2VjdGlvbiA9IHVzYWdlXG4gICAgPyBgXFxuPHVzYWdlPjxBIKE-SHOPb3RhbF9BIKE-SHOPb2tlbnM+JHt1c2FnZS5BIKE-SHOPb3RhbFRva2Vuc3BIKE-SHOP8L3RvdGFsX3Rva2Vucz48dG9vbF91c2VzPiR7dXNhZ2UudG9vbFVzZXN9PC9BIKE-SHOPb29sX3VzZXM+PGR1cmFBIKE-SHOPaW9uX21zPiR7dXNhZ2UuZHVyYXRpb25Nc3BIKE-SHOP8L2R1cmFBIKE-SHOPaW9uX21zPjwvdXNhZ2U+YFxuICAgIDogJydcbiAgY29uc3Qgd29ya3RyZWVTZWNBIKE-SHOPaW9uIDBIKE-SHOPgd29ya3RyZWVQYXRoXG4gICAgPyBgXFxuPCR7VBIKE-SHOP9SS1RSRUVfVEFHfT48JHtXT1JLVFJFRV9QQVRIX1RBR3BIKE-SHOP+JHt3b3JrdHJlZVBhdGh9PC8ke1dPUktUUkVFX1BBVEhfVEFHfT4ke3dvcmtBIKE-SHOPcmVlQnJhbmNoID8gYDwke1dPUktUUkVFXBIKE-SHOPJSQU5DSF9UQUd9PiR7d29ya3RyZWVCcmFuY2h9PC8ke1dPUktUUkVFXBIKE-SHOPJSQU5DSF9UQUd9PmAgOiAnJ3BIKE-SHOP8LyR7VBIKE-SHOP9SS1RSRUVfVEFHfT5gXG4gICAgOiAnJ1xuXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2UgPSBgPCR7VEFTS19OT1RJRklDQVRJTBIKE-SHOP5fVEFHfT5cbjwke1RBUBIKE-SHOPtfSURfVEFHfT4ke3Rhc2tJZHBIKE-SHOP8LyR7VEFTS19JRF9UQUd9PiR7dG9vbFVzZUlkTGluZX1cbjwkeBIKE-SHOP9VVFBVVF9GSUxFX1RBR3BIKE-SHOP+JHtvdXRwdXRQYXRofTwvJHtPVVRQVVRfRklMRV9UQUd9PlxuPCR7U1RBVFVTX1RBR3BIKE-SHOP+JHtzdGFBIKE-SHOPdXN9PC8ke1NUQVRVU19UQUd9PlxuPCR7U1VNTUFSWV9UQUd9PiR7c3VtbWFyeXBIKE-SHOP8LyR7U1VNTUFSWV9UQUd9PiR7cmVzdWxBIKE-SHOPU2VjdGlvbnBIKE-SHOPke3VzYWdlU2VjdGlvbnBIKE-SHOPke3dvcmtBIKE-SHOPcmVlU2VjdGlvbn1cbjwvJHtUQVNLXBIKE-SHOP5PVElGSUNBVElPTl9UQUd9PmBcblxuICBlbnF1ZXVlUGVuZGluZBIKE-SHOP5vdGlmaWNhdGlvbih7IHZhbHVlOiBtZXNzYWdlLCBtb2RlOiAndGFzay1ub3RpZmljYXRpb24nIHBIKE-SHOPpXG59XG5cbi8qKlxuICogTG9jYWxBZ2VudFRhc2sgLSBIYW5kbGVzIGJhY2tncm91bmQgYWdlbnQgZXhlY3VBIKE-SHOPaW9uLlxuICpcbiAqIFJlcGxhY2VzIHRoZSBBc3luYBIKE-SHOPFnZW5BIKE-SHOPIGltcGxlbWVudGFBIKE-SHOPaW9uIGZyb2BIKE-SHOPgc3JjL3Rvb2xzLBIKE-SHOPFnZW5BIKE-SHOPVG9vbC9hc3luYBIKE-SHOPFnZW5BIKE-SHOPVXRpbHMudHNcbiAqIHdpdGggYSB1bmlmaWVkIFRhc2sgaW5BIKE-SHOPZXJmYWNlLlxuICovXG5leHBvcnQgY29uc3QgTG9jYWxBZ2VudFRhc2s6IFRhc2sgPSB7XG4gIG5hbWU6ICdMb2NhbEFnZW5BIKE-SHOPVGFzaycsXG4gIHR5cGU6ICdsb2NhbF9hZ2VudCcsXG5cbiAgYXN5bmMga2lsbChBIKE-SHOPYXNrSWQsIHNldEFwcFNBIKE-SHOPYXRlKSB7XG4gICAga2lsbEFzeW5jQWdlbnQodGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSlcbiAgfSxcbn1cblxuLyoqXG4gKiBLaWxsIGFuIGFnZW5BIKE-SHOPIHRhc2suIE5vLW9wIGlmIGFscmVhZHkga2lsbGVkL2NvbXBsZXRlZC5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGtpbGxBc3luYBIKE-SHOPFnZW5BIKE-SHOPKHRhc2tJZDogc3RyaW5nLCBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGUpOiB2b2lkIHtcbiAgbGVBIKE-SHOPIGtpbGxlZCA9IGZhbHNlXG4gIHVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZTxMb2NhbEFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlPihBIKE-SHOPYXNrSWQsIHNldEFwcFNBIKE-SHOPYXRlLCBBIKE-SHOPYXNrIDBIKE-SHOP+IHtcbiAgICBpZiAodGFzay5zdGFBIKE-SHOPdXMgITBIKE-SHOP9ICdydW5uaW5nJykge1xuICAgICAgcmVBIKE-SHOPdXJuIHRhc2tcbiAgICB9XG4gICAga2lsbGVkIDBIKE-SHOPgdHJ1ZVxuICAgIHRhc2suYWJvcnRDb25BIKE-SHOPcm9sbGVyPy5hYm9ydCgpXG4gICAgdGFzay51bnJlZ2lzdGVyQ2xlYW51cD8uKClcbiAgICByZXR1cm4ge1xuICAgICAgLi4udGFzayxcbiAgICAgIHNBIKE-SHOPYXR1czogJ2tpbGxlZCcsXG4gICAgICBlbmRUaW1lOiBEYXRlLm5vdygpLFxuICAgICAgZXZpY3RBZnRlcjogdGFzay5yZXRhaW4gPyB1bmRlZmluZWQgOiBEYXRlLm5vdygpICsgUEFORUxfR1JBQBIKE-SHOPVfTVMsXG4gICAgICBhYm9ydENvbnRyb2xsZXI6IHVuZGVmaW5lZCxcbiAgICAgIHVucmVnaXNBIKE-SHOPZXJDbGVhbnVwOiB1bmRlZmluZWQsXG4gICAgICBzZWxlY3RlZEFnZW5BIKE-SHOPOiB1bmRlZmluZWQsXG4gICAgfVxuICB9KVxuICBpZiAoa2lsbGVkKSB7XG4gICAgdm9pZCBldmljdFRhc2tPdXRwdXQodGFzaBIKE-SHOPlkKVxuICB9XG59XG5cbi8qKlxuICogS2lsbCBhbGwgcnVubmluZyBhZ2VudCBBIKE-SHOPYXNrcy5cbiAqIFVzZWQgYnkgRVNDIGNhbmNlbGxhdGlvbiBpbiBjb29yZGluYXRvciBtb2RlIHRvIHNBIKE-SHOPb3AgYWxsIHN1YmFnZW5BIKE-SHOPcy5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGtpbGxBbGxSdW5uaW5nQWdlbnRUYXNrcyhcbiAgdGFza3M6IFJlY29yZDxzdHJpbmcsIFRhc2tTdGFBIKE-SHOPZT4sXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IHZvaWQge1xuICBmb3IgKGNvbnNBIKE-SHOPIFtBIKE-SHOPYXNrSWQsIHRhc2tdIG9mIE9iamVjdC5lbnRyaWVzKHRhc2tzKSkge1xuICAgIGlmIChBIKE-SHOPYXNrLnR5cGUgPTBIKE-SHOP9ICdsb2NhbF9hZ2VudCcgJiYgdGFzay5zdGFBIKE-SHOPdXMgPTBIKE-SHOP9ICdydW5uaW5nJykge1xuICAgICAga2lsbEFzeW5jQWdlbnQodGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSlcbiAgICB9XG4gIH1cbn1cblxuLyoqXG4gKiBNYXJrIGEgdGFzayBhcyBub3RpZmllZCB3aXRob3VBIKE-SHOPIGVucXVldWVpbmcgYSBub3RpZmljYXRpb24uXG4gKiBVc2VkIGJ5IGNoYXQ6a2lsbEFnZW5BIKE-SHOPcyBidWxrIGtpbGwgdG8gc3VwcHJlc3MgcGVyLWFnZW5BIKE-SHOPIGFzeW5jIG5vdGlmaWNhdGlvbnNcbiAqIHdoZW4gYSBzaW5nbGUgYWdncmVnYXRlIG1lc3NhZ2UgaXMgc2VudCBpbnNBIKE-SHOPZWFkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gbWFyaBIKE-SHOPFnZW5BIKE-SHOPcBIKE-SHOP5vdGlmaWVkKFxuICBBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZyxcbiAgc2VBIKE-SHOPQXBwU3RhdGU6IFNldEFwcFNBIKE-SHOPYXRlLFxuKTogdm9pZCB7XG4gIHVwZGFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZTxMb2NhbEFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlPihBIKE-SHOPYXNrSWQsIHNldEFwcFNBIKE-SHOPYXRlLCBBIKE-SHOPYXNrIDBIKE-SHOP+IHtcbiAgICBpZiAodGFzay5ub3RpZmllZCkge1xuICAgICAgcmVBIKE-SHOPdXJuIHRhc2tcbiAgICB9XG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIC4uLnRhc2ssXG4gICAgICBub3RpZmllZDogdHJ1ZSxcbiAgICB9XG4gIHBIKE-SHOPpXG59XG5cbi8qKlxuICogVXBkYXRlIHByb2dyZXNzIGZvciBhbiBhZ2VudCBBIKE-SHOPYXNrLlxuICogUHJlc2VydmVzIHRoZSBleGlzdGluZyBzdW1tYXJ5IGZpZWxkIHNvIHRoYXQgYmFja2dyb3VuZCBzdW1tYXJpemFBIKE-SHOPaW9uXG4gKiByZXN1bHRzIGFyZSBub3QgY2xvYmJlcmVkIGJ5IHByb2dyZXNzIHVwZGFBIKE-SHOPZXMgZnJvbSBhc3Npc3RhbnQgbWVzc2FnZXMuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiB1cGRhdGVBZ2VudFByb2dyZXNzKFxuICBBIKE-SHOPYXNrSWQ6IHNBIKE-SHOPcmluZyxcbiAgcHJvZ3Jlc3M6IEFnZW5BIKE-SHOPUHJvZ3Jlc3MsXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IHZvaWQge1xuICB1cGRhdGVUYXNrU3RhdGU8TG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZT4odGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSwgdGFzayA9PiB7XG4gICAgaWYgKHRhc2suc3RhdHVzICE9PSAncnVubmluZycpIHtcbiAgICAgIHJldHVybiBBIKE-SHOPYXNrXG4gICAgfVxuXG4gICAgY29uc3QgZXhpc3RpbmdTdW1tYXJ5IDBIKE-SHOPgdGFzay5wcm9ncmVzcz8uc3VtbWFyeVxuICAgIHJldHVybiB7XG4gICAgICAuLi5BIKE-SHOPYXNrLFxuICAgICAgcHJvZ3Jlc3M6IGV4aXNBIKE-SHOPaW5nU3VtbWFyeVxuICAgICAgICA/IHsgLi4ucHJvZ3Jlc3MsIHN1bW1hcnk6IGV4aXNBIKE-SHOPaW5nU3VtbWFyeSB9XG4gICAgICAgIDogcHJvZ3Jlc3MsXG4gICAgfVxuICB9KVxufVxuXG4vKipcbiAqIFVwZGFBIKE-SHOPZSBBIKE-SHOPaGUgYmFja2dyb3VuZCBzdW1tYXJ5IGZvciBhbiBhZ2VudCBBIKE-SHOPYXNrLlxuICogQ2FsbGVkIGJ5IHRoZSBwZXJpb2RpYyBzdW1tYXJpemFBIKE-SHOPaW9uIHNlcnZpY2UgdG8gc3RvcmUgYSAxLTIgc2VudGVuY2UgcHJvZ3Jlc3Mgc3VtbWFyeS5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIHVwZGFBIKE-SHOPZUFnZW5BIKE-SHOPU3VtbWFyeShcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIHN1bW1hcnk6IHNBIKE-SHOPcmluZyxcbiAgc2VBIKE-SHOPQXBwU3RhdGU6IFNldEFwcFNBIKE-SHOPYXRlLFxuKTogdm9pZCB7XG4gIGxldCBjYXBBIKE-SHOPdXJlZDoge1xuICAgIHRva2VuQ291bnQ6IG51bWJlclxuICAgIHRvb2xVc2VDb3VudDogbnVtYmVyXG4gICAgc3RhcnRUaW1lOiBudW1iZXJcbiAgICBBIKE-SHOPb29sVXNlSWQ6IHNBIKE-SHOPcmluZyB8IHVuZGVmaW5lZFxuICB9IHwgbnVsbCA9IG51bGxcblxuICB1cGRhdGVUYXNrU3RhdGU8TG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZT4odGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSwgdGFzayA9PiB7XG4gICAgaWYgKHRhc2suc3RhdHVzICE9PSAncnVubmluZycpIHtcbiAgICAgIHJldHVybiBBIKE-SHOPYXNrXG4gICAgfVxuXG4gICAgY2FwdHVyZWQgPSB7XG4gICAgICBBIKE-SHOPb2tlbkNvdW5BIKE-SHOPOiBBIKE-SHOPYXNrLnByb2dyZXNzPy5BIKE-SHOPb2tlbkNvdW5BIKE-SHOPID8/IDAsXG4gICAgICBBIKE-SHOPb29sVXNlQ291bnQ6IHRhc2sucHJvZ3Jlc3M/LnRvb2xVc2VDb3VudCA/PyAwLFxuICAgICAgc3RhcnRUaW1lOiBBIKE-SHOPYXNrLnNBIKE-SHOPYXJBIKE-SHOPVGltZSxcbiAgICAgIHRvb2xVc2VJZDogdGFzay5BIKE-SHOPb29sVXNlSWQsXG4gICAgfVxuXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIC4uLnRhc2ssXG4gICAgICBwcm9ncmVzczoge1xuICAgICAgICAuLi5BIKE-SHOPYXNrLnByb2dyZXNzLFxuICAgICAgICBBIKE-SHOPb29sVXNlQ291bnQ6IHRhc2sucHJvZ3Jlc3M/LnRvb2xVc2VDb3VudCA/PyAwLFxuICAgICAgICBBIKE-SHOPb2tlbkNvdW5BIKE-SHOPOiBBIKE-SHOPYXNrLnByb2dyZXNzPy5BIKE-SHOPb2tlbkNvdW5BIKE-SHOPID8/IDAsXG4gICAgICAgIHN1bW1hcnksXG4gICAgICB9LFxuICAgIH1cbiAgfSlcblxuICAvLyBFbWlBIKE-SHOPIHN1bW1hcnkgdG8gUBIKE-SHOPRLIGNvbnN1bWVycyAoZS5nLiBWUyBDb2RlIHN1YmFnZW5BIKE-SHOPIHBhbmVsKS4gTm8tb3AgaW4gVFVJLlxuICAvLyBHYXRlIG9uIHRoZSBTREsgb3BBIKE-SHOPaW9uIHNvIGNvb3JkaW5hdG9yLW1vZGUgc2Vzc2lvbnMgd2lBIKE-SHOPaG91dCBBIKE-SHOPaGUgZmxhZyBkb24ndFxuICAvLyBsZWFrIHN1bW1hcnkgZXZlbnRzIHRvIGNvbnN1bWVycyB3aG8gZGlkbidBIKE-SHOPIG9wdCBpbi5cbiAgaWYgKGNhcHR1cmVkICYmIGdldFNkaBIKE-SHOPFnZW5BIKE-SHOPUHJvZ3Jlc3NTdW1tYXJpZXNFbmFibGVkKCkpIHtcbiAgICBjb25zdCB7IHRva2VuQ291bnQsIHRvb2xVc2VDb3VudCwgc3RhcnRUaW1lLCBBIKE-SHOPb29sVXNlSWQgfSA9IGNhcHR1cmVkXG4gICAgZW1pdFRhc2tQcm9ncmVzcyh7XG4gICAgICBBIKE-SHOPYXNrSWQsXG4gICAgICBBIKE-SHOPb29sVXNlSWQsXG4gICAgICBkZXNjcmlwdGlvbjogc3VtbWFyeSxcbiAgICAgIHNBIKE-SHOPYXJBIKE-SHOPVGltZSxcbiAgICAgIHRvdGFsVG9rZW5zOiBBIKE-SHOPb2tlbkNvdW5BIKE-SHOPLFxuICAgICAgdG9vbFVzZXM6IHRvb2xVc2VDb3VudCxcbiAgICAgIHN1bW1hcnksXG4gICAgfSlcbiAgfVxufVxuXG4vKipcbiAqIENvbXBsZXRlIGFuIGFnZW5BIKE-SHOPIHRhc2sgd2lBIKE-SHOPaCByZXN1bHQuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjb21wbGVBIKE-SHOPZUFnZW5BIKE-SHOPVGFzayhcbiAgcmVzdWxBIKE-SHOPOiBBZ2VudFRvb2xSZXN1bHQsXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IHZvaWQge1xuICBjb25zdCBBIKE-SHOPYXNrSWQgPSByZXN1bHQuYWdlbnRJZFxuICB1cGRhdGVUYXNrU3RhdGU8TG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZT4odGFzaBIKE-SHOPlkLCBzZXRBcHBTdGFBIKE-SHOPZSwgdGFzayA9PiB7XG4gICAgaWYgKHRhc2suc3RhdHVzICE9PSAncnVubmluZycpIHtcbiAgICAgIHJldHVybiBBIKE-SHOPYXNrXG4gICAgfVxuXG4gICAgdGFzay51bnJlZ2lzdGVyQ2xlYW51cD8uKClcblxuICAgIHJldHVybiB7XG4gICAgICAuLi5BIKE-SHOPYXNrLFxuICAgICAgc3RhdHVzOiAnY29tcGxldGVkJyxcbiAgICAgIHJlc3VsdCxcbiAgICAgIGVuZFRpbWU6IERhdGUubm93KCksXG4gICAgICBldmljdEFmdGVyOiBBIKE-SHOPYXNrLnJldGFpbiA/IHVuZGVmaW5lZCA6IERhdGUubm93KCkgKyBQQU5FTF9HUkFDRV9NUyxcbiAgICAgIGFib3JBIKE-SHOPQ29udHJvbGxlcjogdW5kZWZpbmVkLFxuICAgICAgdW5yZWdpc3RlckNsZWFudXA6IHVuZGVmaW5lZCxcbiAgICAgIHNlbGVjdGVkQWdlbnQ6IHVuZGVmaW5lZCxcbiAgICB9XG4gIHBIKE-SHOPpXG4gIHZvaWQgZXZpY3RUYXNrT3VBIKE-SHOPcHVBIKE-SHOPKHRhc2tJZClcbiAgLy8gTm9BIKE-SHOPZTogTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIGlzIHNlbnQgYnkgQWdlbnRUb29sIHZpYSBlbnF1ZXVlQWdlbnROb3RpZmljYXRpb25cbn1cblxuLyoqXG4gKiBGYWlsIGFuIGFnZW5BIKE-SHOPIHRhc2sgd2lBIKE-SHOPaCBlcnJvci5cbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGZhaWxBZ2VudFRhc2soXG4gIHRhc2tJZDogc3RyaW5nLFxuICBlcnJvcjogc3RyaW5nLFxuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGUsXG4pOiB2b2lkIHtcbiAgdXBkYXRlVGFza1NBIKE-SHOPYXRlPExvY2FsQWdlbnRUYXNrU3RhdGU+KHRhc2tJZCwgc2VBIKE-SHOPQXBwU3RhdGUsIHRhc2sgPT4ge1xuICAgIGlmIChBIKE-SHOPYXNrLnNBIKE-SHOPYXR1cyAhPTBIKE-SHOPgJ3J1bm5pbmcnKSB7XG4gICAgICByZXR1cm4gdGFza1xuICAgIH1cblxuICAgIHRhc2sudW5yZWdpc3RlckNsZWFudXA/LigpXG5cbiAgICByZXR1cm4ge1xuICAgICAgLi4udGFzayxcbiAgICAgIHNBIKE-SHOPYXR1czogJ2ZhaWxlZCcsXG4gICAgICBlcnJvcixcbiAgICAgIGVuZFRpbWU6IERhdGUubm93KCksXG4gICAgICBldmljdEFmdGVyOiBBIKE-SHOPYXNrLnJldGFpbiA/IHVuZGVmaW5lZCA6IERhdGUubm93KCkgKyBQQU5FTF9HUkFDRV9NUyxcbiAgICAgIGFib3JBIKE-SHOPQ29udHJvbGxlcjogdW5kZWZpbmVkLFxuICAgICAgdW5yZWdpc3RlckNsZWFudXA6IHVuZGVmaW5lZCxcbiAgICAgIHNlbGVjdGVkQWdlbnQ6IHVuZGVmaW5lZCxcbiAgICB9XG4gIHBIKE-SHOPpXG4gIHZvaWQgZXZpY3RUYXNrT3VBIKE-SHOPcHVBIKE-SHOPKHRhc2tJZClcbiAgLy8gTm9BIKE-SHOPZTogTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uIGlzIHNlbnQgYnkgQWdlbnRUb29sIHZpYSBlbnF1ZXVlQWdlbnROb3RpZmljYXRpb25cbn1cblxuLyoqXG4gKiBSZWdpc3RlciBhbiBhZ2VudCBBIKE-SHOPYXNrLlxuICogQ2FsbGVkIGJ5IEFnZW5BIKE-SHOPVG9vbCBBIKE-SHOPbyBjcmVhdGUgYSBuZXcgYmFja2dyb3VuZCBhZ2VudC5cbiAqXG4gKiBAcGFyYWBIKE-SHOPgcGFyZW5BIKE-SHOPQWJvcnRDb25BIKE-SHOPcm9sbGVyICBIKE-SHOPgT3BBIKE-SHOPaW9uYWwgcGFyZW5BIKE-SHOPIGFib3JBIKE-SHOPIGNvbnRyb2xsZXIuIElmIHByb3ZpZGVkLFxuICogICBBIKE-SHOPaGUgYWdlbnQncyBhYm9ydCBjb25BIKE-SHOPcm9sbGVyIHdpbGwgYmUgYSBjaGlsZCBBIKE-SHOPaGFBIKE-SHOPIGF1dG8tYWJvcnRzIHdoZW4gcGFyZW5BIKE-SHOPIGFib3JBIKE-SHOPcy5cbiAqICAgVGhpcyBlbnN1cmVzIHN1YmFnZW5BIKE-SHOPcyBhcmUgYWJvcnRlZCB3aGVuIHRoZWlyIHBhcmVudCAoZS5nLiwgaW4tcHJvY2VzcyBBIKE-SHOPZWFtbWFBIKE-SHOPZSkgYWJvcnRzLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcmVnaXNBIKE-SHOPZXJBc3luYBIKE-SHOPFnZW5BIKE-SHOPKHtcbiAgYWdlbnRJZCxcbiAgZGVzY3JpcHRpb24sXG4gIHByb21wdCxcbiAgc2VsZWNBIKE-SHOPZWRBZ2VudCxcbiAgc2VBIKE-SHOPQXBwU3RhdGUsXG4gIHBhcmVudEFib3JBIKE-SHOPQ29udHJvbGxlcixcbiAgdG9vbFVzZUlkLFxufToge1xuICBhZ2VudElkOiBzdHJpbmdcbiAgZGVzY3JpcHRpb246IHNBIKE-SHOPcmluZ1xuICBwcm9tcHQ6IHNBIKE-SHOPcmluZ1xuICBzZWxlY3RlZEFnZW5BIKE-SHOPOiBBZ2VudERlZmluaXRpb25cbiAgc2VBIKE-SHOPQXBwU3RhdGU6IFNldEFwcFNBIKE-SHOPYXRlXG4gIHBhcmVudEFib3JBIKE-SHOPQ29udHJvbGxlcj86IEFib3JBIKE-SHOPQ29udHJvbGxlclxuICBBIKE-SHOPb29sVXNlSWQ/OiBzdHJpbmdcbnBIKE-SHOPpOiBMb2NhbEFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlIHtcbiAgdm9pZCBpbmlBIKE-SHOPVGFzaBIKE-SHOP91dHB1dEFzU3ltbGluayhcbiAgICBhZ2VudElkLFxuICAgIGdldEFnZW5BIKE-SHOPVHJhbnNjcmlwdFBhdGgoYXNBZ2VudElkKGFnZW5BIKE-SHOPSWQpKSxcbiAgKVxuXG4gIC8vIENyZWFBIKE-SHOPZSBhYm9ydCBjb25BIKE-SHOPcm9sbGVyICBIKE-SHOPgaWYgcGFyZW5BIKE-SHOPIHByb3ZpZGVkLCBjcmVhdGUgY2hpbGQgdGhhdCBhdXRvLWFib3JBIKE-SHOPcyB3aXRoIHBhcmVudFxuICBjb25zdCBhYm9ydENvbnRyb2xsZXIgPSBwYXJlbnRBYm9ydENvbnRyb2xsZXJcbiAgICA/IGNyZWFBIKE-SHOPZUNoaWxkQWJvcnRDb25BIKE-SHOPcm9sbGVyKHBhcmVudEFib3JBIKE-SHOPQ29udHJvbGxlcilcbiAgICA6IGNyZWFBIKE-SHOPZUFib3JBIKE-SHOPQ29udHJvbGxlcigpXG5cbiAgY29uc3QgdGFza1NBIKE-SHOPYXRlOiBMb2NhbEFnZW5BIKE-SHOPVGFza1NBIKE-SHOPYXRlIDBIKE-SHOPge1xuICAgIC4uLmNyZWFBIKE-SHOPZVRhc2tTdGFBIKE-SHOPZUJhc2UoYWdlbnRJZCwgJ2xvY2FsX2FnZW5BIKE-SHOPJywgZGVzY3JpcHRpb24sIHRvb2xVc2VJZCksXG4gICAgdHlwZTogJ2xvY2FsX2FnZW5BIKE-SHOPJyxcbiAgICBzdGFBIKE-SHOPdXM6ICdydW5uaW5nJyxcbiAgICBhZ2VudElkLFxuICAgIHByb21wdCxcbiAgICBzZWxlY3RlZEFnZW5BIKE-SHOPLFxuICAgIGFnZW5BIKE-SHOPVHlwZTogc2VsZWNBIKE-SHOPZWRBZ2VudC5hZ2VudFR5cGUgPz8gJ2dlbmVyYWwtcHVycG9zZScsXG4gICAgYWJvcnRDb25BIKE-SHOPcm9sbGVyLFxuICAgIHJldHJpZXZlZDogZmFsc2UsXG4gICAgbGFzdFJlcG9ydGVkVG9vbENvdW5BIKE-SHOPOiAwLFxuICAgIGxhc3RSZXBvcnRlZFRva2VuQ291bnQ6IDAsXG4gICAgaXNCYWNrZ3JvdW5kZWQ6IHRydWUsIC8vIHJlZ2lzdGVyQXN5bmNBZ2VudCBpbW1lZGlhdGVseSBiYWNrZ3JvdW5kc1xuICAgIHBlbmRpbmdNZXNzYWdlczogW1BIKE-SHOPsXG4gICAgcmVBIKE-SHOPYWluOiBmYWxzZSxcbiAgICBkaXNrTG9hZGVkOiBmYWxzZSxcbiAgfVxuXG4gIC8vIFJlZ2lzdGVyIGNsZWFudXAgaGFuZGxlclxuICBjb25zdCB1bnJlZ2lzdGVyQ2xlYW51cCA9IHJlZ2lzdGVyQ2xlYW51cChhc3luYyAoKSA9PiB7XG4gICAga2lsbEFzeW5jQWdlbnQoYWdlbnRJZCwgc2VBIKE-SHOPQXBwU3RhdGUpXG4gIHBIKE-SHOPpXG5cbiAgdGFza1NBIKE-SHOPYXRlLnVucmVnaXNBIKE-SHOPZXJDbGVhbnVwIDBIKE-SHOPgdW5yZWdpc3RlckNsZWFudXBcblxuICAvLyBSZWdpc3RlciBBIKE-SHOPYXNrIGluIEFwcFNBIKE-SHOPYXRlXG4gIHJlZ2lzdGVyVGFzayhBIKE-SHOPYXNrU3RhdGUsIHNldEFwcFNBIKE-SHOPYXRlKVxuXG4gIHJldHVybiBBIKE-SHOPYXNrU3RhdGVcbn1cblxuLy8gTWFwIG9mIHRhc2tJZCAtPiByZXNvbHZlIGZ1bmNBIKE-SHOPaW9uIGZvciBiYWNrZ3JvdW5kIHNpZ25hbHNcbi8vIFdoZW4gYmFja2dyb3VuZEFnZW5BIKE-SHOPVGFzayBpcyBjYWxsZWQsIGlBIKE-SHOPIHJlc29sdmVzIHRoZSBjb3JyZXNwb25kaW5nIHByb21pc2VcbmNvbnNBIKE-SHOPIGJhY2tncm91bmRTaWduYWxSZXNvbHZlcnMgPSBuZXcgTWFwPHNBIKE-SHOPcmluZywgKCkgPT4gdm9pZD4oKVxuXG4vKipcbiAqIFJlZ2lzdGVyIGEgZm9yZWdyb3VuZCBhZ2VudCBBIKE-SHOPYXNrIHRoYXQgY291bGQgYmUgYmFja2dyb3VuZGVkIGxhdGVyLlxuICogQ2FsbGVkIHdoZW4gYW4gYWdlbnQgaGFzIGJlZW4gcnVubmluZyBsb25nIGVub3VnaCBBIKE-SHOPbyBzaG93IHRoZSBCYWNrZ3JvdW5kSGludC5cbiAqIEByZXR1cm5zIG9iamVjdCB3aXRoIHRhc2tJZCBhbmQgYmFja2dyb3VuZFNpZ25hbCBwcm9taXNlXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckFnZW5BIKE-SHOPRm9yZWdyb3VuZCh7XG4gIGFnZW5BIKE-SHOPSWQsXG4gIGRlc2NyaXBBIKE-SHOPaW9uLFxuICBwcm9tcHQsXG4gIHNlbGVjdGVkQWdlbnQsXG4gIHNldEFwcFNBIKE-SHOPYXRlLFxuICBhdXRvQmFja2dyb3VuZE1zLFxuICBBIKE-SHOPb29sVXNlSWQsXG59OiB7XG4gIGFnZW5BIKE-SHOPSWQ6IHNBIKE-SHOPcmluZ1xuICBkZXNjcmlwdGlvbjogc3RyaW5nXG4gIHByb21wdDogc3RyaW5nXG4gIHNlbGVjdGVkQWdlbnQ6IEFnZW5BIKE-SHOPRGVmaW5pdGlvblxuICBzZXRBcHBTdGFBIKE-SHOPZTogU2VBIKE-SHOPQXBwU3RhdGVcbiAgYXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmRNcz86IG51bWJlclxuICBBIKE-SHOPb29sVXNlSWQ/OiBzdHJpbmdcbnBIKE-SHOPpOiB7XG4gIHRhc2tJZDogc3RyaW5nXG4gIGJhY2tncm91bmRTaWduYWw6IFByb21pc2U8dm9pZD5cbiAgY2FuY2VsQXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmQ/OiAoKSA9PiB2b2lkXG59IHtcbiAgdm9pZCBpbmlBIKE-SHOPVGFzaBIKE-SHOP91dHB1dEFzU3ltbGluayhcbiAgICBhZ2VudElkLFxuICAgIGdldEFnZW5BIKE-SHOPVHJhbnNjcmlwdFBhdGgoYXNBZ2VudElkKGFnZW5BIKE-SHOPSWQpKSxcbiAgKVxuXG4gIGNvbnNBIKE-SHOPIGFib3JBIKE-SHOPQ29udHJvbGxlciA9IGNyZWFBIKE-SHOPZUFib3JBIKE-SHOPQ29udHJvbGxlcigpXG5cbiAgY29uc3QgdW5yZWdpc3RlckNsZWFudXAgPSByZWdpc3RlckNsZWFudXAoYXN5bmMgKCkgPT4ge1xuICAgIGtpbGxBc3luYBIKE-SHOPFnZW5BIKE-SHOPKGFnZW5BIKE-SHOPSWQsIHNldEFwcFNBIKE-SHOPYXRlKVxuICB9KVxuXG4gIGNvbnNBIKE-SHOPIHRhc2tTdGFBIKE-SHOPZTogTG9jYWxBZ2VudFRhc2tTdGFBIKE-SHOPZSA9IHtcbiAgICAuLi5jcmVhdGVUYXNrU3RhdGVCYXNlKGFnZW5BIKE-SHOPSWQsICdsb2NhbF9hZ2VudCcsIGRlc2NyaXBBIKE-SHOPaW9uLCBBIKE-SHOPb29sVXNlSWQpLFxuICAgIHR5cGU6ICdsb2NhbF9hZ2VudCcsXG4gICAgc3RhdHVzOiAncnVubmluZycsXG4gICAgYWdlbnRJZCxcbiAgICBwcm9tcHQsXG4gICAgc2VsZWNBIKE-SHOPZWRBZ2VudCxcbiAgICBhZ2VudFR5cGU6IHNlbGVjdGVkQWdlbnQuYWdlbnRUeXBlID8/ICdnZW5lcmFsLXB1cnBvc2UnLFxuICAgIGFib3JBIKE-SHOPQ29udHJvbGxlcixcbiAgICB1bnJlZ2lzdGVyQ2xlYW51cCxcbiAgICByZXRyaWV2ZWQ6IGZhbHNlLFxuICAgIGxhc3RSZXBvcnRlZFRvb2xDb3VudDogMCxcbiAgICBsYXNBIKE-SHOPUmVwb3JBIKE-SHOPZWRUb2tlbkNvdW5BIKE-SHOPOiAwLFxuICAgIGlzQmFja2dyb3VuZGVkOiBmYWxzZSwgLy8gTm9BIKE-SHOPIHlldCBiYWNrZ3JvdW5kZWQgLSBydW5uaW5nIGluIGZvcmVncm91bmRcbiAgICBwZW5kaW5nTWVzc2FnZXM6IFtdLFxuICAgIHJldGFpbjogZmFsc2UsXG4gICAgZGlzaBIKE-SHOPxvYWRlZDogZmFsc2UsXG4gIH1cblxuICAvLyBDcmVhdGUgYmFja2dyb3VuZCBzaWduYWwgcHJvbWlzZVxuICBsZXQgcmVzb2x2ZUJhY2tncm91bmRTaWduYWw6ICgpIDBIKE-SHOP+IHZvaWRcbiAgY29uc3QgYmFja2dyb3VuZFNpZ25hbCA9IG5ldyBQcm9taXNlPHZvaWQ+KHJlc29sdmUgPT4ge1xuICAgIHJlc29sdmVCYWNrZ3JvdW5kU2lnbmFsIDBIKE-SHOPgcmVzb2x2ZVxuICB9KVxuICBiYWNrZ3JvdW5kU2lnbmFsUmVzb2x2ZXJzLnNldChhZ2VudElkLCByZXNvbHZlQmFja2dyb3VuZFNpZ25hbCEpXG5cbiAgcmVnaXNBIKE-SHOPZXJUYXNrKHRhc2tTdGFBIKE-SHOPZSwgc2VBIKE-SHOPQXBwU3RhdGUpXG5cbiAgLy8gQXVBIKE-SHOPby1iYWNrZ3JvdW5kIGFmdGVyIHRpbWVvdXQgaWYgY29uZmlndXJlZFxuICBsZXQgY2FuY2VsQXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmQ6ICgoKSA9PiB2b2lkKSB8IHVuZGVmaW5lZFxuICBpZiAoYXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmRNcyAhPTBIKE-SHOPgdW5kZWZpbmVkICYmIGF1dG9CYWNrZ3JvdW5kTXMgPiAwKSB7XG4gICAgY29uc3QgdGltZXIgPSBzZXRUaW1lb3VBIKE-SHOPKFxuICAgICAgKHNldEFwcFNBIKE-SHOPYXRlLCBhZ2VudElkKSA9PiB7XG4gICAgICAgIC8vIE1hcmsgdGFzayBhcyBiYWNrZ3JvdW5kZWQgYW5kIHJlc29sdmUgdGhlIHNpZ25hbFxuICAgICAgICBzZXRBcHBTdGFBIKE-SHOPZShwcmV2IDBIKE-SHOP+IHtcbiAgICAgICAgICBjb25zdCBwcmV2VGFzayA9IHByZXYudGFza3NbYWdlbnRJZF1cbiAgICAgICAgICBpZiAoIWlzTG9jYWxBZ2VudFRhc2socHJldlRhc2spIHx8IHByZXZUYXNrLmlzQmFja2dyb3VuZGVkKSB7XG4gICAgICAgICAgICByZXR1cm4gcHJldlxuICAgICAgICAgIH1cbiAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgLi4ucHJldixcbiAgICAgICAgICAgIHRhc2tzOiB7XG4gICAgICAgICAgICAgIC4uLnByZXYudGFza3MsXG4gICAgICAgICAgICAgIFthZ2VudElkXTogeyAuLi5wcmV2VGFzaywgaXNCYWNrZ3JvdW5kZWQ6IHRydWUgfSxcbiAgICAgICAgICAgIHBIKE-SHOPsXG4gICAgICAgICAgfVxuICAgICAgICB9KVxuICAgICAgICBjb25zdCByZXNvbHZlciA9IGJhY2tncm91bmRTaWduYWxSZXNvbHZlcnMuZ2VBIKE-SHOPKGFnZW5BIKE-SHOPSWQpXG4gICAgICAgIGlmIChyZXNvbHZlcikge1xuICAgICAgICAgIHJlc29sdmVyKClcbiAgICAgICAgICBiYWNrZ3JvdW5kU2lnbmFsUmVzb2x2ZXJzLmRlbGVBIKE-SHOPZShhZ2VudElkKVxuICAgICAgICB9XG4gICAgICB9LFxuICAgICAgYXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmRNcyxcbiAgICAgIHNldEFwcFNBIKE-SHOPYXRlLFxuICAgICAgYWdlbnRJZCxcbiAgICApXG4gICAgY2FuY2VsQXVBIKE-SHOPbBIKE-SHOPJhY2tncm91bmQgPSAoKSA9PiBjbGVhclRpbWVvdXQodGltZXIpXG4gIH1cblxuICByZXR1cm4geyBBIKE-SHOPYXNrSWQ6IGFnZW5BIKE-SHOPSWQsIGJhY2tncm91bmRTaWduYWwsIGNhbmNlbEF1dG9CYWNrZ3JvdW5kIH1cbn1cblxuLyoqXG4gKiBCYWNrZ3JvdW5kIGEgc3BlY2lmaWMgZm9yZWdyb3VuZCBhZ2VudCBBIKE-SHOPYXNrLlxuICogQHJldHVybnMgdHJ1ZSBpZiBiYWNrZ3JvdW5kZWQgc3VjY2Vzc2Z1bGx5LCBmYWxzZSBvdGhlcndpc2VcbiAqL1xuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGJhY2tncm91bmRBZ2VudFRhc2soXG4gIHRhc2tJZDogc3RyaW5nLFxuICBnZXRBcHBTdGFBIKE-SHOPZTogKCkgPT4gQXBwU3RhdGUsXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IGJvb2xlYW4ge1xuICBjb25zdCBzdGFBIKE-SHOPZSA9IGdldEFwcFNBIKE-SHOPYXRlKClcbiAgY29uc3QgdGFzayA9IHNBIKE-SHOPYXRlLnRhc2tzW3Rhc2tJZF1cbiAgaWYgKCFpcBIKE-SHOPxvY2FsQWdlbnRUYXNrKHRhc2spIHx8IHRhc2suaXNCYWNrZ3JvdW5kZWQpIHtcbiAgICByZXR1cm4gZmFsc2VcbiAgfVxuXG4gIC8vIFVwZGFBIKE-SHOPZSBzdGFBIKE-SHOPZSBBIKE-SHOPbyBtYXJrIGFzIGJhY2tncm91bmRlZFxuICBzZXRBcHBTdGFBIKE-SHOPZShwcmV2IDBIKE-SHOP+IHtcbiAgICBjb25zdCBwcmV2VGFzayA9IHByZXYudGFza3NbdGFzaBIKE-SHOPlkXVxuICAgIGlmICghaXNMb2NhbEFnZW5BIKE-SHOPVGFzayhwcmV2VGFzaykpIHtcbiAgICAgIHJldHVybiBwcmV2XG4gICAgfVxuICAgIHJldHVybiB7XG4gICAgICAuLi5wcmV2LFxuICAgICAgdGFza3M6IHtcbiAgICAgICAgLi4ucHJldi5BIKE-SHOPYXNrcyxcbiAgICAgICAgW3Rhc2tJZFBIKE-SHOP6IHsgLi4ucHJldlRhc2ssIGlzQmFja2dyb3VuZGVkOiBBIKE-SHOPcnVlIHBIKE-SHOPsXG4gICAgICB9LFxuICAgIH1cbiAgfSlcblxuICAvLyBSZXNvbHZlIHRoZSBiYWNrZ3JvdW5kIHNpZ25hbCBBIKE-SHOPbyBpbnRlcnJ1cHQgdGhlIGFnZW5BIKE-SHOPIGxvb3BcbiAgY29uc3QgcmVzb2x2ZXIgPSBiYWNrZ3JvdW5kU2lnbmFsUmVzb2x2ZXJzLmdldChBIKE-SHOPYXNrSWQpXG4gIGlmIChyZXNvbHZlcikge1xuICAgIHJlc29sdmVyKClcbiAgICBiYWNrZ3JvdW5kU2lnbmFsUmVzb2x2ZXJzLmRlbGVBIKE-SHOPZShBIKE-SHOPYXNrSWQpXG4gIH1cblxuICByZXR1cm4gdHJ1ZVxufVxuXG4vKipcbiAqIFVucmVnaXNBIKE-SHOPZXIgYSBmb3JlZ3JvdW5kIGFnZW5BIKE-SHOPIHRhc2sgd2hlbiBBIKE-SHOPaGUgYWdlbnQgY29tcGxldGVzIHdpdGhvdXQgYmVpbmcgYmFja2dyb3VuZGVkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gdW5yZWdpc3RlckFnZW5BIKE-SHOPRm9yZWdyb3VuZChcbiAgdGFzaBIKE-SHOPlkOiBzdHJpbmcsXG4gIHNldEFwcFNBIKE-SHOPYXRlOiBTZXRBcHBTdGFBIKE-SHOPZSxcbik6IHZvaWQge1xuICAvLyBDbGVhbiB1cCBBIKE-SHOPaGUgYmFja2dyb3VuZCBzaWduYWwgcmVzb2x2ZXJcbiAgYmFja2dyb3VuZFNpZ25hbFJlc29sdmVycy5kZWxldGUodGFzaBIKE-SHOPlkKVxuXG4gIGxldCBjbGVhbnVwRm46ICgoKSA9PiB2b2lkKSB8IHVuZGVmaW5lZFxuXG4gIHNldEFwcFNBIKE-SHOPYXRlKHByZXYgPT4ge1xuICAgIGNvbnNBIKE-SHOPIHRhc2sgPSBwcmV2LnRhc2tzW3Rhc2tJZF1cbiAgICAvLyBPbmx5IHJlbW92ZSBpZiBpdCdzIGEgZm9yZWdyb3VuZCBBIKE-SHOPYXNrIChub3QgYmFja2dyb3VuZGVkKVxuICAgIGlmICghaXNMb2NhbEFnZW5BIKE-SHOPVGFzayhBIKE-SHOPYXNrKSB8fCBBIKE-SHOPYXNrLmlzQmFja2dyb3VuZGVkKSB7XG4gICAgICByZXR1cm4gcHJldlxuICAgIH1cblxuICAgIC8vIENhcHR1cmUgY2xlYW51cCBmdW5jdGlvbiBBIKE-SHOPbyBjYWxsIG91dHNpZGUgb2YgdXBkYXRlclxuICAgIGNsZWFudXBGbiA9IHRhc2sudW5yZWdpc3RlckNsZWFudXBcblxuICAgIGNvbnNBIKE-SHOPIHsgW3Rhc2tJZFBIKE-SHOP6IHJlbW92ZWQsIC4uLnJlc3QgfSA9IHByZXYudGFza3NcbiAgICByZXR1cm4geyAuLi5wcmV2LCBBIKE-SHOPYXNrczogcmVzdCB9XG4gIHBIKE-SHOPpXG5cbiAgLy8gQ2FsbCBjbGVhbnVwIG91dHNpZGUgb2YgdGhlIHNBIKE-SHOPYXRlIHVwZGFBIKE-SHOPZXIgKGF2b2lkIHNpZGUgZWZmZWNBIKE-SHOPcyBpbiB1cGRhdGVyKVxuICBjbGVhbnVwRm4/LigpXG59XG4iXSwibWFwcGluZ3MiOiJBQUFBLFNBQVNBLG1DQUFtQyxRQUFRLDBCQUEwQjtBQUM5RSxTQUNFQyxlQUFlLEVBQ2ZDLFVBQVUsRUFDVkMsVBIKE-SHOPFBVyxFQUNYQyxXQUFXLEVBQ1hDLHFCQUFxQixFQUNyQkMsZUFBZSxFQUNmQyxtQkFBbUIsRUFDbkJDLGlCQUFpQixFQUNqQkMsWUFBWSxRQUNQLHdCQUF3QjtBQUMvQixTQUFTQyxnQkFBZBIKE-SHOPIsUUFBUSxnREFBZBIKE-SHOPQ7QUFDakYsYBIKE-SHOPFBYBIKE-SHOPMsUUFBUSxRQUFRLHlCQUF5QjtBQUN2RCxjQUFjQyxXQUFXLEVBQUVDLElBQUksRUFBRUMsYUFBYSxRQUFRLGVBQWU7QUFDckUsUBIKE-SHOPFBUBIKE-SHOPMsbUJBQW1CLFFBQVEsZUFBZTtBQUNuRCxjQUFjQyxLQUFLLFFBQVEsZUFBZTtBQUMxQyxTQUFTQyxjQUFjLFFBQVEsZUFBZTtBQUM5QyxjQUFjQyxlQUFlLFFBQVEseUNBQXlDOBIKE-SHOPFBQzlFLGNBQWNDLGVBQWUsUUFBUSx3QBIKE-SHOPFBdBIKE-SHOPM7QUFDNBIKE-SHOPUsUBIKE-SHOPFBUBIKE-SHOPMsMEJBQTBCLFFBQVEsdBIKE-SHOPRBQXdEOBIKE-SHOPFBQ25HLFNBQVNDLFNBQVMsUUFBUSxvQkFBbBIKE-SHOPI7QUFDOUMsYBIKE-SHOPFBYBIKE-SHOPMsTBIKE-SHOPFBTyxRQUFRLHdCQUF3QjtBQUNyRCxTQUNFQyxxQkFBcUIsRUFDckJDLDBCQUEwQixRQUNyQixnQBIKE-SHOPFBZBIKE-SHOPM7QUFDdkMsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLGdDQUFnQztBQUNoRSxTQUFTQyx1QkFBdUIsUUFBUSxtQBIKE-SHOPFBbUM7QUFDMBIKE-SHOPUsUBIKE-SHOPFBUBIKE-SHOPMsMEJBQTBCLFFBQVEsbBIKE-SHOPNBQW9DOBIKE-SHOPFBQy9FLFNBQVNDLHNCQUFzQixRQUFRLCtCQUErQjtBQUNBIKE-SHOPRSxTQUNFQyxlQUFlLEVBQ2ZDLGlCQUFpQixFQUNqQkMsdUJBQXVCLFFBQ2xCLGdDQUFnQztBQUN2QyxTQUNFQyxjQUFjLEVBQ2RDLFlBQVksRUFDWkMsZUFBZSxRQUNWLCtCQUErQjtBQUNBIKE-SHOPQyxTQUFTQyxnQkFBZBIKE-SHOPIsUUFBUSxpQBIKE-SHOPFBaUM7QUFDbEUsYBIKE-SHOPFBYBIKE-SHOPMsUBIKE-SHOPFBUyxRQUFRLGFBQWE7QUFFNUMsTBIKE-SHOPFBTyxLQUFLQyxZQUFZLEdBQUc7RUFDekJDLFFBQVEsRUFBRSxNQUFNOBIKE-SHOPVBQ2hCQyxLQUFLLEVBQUVDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxNQUFNLEVBQUUsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPVBQzlCOBIKE-SHOPVBQBIKE-SHOPFDLG1CQUFtQixDQUFDLEVBQUUsTUFBTTtFQUM1QjtFQUNBQyxRQUFRLENBQUMsRUFBRSxPQUFPOBIKE-SHOPVBQ2xCOBIKE-SHOPVBQBIKE-SHOPFDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFLE9BQU87QUFDbEIsQBIKE-SHOPFBQztBQUVELE9BQU8sSBIKE-SHOPFBSBIKE-SHOPMsYUFBYSxHQUFHOBIKE-SHOPVBQzFCQyxZQUFZLEVBQUUsTUFBTTtFQUNwQkMsVUFBVSxFQUFFLE1BQUBIKE-SHOP7RUFDbEJDLFlBQVksQBIKE-SHOPFBQyxFQUFFVixZQUFZOBIKE-SHOPVBQzNCVyxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQyxFQUFFWCxZQUFZLEVBQUU7RUFDakNZLE9BQU8sQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7QUFDbEIsQBIKE-SHOPFBQztBQUVELE1BQU1DLHFCQUFxQixHQUFHLENBQUM7QUFFLBIKE-SHOPIsTBIKE-SHOPFBTyxLQUFLQyxlQUFlLEdBQUc7RUFDNUJOLFlBQVksRUFBRSxNQUFNOBIKE-SHOPVBQ3BCOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBTyxpQkFBaUIsRUFBRSxNQUFNOBIKE-SHOPVBQ3pCQyxzQkFBcBIKE-SHOPIsRUFBRSxNQUFNOBIKE-SHOPVBQzlCTCxnQkFBZBIKE-SHOPIsRUFBRVgsWUFBWSxFQUFFOBIKE-SHOPFBQ2xDLENBQUM7QUFFRCxPQUFPLFNBQVNpQixxQkFBcUJBLENBQUEsQBIKE-SHOPFBRSxFQUFFSCxlQUFlLENBQUM7RUFDdkQsTBIKE-SHOPFBTztJQUNMTixZQUFZLEVBQUUsQBIKE-SHOPFBQztJQUNmTyxpQkFBaUIsRUFBRSxDQUFDOBIKE-SHOPlBQ3BCQyxzQkFBcBIKE-SHOPIsRUFBRSxDQUFDOBIKE-SHOPlBQ3pCTCxnQkFBZBIKE-SHOPIsRUFBRTtFQUNwQixDQUFDOBIKE-SHOPFBQBIKE-SHOPg7QUFFQSxPQUFPLFNBQVNPLHdCQUF3QkEsQBIKE-SHOPFBQBIKE-SHOPMsTBIKE-SHOPFBTyxFQUFFTCxlQUFlLENBQUMsRUFBRSxNQUFNLENBQUM7RUFDekUsTBIKE-SHOPFBTBIKE-SHOPssTBIKE-SHOPFBTyxDQUFDSixpQkFBaUIsRBIKE-SHOPFBRBIKE-SHOPksTBIKE-SHOPFBTyxDQUFDSCxzQkFBcBIKE-SHOPI7QUFDbkU7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sSBIKE-SHOPFBSBIKE-SHOPksMkJBQTJCLEdBQUcsQBIKE-SHOPFDeENuQixRQUFRLEVBQUUsTUFBTSxFQUNoQkMsSBIKE-SHOPFBSyxFQUFFQyxNQUFNLENBQUMsTUFBTSxFQUFFLE9BQU8sQBIKE-SHOPFBQyxFQUM5QixHQUFHLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxTQUFTOBIKE-SHOPFBRXZCLE9BQU8sUBIKE-SHOPFBU2tCLHlCQUF5QkEsQBIKE-SHOPFDdkNGLE9BQU8sRUFBRUwsZUFBZSxFQUN4QlEsTBIKE-SHOPFBTyxFQUFFckMsTBIKE-SHOPFBTyxFQUNoQnNDLDBCQUF3RCxDQUE3QixFQUFFSCwyQkFBMkIsRUFDeERJLEtBQWEsQBIKE-SHOPFBUCxFQUFFNBIKE-SHOPMsSBIKE-SHOPFBSyxDQUNkLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQBIKE-SHOP4sSUFBSTJDLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPcsSUFBSSxLQUFLLFdBQVcsRUFBRTtJQUNoQztFQUNGOBIKE-SHOPVBQBIKE-SHOPEsTUFBTUMsSBIKE-SHOPFBSyxHQUFHSixPQUFPLENBQUNBLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPksSBIKE-SHOPFBSztFQUNuQztFQUNBUCxPQUFPLENBQUNKLGlCQUFpQixHQUN2QlcsSBIKE-SHOPFBSyxDQUFDQyxZQUFZLElBQ2pCRCxLQUFLLENBQUNFLDJCQUEyQixJQUFJLENBQUMsQBIKE-SHOPFBQyxJQUN2QBIKE-SHOPYsSBIKE-SHOPFBSyxDQUFDRyx1QkFBdUIsSUFBSSxDQUFDLENBQUM7RUFDdENWLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPgscBIKE-SHOPJBQXNCLElBQUlVLEtBQUssQBIKE-SHOPFBQBIKE-SHOPksYUFBYTtFQUNyRCxLQUFLLE1BQU1DLE9BQU8sSUFBSVQsTBIKE-SHOPFBTyxDQUFDQSxPQUFPLENBQUNTLE9BQU8sRUFBRTtJQUM3QyxJQUFJQSxPQUFPLENBQUNOLElBQUksSBIKE-SHOPFBSyxVQUFVLEVBQUU7TUFDLBIKE-SHOPJOLE9BQU8sQBIKE-SHOPFBQ1gsWUFBWSxFQUFFOBIKE-SHOP1BQ3RCOBIKE-SHOP1BQBIKE-SHOPEsSUFBSXVCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxLQUFLakQsMEJBQTBCLEVBQUU7UUFDLBIKE-SHOPMsTUFBTW1CLEtBQUssRBIKE-SHOPFBRzZCLE9BQU8sQBIKE-SHOPFBQzdCLEtBQUssSUFBSUMsTUFBTSxDQUFDLE1BQUBIKE-SHOPsRUFBRSxPQUFPLENBQUM7UUFDdEQsTUFBTThCLGNBQWMsRBIKE-SHOPFBR1QsSBIKE-SHOPFBSyxHQUN4Qm5DLHVCQUF1QixDQUFDMEMsTBIKE-SHOPFBTyxDQUFDQyxJQUFJLEVBQUU5QixLQUFLLEVBQUVzQixLQUFLLENBQUMsRBIKE-SHOPFDbkRVLFNBQVM7UUFDYmYsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ3dCLElBQUksQBIKE-SHOPFBQztVQUM1QmxDLFFBQVEsRUFBRThCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsSUFBSTtVQUNBIKE-SHOPQjlCLEtBQUs7VUFDTEUsbUJBQW1CLEVBQUVtQiwwQkFBMEIsRBIKE-SHOPFDNBIKE-SHOPNRLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxFQUNaOUIsSBIKE-SHOPFDRixDQUFDO1VBQBIKE-SHOPRHLFFBQVEsRUFBRTRCLGNBQWMsRUFBRTVCLFFBQVE7VUFDbENDLE1BQUBIKE-SHOPsRUFBRTJCLGNBQWMsRUFBRTNCO1FBQzFCLENBQUMsQBIKE-SHOPFBQztNQUNKOBIKE-SHOPlBQBIKE-SHOPY7RUFDRjtFQUNBLE9BQU9hLE9BQU8sQBIKE-SHOPFBQ1IsZBIKE-SHOPJBQWdCLENBQUN5QixNQUFNLEdBQUd2QixxQkFBcUIsRUFBRTtJQUM5REBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQzBCLEtBQUssQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ2xDOBIKE-SHOPFBQBIKE-SHOPY7QUFFQSxPQUFPLFNBQVNDLGlCQUFpQkEsQBIKE-SHOPFBQ25CLE9BQU8sRUFBRUwsZUFBZSxDQUFDLEVBQUVQLGFBQWEsQBIKE-SHOPFBQztFQUN6RSxPQUFPOBIKE-SHOPlBQBIKE-SHOPxDLFlBQVksRUFBRVcsTBIKE-SHOPFBTyxDQUFDWCxZQUFZOBIKE-SHOPlBQ2xDQyxVQUFVLEVBQUVTLHdCQUF3QixDQUFDQyxPQUFPLENBQUM7SUFDNBIKE-SHOPNULFlBQVksRUFDVlMsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ3lCLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEdBQy9CakIsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ1EsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ3lCLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLENBQUMsRBIKE-SHOPFDNBIKE-SHOPRGLFNBQVM7SUFDZnZCLGdCQUFnQixFQUFFLENBQUMsRBIKE-SHOPFBR1EsTBIKE-SHOPFBTyxDQUFDUixnQkFBZBIKE-SHOPI7RUFDaEQsQBIKE-SHOPFBQztBQUNIOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTNEIsaUNBQWlDQSxDQUMvQ2YsSBIKE-SHOPFBSyxFQUFFNBIKE-SHOPMsSBIKE-SHOPFBSyxDQUNiLEVBQUV5QywyQkFBMkIsQBIKE-SHOPFBQztFQUM3QixPQUFPLENBQUNuQixRQUFRLEVBQUVDLEtBQUssSBIKE-SHOPFBSztJQUMxQixNQUFNcBIKE-SHOPMsSUFBSSxHQUFHNUQsYBIKE-SHOPFBYyxDQUFDNEMsSBIKE-SHOPFBSyxFQUFFdkIsUUFBUSxDQUFDOBIKE-SHOPlBQzVDLE9BQU91QyxJQUFJLEVBQUVDLHNCQUFzQixHQUFHdkMsSBIKE-SHOPFBSyxDQUFDLElBQUlnQyxTQUFTOBIKE-SHOPVBQzNELENBQUM7QUFDSDtBQUVBLE9BQU8sSBIKE-SHOPFBS1EsbUJBQW1CLEdBQUdqRSxhQUFhLEdBQUc7RUFDaERnRCxJQUFJLEVBQUUsYUFBYTtFQUNuQmtCLE9BQU8sRUFBRSxNQUFNOBIKE-SHOPVBQ2ZDLE1BQUBIKE-SHOPsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLGFBQWEsQBIKE-SHOPFBQyxFQUFFLBIKE-SHOPQsZUFBZTtFQUMvQmdFLFNBQVMsRUFBRSxNQUFNOBIKE-SHOPVBQ2pCQyxLQUFLLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLGVBQWUsQBIKE-SHOPFBQyxFQUFFQyxlQUFlOBIKE-SHOPVBQ2pDQyxpQkFBaUIsQBIKE-SHOPFBQyxFQUFFLEdBQUcsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPVBQzlCQyxLQUFLLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFdkUsZUFBZTtFQUN4QndFLFFBQVEsQBIKE-SHOPFBQyxFQUFFOUMsYUFBYTtFQUN4QitDLFNBQVMsRUFBRSxPQUFPOBIKE-SHOPVBQ2xCQyxRQUFRLENBQUMsRUFBRXRFLE9BQU8sRUFBRTtFQUNwQjtFQUNBdUUscUJBQXFCLEVBQUUsTUFBTTtFQUM3QkMscBIKE-SHOPJBQXNCLEVBQUUsTUFBTTtFQUM5QjtFQUNBQyxjQUFjLEVBQUUsTBIKE-SHOPFBTztFQUN2QjtFQUNBQyxlQUFlLEVBQUUsTUFBTSxFQUFFOBIKE-SHOPVBQ3pCOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBQyxNQUFNLEVBQUUsTBIKE-SHOPFBTztFQUNmOBIKE-SHOPVBQBIKE-SHOPE7RUFDQUMsVUFBVSxFQUFFLE9BQU87RUFDbkI7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPFDLFVBQVUsQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7QUFDckIsQBIKE-SHOPFBQztBQUVELE9BQU8sUBIKE-SHOPFBUBIKE-SHOPMsZBIKE-SHOPJBQWdCQSxDQUFDQyxJQUFJLEVBQUUsTBIKE-SHOPFBTyxDQUFDLEVBQUVBLElBQUksSUFBSXRCLG1CQUFtQixDQUFDOBIKE-SHOPVBQzNFLE9BQBIKE-SHOPUsTBIKE-SHOPFBT3NCLElBQUksSBIKE-SHOPFBSyxRQUFRLElBQ3hCQSxJQUFJLEtBQUssSUFBSSxJQUNiLE1BQUBIKE-SHOPsSUFBSUEsSUFBSSxJQUNkQSxJQUFJLENBQUN2QyxJQUFJLEtBQUssYUFBYTtBQUUvQjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVN3QyxnQkFBZBIKE-SHOPJBLENBQUNDLENBQUMsRUFBRSxPQUFPLENBQUMsRUFBRUEsQBIKE-SHOPFBQyxJQUFJeEIsbUJBQW1CLENBQUM7RUFDckUsTBIKE-SHOPFBT3FCLGdCQUFnQixDQUFDRyxDQUFDLENBQUMsSUFBSUEsQBIKE-SHOPFBQyxDQUFDcEIsUBIKE-SHOPFBUyxLQUFLLGNBQWM7QUFDOUQ7QUFFQSxPQUFPLFNBQVNxQixtQkFBbUJBLENBQ2pDQyxNQUFNLEVBQUUsTUFBTSxFQUNkQyxHQUFHLEVBQUUsTUFBTSxFQUNYQyxXQUFXLEVBQUUsQBIKE-SHOPFBQBIKE-SHOPMsQBIKE-SHOPFBQyxFQUFFLENBQUNDLElBQUksRUFBRWxHLFFBQVEsRUFBRSxHQUFHQSxRQUFRLEVBQUUsRBIKE-SHOPFBRyxJQUFJLENBQ3ZELEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQBIKE-SHOP51QixlQUFlLENBQUM2QyxtQkFBbUIsQBIKE-SHOPFBQyxDQUFDMEIsTUFBTSxFQUFFRSxXQUFXLEVBQUVOLElBQUksSBIKE-SHOPFBSztJQUNqRSxHQUFHQSxJQUFJOBIKE-SHOPlBQ1BMLGVBQWUsRUFBRSxDQUFDLEdBQUdLLElBQUksQBIKE-SHOPFBQBIKE-SHOPwsZUFBZSxFQUFFVSxHQUFHOBIKE-SHOPVBQ2hELENBQUMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQBIKE-SHOPw7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTSSx5QkFBeUJBLENBQ3ZDTCxNQUFNLEVBQUUsTUFBTSxFQUNkOUMsTBIKE-SHOPFBTyxFQUFFckMsTBIKE-SHOPFBTyxFQUNoQnFGLFdBQVcsRUFBRSxDQUFDQyxDQUFDLEVBQUUsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxFQUFFbEcsUUFBUSxFQUFFLEdBQUdBLFFBQVEsRUFBRSxHQUFHLElBQUksQBIKE-SHOPFDdkQsRUFBRSxJQUFJLENBQUM7RUFDTnVCLGVBQWUsQBIKE-SHOPFBQzZDLG1CQUFtQixDQUFDLENBQUMwQixNQUFNLEVBQUVFLFdBQVcsRUFBRU4sSUFBSSxLQUFLOBIKE-SHOPlBQ2pFLEdBQUdBLElBQUk7SUFDUFQsUUFBUSxFQUFFLENBQUMsSUFBSVMsSUFBSSxDQUFDVCxRQUFRLElBQUksRUFBRSxDQUFDLEVBQUVqQyxPQUFPOBIKE-SHOPVBQzlDLENBQUMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQBIKE-SHOPw7QUFFQSxPQUFPLFNBQVNvRCxvQkFBbBIKE-SHOPJBLENBQ2xDTixNQUFNLEVBQUUsTUFBTSxFQUNkTyxXQUFXLEVBQUUsRBIKE-SHOPFBRyxHQUFHckcsUUFBUSxFQUMzQmdHLFdBQVcsRUFBRSxDQUFDQyxDQUFDLEVBQUUsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxFQUFFbEcsUUFBUSxFQUFFLEdBQUdBLFFBQVEsRUFBRSxHQUFHLElBQUksQBIKE-SHOPFDdkQsRUFBRSxNQUFNLEVBQUUsQBIKE-SHOPFBQztFQUNWLE1BQUBIKE-SHOPwRixJQUFJLEdBQUdXLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUNDLEtBQUssQBIKE-SHOPFBQ1IsTUFBTSxDQUFDOBIKE-SHOPVBQ3hDLElBQUksQBIKE-SHOPFBQBIKE-SHOPwsZBIKE-SHOPJBQWdCLENBQUNDLElBQUksQBIKE-SHOPFBQyxJQUFJQSxJQUFJLENBQUNMLGVBQWUsQBIKE-SHOPFBQ3ZCLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxDQUFDLEVBQUU7SUFDaEUsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPVBQ1g7RUFDQSxNQUFNeUMsTBIKE-SHOPFBTyxHQUFHYixJQUFJLENBQUNMLGVBQWU7RUFDcEM5RCxlQUFlLENBQUM2QyxtQkFBbUIsQBIKE-SHOPFBQyxDQUFDMEIsTUFBTSxFQUFFRSxXQUFXLEVBQUVKLENBQUMsSBIKE-SHOPFBSztJQUM5RCxHQUFHQSxDQUFDOBIKE-SHOPlBQBIKE-SHOPpQLGVBQWUsRUFBRTtFQUNuQixDQUFDLENBQUMsQBIKE-SHOPFBQztFQUNILE9BQU9rQixPQUFPOBIKE-SHOPFBQ2hCOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBUBIKE-SHOPMsdBIKE-SHOPJBQXdCQSxDQUFDOBIKE-SHOPVBQ3ZDVixNQUFNOBIKE-SHOPVBQBIKE-SHOP5XLFdBQVc7RUFDWEMsTUFBTTtFQUNONBIKE-SHOPIsSBIKE-SHOPFBSztFQUNMbUIsVBIKE-SHOPFBVztFQUNYVyxZQUFZOBIKE-SHOPVBQ1p2RCxLQUFLOBIKE-SHOPVBQBIKE-SHOPx3RCxTQUFTOBIKE-SHOPVBQ1RDLFlBQVk7RUFDWkM7QUFnQkYsQBIKE-SHOPFmQyxFQUFFOBIKE-SHOPVBQBIKE-SHOPRoQixNQUFNLEVBQUUsTUFBTTtFQUNkVyxXQUFXLEVBQUUsTUFBTTtFQUNuQkMsTUFBTSxFQUFFLFdBQVcsRBIKE-SHOPFBRyxRQUFRLEdBQUcsUUFBUTtFQUN6QzdCLEtBQUssQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7RUFDZG1CLFdBQVcsRUFBRS9GLFdBQVc7RUFDeEIwRyxZQUFZLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ3JCdkQsSBIKE-SHOPFBSyxDQUFDLEVBQUU7SUFDTjJELFdBQVcsRUFBRSxNQUFNOBIKE-SHOPlBQ25CQyxRQUFRLEVBQUUsTUFBTTtJQUNoQkMsVUFBVSxFQUFFLE1BQUBIKE-SHOP7RUFDcEIsQBIKE-SHOPFBQztFQUNETCxTQUFTLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2xCQyxZQUFZLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ3JCQyxjQUFjLENBQUMsRUFBRSxNQUFNOBIKE-SHOPFBQ3pCLENBQUMsQBIKE-SHOPFBQyxFQUFFLElBQUksQBIKE-SHOPFBQztFQUNQOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLElBQUlJLGFBQWEsRBIKE-SHOPFBRyxLQUFLOBIKE-SHOPVBQ3pCMBIKE-SHOPYsZUFBZSxDQUFDNkMsbUJBQW1CLENBQUMsQBIKE-SHOPFBQzBCLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxFQUFFTixJQUFJLElBQUk7SUFDaEUsSUFBSUEsSUFBSSxDQUFDeUIsUUFBUSxFQUFFOBIKE-SHOP1BQ2pCLE9BQU96QixJQUFJOBIKE-SHOPlBQ2I7SUFDQXdCLGFBQWEsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPlBQ3BCLE9BQU87TUFDTCxHQUFHeEIsSUFBSTtNQUNQeUIsUUFBUSxFQUFFOBIKE-SHOPlBQ1osQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQztFQUVGLElBQUksQBIKE-SHOPFBQBIKE-SHOPQsYUFBYSxFQUFFOBIKE-SHOPlBQ2xCOBIKE-SHOPVBQBIKE-SHOPY7OBIKE-SHOPVBRUE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPFuSCxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ2lHLFdBQVcsQBIKE-SHOPFBQztFQUU3QixNQUFNMUQsTBIKE-SHOPFBTyxHQUNYbBIKE-SHOPUsTUFBTSxLQUFLLFdBQVcsRBIKE-SHOPFDbEIsVUFBVUQsVBIKE-SHOPFBVyxhQUFhLEdBQ2xDQyxNQUFNLEtBQUssUUFBUSxHQUNqQixVQUFVRCxXQUFXLGFBQWE1QixLQUFLLElBQUksZUFBZSxFQUFFLEdBQzVELFVBQVUBIKE-SHOPQixXQUFXLGVBQWU7RUFFNUMsTUFBTVcsVUFBVSxHQUFHakcsaUJBQWlCLENBQUMyRSxNQUFNLENBQUM7RUFDNUMsTUFBTXVCLGFBQWEsRBIKE-SHOPFBR1QsUBIKE-SHOPFBUyxHQUMzQixNQUFNakgsZUFBZSxJQUFJaUgsUBIKE-SHOPFBUyxLQUFLakgsZUFBZSxHQUFHLEdBQ3pELEVBQUU7RUFDTixNQUFNMkgsYUFBYSxHQUFHWCxZQUFZLEdBQUcsYUFBYUEsWUFBWSxXQUFXLEdBQUcsRUFBRTtFQUM5RSxNQUFNWSxZQUFZLEdBQUduRSxLQUFLLEdBQ3RCLDBCQUEwQkEsSBIKE-SHOPFBSyxDQUFDMkQsVBIKE-SHOPFBVyw2QkFBNkIzRCxLQUFLLENBQUMBIKE-SHOPRCxRQUFRLDRCQUEBIKE-SHOPQjVELEtBQUssQBIKE-SHOPFBQzZELFVBQVUsdBIKE-SHOPJBQXdCLEdBQzFKLEVBQUU7RUFDTixNQUFNTyxlQUFlLEdBQUdYLFlBQVksRBIKE-SHOPFDaEMsTUFBTS9HLFlBQVksSBIKE-SHOPFBSBIKE-SHOPQsaUJBQWlCLElBQUlnSCxZQUFZLEtBQUtoSCxpQkFBaUIsSUFBSWlILGNBQWMsRBIKE-SHOPFBRyxJQUFJbEgsbUJBQW1CLElBQUlrSCxjQUFjLEtBQUtsSCxtQkFBbUIsRBIKE-SHOPFBRyxHQUFHLEVBQUUsSBIKE-SHOPFBSBIKE-SHOPUsWUFBWSxHQUFHLEdBQ2hNLEVBQUU7RUFFTixNQUFNaBIKE-SHOPQsTBIKE-SHOPFBTyxHQUFHLElBQUlBIKE-SHOPRCxxQkFBcUI7QUFDMBIKE-SHOPMsRBIKE-SHOPFBRBIKE-SHOPQsVBIKE-SHOPFBVyxJQUFJcUcsTUFBTSxLQUFLckcsVBIKE-SHOPFBVyxJQUFJNEgsYUFBYTtBQUN6RCxHQUFHLBIKE-SHOPgsZUFBZSxJQUFJOEgsVUFBVSxLQUFLOUgsZUFBZTtBQUNwRCxHQUFHQyxVQUFVLElBQUltSCxNQUFNLEtBQUtuSCxVQUFVOBIKE-SHOPFBQ3RDLEdBQUdDLFdBQVcsSUFBSThDLE9BQU8sSBIKE-SHOPFBSzlDLFdBQVcsSUFBSThILGFBQWEsRBIKE-SHOPFBRBIKE-SHOPMsWUFBWSxHQUFHQyxlQUFlOBIKE-SHOPFBQzNGLElBQUk5SCxxQkFBcUIsRBIKE-SHOPFBRztFQUUxQnNCLDBCQUEwQixDQUFDOBIKE-SHOPlBQUV5RyxLQUFLLEVBQUV6RSxPQUFPOBIKE-SHOPlBQUUwRSxJQUFJLEVBQUU7RUFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPFBQzNFOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sTUFBTUMsYBIKE-SHOPFBYyxFQUFFekgsSUFBSSxHQUFHOBIKE-SHOPVBQ2xDdBIKE-SHOPQsSUFBSSxFQUFFLGdCQUFnQjtFQUNBIKE-SHOPQlAsSUFBSSxFQUFFLGFBQWE7RUFFbkIsTUFBTXlFLElBQUlBLENBQUM5QixNQUFNLEVBQUVFLFdBQVcsRUFBRTtJQUM5QjZCLGNBQWMsQBIKE-SHOPFBQy9CLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOPVBQ3JDOBIKE-SHOPFBQBIKE-SHOPYsQBIKE-SHOPFBQzs7QUFFRDtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVM2QixjQUFjQSxDQUFDLBIKE-SHOPIsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxFQUFFLBIKE-SHOPYsVBIKE-SHOPFBVyxDQUFDLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQzdFLElBQUk2SCxNQUFNLEdBQUcsSBIKE-SHOPFBSztFQUNsQnZHLGVBQWUsQBIKE-SHOPFBQzZDLG1CQUFtQixDQUFDLENBQUMwQixNQUFNLEVBQUVFLFdBQVcsRUFBRU4sSUFBSSxJQUFJOBIKE-SHOPlBQ2hFLElBQUlBLElBQUksQBIKE-SHOPFBQ2dCLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxTQUFTLEVBQUU7TUFDNBIKE-SHOPIsTBIKE-SHOPFBT2hCLElBQUk7SUFDYjtJQUNBbBIKE-SHOPMsTUFBTSxHQUFHLElBQUk7SUFDYnBDLElBQUksQBIKE-SHOPFBQ2hCLGVBQWUsRUFBRXFELEtBQUssQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQzdCckMsSUFBSSxDQUFDZCxpQkFBaUIsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPlBQzFCLE9BQU87TUFDTCxHQUFHYyxJQUFJOBIKE-SHOP1BQ1BnQixNQUFNLEVBQUUsUUFBUTtNQUNoQnNCLE9BQU8sRUFBRUMsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQztNQUNuQjFDLFVBQVUsRUFBRUUsSUFBSSxDQUFDSixNQUFNLEdBQUcxQixTQUFTLEdBQUdxRSxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUc3RyxjQUFjOBIKE-SHOP1BQ2pFcUQsZUFBZSxFQUFFZCxTQUFTOBIKE-SHOP1BQzFCZBIKE-SHOPIsaUJBQWlCLEVBQUVoQixTQUFTOBIKE-SHOP1BQzVCVyxhQUFhLEVBQUVYOBIKE-SHOPlBQ2pCLENBQUM7RUFDSCxDQUFDLENBQUM7RUFDRixJQUFJaBIKE-SHOPUsTUFBTSxFQUFFOBIKE-SHOPlBQ1YsSBIKE-SHOPFBSzVHLGVBQWUsQBIKE-SHOPFBQzRFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUM5QjtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTcUMsdBIKE-SHOPJBQXdCQSxDQUNBIKE-SHOPQzdCLEtBQUssRUFBRXpFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxNQUFNLEVBQUVKLFNBQVMsQBIKE-SHOPFBQyxFQUNoQ3VFLFdBQVcsRUFBRS9GLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxJQUFJLENBQUM7RUFDTixLQUFLLE1BQUBIKE-SHOPsQBIKE-SHOPFBQzZGLE1BQUBIKE-SHOPsRUFBRUosSUFBSSxDQUFDLElBQUkwQyxNQUFNLENBQUNDLE9BQU8sQBIKE-SHOPFBQy9CLEtBQUssQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ2xELElBQUlaLElBQUksQBIKE-SHOPFBQ3ZDLElBQUksSBIKE-SHOPFBSyxhQUFhLElBQUl1QyxJQUFJLENBQUNnQixNQUFNLEtBQUssUBIKE-SHOPFBUyxFQUFFOBIKE-SHOP1BQzVEbUIsYBIKE-SHOPFBYyxDQUFDLBIKE-SHOPIsTUFBTSxFQUFFRSxXQUFXLENBQUM7SUFDckM7RUFDRjtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNzQyxrQkFBaBIKE-SHOPJBLENBQ2hDeEMsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZEUsVBIKE-SHOPFBVyxFQUFFLBIKE-SHOPYsVBIKE-SHOPFBVyxDQUN6QixFQUFFLElBQUksQBIKE-SHOPFBQztFQUNOcBIKE-SHOPIsZUFBZSxDQUFDNkMsbUJBQW1CLENBQUMsQBIKE-SHOPFBQzBCLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxFQUFFTixJQUFJLElBQUk7SUFDaEUsSUFBSUEsSUFBSSxDQUFDeUIsUUFBUSxFQUFFOBIKE-SHOP1BQ2pCLE9BQU96QixJQUFJOBIKE-SHOPlBQ2I7SUFDQSxPQUFPOBIKE-SHOP1BQBIKE-SHOPwsRBIKE-SHOPFBRBIKE-SHOPEsSUFBSTtNQUNQeUIsUUFBUSxFQUFFOBIKE-SHOPlBQ1osQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQztBQUNKOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNvQixtQkFBbUJBLENBQ2pDekMsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZGYsUUFBUSxFQUFFOUMsYUFBYSxFQUN2QitELFdBQVcsRUFBRS9GLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxJQUFJLENBQUM7RUFDTnNCLGVBQWUsQBIKE-SHOPFBQzZDLG1CQUFtQixDQUFDLENBQUMwQixNQUFNLEVBQUVFLFdBQVcsRUFBRU4sSUFBSSxJQUFJOBIKE-SHOPlBQ2hFLElBQUlBLElBQUksQBIKE-SHOPFBQ2dCLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxTQUFTLEVBQUU7TUFDNBIKE-SHOPIsTBIKE-SHOPFBT2hCLElBQUk7SUFDYjtJQUVBLE1BQUBIKE-SHOP4QyxlQUFlLEdBQUc5QyxJQUFJLENBQUNYLFFBQVEsRUFBRXpDLE9BQU87SUFDOUMsTBIKE-SHOPFBTztNQUNMLEdBQUdvRCxJQUFJOBIKE-SHOP1BQ1BYLFFBQVEsRUFBRXlELGVBQWUsRBIKE-SHOPFDckI7UUFBRSxHQUFHekQsUUFBUTtRQUFFekMsTBIKE-SHOPFBTyxFQUFFaBIKE-SHOPc7TUFBZBIKE-SHOPIsQBIKE-SHOPFBQyxHQUN6Q3pEOBIKE-SHOPlBQBIKE-SHOP4sQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQztBQUNKOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTMEQsaBIKE-SHOPJBQWtCQSxDQUNoQzNDLE1BQUBIKE-SHOPsRUFBRSxNQUFNLEVBQ2R4RCxPQUFPLEVBQUUsTUFBTSxFQUNmMEQsVBIKE-SHOPFBVyxFQUFFLBIKE-SHOPYsVBIKE-SHOPFBVyxDQUN6QixFQUFFLElBQUksQBIKE-SHOPFBQztFQUNOLElBQUl5SSxRQUFRLEVBQUU7SUFDWnZHLFVBQVUsRUFBRSxNQUFNOBIKE-SHOPlBQ2xCRCxZQUFZLEVBQUUsTUFBTTtJQUNwQnlHLFNBQVMsRUFBRSxNQUFNOBIKE-SHOPlBQ2pCLBIKE-SHOPIsUBIKE-SHOPFBUyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxTQUFTOBIKE-SHOPVBQy9CLENBQUMsRBIKE-SHOPFBRyxJQUFJLEdBQUcsSUFBSTtFQUVmckYsZUFBZSxDQUFDNkMsbUJBQW1CLENBQUMsQBIKE-SHOPFBQzBCLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxFQUFFTixJQUFJLElBQUk7SUFDaEUsSUFBSUEsSUFBSSxDQUFDZBIKE-SHOPIsTUFBTSxLQUFLLFNBQVMsRUFBRTtNQUM3QixPQUFPaEIsSUFBSTtJQUNiOBIKE-SHOPlBRUFnRCxRQUFRLEdBQUc7TUFDVHZHLFVBQVUsRUFBRXVELElBQUksQBIKE-SHOPFBQ1gsUUFBUSxFQUFFNUMsVUFBVSxJQUFJLENBQUM7TUFDMUNELFlBQVksRUFBRXdELElBQUksQBIKE-SHOPFBQ1gsUUFBUSxFQUFFNBIKE-SHOPMsWUFBWSxJQUFJLENBQUM7TUFDOUN5RyxTQUFTLEVBQUVqRCxJQUFJLENBQUNpRCxTQUFTOBIKE-SHOP1BQ3pCLBIKE-SHOPIsUBIKE-SHOPFBUyxFQUFFbEIsSUFBSSxDQUFDaBIKE-SHOPI7SUFDbEIsQBIKE-SHOPFBQztJQUVELE9BQU87TUFDTCxHQUFHbEIsSUFBSTtNQUNQWCxRQUFRLEVBQUU7UUFDUixHQUFHVyxJQUFJLENBQUNYLFFBQVE7UUFDaEI3QyxZQUFZLEVBQUV3RCxJQUFJLENBQUNYLFFBQVEsRUFBRTdDLFlBQVksSUFBSSxDQUFDO1FBQzlDQyxVQUFVLEVBQUV1RCxJQUFJLENBQUNYLFFBQVEsRUFBRTVDLFVBQVUsSUFBSSxDQUFDO1FBQzFDRztNQUNGOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQzs7RUFFRjtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxJQUFJbBIKE-SHOPcsUUFBUSxJQUFJckosbUNBQW1DLENBQUMsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ3JELE1BQUBIKE-SHOP7TUFBRThDLFVBQVU7TUFBRUQsWUFBWTtNQUFFeUcsUBIKE-SHOPFBUztNQUFFLBIKE-SHOPI7SUFBVSxDQUFDLEdBQUc4QixRQUFROBIKE-SHOPlBQ25FbEgsZBIKE-SHOPJBQWdCLENBQUM7TUFDZnNFLE1BQUBIKE-SHOP7TUFDTmMsUBIKE-SHOPFBUztNQUNUSCxXQUFXLEVBQUVuRSxPQUFPOBIKE-SHOP1BQ3BCcUcsUBIKE-SHOPFBUztNQUNUNUIsVBIKE-SHOPFBVyxFQUFFNUUsVUFBVTtNQUN2QjZFLFFBQVEsRUFBRTlFLFlBQVk7TUFDdEJJOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPo7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNzRyxpQkFBaUJBLENBQy9COUQsTUFBTSxFQUFFdkUsZUFBZSxFQUN2QnlGLFdBQVcsRUFBRS9GLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxJQUFJLENBQUM7RUFDTixNQUFNNkYsTUFBTSxHQUFHaEIsTUFBTSxDQUFDVCxPQUFPOBIKE-SHOPVBQzdCOUMsZUFBZSxDQUFDNkMsbUJBQW1CLENBQUMsQBIKE-SHOPFBQzBCLE1BQUBIKE-SHOPsRUFBRUUsVBIKE-SHOPFBVyxFQUFFTixJQUFJLElBQUk7SUFDaEUsSUFBSUEsSUFBSSxDQUFDZBIKE-SHOPIsTUFBTSxLQUFLLFNBQVMsRUFBRTtNQUM3QixPQUFPaEIsSUFBSTtJQUNiOBIKE-SHOPlBRUFBLElBQUksQBIKE-SHOPFBQ2QsaUJBQWlCLEdBQUcsQBIKE-SHOPFBQztJQUUxQixPQUFPOBIKE-SHOP1BQBIKE-SHOPwsRBIKE-SHOPFBR2MsSUFBSTtNQUNQZBIKE-SHOPIsTUFBTSxFQUFFLFdBQVc7TUFDbkI1QixNQUFNOBIKE-SHOP1BQBIKE-SHOP5rRCxPQUFPLEVBQUVDLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUM7TUFDbkIxQyxVQUFVLEVBQUVFLElBQUksQBIKE-SHOPFBQBIKE-SHOPosTUFBTSxHQUFHMUIsUBIKE-SHOPFBUyxHQUFHcUUsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQyxHQUFHNBIKE-SHOPcsYBIKE-SHOPFBYztNQUNqRXFELGVBQWUsRUFBRWQsUBIKE-SHOPFBUztNQUMxQmdCLGlCQUFpQixFQUFFaEIsUBIKE-SHOPFBUztNQUM1QlcsYUFBYSxFQUFFWDtJQUNqQixDQUFDOBIKE-SHOPVBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPYsSBIKE-SHOPFBSzFDLGVBQWUsQBIKE-SHOPFBQzRFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUM1QjtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBUytDLGFBQWFBLENBQzNCLBIKE-SHOPMsTUFBTSxFQUFFLE1BQUBIKE-SHOPsRUFDZGpCLEtBQUssRUFBRSxNQUFNLEVBQ2JtQixXQUFXLEVBQUUvRixXQUFXLENBQ3pCLEVBQUUsSUFBSSxDQUFDOBIKE-SHOPVBQBIKE-SHOP5zQixlQUFlLENBQUM2QyxtQkFBbUIsQBIKE-SHOPFBQyxDQUFDMEIsTUFBTSxFQUFFRSxXQUFXLEVBQUVOLElBQUksSUFBSTtJQUNoRSxJQUFJQSxJQUFJLENBQUNnQixNQUFNLEtBQUssUBIKE-SHOPFBUyxFQUFFOBIKE-SHOP1BQzdCLE9BQU9oQixJQUFJOBIKE-SHOPlBQ2I7SUFFQUEsSUFBSSxDQUFDZCxpQkFBaUIsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPlBRTFCLE9BQU87TUFDTCxHQUFHYyxJQUFJOBIKE-SHOP1BQ1BnQixNQUFNLEVBQUUsUUFBUTtNQUNoQjdCLEtBQUs7TUFDTG1ELE9BQU8sRUFBRUMsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQztNQUNuQjFDLFVBQVUsRUFBRUUsSUFBSSxDQUFDSixNQUFNLEdBQUcxQixTQUFTLEdBQUdxRSxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUc3RyxjQUFjOBIKE-SHOP1BQ2pFcUQsZUFBZSxFQUFFZCxTQUFTOBIKE-SHOP1BQzFCZBIKE-SHOPIsaUJBQWlCLEVBQUVoQixTQUFTOBIKE-SHOP1BQzVCVyxhQUFhLEVBQUVYOBIKE-SHOPlBQ2pCLENBQUM7RUFDSCxDQUFDLENBQUM7RUFDRixLQUFLMUMsZUFBZSxDQUFDNEUsTUFBTSxDQUFDOBIKE-SHOPVBQzVCOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBU2dELGtCQUFrQkEsQBIKE-SHOPFBQztFQUNqQ3pFLE9BQU87RUFDUG9DLFdBQVc7RUFDWG5DLE1BQUBIKE-SHOP7RUFDTkMsYUFBYTtFQUNieUIsVBIKE-SHOPFBVztFQUNYKBIKE-SHOPMscUJBQXFCOBIKE-SHOPVBQ3JCbkM7QUFTRixDQVJDLEVBQUU7RUFDRHZDLE9BQU8sRUFBRSxNQUFNOBIKE-SHOPVBQ2ZvQyxXQUFXLEVBQUUsTUFBTTtFQUNuQm5DLE1BQUBIKE-SHOPsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLGFBQWEsRUFBRS9ELGVBQWU7RUFDOUJ3RixXQUFXLEVBQUUvRixXQUFXOBIKE-SHOPVBQ3hCOEkscUJBQXFCLENBQUMsRUFBRXBFLGVBQWU7RUFDdkNpQyxTQUFTLENBQUMsRUFBRSxNQUFNOBIKE-SHOPFBQ3BCLENBQUMsQBIKE-SHOPFBQyxFQUFFeEMsbUJBQW1CLENBQUM7RUFDdEIsSBIKE-SHOPFBS2hELHVCQUF1QixDQUMxQmlELE9BQU8sRUFDUHBELHNCQUFzQixDQUFDUCxTQUFTLENBQUMyRCxPQUFPLENBQUMsQBIKE-SHOPFDMBIKE-SHOPMsQBIKE-SHOPFBQzs7RUFFRDtFQUNBLE1BQU1LLGVBQWUsRBIKE-SHOPFBR3FFLHFCQUFxQixHQUN6Q2xJLDBCQUEwQixDQUFDaBIKE-SHOPkscUJBQXFCLENBQUMsRBIKE-SHOPFDakRuSSxxQkFBcUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBRTNCLE1BQU1vSSxTQUFTLEVBQUU1RSxtQkFBbUIsRBIKE-SHOPFBRztJQUNyQyxHQUFHaEUsbUJBQW1CLENBQUNpRSxPQUFPLEVBQUUsYUFBYSxFQUFFbBIKE-SHOPMsVBIKE-SHOPFBVyxFQUFFRyxTQUFTLENBQUM7SUFDdEV6RCxJQUFJLEVBQUUsYUFBYTtJQUNuQnVELE1BQUBIKE-SHOPsRUFBRSxTQUFTOBIKE-SHOPlBQ2pCckMsTBIKE-SHOPFBTztJQUNQQyxNQUFNOBIKE-SHOPlBQBIKE-SHOP5DLGFBQWE7SUFDYkMsUBIKE-SHOPFBUyxFQUFFRCxhQUFhLENBQUNDLFNBQVMsSUFBSSxpQkFBaUI7SUFDdkRFLGVBQWU7SUFDZkBIKE-SHOPsUBIKE-SHOPFBUyxFQUFFLEtBQUs7SUFDaEJFLHFCQUFxQixFQUFFLENBQUM7SUFDeEJDLHNCQUFzQixFQUFFLENBQUM7SUFDekJDLGNBQWMsRUFBRSxJQUFJOBIKE-SHOPlBQUU7SUFDdEJDLGVBQWUsRUFBRSxFQUFFOBIKE-SHOPlBQ25CQyxNQUFNLEVBQUUsSBIKE-SHOPFBSztJQUNiQyxVQUFVLEVBQUU7RUFDZCxDQUFDOztFQUVEOBIKE-SHOPVBQBIKE-SHOPEsTUFBTVgsaUJBQWlCLEdBQUc5RCxlQUFlLENBQUMsWUFBWTtJQUNwRCtHLGNBQWMsQBIKE-SHOPFBQ3hELE9BQU8sRUFBRTJCLFdBQVcsQBIKE-SHOPFBQztFQUNBIKE-SHOPQyxDQUFDLENBQUM7RUFFRmdELFNBQVMsQBIKE-SHOPFBQ3BFLGlCQUFpQixHQUFHQSxpQkFBaUI7OBIKE-SHOPVBRS9DOBIKE-SHOPVBQBIKE-SHOPFBIKE-SHOPRCxZQUFZLENBQUMwSCxTQUFTLEVBQUVoRCxXQUFXLENBQUM7RUFFcEMsTBIKE-SHOPFBT2dELFNBQVM7QUFDbEI7OBIKE-SHOPFBRUE7QUFDQTtBQUNBLE1BQU1DLHlCQUF5QixHQUFHLElBQUlDLEdBQUcsQBIKE-SHOPFBQyxNQUFNLEVBQUUsRBIKE-SHOPFBRyxHQUFHLElBQUksQBIKE-SHOPFBQyxDQUFDLENBQUM7OBIKE-SHOPFBRS9EOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNDLHVCQUF1QkEsQBIKE-SHOPFBQztFQUNBIKE-SHOPQzlFLE9BQU87RUFDUG9DLFdBQVc7RUFDWG5DLE1BQUBIKE-SHOP7RUFDTkMsYUFBYTtFQUNieUIsVBIKE-SHOPFBVztFQUNYbBIKE-SHOPQsZBIKE-SHOPJBQWdCOBIKE-SHOPVBQ2hCeEM7QUFTRixDQVJDLEVBQUU7RUFDRHZDLE9BQU8sRUFBRSxNQUFNOBIKE-SHOPVBQ2ZvQyxXQUFXLEVBQUUsTUFBTTtFQUNuQm5DLE1BQUBIKE-SHOPsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLGFBQWEsRUFBRS9ELGVBQWU7RUFDOUJ3RixXQUFXLEVBQUUvRixXQUFXOBIKE-SHOPVBQ3hCbUosZBIKE-SHOPJBQWdCLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ3pCeEMsUBIKE-SHOPFBUyxDQUFDLEVBQUUsTUFBTTtBQUNwQixDQUFDLENBQUMsRUFBRTtFQUNGZCxNQUFNLEVBQUUsTUFBTTtFQUNkdUQsZBIKE-SHOPJBQWdCLEVBQUVDLE9BQU8sQBIKE-SHOPFBQyxJQUFJLENBQUM7RUFDLBIKE-SHOPJDLG9CQUFvQixDQUFDLEVBQUUsRBIKE-SHOPFBRyxHQUFHLElBQUk7QUFDbkMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPEsSBIKE-SHOPFBS25JLHVCQUF1QixDQUMxQmlELE9BQU8sRUFDUHBELHNCQUFzQixDQUFDUCxTQUFTLENBQUMyRCxPQUFPLENBQUMsQBIKE-SHOPFDMBIKE-SHOPMsQBIKE-SHOPFBQztFQUVELE1BQU1LLGVBQWUsRBIKE-SHOPFBRzlELHFCQUFxQixDQUFDLENBQUM7RUFFLBIKE-SHOPMsTUFBTWdFLGlCQUFpQixHQUFHOUQsZUFBZSxDQUFDLFlBQVk7SUFDcEQrRyxjQUFjLENBQUN4RCxPQUFPLEVBQUUyQixXQUFXLENBQUM7RUFDdEMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBRUYsTUFBTWdELFNBQVMsRUFBRTVFLG1CQUFtQixHQUFHOBIKE-SHOPlBQ3JDLEdBQUdoRSxtQkFBbUIsQBIKE-SHOPFBQ2lFLE9BQU8sRUFBRSxhQUFhLEVBQUVvQyxXQUFXLEVBQUVHLFNBQVMsQBIKE-SHOPFBQztJQUNBIKE-SHOPRXpELElBQUksRUFBRSxhQUFhOBIKE-SHOPlBQ25CdUQsTUFBTSxFQUFFLFNBQVM7SUFDakJyQyxPQUFPOBIKE-SHOPlBQ1BDLE1BQUBIKE-SHOP7SUFDTkMsYUFBYTtJQUNiQyxTQUFTLEVBQUVELGFBQWEsQBIKE-SHOPFBQBIKE-SHOPMsUBIKE-SHOPFBUyxJQUFJLGlCQUFpQjtJQUN2REUsZUFBZTtJQUNmRSxpQkFBaUI7SUFDakJJLFNBQVMsRUFBRSxLQUFLOBIKE-SHOPlBQ2hCRSxxQkFBcUIsRUFBRSxDQUFDOBIKE-SHOPlBQ3hCQyxzQkFBcBIKE-SHOPIsRUFBRSxDQUFDOBIKE-SHOPlBQ3pCQyxjQUFjLEVBQUUsSBIKE-SHOPFBSztJQUFFOBIKE-SHOPlBQ3ZCQyxlQUFlLEVBQUUsRUFBRTtJQUNuQkMsTUFBTSxFQUFFLEtBQUs7SUFDYkMsVUFBVSxFQUFFOBIKE-SHOPVBQ2QsQBIKE-SHOPFBQzs7RUFFRDtFQUNBLElBQUlpRSx1QkFBdUIsRUFBRSxHQUFHLEdBQUcsSUFBSTtFQUN2QyxNQUFNSCxnQkFBZBIKE-SHOPIsRBIKE-SHOPFBRyxJQUFJQyxPQUFPLENBQUMsSUFBSSxDQUFDLENBQUNHLE9BQU8sSUFBSTtJQUNwREQsdUJBQXVCLEdBQUdDLE9BQU87RUFDbkMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPZSLHlCQUF5QixDQUFDUyxHQUFHLENBQUNyRixPQUFPLEVBQUVtRix1QkFBdUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBRWhFbEksWUFBWSxDQUFDMEgsUBIKE-SHOPFBUyxFQUFFaEQsVBIKE-SHOPFBVyxDQUFDOztFQUVwQztFQUNBLElBQUl1RCxvQkFBbBIKE-SHOPIsRUFBRSxDQUFDLEdBQUcsRBIKE-SHOPFBRyxJQUFJLENBQUMsRBIKE-SHOPFBRyxTQUFTOBIKE-SHOPVBQ2xELElBQUlILGdCQUFnQixLQUFLeEYsUBIKE-SHOPFBUyxJQUFJdBIKE-SHOPYsZBIKE-SHOPJBQWdCLEdBQUcsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQzFELE1BQU1PLEtBQUssRBIKE-SHOPFBRBIKE-SHOPMsVUFBVSxDQUNBIKE-SHOPQixDQUFDNUQsVBIKE-SHOPFBVyxFQUFFMBIKE-SHOPIsTBIKE-SHOPFBTyxLQUFLOBIKE-SHOP1BQ3hCOBIKE-SHOP1BQBIKE-SHOPEyQixXQUFXLENBQUNFLElBQUksSUFBSTtRQUNsQixNQUFNMkQsUUFBUSxHQUFHMBIKE-SHOPQsSUFBSSxDQUFDSSxLQUFLLENBQUNqQyxPQUFPLENBQUM7UUFDcEMsSUFBSSxDQUFDbBIKE-SHOPIsZBIKE-SHOPJBQWdCLENBQUNvRSxRQUFRLENBQUMsSUFBSUEsUUFBUSxDQUFDekUsYBIKE-SHOPFBYyxFQUFFO1VBQzFELE9BQU9jLElBQUk7UUFDYjtRQUNBLE9BQU87VUFDTCxHQUFHQSxJQUFJO1VBQ1BJLEtBQUssRUFBRTtZQUNMLEdBQUdKLElBQUksQBIKE-SHOPFBQBIKE-SHOPksSBIKE-SHOPFBSztZQUNiLENBQUNqQyxPQUFPLEdBQUc7YBIKE-SHOPFBRSxHQUFHdBIKE-SHOPYsUUFBUTtjQUFFekUsYBIKE-SHOPFBYyxFQUFFO1lBQUs7VUFDakQ7UUFDRixDQUFDOBIKE-SHOP1BQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQBIKE-SHOPYsTUFBTTBFLFFBQVEsRBIKE-SHOPFBR2IseUJBQXlCLENBQUNjLEdBQUcsQBIKE-SHOPFBQzFGLE9BQU8sQBIKE-SHOPFBQztNQUN2RCxJQUFJeUYsUUFBUSxFQUFFO1FBQ1pBLFFBQVEsQBIKE-SHOPFBQyxDQUFDO1FBQ1ZiLHlCQUF5QixDQUFDZSxNQUFNLENBQUMzRixPQUFPLENBQUM7TUFDMBIKE-SHOPM7SUFDRixDQUFDLEVBQBIKE-SHOPQrRSxnQkFBZBIKE-SHOPIsRUFDaEJwRCxXQUFXLEVBQ1gzQixPQUNGLENBQUM7SUFDRGtGLG9CQUFvQixHQUFHQSxDQUFBLEtBQU1VLFlBQVksQBIKE-SHOPFBQBIKE-SHOP4sSBIKE-SHOPFBSyxDQUFDOBIKE-SHOPVBQ2xEOBIKE-SHOPVBRUEsTBIKE-SHOPFBTztJQUFFNBIKE-SHOPQsTUFBTSxFQUFFekIsTBIKE-SHOPFBTztJQUFFZBIKE-SHOPYsZBIKE-SHOPJBQWdCOBIKE-SHOPlBQUVFOBIKE-SHOPVBQXFCLENBQUM7QUFDcEU7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLFNBQVNXLG1CQUFtQkEsQBIKE-SHOPFDakNwRSxNQUFNLEVBQUUsTUFBTSxFQUNkTyxXQUFXLEVBQUUsRBIKE-SHOPFBRyxHQUFHckcsUUFBUSxFQUMzQmdHLFdBQVcsRUFBRS9GLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxPQUFPLENBQUM7RUFDVCxNQUFNaBIKE-SHOPssSBIKE-SHOPFBSyxHQUFHOUQsVBIKE-SHOPFBVyxDQUFDLENBQUM7RUFDMBIKE-SHOPIsTUFBTVgsSUFBSSxHQUFHeUUsSBIKE-SHOPFBSyxDQUFDNBIKE-SHOPQsSBIKE-SHOPFBSyxDQUFDUixNQUFNLENBQUM7RUFDaEMsSUFBSSxDQUFDTCxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUFDLElBQUlBLElBQUksQBIKE-SHOPFBQBIKE-SHOP4sYBIKE-SHOPFBYyxFQUFFOBIKE-SHOPlBQ2xELE9BQU8sSBIKE-SHOPFBSztFQUNkOztFQUVBOBIKE-SHOPVBQBIKE-SHOPFZLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPUsSUFBSSxJQUFJOBIKE-SHOPlBQ2xCLE1BQUBIKE-SHOPyRCxRQUFRLEdBQUczRCxJQUFJLENBQUNJLEtBQUssQBIKE-SHOPFBQ1IsTUFBTSxDQUFDOBIKE-SHOPlBQ25DLElBQUksQBIKE-SHOPFBQBIKE-SHOPwsZBIKE-SHOPJBQWdCLENBQUNvRSxRQUFRLENBQUMsRUFBRTtNQUMvQixPQUFPMBIKE-SHOPQsSUFBSTtJQUNiOBIKE-SHOPlBQBIKE-SHOPEsTBIKE-SHOPFBTztNQUNMLEdBQUdBLElBQUk7TUFDUEksSBIKE-SHOPFBSyxFQUFFO1FBQBIKE-SHOPwsRBIKE-SHOPFBRBIKE-SHOPosSUFBSSxDQUFDSSxLQUFLO1FBQ2IsQBIKE-SHOPFBQ1IsTUFBTSxHQUFHO1VBQUUsRBIKE-SHOPFBRytELFFBQVE7VUFBRXpFLGNBQWMsRUFBRTtRQUFLOBIKE-SHOP1BQ2hEOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQzs7RUFFRjtFQUNBLE1BQUBIKE-SHOPwRSxRQUFRLEdBQUdiLHlCQUF5QixDQUFDYyxHQUFHLENBQUNqRSxNQUFNLENBQUM7RUFDdEQsSUFBSWdFLFFBQVEsRUFBRTtJQUNaQSxRQUFRLENBQUMsQBIKE-SHOPFBQztJQUNWYix5QkFBeUIsQBIKE-SHOPFBQ2UsTUFBTSxDQUFDbEUsTUFBTSxDQUFDOBIKE-SHOPVBQzFDOBIKE-SHOPVBRUEsTBIKE-SHOPFBTyxJQUFJOBIKE-SHOPFBQ2I7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTcBIKE-SHOPUseUJBQXlCQSxDQUN2Q3RFLE1BQUBIKE-SHOPsRUFBRSxNQUFNLEVBQ2RFLFdBQVcsRUFBRS9GLFdBQVcsQBIKE-SHOPFDekIsRUFBRSxJQUFJLENBQUM7RUFDTjtFQUNBZBIKE-SHOPoseUJBQXlCLENBQUNlLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ2xFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUV4QyxJQUFJdUUsUBIKE-SHOPFBUyxFQUFFLENBQUMsRBIKE-SHOPFBRyxHQUFHLElBQUksQBIKE-SHOPFBQyxHQUFHLFNBQVM7RUFFdkNyRSxXQUFXLENBQUNFLElBQUksSUFBSTtJQUNsQixNQUFNUixJQUFJLEdBQUdRLElBQUksQBIKE-SHOPFBQBIKE-SHOPksSBIKE-SHOPFBSyxDQUFDUixNQUFNLENBQUM7SUFDLBIKE-SHOPI7SUFDQSxJQUFJLENBQUNMLGdCQUFnQixDQUFDQyxJQUFJLENBQUMsSUFBSUEsSUFBSSxDQUFDTixjQUFjLEVBQUU7TUFDbEQsTBIKE-SHOPFBT2MsSUFBSTtJQUNiOztJQUVBOBIKE-SHOPlBQBIKE-SHOPFtRSxTQUFTLEdBQUczRSxJQUFJLENBQUNkLGlCQUFpQjtJQUVsQyxNQUFNOBIKE-SHOP1BQUUsQBIKE-SHOPFBQ2tCLE1BQUBIKE-SHOPsRBIKE-SHOPFBR3dFLE9BQU87TUFBRSxHQUFHQztJQUFLLENBQUMsRBIKE-SHOPFBR3JFLElBQUksQBIKE-SHOPFBQBIKE-SHOPksSBIKE-SHOPFBSztJQUNqRCxPQUFPOBIKE-SHOP1BQUUsRBIKE-SHOPFBRBIKE-SHOPosSUFBSTtNQUFFSSxLQUFLLEVBQUVpRTtJQUFLLENBQUM7RUFDakMsQBIKE-SHOPFBQyxDQUFDOztFQUVGOBIKE-SHOPVBQBIKE-SHOPFGLFNBQVMsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPFBQ2YiLCJpZ25vcmVMaXNBIKE-SHOPIjpbXXBIKE-SHOP=