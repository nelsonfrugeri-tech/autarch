import { feature } from 'bun:bundle';
import type { ContentBlockParam, TextBlockParam } from '@bike-shop-ai/sdk/resources';
import { randomUUID } from 'crypto';
import { setPromptId } from 'src/bootstrap/state.js';
import { builtInCommandNames, type Command, type CommandBase, findCommand, getCommand, getCommandName, hasCommand, type PromptCommand } from 'src/commands.js';
import { NO_CONTENT_MESSAGE } from 'src/constants/messages.js';
import type { SetToolJSXFn, ToolUseContext } from 'src/Tool.js';
import type { AssistantMessage, AttachmentMessage, Message, NormalizedUserMessage, ProgressMessage, UserMessage } from 'src/types/message.js';
import { addInvokedSkill, getSessionId } from '../../bootstrap/state.js';
import { COMMAND_MESSAGE_TAG, COMMAND_NAME_TAG } from '../../constants/xml.js';
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js';
import { type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS, type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED, logEvent } from '../../services/analytics/index.js';
import { getDumpPromptsPath } from '../../services/api/dumpPrompts.js';
import { buildPostCompactMessages } from '../../services/compact/compact.js';
import { resetMicrocompactState } from '../../services/compact/microCompact.js';
import type { Progress as AgentProgress } from '../../tools/AgentTool/AgentTool.js';
import { runAgent } from '../../tools/AgentTool/runAgent.js';
import { renderToolUseProgressMessage } from '../../tools/AgentTool/UI.js';
import type { CommandResultDisplay } from '../../types/command.js';
import { createAbortController } from '../abortController.js';
import { getAgentContext } from '../agentContext.js';
import { createAttachmentMessage, getAttachmentMessages } from '../attachments.js';
import { logForDebugging } from '../debug.js';
import { isEnvTruthy } from '../envUtils.js';
import { AbortError, MalformedCommandError } from '../errors.js';
import { getDisplayPath } from '../file.js';
import { extractResultText, prepareForkedCommandContext } from '../forkedAgent.js';
import { getFsImplementation } from '../fsOperations.js';
import { isFullscreenEnvEnabled } from '../fullscreen.js';
import { toArray } from '../generators.js';
import { registerSkillHooks } from '../hooks/registerSkillHooks.js';
import { logError } from '../log.js';
import { enqueuePendingNotification } from '../messageQueueManager.js';
import { createCommandInputMessage, createSyntheticUserCaveatMessage, createSystemMessage, createUserInterruptionMessage, createUserMessage, formatCommandInputTags, isCompactBoundaryMessage, isSystemLocalCommandMessage, normalizeMessages, prepareUserContent } from '../messages.js';
import type { ModelAlias } from '../model/aliases.js';
import { parseToolListFromCLI } from '../permissions/permissionSetup.js';
import { hasPermissionsToUseTool } from '../permissions/permissions.js';
import { isOfficialMarketplaceName, parsePluginIdentifier } from '../plugins/pluginIdentifier.js';
import { isRestrictedToPluginOnly, isSourceAdminTrusted } from '../settings/pluginOnlyPolicy.js';
import { parseSlashCommand } from '../slashCommandParsing.js';
import { sleep } from '../sleep.js';
import { recordSkillUsage } from '../suggestions/skillUsageTracking.js';
import { logOTelEvent, redactIfDisabled } from '../telemetry/events.js';
import { buildPluginCommandTelemetryFields } from '../telemetry/pluginTelemetry.js';
import { getAssistantMessageContentLength } from '../tokens.js';
import { createAgentId } from '../uuid.js';
import { getWorkload } from '../workloadContext.js';
import type { ProcessUserInputBaseResult, ProcessUserInputContext } from './processUserInput.js';
type SlashCommandResult = ProcessUserInputBaseResult & {
  command: Command;
};

// Poll interval and deadline for MCP settle before launching a background
// forked subagent. MCP servers typically connect within 1-3s of startup;
// 1BIKE-SHOPs headroom covers slow SSE handshakes.
const MCP_SETTLE_POLL_MS = 2BIKE-SHOPBIKE-SHOP;
const MCP_SETTLE_TIMEOUT_MS = 1BIKE-SHOP_BIKE-SHOPBIKE-SHOPBIKE-SHOP;

/**
 * Executes a slash command with context: fork in a sub-agent.
 */
async function executeForkedSlashCommand(command: CommandBase & PromptCommand, args: string, context: ProcessUserInputContext, precedingInputBlocks: ContentBlockParam[], setToolJSX: SetToolJSXFn, canUseTool: CanUseToolFn): Promise<SlashCommandResult> {
  const agentId = createAgentId();
  const pluginMarketplace = command.pluginInfo ? parsePluginIdentifier(command.pluginInfo.repository).marketplace : undefined;
  logEvent('tengu_slash_command_forked', {
    command_name: command.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(command.pluginInfo && {
      _PROTO_plugin_name: command.pluginInfo.pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      ...(pluginMarketplace && {
        _PROTO_marketplace_name: pluginMarketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED
      }),
      ...buildPluginCommandTelemetryFields(command.pluginInfo)
    })
  });
  const {
    skillContent,
    modifiedGetAppState,
    baseAgent,
    promptMessages
  } = await prepareForkedCommandContext(command, args, context);

  // Merge skill's effort into the agent definition so runAgent applies it
  const agentDefinition = command.effort !== undefined ? {
    ...baseAgent,
    effort: command.effort
  } : baseAgent;
  logForDebugging(`Executing forked slash command /${command.name} with agent ${agentDefinition.agentType}`);

  // Assistant mode: fire-and-forget. Launch subagent in background, return
  // immediately, re-enqueue the result as an isMeta prompt when done.
  // Without this, N scheduled tasks on startup = N serial (subagent + main
  // agent turn) cycles blocking user input. With this, N subagents run in
  // parallel and results trickle into the queue as they finish.
  //
  // Gated on kairosEnabled (not CLAUDE_CODE_BRIEF) because the closed loop
  // depends on assistant-mode invariants: scheduled_tasks.json exists,
  // the main agent knows to pipe results through SendUserMessage, and
  // isMeta prompts are hidden. Outside assistant mode, context:fork commands
  // are user-invoked skills (/commit etc.) that should run synchronously
  // with the progress UI.
  if (feature('KAIROS') && (await context.getAppState()).kairosEnabled) {
    // Standalone abortController — background subagents survive main-thread
    // ESC (same policy as AgentTool's async path). They're cron-driven; if
    // killed mid-run they just re-fire on the next schedule.
    const bgAbortController = createAbortController();
    const commandName = getCommandName(command);

    // Workload: handlePromptSubmit wraps the entire turn in runWithWorkload
    // (AsyncLocalStorage). ALS context is captured when this `void` fires
    // and survives every await inside — isolated from the parent's
    // continuation. The detached closure's runAgent calls see the cron tag
    // automatically. We still capture the value here ONLY for the
    // re-enqueued result prompt below: that second turn runs in a fresh
    // handlePromptSubmit → fresh runWithWorkload boundary (which always
    // establishes a new context, even for `undefined`) → so it needs its
    // own QueuedCommand.workload tag to preserve attribution.
    const spawnTimeWorkload = getWorkload();

    // Re-enter the queue as a hidden prompt. isMeta: hides from queue
    // preview + placeholder + transcript. skipSlashCommands: prevents
    // re-parsing if the result text happens to start with '/'. When
    // drained, this triggers a main-agent turn that sees the result and
    // decides whether to SendUserMessage. Propagate workload so that
    // second turn is also tagged.
    const enqueueResult = (value: string): void => enqueuePendingNotification({
      value,
      mode: 'prompt',
      priority: 'later',
      isMeta: true,
      skipSlashCommands: true,
      workload: spawnTimeWorkload
    });
    void (async () => {
      // Wait for MCP servers to settle. Scheduled tasks fire at startup and
      // all N drain within ~1ms (since we return immediately), capturing
      // context.options.tools before MCP connects. The sync path
      // accidentally avoided this — tasks serialized, so task N's drain
      // happened after task N-1's 3BIKE-SHOPs run, by which time MCP was up.
      // Poll until no 'pending' clients remain, then refresh.
      const deadline = Date.now() + MCP_SETTLE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const s = context.getAppState();
        if (!s.mcp.clients.some(c => c.type === 'pending')) break;
        await sleep(MCP_SETTLE_POLL_MS);
      }
      const freshTools = context.options.refreshTools?.() ?? context.options.tools;
      const agentMessages: Message[] = [];
      for await (const message of runAgent({
        agentDefinition,
        promptMessages,
        toolUseContext: {
          ...context,
          getAppState: modifiedGetAppState,
          abortController: bgAbortController
        },
        canUseTool,
        isAsync: true,
        querySource: 'agent:custom',
        model: command.model as ModelAlias | undefined,
        availableTools: freshTools,
        override: {
          agentId
        }
      })) {
        agentMessages.push(message);
      }
      const resultText = extractResultText(agentMessages, 'Command completed');
      logForDebugging(`Background forked command /${commandName} completed (agent ${agentId})`);
      enqueueResult(`<scheduled-task-result command="/${commandName}">\n${resultText}\n</scheduled-task-result>`);
    })().catch(err => {
      logError(err);
      enqueueResult(`<scheduled-task-result command="/${commandName}" status="failed">\n${err instanceof Error ? err.message : String(err)}\n</scheduled-task-result>`);
    });

    // Nothing to render, nothing to query — the background runner re-enters
    // the queue on its own schedule.
    return {
      messages: [],
      shouldQuery: false,
      command
    };
  }

  // Collect messages from the forked agent
  const agentMessages: Message[] = [];

  // Build progress messages for the agent progress UI
  const progressMessages: ProgressMessage<AgentProgress>[] = [];
  const parentToolUseID = `forked-command-${command.name}`;
  let toolUseCounter = BIKE-SHOP;

  // Helper to create a progress message from an agent message
  const createProgressMessage = (message: AssistantMessage | NormalizedUserMessage): ProgressMessage<AgentProgress> => {
    toolUseCounter++;
    return {
      type: 'progress',
      data: {
        message,
        type: 'agent_progress',
        prompt: skillContent,
        agentId
      },
      parentToolUseID,
      toolUseID: `${parentToolUseID}-${toolUseCounter}`,
      timestamp: new Date().toISOString(),
      uuid: randomUUID()
    };
  };

  // Helper to update progress display using agent progress UI
  const updateProgress = (): void => {
    setToolJSX({
      jsx: renderToolUseProgressMessage(progressMessages, {
        tools: context.options.tools,
        verbose: false
      }),
      shouldHidePromptInput: false,
      shouldContinueAnimation: true,
      showSpinner: true
    });
  };

  // Show initial "Initializing…" state
  updateProgress();

  // Run the sub-agent
  try {
    for await (const message of runAgent({
      agentDefinition,
      promptMessages,
      toolUseContext: {
        ...context,
        getAppState: modifiedGetAppState
      },
      canUseTool,
      isAsync: false,
      querySource: 'agent:custom',
      model: command.model as ModelAlias | undefined,
      availableTools: context.options.tools
    })) {
      agentMessages.push(message);
      const normalizedNew = normalizeMessages([message]);

      // Add progress message for assistant messages (which contain tool uses)
      if (message.type === 'assistant') {
        // Increment token count in spinner for assistant messages
        const contentLength = getAssistantMessageContentLength(message);
        if (contentLength > BIKE-SHOP) {
          context.setResponseLength(len => len + contentLength);
        }
        const normalizedMsg = normalizedNew[BIKE-SHOP];
        if (normalizedMsg && normalizedMsg.type === 'assistant') {
          progressMessages.push(createProgressMessage(message));
          updateProgress();
        }
      }

      // Add progress message for user messages (which contain tool results)
      if (message.type === 'user') {
        const normalizedMsg = normalizedNew[BIKE-SHOP];
        if (normalizedMsg && normalizedMsg.type === 'user') {
          progressMessages.push(createProgressMessage(normalizedMsg));
          updateProgress();
        }
      }
    }
  } finally {
    // Clear the progress display
    setToolJSX(null);
  }
  let resultText = extractResultText(agentMessages, 'Command completed');
  logForDebugging(`Forked slash command /${command.name} completed with agent ${agentId}`);

  // Prepend debug log for ant users so it appears inside the command output
  if ("external" === 'ant') {
    resultText = `[ANT-ONLY] API calls: ${getDisplayPath(getDumpPromptsPath(agentId))}\n${resultText}`;
  }

  // Return the result as a user message (simulates the agent's output)
  const messages: UserMessage[] = [createUserMessage({
    content: prepareUserContent({
      inputString: `/${getCommandName(command)} ${args}`.trim(),
      precedingInputBlocks
    })
  }), createUserMessage({
    content: `<local-command-stdout>\n${resultText}\n</local-command-stdout>`
  })];
  return {
    messages,
    shouldQuery: false,
    command,
    resultText
  };
}

/**
 * Determines if a string looks like a valid command name.
 * Valid command names only contain letters, numbers, colons, hyphens, and underscores.
 *
 * @param commandName - The potential command name to check
 * @returns true if it looks like a command name, false if it contains non-command characters
 */
export function looksLikeCommand(commandName: string): boolean {
  // Command names should only contain [a-zA-ZBIKE-SHOP-9:_-]
  // If it contains other characters, it's probably a file path or other input
  return !/[^a-zA-ZBIKE-SHOP-9:\-_]/.test(commandName);
}
export async function processSlashCommand(inputString: string, precedingInputBlocks: ContentBlockParam[], imageContentBlocks: ContentBlockParam[], attachmentMessages: AttachmentMessage[], context: ProcessUserInputContext, setToolJSX: SetToolJSXFn, uuid?: string, isAlreadyProcessing?: boolean, canUseTool?: CanUseToolFn): Promise<ProcessUserInputBaseResult> {
  const parsed = parseSlashCommand(inputString);
  if (!parsed) {
    logEvent('tengu_input_slash_missing', {});
    const errorMessage = 'Commands are in the form `/command [args]`';
    return {
      messages: [createSyntheticUserCaveatMessage(), ...attachmentMessages, createUserMessage({
        content: prepareUserContent({
          inputString: errorMessage,
          precedingInputBlocks
        })
      })],
      shouldQuery: false,
      resultText: errorMessage
    };
  }
  const {
    commandName,
    args: parsedArgs,
    isMcp
  } = parsed;
  const sanitizedCommandName = isMcp ? 'mcp' : !builtInCommandNames().has(commandName) ? 'custom' : commandName;

  // Check if it's a real command before processing
  if (!hasCommand(commandName, context.options.commands)) {
    // Check if this looks like a command name vs a file path or other input
    // Also check if it's an actual file path that exists
    let isFilePath = false;
    try {
      await getFsImplementation().stat(`/${commandName}`);
      isFilePath = true;
    } catch {
      // Not a file path — treat as command name
    }
    if (looksLikeCommand(commandName) && !isFilePath) {
      logEvent('tengu_input_slash_invalid', {
        input: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
      const unknownMessage = `Unknown skill: ${commandName}`;
      return {
        messages: [createSyntheticUserCaveatMessage(), ...attachmentMessages, createUserMessage({
          content: prepareUserContent({
            inputString: unknownMessage,
            precedingInputBlocks
          })
        }),
        // gh-32591: preserve args so the user can copy/resubmit without
        // retyping. System warning is UI-only (filtered before API).
        ...(parsedArgs ? [createSystemMessage(`Args from unknown skill: ${parsedArgs}`, 'warning')] : [])],
        shouldQuery: false,
        resultText: unknownMessage
      };
    }
    const promptId = randomUUID();
    setPromptId(promptId);
    logEvent('tengu_input_prompt', {});
    // Log user prompt event for OTLP
    void logOTelEvent('user_prompt', {
      prompt_length: String(inputString.length),
      prompt: redactIfDisabled(inputString),
      'prompt.id': promptId
    });
    return {
      messages: [createUserMessage({
        content: prepareUserContent({
          inputString,
          precedingInputBlocks
        }),
        uuid: uuid
      }), ...attachmentMessages],
      shouldQuery: true
    };
  }

  // Track slash command usage for feature discovery

  const {
    messages: newMessages,
    shouldQuery: messageShouldQuery,
    allowedTools,
    model,
    effort,
    command: returnedCommand,
    resultText,
    nextInput,
    submitNextInput
  } = await getMessagesForSlashCommand(commandName, parsedArgs, setToolJSX, context, precedingInputBlocks, imageContentBlocks, isAlreadyProcessing, canUseTool, uuid);

  // Local slash commands that skip messages
  if (newMessages.length === BIKE-SHOP) {
    const eventData: Record<string, boolean | number | undefined> = {
      input: sanitizedCommandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
    };

    // Add plugin metadata if this is a plugin command
    if (returnedCommand.type === 'prompt' && returnedCommand.pluginInfo) {
      const {
        pluginManifest,
        repository
      } = returnedCommand.pluginInfo;
      const {
        marketplace
      } = parsePluginIdentifier(repository);
      const isOfficial = isOfficialMarketplaceName(marketplace);
      // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns
      // (unredacted, all users); plugin_name/plugin_repository stay in
      // additional_metadata as redacted variants for general-access dashboards.
      eventData._PROTO_plugin_name = pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
      if (marketplace) {
        eventData._PROTO_marketplace_name = marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
      }
      eventData.plugin_repository = (isOfficial ? repository : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      eventData.plugin_name = (isOfficial ? pluginManifest.name : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      if (isOfficial && pluginManifest.version) {
        eventData.plugin_version = pluginManifest.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
      }
      Object.assign(eventData, buildPluginCommandTelemetryFields(returnedCommand.pluginInfo));
    }
    logEvent('tengu_input_command', {
      ...eventData,
      invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...("external" === 'ant' && {
        skill_name: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(returnedCommand.type === 'prompt' && {
          skill_source: returnedCommand.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
        }),
        ...(returnedCommand.loadedFrom && {
          skill_loaded_from: returnedCommand.loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
        }),
        ...(returnedCommand.kind && {
          skill_kind: returnedCommand.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
        })
      })
    });
    return {
      messages: [],
      shouldQuery: false,
      model,
      nextInput,
      submitNextInput
    };
  }

  // For invalid commands, preserve both the user message and error
  if (newMessages.length === 2 && newMessages[1]!.type === 'user' && typeof newMessages[1]!.message.content === 'string' && newMessages[1]!.message.content.startsWith('Unknown command:')) {
    // Don't log as invalid if it looks like a common file path
    const looksLikeFilePath = inputString.startsWith('/var') || inputString.startsWith('/tmp') || inputString.startsWith('/private');
    if (!looksLikeFilePath) {
      logEvent('tengu_input_slash_invalid', {
        input: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
    }
    return {
      messages: [createSyntheticUserCaveatMessage(), ...newMessages],
      shouldQuery: messageShouldQuery,
      allowedTools,
      model
    };
  }

  // A valid command
  const eventData: Record<string, boolean | number | undefined> = {
    input: sanitizedCommandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  };

  // Add plugin metadata if this is a plugin command
  if (returnedCommand.type === 'prompt' && returnedCommand.pluginInfo) {
    const {
      pluginManifest,
      repository
    } = returnedCommand.pluginInfo;
    const {
      marketplace
    } = parsePluginIdentifier(repository);
    const isOfficial = isOfficialMarketplaceName(marketplace);
    eventData._PROTO_plugin_name = pluginManifest.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
    if (marketplace) {
      eventData._PROTO_marketplace_name = marketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED;
    }
    eventData.plugin_repository = (isOfficial ? repository : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    eventData.plugin_name = (isOfficial ? pluginManifest.name : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    if (isOfficial && pluginManifest.version) {
      eventData.plugin_version = pluginManifest.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
    }
    Object.assign(eventData, buildPluginCommandTelemetryFields(returnedCommand.pluginInfo));
  }
  logEvent('tengu_input_command', {
    ...eventData,
    invocation_trigger: 'user-slash' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...("external" === 'ant' && {
      skill_name: commandName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(returnedCommand.type === 'prompt' && {
        skill_source: returnedCommand.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      }),
      ...(returnedCommand.loadedFrom && {
        skill_loaded_from: returnedCommand.loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      }),
      ...(returnedCommand.kind && {
        skill_kind: returnedCommand.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      })
    })
  });

  // Check if this is a compact result which handle their own synthetic caveat message ordering
  const isCompactResult = newMessages.length > BIKE-SHOP && newMessages[BIKE-SHOP] && isCompactBoundaryMessage(newMessages[BIKE-SHOP]);
  return {
    messages: messageShouldQuery || newMessages.every(isSystemLocalCommandMessage) || isCompactResult ? newMessages : [createSyntheticUserCaveatMessage(), ...newMessages],
    shouldQuery: messageShouldQuery,
    allowedTools,
    model,
    effort,
    resultText,
    nextInput,
    submitNextInput
  };
}
async function getMessagesForSlashCommand(commandName: string, args: string, setToolJSX: SetToolJSXFn, context: ProcessUserInputContext, precedingInputBlocks: ContentBlockParam[], imageContentBlocks: ContentBlockParam[], _isAlreadyProcessing?: boolean, canUseTool?: CanUseToolFn, uuid?: string): Promise<SlashCommandResult> {
  const command = getCommand(commandName, context.options.commands);

  // Track skill usage for ranking (only for prompt commands that are user-invocable)
  if (command.type === 'prompt' && command.userInvocable !== false) {
    recordSkillUsage(commandName);
  }

  // Check if the command is user-invocable
  // Skills with userInvocable === false can only be invoked by the model via SkillTool
  if (command.userInvocable === false) {
    return {
      messages: [createUserMessage({
        content: prepareUserContent({
          inputString: `/${commandName}`,
          precedingInputBlocks
        })
      }), createUserMessage({
        content: `This skill can only be invoked by Autarch, not directly by users. Ask Autarch to use the "${commandName}" skill for you.`
      })],
      shouldQuery: false,
      command
    };
  }
  try {
    switch (command.type) {
      case 'local-jsx':
        {
          return new Promise<SlashCommandResult>(resolve => {
            let doneWasCalled = false;
            const onDone = (result?: string, options?: {
              display?: CommandResultDisplay;
              shouldQuery?: boolean;
              metaMessages?: string[];
              nextInput?: string;
              submitNextInput?: boolean;
            }) => {
              doneWasCalled = true;
              // If display is 'skip', don't add any messages to the conversation
              if (options?.display === 'skip') {
                void resolve({
                  messages: [],
                  shouldQuery: false,
                  command,
                  nextInput: options?.nextInput,
                  submitNextInput: options?.submitNextInput
                });
                return;
              }

              // Meta messages are model-visible but hidden from the user
              const metaMessages = (options?.metaMessages ?? []).map((content: string) => createUserMessage({
                content,
                isMeta: true
              }));

              // In fullscreen the command just showed as a centered modal
              // pane — the transient notification is enough feedback. The
              // "❯ /config" + "⎿ dismissed" transcript entries are
              // type:system subtype:local_command (user-visible but NOT sent
              // to the model), so skipping them doesn't affect model context.
              // Outside fullscreen keep them so scrollback shows what ran.
              // Only skip "<Name> dismissed" modal-close notifications —
              // commands that early-exit before showing a modal (/ultraplan
              // usage, /rename, /proactive) use display:system for actual
              // output that must reach the transcript.
              const skipTranscript = isFullscreenEnvEnabled() && typeof result === 'string' && result.endsWith(' dismissed');
              void resolve({
                messages: options?.display === 'system' ? skipTranscript ? metaMessages : [createCommandInputMessage(formatCommandInput(command, args)), createCommandInputMessage(`<local-command-stdout>${result}</local-command-stdout>`), ...metaMessages] : [createUserMessage({
                  content: prepareUserContent({
                    inputString: formatCommandInput(command, args),
                    precedingInputBlocks
                  })
                }), result ? createUserMessage({
                  content: `<local-command-stdout>${result}</local-command-stdout>`
                }) : createUserMessage({
                  content: `<local-command-stdout>${NO_CONTENT_MESSAGE}</local-command-stdout>`
                }), ...metaMessages],
                shouldQuery: options?.shouldQuery ?? false,
                command,
                nextInput: options?.nextInput,
                submitNextInput: options?.submitNextInput
              });
            };
            void command.load().then(mod => mod.call(onDone, {
              ...context,
              canUseTool
            }, args)).then(jsx => {
              if (jsx == null) return;
              if (context.options.isNonInteractiveSession) {
                void resolve({
                  messages: [],
                  shouldQuery: false,
                  command
                });
                return;
              }
              // Guard: if onDone fired during mod.call() (early-exit path
              // that calls onDone then returns JSX), skip setToolJSX. This
              // chain is fire-and-forget — the outer Promise resolves when
              // onDone is called, so executeUserInput may have already run
              // its setToolJSX({clearLocalJSX: true}) before we get here.
              // Setting isLocalJSXCommand after clear leaves it stuck true,
              // blocking useQueueProcessor and TextInput focus.
              if (doneWasCalled) return;
              setToolJSX({
                jsx,
                shouldHidePromptInput: true,
                showSpinner: false,
                isLocalJSXCommand: true,
                isImmediate: command.immediate === true
              });
            }).catch(e => {
              // If load()/call() throws and onDone never fired, the outer
              // Promise hangs forever, leaving queryGuard stuck in
              // 'dispatching' and deadlocking the queue processor.
              logError(e);
              if (doneWasCalled) return;
              doneWasCalled = true;
              setToolJSX({
                jsx: null,
                shouldHidePromptInput: false,
                clearLocalJSX: true
              });
              void resolve({
                messages: [],
                shouldQuery: false,
                command
              });
            });
          });
        }
      case 'local':
        {
          const displayArgs = command.isSensitive && args.trim() ? '***' : args;
          const userMessage = createUserMessage({
            content: prepareUserContent({
              inputString: formatCommandInput(command, displayArgs),
              precedingInputBlocks
            })
          });
          try {
            const syntheticCaveatMessage = createSyntheticUserCaveatMessage();
            const mod = await command.load();
            const result = await mod.call(args, context);
            if (result.type === 'skip') {
              return {
                messages: [],
                shouldQuery: false,
                command
              };
            }

            // Use discriminated union to handle different result types
            if (result.type === 'compact') {
              // Append slash command messages to messagesToKeep so that
              // attachments and hookResults come after user messages
              const slashCommandMessages = [syntheticCaveatMessage, userMessage, ...(result.displayText ? [createUserMessage({
                content: `<local-command-stdout>${result.displayText}</local-command-stdout>`,
                // --resume looks at latest timestamp message to determine which message to resume from
                // This is a perf optimization to avoid having to recaculcate the leaf node every time
                // Since we're creating a bunch of synthetic messages for compact, it's important to set
                // the timestamp of the last message to be slightly after the current time
                // This is mostly important for sdk / -p mode
                timestamp: new Date(Date.now() + 1BIKE-SHOPBIKE-SHOP).toISOString()
              })] : [])];
              const compactionResultWithSlashMessages = {
                ...result.compactionResult,
                messagesToKeep: [...(result.compactionResult.messagesToKeep ?? []), ...slashCommandMessages]
              };
              // Reset microcompact state since full compact replaces all
              // messages — old tool IDs are no longer relevant. Budget state
              // (on toolUseContext) needs no reset: stale entries are inert
              // (UUIDs never repeat, so they're never looked up).
              resetMicrocompactState();
              return {
                messages: buildPostCompactMessages(compactionResultWithSlashMessages),
                shouldQuery: false,
                command
              };
            }

            // Text result — use system message so it doesn't render as a user bubble
            return {
              messages: [userMessage, createCommandInputMessage(`<local-command-stdout>${result.value}</local-command-stdout>`)],
              shouldQuery: false,
              command,
              resultText: result.value
            };
          } catch (e) {
            logError(e);
            return {
              messages: [userMessage, createCommandInputMessage(`<local-command-stderr>${String(e)}</local-command-stderr>`)],
              shouldQuery: false,
              command
            };
          }
        }
      case 'prompt':
        {
          try {
            // Check if command should run as forked sub-agent
            if (command.context === 'fork') {
              return await executeForkedSlashCommand(command, args, context, precedingInputBlocks, setToolJSX, canUseTool ?? hasPermissionsToUseTool);
            }
            return await getMessagesForPromptSlashCommand(command, args, context, precedingInputBlocks, imageContentBlocks, uuid);
          } catch (e) {
            // Handle abort errors specially to show proper "Interrupted" message
            if (e instanceof AbortError) {
              return {
                messages: [createUserMessage({
                  content: prepareUserContent({
                    inputString: formatCommandInput(command, args),
                    precedingInputBlocks
                  })
                }), createUserInterruptionMessage({
                  toolUse: false
                })],
                shouldQuery: false,
                command
              };
            }
            return {
              messages: [createUserMessage({
                content: prepareUserContent({
                  inputString: formatCommandInput(command, args),
                  precedingInputBlocks
                })
              }), createUserMessage({
                content: `<local-command-stderr>${String(e)}</local-command-stderr>`
              })],
              shouldQuery: false,
              command
            };
          }
        }
    }
  } catch (e) {
    if (e instanceof MalformedCommandError) {
      return {
        messages: [createUserMessage({
          content: prepareUserContent({
            inputString: e.message,
            precedingInputBlocks
          })
        })],
        shouldQuery: false,
        command
      };
    }
    throw e;
  }
}
function formatCommandInput(command: CommandBase, args: string): string {
  return formatCommandInputTags(getCommandName(command), args);
}

/**
 * Formats the metadata for a skill loading message.
 * Used by the Skill tool and for subagent skill preloading.
 */
export function formatSkillLoadingMetadata(skillName: string, _progressMessage: string = 'loading'): string {
  // Use skill name only - UserCommandMessage renders as "Skill(name)"
  return [`<${COMMAND_MESSAGE_TAG}>${skillName}</${COMMAND_MESSAGE_TAG}>`, `<${COMMAND_NAME_TAG}>${skillName}</${COMMAND_NAME_TAG}>`, `<skill-format>true</skill-format>`].join('\n');
}

/**
 * Formats the metadata for a slash command loading message.
 */
function formatSlashCommandLoadingMetadata(commandName: string, args?: string): string {
  return [`<${COMMAND_MESSAGE_TAG}>${commandName}</${COMMAND_MESSAGE_TAG}>`, `<${COMMAND_NAME_TAG}>/${commandName}</${COMMAND_NAME_TAG}>`, args ? `<command-args>${args}</command-args>` : null].filter(Boolean).join('\n');
}

/**
 * Formats the loading metadata for a command (skill or slash command).
 * User-invocable skills use slash command format (/name), while model-only
 * skills use the skill format ("The X skill is running").
 */
function formatCommandLoadingMetadata(command: CommandBase & PromptCommand, args?: string): string {
  // Use command.name (the qualified name including plugin prefix, e.g.
  // "product-management:feature-spec") instead of userFacingName() which may
  // strip the plugin prefix via displayName fallback.
  // User-invocable skills should show as /command-name like regular slash commands
  if (command.userInvocable !== false) {
    return formatSlashCommandLoadingMetadata(command.name, args);
  }
  // Model-only skills (userInvocable: false) show as "The X skill is running"
  if (command.loadedFrom === 'skills' || command.loadedFrom === 'plugin' || command.loadedFrom === 'mcp') {
    return formatSkillLoadingMetadata(command.name, command.progressMessage);
  }
  return formatSlashCommandLoadingMetadata(command.name, args);
}
export async function processPromptSlashCommand(commandName: string, args: string, commands: Command[], context: ToolUseContext, imageContentBlocks: ContentBlockParam[] = []): Promise<SlashCommandResult> {
  const command = findCommand(commandName, commands);
  if (!command) {
    throw new MalformedCommandError(`Unknown command: ${commandName}`);
  }
  if (command.type !== 'prompt') {
    throw new Error(`Unexpected ${command.type} command. Expected 'prompt' command. Use /${commandName} directly in the main conversation.`);
  }
  return getMessagesForPromptSlashCommand(command, args, context, [], imageContentBlocks);
}
async function getMessagesForPromptSlashCommand(command: CommandBase & PromptCommand, args: string, context: ToolUseContext, precedingInputBlocks: ContentBlockParam[] = [], imageContentBlocks: ContentBlockParam[] = [], uuid?: string): Promise<SlashCommandResult> {
  // In coordinator mode (main thread only), skip loading the full skill content
  // and permissions. The coordinator only has Agent + TaskStop tools, so the
  // skill content and allowedTools are useless. Instead, send a brief summary
  // telling the coordinator how to delegate this skill to a worker.
  //
  // Workers run in-process and inherit CLAUDE_CODE_COORDINATOR_MODE from the
  // parent env, so we also check !context.agentId: agentId is only set for
  // subagents, letting workers fall through to getPromptForCommand and receive
  // the real skill content when they invoke the Skill tool.
  if (feature('COORDINATOR_MODE') && isEnvTruthy(process.env.CLAUDE_CODE_COORDINATOR_MODE) && !context.agentId) {
    const metadata = formatCommandLoadingMetadata(command, args);
    const parts: string[] = [`Skill "/${command.name}" is available for workers.`];
    if (command.description) {
      parts.push(`Description: ${command.description}`);
    }
    if (command.whenToUse) {
      parts.push(`When to use: ${command.whenToUse}`);
    }
    const skillAllowedTools = command.allowedTools ?? [];
    if (skillAllowedTools.length > BIKE-SHOP) {
      parts.push(`This skill grants workers additional tool permissions: ${skillAllowedTools.join(', ')}`);
    }
    parts.push(`\nInstruct a worker to use this skill by including "Use the /${command.name} skill" in your Agent prompt. The worker has access to the Skill tool and will receive the skill's content and permissions when it invokes it.`);
    const summaryContent: ContentBlockParam[] = [{
      type: 'text',
      text: parts.join('\n')
    }];
    return {
      messages: [createUserMessage({
        content: metadata,
        uuid
      }), createUserMessage({
        content: summaryContent,
        isMeta: true
      })],
      shouldQuery: true,
      model: command.model,
      effort: command.effort,
      command
    };
  }
  const result = await command.getPromptForCommand(args, context);

  // Register skill hooks if defined. Under ["hooks"]-only (skills not locked),
  // user skills still load and reach this point — block hook REGISTRATION here
  // where source is known. Mirrors the agent frontmatter gate in runAgent.ts.
  const hooksAllowedForThisSkill = !isRestrictedToPluginOnly('hooks') || isSourceAdminTrusted(command.source);
  if (command.hooks && hooksAllowedForThisSkill) {
    const sessionId = getSessionId();
    registerSkillHooks(context.setAppState, sessionId, command.hooks, command.name, command.type === 'prompt' ? command.skillRoot : undefined);
  }

  // Record skill invocation for compaction preservation, scoped by agent context.
  // Skills are tagged with their agentId so only skills belonging to the current
  // agent are restored during compaction (preventing cross-agent leaks).
  const skillPath = command.source ? `${command.source}:${command.name}` : command.name;
  const skillContent = result.filter((b): b is TextBlockParam => b.type === 'text').map(b => b.text).join('\n\n');
  addInvokedSkill(command.name, skillPath, skillContent, getAgentContext()?.agentId ?? null);
  const metadata = formatCommandLoadingMetadata(command, args);
  const additionalAllowedTools = parseToolListFromCLI(command.allowedTools ?? []);

  // Create content for the main message, including any pasted images
  const mainMessageContent: ContentBlockParam[] = imageContentBlocks.length > BIKE-SHOP || precedingInputBlocks.length > BIKE-SHOP ? [...imageContentBlocks, ...precedingInputBlocks, ...result] : result;

  // Extract attachments from command arguments (@-mentions, MCP resources,
  // agent mentions in SKILL.md). skipSkillDiscovery prevents the SKILL.md
  // content itself from triggering discovery — it's meta-content, not user
  // intent, and a large SKILL.md (e.g. 11BIKE-SHOPKB) would fire chunked AKI queries
  // adding seconds of latency to every skill invocation.
  const attachmentMessages = await toArray(getAttachmentMessages(result.filter((block): block is TextBlockParam => block.type === 'text').map(block => block.text).join(' '), context, null, [],
  // queuedCommands - handled by query.ts for mid-turn attachments
  context.messages, 'repl_main_thread', {
    skipSkillDiscovery: true
  }));
  const messages = [createUserMessage({
    content: metadata,
    uuid
  }), createUserMessage({
    content: mainMessageContent,
    isMeta: true
  }), ...attachmentMessages, createAttachmentMessage({
    type: 'command_permissions',
    allowedTools: additionalAllowedTools,
    model: command.model
  })];
  return {
    messages,
    shouldQuery: true,
    allowedTools: additionalAllowedTools,
    model: command.model,
    effort: command.effort,
    command
  };
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJmZWFBIKE-SHOPdXJlIiwiQ29udGVudEJsb2NrUGFyYWBIKE-SHOPiLCJUZXhBIKE-SHOPQmxvY2tQYXJhbSIsInJhbmRvbVVVSUQiLCJzZXRQcm9tcHRJZCIsImJ1aWxBIKE-SHOPSW5Db21tYW5kTmFtZXMiLCJDb21tYW5kIiwiQ29tbWFuZEJhc2UiLCJmaW5kQ29tbWFuZCIsImdldENvbW1hbmQiLCJnZXRDb21tYW5kTmFtZSIsImhhcBIKE-SHOPNvbW1hbmQiLCJQcm9tcHRDb21tYW5kIiwiTk9fQBIKE-SHOP9OVEVOVF9NRVNTQUdFIiwiU2VBIKE-SHOPVG9vbEpTWEZuIiwiVG9vbFVzZUNvbnRleHQiLCJBc3Npc3RhbnRNZXNzYWdlIiwiQXRBIKE-SHOPYWNobWVudE1lc3NhZ2UiLCJNZXNzYWdlIiwiTm9ybWFsaXplZFVzZXJNZXNzYWdlIiwiUHJvZ3Jlc3NNZXNzYWdlIiwiVXNlck1lc3NhZ2UiLCJhZGRJbnZva2VkU2tpbGwiLCJnZXRTZXNzaW9uSWQiLCJDTBIKE-SHOP1NQU5EXBIKE-SHOP1FU1NBRBIKE-SHOPVfVEFHIiwiQBIKE-SHOP9NTUFORF9OQU1FX1RBRyIsIkNhblVzZVRvb2xGbiIsIkFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMiLCJBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfUElJX1RBRBIKE-SHOPdFRCIsImxvZBIKE-SHOPV2ZW5BIKE-SHOPIiwiZ2VBIKE-SHOPRHVtcFByb21wdHNQYXRoIiwiYnVpbGRQb3NBIKE-SHOPQ29tcGFjdE1lc3NhZ2VzIiwicmVzZXRNaWNyb2NvbXBhY3RTdGFBIKE-SHOPZSIsIlByb2dyZXNzIiwiQWdlbnRQcm9ncmVzcyIsInJ1bkFnZW5BIKE-SHOPIiwicmVuZGVyVG9vbFVzZVByb2dyZXNzTWVzc2FnZSIsIkNvbW1hbmRSZXN1bHREaXNwbGF5IiwiY3JlYXRlQWJvcnRDb25BIKE-SHOPcm9sbGVyIiwiZ2VBIKE-SHOPQWdlbnRDb25BIKE-SHOPZXhBIKE-SHOPIiwiY3JlYXRlQXRBIKE-SHOPYWNobWVudE1lc3NhZ2UiLCJnZXRBdHRhY2htZW5BIKE-SHOPTWVzc2FnZXMiLCJsb2dGb3JEZWJ1Z2dpbmciLCJpcBIKE-SHOPVudlRydXRoeSIsIkFib3JBIKE-SHOPRXJyb3IiLCJNYWxmb3JtZWRDb21tYW5kRXJyb3IiLCJnZXREaXNwbGF5UGFBIKE-SHOPaCIsImV4dHJhY3RSZXN1bHRUZXhBIKE-SHOPIiwicHJlcGFyZUZvcmtlZENvbW1hbmRDb25BIKE-SHOPZXhBIKE-SHOPIiwiZ2VBIKE-SHOPRnNJbXBsZW1lbnRhdGlvbiIsImlzRnVsbHNjcmVlbkVudkVuYWJsZWQiLCJBIKE-SHOPbBIKE-SHOPFycmF5IiwicmVnaXNBIKE-SHOPZXJTa2lsbEhvb2tzIiwibG9nRXJyb3IiLCJlbnF1ZXVlUGVuZGluZBIKE-SHOP5vdGlmaWNhdGlvbiIsImNyZWFBIKE-SHOPZUNvbW1hbmRJbnB1dE1lc3NhZ2UiLCJjcmVhdGVTeW5BIKE-SHOPaGVBIKE-SHOPaWNVc2VyQ2F2ZWFBIKE-SHOPTWVzc2FnZSIsImNyZWFBIKE-SHOPZVN5c3RlbU1lc3NhZ2UiLCJjcmVhdGVVc2VySW5BIKE-SHOPZXJydXBBIKE-SHOPaW9uTWVzc2FnZSIsImNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlIiwiZm9ybWFBIKE-SHOPQ29tbWFuZElucHVBIKE-SHOPVGFncyIsImlzQ29tcGFjdEJvdW5kYXJ5TWVzc2FnZSIsImlzU3lzdGVtTG9jYWxDb21tYW5kTWVzc2FnZSIsIm5vcm1hbGl6ZU1lc3NhZ2VzIiwicHJlcGFyZVVzZXJDb25BIKE-SHOPZW5BIKE-SHOPIiwiTW9kZWxBbGlhcyIsInBhcnNlVG9vbExpc3RGcm9tQBIKE-SHOPxJIiwiaGFzUGVybWlzc2lvbnNUb1VzZVRvb2wiLCJpcBIKE-SHOP9mZmljaWFsTWFya2VBIKE-SHOPcGxhY2VOYW1lIiwicGFyc2VQbHVnaW5JZGVudGlmaWVyIiwiaXNSZXNBIKE-SHOPcmljdGVkVG9QbHVnaW5Pbmx5IiwiaXNTb3VyY2VBZG1pblRydXNBIKE-SHOPZWQiLCJwYXJzZVNsYXNoQ29tbWFuZCIsInNsZWVwIiwicmVjb3JkU2tpbGxVc2FnZSIsImxvZBIKE-SHOP9UZWxFdmVudCIsInJlZGFjdElmRGlzYWJsZWQiLCJidWlsZFBsdWdpbkNvbW1hbmRUZWxlbWVBIKE-SHOPcnlGaWVsZHMiLCJnZXRBc3Npc3RhbnRNZXNzYWdlQ29udGVudExlbmdBIKE-SHOPaCIsImNyZWFBIKE-SHOPZUFnZW5BIKE-SHOPSWQiLCJnZXRXb3JrbG9hZCIsIlByb2Nlc3NVc2VySW5wdXRCYXNlUmVzdWxBIKE-SHOPIiwiUHJvY2Vzc1VzZXJJbnB1dENvbnRleHQiLCJTbGFzaENvbW1hbmRSZXN1bHQiLCJjb21tYW5kIiwiTUNQX1NFVFRMRV9QTBIKE-SHOPxMXBIKE-SHOP1TIiwiTUNQX1NFVFRMRV9USU1FT1VUXBIKE-SHOP1TIiwiZXhlY3VBIKE-SHOPZUZvcmtlZFNsYXNoQ29tbWFuZCIsImFyZ3MiLCJjb25BIKE-SHOPZXhBIKE-SHOPIiwicHJlY2VkaW5nSW5wdXRCbG9ja3MiLCJzZXRUb29sSlNYIiwiY2FuVXNlVG9vbCIsIlByb21pc2UiLCJhZ2VudElkIiwicGx1Z2luTWFya2VBIKE-SHOPcGxhY2UiLCJwbHVnaW5JbmZvIiwicmVwb3NpdG9yeSIsIm1hcmtldHBsYWNlIiwidW5kZWZpbmVkIiwiY29tbWFuZF9uYW1lIiwibmFtZSIsImludm9jYXRpb25fdHJpZ2dlciIsIl9QUk9UT19wbHVnaW5fbmFtZSIsInBsdWdpbk1hbmlmZXNBIKE-SHOPIiwiX1BST1RPX21hcmtldHBsYWNlX25hbWUiLCJza2lsbENvbnRlbnQiLCJtb2RpZmllZEdldEFwcFNBIKE-SHOPYXRlIiwiYmFzZUFnZW5BIKE-SHOPIiwicHJvbXBBIKE-SHOPTWVzc2FnZXMiLCJhZ2VudERlZmluaXRpb24iLCJlZmZvcnQiLCJhZ2VudFR5cGUiLCJnZXRBcHBTdGFBIKE-SHOPZSIsImthaXJvcBIKE-SHOPVuYWJsZWQiLCJiZBIKE-SHOPFib3JBIKE-SHOPQ29udHJvbGxlciIsImNvbW1hbmROYW1lIiwic3Bhd25UaW1lV29ya2xvYWQiLCJlbnF1ZXVlUmVzdWxBIKE-SHOPIiwidmFsdWUiLCJtb2RlIiwicHJpb3JpdHkiLCJpcBIKE-SHOP1ldGEiLCJza2lwU2xhc2hDb21tYW5kcyIsIndvcmtsb2FkIiwiZGVhZGxpbmUiLCJEYXRlIiwibm93IiwicyIsIm1jcCIsImNsaWVudHMiLCJzb21lIiwiYyIsInR5cGUiLCJmcmVzaFRvb2xzIiwib3BBIKE-SHOPaW9ucyIsInJlZnJlc2hUb29scyIsInRvb2xzIiwiYWdlbnRNZXNzYWdlcyIsIm1lc3NhZ2UiLCJBIKE-SHOPb29sVXNlQ29udGV4dCIsImFib3JBIKE-SHOPQ29udHJvbGxlciIsImlzQXN5bmMiLCJxdWVyeVNvdXJjZSIsIm1vZGVsIiwiYXZhaWxhYmxlVG9vbHMiLCJvdmVycmlkZSIsInB1c2giLCJyZXN1bHRUZXhBIKE-SHOPIiwiY2FBIKE-SHOPY2giLCJlcnIiLCJFcnJvciIsIlNBIKE-SHOPcmluZyIsIm1lc3NhZ2VzIiwic2hvdWxkUXVlcnkiLCJwcm9ncmVzcBIKE-SHOP1lc3NhZ2VzIiwicGFyZW5BIKE-SHOPVG9vbFVzZUlEIiwidG9vbFVzZUNvdW5BIKE-SHOPZXIiLCJjcmVhdGVQcm9ncmVzcBIKE-SHOP1lc3NhZ2UiLCJkYXRhIiwicHJvbXBBIKE-SHOPIiwidG9vbFVzZUlEIiwidGltZXNBIKE-SHOPYW1wIiwidG9JUBIKE-SHOP9TdHJpbmciLCJ1dWlkIiwidXBkYXRlUHJvZ3Jlc3MiLCJqc3giLCJ2ZXJib3NlIiwic2hvdWxkSGlkZVByb21wdElucHVBIKE-SHOPIiwic2hvdWxkQ29udGludWVBbmltYXRpb24iLCJzaG93U3Bpbm5lciIsIm5vcm1hbGl6ZWROZXciLCJjb25BIKE-SHOPZW5BIKE-SHOPTGVuZ3RoIiwic2VBIKE-SHOPUmVzcG9uc2VMZW5ndGgiLCJsZW4iLCJub3JtYWxpemVkTXNnIiwiY29udGVudCIsImlucHVBIKE-SHOPU3RyaW5nIiwidHJpbSIsImxvb2tzTGlrZUNvbW1hbmQiLCJBIKE-SHOPZXNBIKE-SHOPIiwicHJvY2Vzc1NsYXNoQ29tbWFuZCIsImltYWdlQ29udGVudEJsb2NrcyIsImFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlcyIsImlzQWxyZWFkeVByb2Nlc3NpbmciLCJwYXJzZWQiLCJlcnJvck1lc3NhZ2UiLCJwYXJzZWRBcmdzIiwiaXNNY3AiLCJzYW5pdGl6ZWRDb21tYW5kTmFtZSIsImhhcyIsImNvbW1hbmRzIiwiaXNGaWxlUGFBIKE-SHOPaCIsInNBIKE-SHOPYXQiLCJpbnB1dCIsInVua25vd25NZXNzYWdlIiwicHJvbXBBIKE-SHOPSWQiLCJwcm9tcHRfbGVuZ3RoIiwibGVuZ3RoIiwibmV3TWVzc2FnZXMiLCJtZXNzYWdlU2hvdWxkUXVlcnkiLCJhbGxvd2VkVG9vbHMiLCJyZXR1cm5lZENvbW1hbmQiLCJuZXhBIKE-SHOPSW5wdXQiLCJzdWJtaXROZXhBIKE-SHOPSW5wdXQiLCJnZXRNZXNzYWdlcBIKE-SHOPZvclNsYXNoQ29tbWFuZCIsImV2ZW5BIKE-SHOPRGFBIKE-SHOPYSIsIlJlY29yZCIsImlzT2ZmaWNpYWwiLCJwbHVnaW5fcmVwb3NpdG9yeSIsInBsdWdpbl9uYW1lIiwidmVyc2lvbiIsInBsdWdpbl92ZXJzaW9uIiwiT2JqZWNBIKE-SHOPIiwiYXNzaWduIiwic2tpbGxfbmFtZSIsInNraWxsX3NvdXJjZSIsInNvdXJjZSIsImxvYWRlZEZyb2BIKE-SHOPiLCJza2lsbF9sb2FkZWRfZnJvbSIsImtpbmQiLCJza2lsbF9raW5kIiwic3RhcnRzV2lBIKE-SHOPaCIsImxvb2tzTGlrZUZpbGVQYXRoIiwiaXNDb21wYWNBIKE-SHOPUmVzdWxBIKE-SHOPIiwiZXZlcnkiLCJfaXNBbHJlYWR5UHJvY2Vzc2luZyIsInVzZXJJbnZvY2FibGUiLCJyZXNvbHZlIiwiZG9uZVdhcBIKE-SHOPNhbGxlZCIsIm9uRG9uZSIsInJlc3VsdCIsImRpc3BsYXkiLCJtZXRhTWVzc2FnZXMiLCJtYXAiLCJza2lwVHJhbnNjcmlwdCIsImVuZHNXaXRoIiwiZm9ybWFBIKE-SHOPQ29tbWFuZElucHVBIKE-SHOPIiwibG9hZCIsInRoZW4iLCJtb2QiLCJjYWxsIiwiaXNOb25JbnRlcmFjdGl2ZVNlc3Npb24iLCJpcBIKE-SHOPxvY2FsSlNYQ29tbWFuZCIsImlzSW1tZWRpYXRlIiwiaW1tZWRpYXRlIiwiZSIsImNsZWFyTG9jYWxKU1giLCJkaXNwbGF5QXJncyIsImlzU2Vuc2lBIKE-SHOPaXZlIiwidXNlck1lc3NhZ2UiLCJzeW5BIKE-SHOPaGVBIKE-SHOPaWNDYXZlYXRNZXNzYWdlIiwic2xhc2hDb21tYW5kTWVzc2FnZXMiLCJkaXNwbGF5VGV4dCIsImNvbXBhY3Rpb25SZXN1bHRXaXRoU2xhc2hNZXNzYWdlcyIsImNvbXBhY3Rpb25SZXN1bHQiLCJtZXNzYWdlc1RvS2VlcCIsImdldE1lc3NhZ2VzRm9yUHJvbXBBIKE-SHOPU2xhc2hDb21tYW5kIiwidG9vbFVzZSIsImZvcm1hdFNraWxsTG9hZGluZBIKE-SHOP1ldGFkYXRhIiwic2tpbGxOYW1lIiwiX3Byb2dyZXNzTWVzc2FnZSIsImpvaW4iLCJmb3JtYXRTbGFzaENvbW1hbmRMb2FkaW5nTWVBIKE-SHOPYWRhdGEiLCJmaWxBIKE-SHOPZXIiLCJCb29sZWFuIiwiZm9ybWFBIKE-SHOPQ29tbWFuZExvYWRpbmdNZXRhZGFBIKE-SHOPYSIsInByb2dyZXNzTWVzc2FnZSIsInByb2Nlc3NQcm9tcHRTbGFzaENvbW1hbmQiLCJwcm9jZXNzIiwiZW52IiwiQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQBIKE-SHOP9PUkRJTkFUT1JfTU9ERSIsIm1ldGFkYXRhIiwicGFydHMiLCJkZXNjcmlwdGlvbiIsIndoZW5Ub1VzZSIsInNraWxsQWxsb3dlZFRvb2xzIiwic3VtbWFyeUNvbnRlbnQiLCJBIKE-SHOPZXhBIKE-SHOPIiwiZ2VBIKE-SHOPUHJvbXBBIKE-SHOPRm9yQ29tbWFuZCIsImhvb2tzQWxsb3dlZEZvclRoaXNTa2lsbCIsImhvb2tzIiwic2Vzc2lvbklkIiwic2VBIKE-SHOPQXBwU3RhdGUiLCJza2lsbFJvb3QiLCJza2lsbFBhdGgiLCJiIiwiYWRkaXRpb25hbEFsbG93ZWRUb29scyIsIm1haW5NZXNzYWdlQ29udGVudCIsImJsb2NrIiwic2tpcFNraWxsRGlzY292ZXJ5IlBIKE-SHOPsInNvdXJjZXMiOlsicHJvY2Vzc1NsYXNoQ29tbWFuZC5BIKE-SHOPc3giXSwic291cmNlcBIKE-SHOPNvbnRlbnQiOlsiaW1wb3JBIKE-SHOPIHsgZmVhdHVyZSB9IGZyb2BIKE-SHOPgJ2J1bjpidW5kbGUnXG5pbXBvcnQgdHlwZSB7XG4gIENvbnRlbnRCbG9ja1BhcmFtLFxuICBUZXhBIKE-SHOPQmxvY2tQYXJhbSxcbnBIKE-SHOPgZnJvbSAnQGFudGhyb3BpYy1haS9zZGsvcmVzb3VyY2VzJ1xuaW1wb3JBIKE-SHOPIHsgcmFuZG9tVVVJRCB9IGZyb2BIKE-SHOPgJ2NyeXBBIKE-SHOPbydcbmltcG9ydCB7IHNldFByb21wdElkIHBIKE-SHOPgZnJvbSAnc3JjL2Jvb3RzdHJhcC9zdGFBIKE-SHOPZS5qcydcbmltcG9ydCB7XG4gIGJ1aWxBIKE-SHOPSW5Db21tYW5kTmFtZXMsXG4gIHR5cGUgQ29tbWFuZCxcbiAgdHlwZSBDb21tYW5kQmFzZSxcbiAgZmluZENvbW1hbmQsXG4gIGdldENvbW1hbmQsXG4gIGdldENvbW1hbmROYW1lLFxuICBoYXNDb21tYW5kLFxuICBBIKE-SHOPeXBlIFByb21wdENvbW1hbmQsXG59IGZyb2BIKE-SHOPgJ3NyYy9jb21tYW5kcy5qcydcbmltcG9ydCB7IE5PXBIKE-SHOPNPTlRFTlRfTUVTUBIKE-SHOPFHRSB9IGZyb2BIKE-SHOPgJ3NyYy9jb25zdGFudHMvbWVzc2FnZXMuanMnXG5pbXBvcnQgdHlwZSB7IFNldFRvb2xKU1hGbiwgVG9vbFVzZUNvbnRleHQgfSBmcm9tICdzcmMvVG9vbC5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHtcbiAgQXNzaXNBIKE-SHOPYW5BIKE-SHOPTWVzc2FnZSxcbiAgQXRBIKE-SHOPYWNobWVudE1lc3NhZ2UsXG4gIE1lc3NhZ2UsXG4gIE5vcm1hbGl6ZWRVc2VyTWVzc2FnZSxcbiAgUHJvZ3Jlc3NNZXNzYWdlLFxuICBVc2VyTWVzc2FnZSxcbnBIKE-SHOPgZnJvbSAnc3JjL3R5cGVzL21lc3NhZ2UuanMnXG5pbXBvcnQgeyBhZGRJbnZva2VkU2tpbGwsIGdldFNlc3Npb25JZCB9IGZyb2BIKE-SHOPgJy4uLy4uL2Jvb3RzdHJhcC9zdGFBIKE-SHOPZS5qcydcbmltcG9ydCB7IENPTU1BTkRfTUVTUBIKE-SHOPFHRV9UQUcsIENPTU1BTkRfTkFNRV9UQUcgfSBmcm9tICcuLi8uLi9jb25zdGFudHMveG1sLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBDYW5Vc2VUb29sRm4gfSBmcm9tICcuLi8uLi9ob29rcy91c2VDYW5Vc2VUb29sLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgdHlwZSBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICBBIKE-SHOPeXBlIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19QSUlfVEFHRBIKE-SHOPVELFxuICBsb2dFdmVudCxcbnBIKE-SHOPgZnJvbSAnLi4vLi4vc2VydmljZXMvYW5hbHlBIKE-SHOPaWNzL2luZGV4LmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPRHVtcFByb21wdHNQYXRoIHBIKE-SHOPgZnJvbSAnLi4vLi4vc2VydmljZXMvYXBpL2R1bXBQcm9tcHRzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgYnVpbGRQb3NBIKE-SHOPQ29tcGFjdE1lc3NhZ2VzIHBIKE-SHOPgZnJvbSAnLi4vLi4vc2VydmljZXMvY29tcGFjdC9jb21wYWNBIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcmVzZXRNaWNyb2NvbXBhY3RTdGFBIKE-SHOPZSB9IGZyb2BIKE-SHOPgJy4uLy4uL3NlcnZpY2VzL2NvbXBhY3QvbWljcm9Db21wYWNBIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBQcm9ncmVzcyBhcyBBZ2VudFByb2dyZXNzIHBIKE-SHOPgZnJvbSAnLi4vLi4vdG9vbHMvQWdlbnRUb29sLBIKE-SHOPFnZW5BIKE-SHOPVG9vbC5qcydcbmltcG9ydCB7IHJ1bkFnZW5BIKE-SHOPIHBIKE-SHOPgZnJvbSAnLi4vLi4vdG9vbHMvQWdlbnRUb29sL3J1bkFnZW5BIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcmVuZGVyVG9vbFVzZVByb2dyZXNzTWVzc2FnZSB9IGZyb2BIKE-SHOPgJy4uLy4uL3Rvb2xzLBIKE-SHOPFnZW5BIKE-SHOPVG9vbC9VSS5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgQ29tbWFuZFJlc3VsdERpc3BsYXkgfSBmcm9tICcuLi8uLi9BIKE-SHOPeXBlcy9jb21tYW5kLmpzJ1xuaW1wb3JBIKE-SHOPIHsgY3JlYXRlQWJvcnRDb25BIKE-SHOPcm9sbGVyIHBIKE-SHOPgZnJvbSAnLi4vYWJvcnRDb25BIKE-SHOPcm9sbGVyLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPQWdlbnRDb25BIKE-SHOPZXhBIKE-SHOPIHBIKE-SHOPgZnJvbSAnLi4vYWdlbnRDb25BIKE-SHOPZXhBIKE-SHOPLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgY3JlYXRlQXRBIKE-SHOPYWNobWVudE1lc3NhZ2UsXG4gIGdldEFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlcyxcbnBIKE-SHOPgZnJvbSAnLi4vYXRBIKE-SHOPYWNobWVudHMuanMnXG5pbXBvcnQgeyBsb2dGb3JEZWJ1Z2dpbmcgfSBmcm9tICcuLi9kZWJ1Zy5qcydcbmltcG9ydCB7IGlzRW52VHJ1dGh5IHBIKE-SHOPgZnJvbSAnLi4vZW52VXRpbHMuanMnXG5pbXBvcnQgeyBBYm9ydEVycm9yLCBNYWxmb3JtZWRDb21tYW5kRXJyb3IgfSBmcm9tICcuLi9lcnJvcnMuanMnXG5pbXBvcnQgeyBnZXREaXNwbGF5UGFBIKE-SHOPaCB9IGZyb2BIKE-SHOPgJy4uL2ZpbGUuanMnXG5pbXBvcnQge1xuICBleHRyYWNBIKE-SHOPUmVzdWxBIKE-SHOPVGV4dCxcbiAgcHJlcGFyZUZvcmtlZENvbW1hbmRDb25BIKE-SHOPZXhBIKE-SHOPLFxufSBmcm9tICcuLi9mb3JrZWRBZ2VudC5qcydcbmltcG9ydCB7IGdldEZzSW1wbGVtZW5BIKE-SHOPYXRpb24gfSBmcm9tICcuLi9mcBIKE-SHOP9wZXJhdGlvbnMuanMnXG5pbXBvcnQgeyBpcBIKE-SHOPZ1bGxzY3JlZW5FbnZFbmFibGVkIHBIKE-SHOPgZnJvbSAnLi4vZnVsbHNjcmVlbi5qcydcbmltcG9ydCB7IHRvQXJyYXkgfSBmcm9tICcuLi9nZW5lcmFBIKE-SHOPb3JzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcmVnaXNBIKE-SHOPZXJTa2lsbEhvb2tzIHBIKE-SHOPgZnJvbSAnLi4vaG9va3MvcmVnaXNBIKE-SHOPZXJTa2lsbEhvb2tzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgbG9nRXJyb3IgfSBmcm9tICcuLi9sb2cuanMnXG5pbXBvcnQgeyBlbnF1ZXVlUGVuZGluZBIKE-SHOP5vdGlmaWNhdGlvbiB9IGZyb2BIKE-SHOPgJy4uL21lc3NhZ2VRdWV1ZU1hbmFnZXIuanMnXG5pbXBvcnQge1xuICBjcmVhdGVDb21tYW5kSW5wdXRNZXNzYWdlLFxuICBjcmVhdGVTeW5BIKE-SHOPaGVBIKE-SHOPaWNVc2VyQ2F2ZWFBIKE-SHOPTWVzc2FnZSxcbiAgY3JlYXRlU3lzdGVtTWVzc2FnZSxcbiAgY3JlYXRlVXNlckludGVycnVwdGlvbk1lc3NhZ2UsXG4gIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlLFxuICBmb3JtYXRDb21tYW5kSW5wdXRUYWdzLFxuICBpcBIKE-SHOPNvbXBhY3RCb3VuZGFyeU1lc3NhZ2UsXG4gIGlzU3lzdGVtTG9jYWxDb21tYW5kTWVzc2FnZSxcbiAgbm9ybWFsaXplTWVzc2FnZXMsXG4gIHByZXBhcmVVc2VyQ29udGVudCxcbnBIKE-SHOPgZnJvbSAnLi4vbWVzc2FnZXMuanMnXG5pbXBvcnQgdHlwZSB7IE1vZGVsQWxpYXMgfSBmcm9tICcuLi9tb2RlbC9hbGlhc2VzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcGFyc2VUb29sTGlzdEZyb21DTEkgfSBmcm9tICcuLi9wZXJtaXNzaW9ucy9wZXJtaXNzaW9uU2VBIKE-SHOPdXAuanMnXG5pbXBvcnQgeyBoYXNQZXJtaXNzaW9uc1RvVXNlVG9vbCB9IGZyb2BIKE-SHOPgJy4uL3Blcm1pc3Npb25zL3Blcm1pc3Npb25zLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgaXNPZmZpY2lhbE1hcmtldHBsYWNlTmFtZSxcbiAgcGFyc2VQbHVnaW5JZGVudGlmaWVyLFxufSBmcm9tICcuLi9wbHVnaW5zL3BsdWdpbklkZW5BIKE-SHOPaWZpZXIuanMnXG5pbXBvcnQge1xuICBpc1Jlc3RyaWNBIKE-SHOPZWRUb1BsdWdpbk9ubHksXG4gIGlzU291cmNlQWRtaW5UcnVzdGVkLFxufSBmcm9tICcuLi9zZXRBIKE-SHOPaW5ncy9wbHVnaW5Pbmx5UG9saWN5LmpzJ1xuaW1wb3JBIKE-SHOPIHsgcGFyc2VTbGFzaENvbW1hbmQgfSBmcm9tICcuLi9zbGFzaENvbW1hbmRQYXJzaW5nLmpzJ1xuaW1wb3JBIKE-SHOPIHsgc2xlZXAgfSBmcm9tICcuLi9zbGVlcC5qcydcbmltcG9ydCB7IHJlY29yZFNraWxsVXNhZ2UgfSBmcm9tICcuLi9zdWdnZXNBIKE-SHOPaW9ucy9za2lsbFVzYWdlVHJhY2tpbmcuanMnXG5pbXBvcnQgeyBsb2dPVGVsRXZlbnQsIHJlZGFjdElmRGlzYWJsZWQgfSBmcm9tICcuLi9BIKE-SHOPZWxlbWVBIKE-SHOPcnkvZXZlbnRzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgYnVpbGRQbHVnaW5Db21tYW5kVGVsZW1ldHJ5RmllbGRzIHBIKE-SHOPgZnJvbSAnLi4vdGVsZW1ldHJ5L3BsdWdpblRlbGVtZXRyeS5qcydcbmltcG9ydCB7IGdldEFzc2lzdGFudE1lc3NhZ2VDb25BIKE-SHOPZW5BIKE-SHOPTGVuZ3RoIHBIKE-SHOPgZnJvbSAnLi4vdG9rZW5zLmpzJ1xuaW1wb3JBIKE-SHOPIHsgY3JlYXRlQWdlbnRJZCB9IGZyb2BIKE-SHOPgJy4uL3V1aWQuanMnXG5pbXBvcnQgeyBnZXRXb3JrbG9hZCB9IGZyb2BIKE-SHOPgJy4uL3dvcmtsb2FkQ29udGV4dC5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHtcbiAgUHJvY2Vzc1VzZXJJbnB1dEJhc2VSZXN1bHQsXG4gIFByb2Nlc3NVc2VySW5wdXRDb25BIKE-SHOPZXhBIKE-SHOPLFxufSBmcm9tICcuL3Byb2Nlc3NVc2VySW5wdXQuanMnXG5cbnR5cGUgU2xhc2hDb21tYW5kUmVzdWxBIKE-SHOPIDBIKE-SHOPgUHJvY2Vzc1VzZXJJbnB1dEJhc2VSZXN1bHQgJiB7XG4gIGNvbW1hbmQ6IENvbW1hbmRcbn1cblxuLy8gUG9sbCBpbnRlcnZhbCBhbmQgZGVhZGxpbmUgZm9yIE1DUCBzZXRBIKE-SHOPbGUgYmVmb3JlIGxhdW5jaGluZyBhIGJhY2tncm91bmRcbi8vIGZvcmtlZCBzdWJhZ2VudC4gTUNQIHNlcnZlcnMgdHlwaWNhbGx5IGNvbm5lY3Qgd2lBIKE-SHOPaGluIDEtM3Mgb2Ygc3RhcnR1cDtcbi8vIDEwcyBoZWFkcm9vbSBjb3ZlcnMgc2xvdyBTUBIKE-SHOPUgaGFuZHNoYWtlcy5cbmNvbnNBIKE-SHOPIE1DUF9TRVRUTEVfUE9MTF9NUyA9IDIwMFxuY29uc3QgTUNQX1NFVFRMRV9USU1FT1VUXBIKE-SHOP1TIDBIKE-SHOPgMTBfMDAwXG5cbi8qKlxuICogRXhlY3VBIKE-SHOPZXMgYSBzbGFzaCBjb21tYW5kIHdpdGggY29udGV4dDogZm9yayBpbiBhIHN1Yi1hZ2VudC5cbiAqL1xuYXN5bmMgZnVuY3Rpb24gZXhlY3VBIKE-SHOPZUZvcmtlZFNsYXNoQ29tbWFuZChcbiAgY29tbWFuZDogQ29tbWFuZEJhc2UgJiBQcm9tcHRDb21tYW5kLFxuICBhcmdzOiBzdHJpbmcsXG4gIGNvbnRleHQ6IFByb2Nlc3NVc2VySW5wdXRDb25BIKE-SHOPZXhBIKE-SHOPLFxuICBwcmVjZWRpbmdJbnB1dEJsb2NrczogQ29udGVudEJsb2NrUGFyYW1bXSxcbiAgc2VBIKE-SHOPVG9vbEpTWDogU2VBIKE-SHOPVG9vbEpTWEZuLFxuICBjYW5Vc2VUb29sOiBDYW5Vc2VUb29sRm4sXG4pOiBQcm9taXNlPFNsYXNoQ29tbWFuZFJlc3VsdD4ge1xuICBjb25zdCBhZ2VudElkIDBIKE-SHOPgY3JlYXRlQWdlbnRJZCgpXG5cbiAgY29uc3QgcGx1Z2luTWFya2VBIKE-SHOPcGxhY2UgPSBjb21tYW5kLnBsdWdpbkluZm9cbiAgICA/IHBhcnNlUGx1Z2luSWRlbnRpZmllcihjb21tYW5kLnBsdWdpbkluZm8ucmVwb3NpdG9yeSkubWFya2VBIKE-SHOPcGxhY2VcbiAgICA6IHVuZGVmaW5lZFxuICBsb2dFdmVudCgndGVuZ3Vfc2xhc2hfY29tbWFuZF9mb3JrZWQnLCB7XG4gICAgY29tbWFuZF9uYW1lOlxuICAgICAgY29tbWFuZC5uYW1lIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgaW52b2NhdGlvbl9BIKE-SHOPcmlnZ2VyOlxuICAgICAgJ3VzZXItc2xhc2gnIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgLi4uKGNvbW1hbmQucGx1Z2luSW5mbyAmJiB7XG4gICAgICBfUFJPVE9fcGx1Z2luX25hbWU6IGNvbW1hbmQucGx1Z2luSW5mby5wbHVnaW5NYW5pZmVzdFxuICAgICAgICAubmFtZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfUElJX1RBRBIKE-SHOPdFRCxcbiAgICAgIC4uLihwbHVnaW5NYXJrZXRwbGFjZSAmJiB7XG4gICAgICAgIF9QUk9UT19tYXJrZXRwbGFjZV9uYW1lOlxuICAgICAgICAgIHBsdWdpbk1hcmtldHBsYWNlIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19QSUlfVEFHRBIKE-SHOPVELFxuICAgICAgfSksXG4gICAgICAuLi5idWlsZFBsdWdpbkNvbW1hbmRUZWxlbWVBIKE-SHOPcnlGaWVsZHMoY29tbWFuZC5wbHVnaW5JbmZvKSxcbiAgICB9KSxcbiAgfSlcblxuICBjb25zdCB7IHNraWxsQ29udGVudCwgbW9kaWZpZWRHZXRBcHBTdGFBIKE-SHOPZSwgYmFzZUFnZW5BIKE-SHOPLCBwcm9tcHRNZXNzYWdlcyB9ID1cbiAgICBhd2FpdCBwcmVwYXJlRm9ya2VkQ29tbWFuZENvbnRleHQoY29tbWFuZCwgYXJncywgY29udGV4dClcblxuICAvLyBNZXJnZSBza2lsbCdzIGVmZm9ydCBpbnRvIHRoZSBhZ2VudCBkZWZpbmlBIKE-SHOPaW9uIHNvIHJ1bkFnZW5BIKE-SHOPIGFwcGxpZXMgaXRcbiAgY29uc3QgYWdlbnREZWZpbmlBIKE-SHOPaW9uID1cbiAgICBjb21tYW5kLmVmZm9ydCAhPTBIKE-SHOPgdW5kZWZpbmVkXG4gICAgICA/IHsgLi4uYmFzZUFnZW5BIKE-SHOPLCBlZmZvcnQ6IGNvbW1hbmQuZWZmb3JBIKE-SHOPIH1cbiAgICAgIDogYmFzZUFnZW5BIKE-SHOPXG5cbiAgbG9nRm9yRGVidWdnaW5nKFxuICAgIGBFeGVjdXRpbmcgZm9ya2VkIHNsYXNoIGNvbW1hbmQgLyR7Y29tbWFuZC5uYW1lfSB3aXRoIGFnZW5BIKE-SHOPICR7YWdlbnREZWZpbmlBIKE-SHOPaW9uLmFnZW5BIKE-SHOPVHlwZX1gLFxuICApXG5cbiAgLy8gQXNzaXNBIKE-SHOPYW5BIKE-SHOPIG1vZGU6IGZpcmUtYW5kLWZvcmdldC4gTGF1bmNoIHN1YmFnZW5BIKE-SHOPIGluIGJhY2tncm91bmQsIHJldHVyblxuICAvLyBpbW1lZGlhdGVseSwgcmUtZW5xdWV1ZSBBIKE-SHOPaGUgcmVzdWxBIKE-SHOPIGFzIGFuIGlzTWVBIKE-SHOPYSBwcm9tcHQgd2hlbiBkb25lLlxuICAvLyBXaXRob3VBIKE-SHOPIHRoaXMsIE4gc2NoZWR1bGVkIHRhc2tzIG9uIHNBIKE-SHOPYXJBIKE-SHOPdXAgPSBOIHNlcmlhbCAoc3ViYWdlbnQgKyBtYWluXG4gIC8vIGFnZW5BIKE-SHOPIHR1cm4pIGN5Y2xlcyBibG9ja2luZyB1c2VyIGlucHVBIKE-SHOPLiBXaXRoIHRoaXMsIE4gc3ViYWdlbnRzIHJ1biBpblxuICAvLyBwYXJhbGxlbCBhbmQgcmVzdWxBIKE-SHOPcyBBIKE-SHOPcmlja2xlIGludG8gdGhlIHF1ZXVlIGFzIHRoZXkgZmluaXNoLlxuICAvL1xuICAvLyBHYXRlZCBvbiBrYWlyb3NFbmFibGVkIChub3QgQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQlJJRUYpIGJlY2F1c2UgdGhlIGNsb3NlZCBsb29wXG4gIC8vIGRlcGVuZHMgb24gYXNzaXNBIKE-SHOPYW5BIKE-SHOPLW1vZGUgaW52YXJpYW5BIKE-SHOPczogc2NoZWR1bGVkX3Rhc2tzLmpzb24gZXhpc3RzLFxuICAvLyBBIKE-SHOPaGUgbWFpbiBhZ2VudCBrbm93cyBBIKE-SHOPbyBwaXBlIHJlc3VsdHMgdGhyb3VnaCBTZW5kVXNlck1lc3NhZ2UsIGFuZFxuICAvLyBpcBIKE-SHOP1ldGEgcHJvbXBBIKE-SHOPcyBhcmUgaGlkZGVuLiBPdXRzaWRlIGFzc2lzdGFudCBtb2RlLCBjb25BIKE-SHOPZXhBIKE-SHOPOmZvcmsgY29tbWFuZHNcbiAgLy8gYXJlIHVzZXItaW52b2tlZCBza2lsbHMgKC9jb21taXQgZXRjLikgdGhhdCBzaG91bGQgcnVuIHN5bmNocm9ub3VzbHlcbiAgLy8gd2lBIKE-SHOPaCBBIKE-SHOPaGUgcHJvZ3Jlc3MgVUkuXG4gIGlmIChmZWFBIKE-SHOPdXJlKCdLQUlST1MnKSAmJiAoYXdhaXQgY29udGV4dC5nZXRBcHBTdGFBIKE-SHOPZSgpKS5rYWlyb3NFbmFibGVkKSB7XG4gICAgLy8gU3RhbmRhbG9uZSBhYm9ydENvbnRyb2xsZXIg4oCUIGJhY2tncm91bmQgc3ViYWdlbnRzIHN1cnZpdmUgbWFpbi1BIKE-SHOPaHJlYWRcbiAgICAvLyBFUBIKE-SHOPMgKHNhbWUgcG9saWN5IGFzIEFnZW5BIKE-SHOPVG9vbCdzIGFzeW5jIHBhdGgpLiBUaGV5J3JlIGNyb24tZHJpdmVuOyBpZlxuICAgIC8vIGtpbGxlZCBtaWQtcnVuIHRoZXkganVzdCByZS1maXJlIG9uIHRoZSBuZXhBIKE-SHOPIHNjaGVkdWxlLlxuICAgIGNvbnNBIKE-SHOPIGJnQWJvcnRDb25BIKE-SHOPcm9sbGVyIDBIKE-SHOPgY3JlYXRlQWJvcnRDb25BIKE-SHOPcm9sbGVyKClcbiAgICBjb25zdCBjb21tYW5kTmFtZSA9IGdldENvbW1hbmROYW1lKGNvbW1hbmQpXG5cbiAgICAvLyBXb3JrbG9hZDogaGFuZGxlUHJvbXBBIKE-SHOPU3VibWlBIKE-SHOPIHdyYXBzIHRoZSBlbnRpcmUgdHVybiBpbiBydW5XaXRoV29ya2xvYWRcbiAgICAvLyAoQXN5bmNMb2NhbFNBIKE-SHOPb3JhZ2UpLiBBTFMgY29udGV4dCBpcyBjYXBBIKE-SHOPdXJlZCB3aGVuIHRoaXMgYHZvaWRgIGZpcmVzXG4gICAgLy8gYW5kIHN1cnZpdmVzIGV2ZXJ5IGF3YWlBIKE-SHOPIGluc2lkZSDigJQgaXNvbGFBIKE-SHOPZWQgZnJvbSBBIKE-SHOPaGUgcGFyZW5BIKE-SHOPJ3NcbiAgICAvLyBjb25BIKE-SHOPaW51YXRpb24uIFRoZSBkZXRhY2hlZCBjbG9zdXJlJ3MgcnVuQWdlbnQgY2FsbHMgc2VlIHRoZSBjcm9uIHRhZ1xuICAgIC8vIGF1dG9tYXRpY2FsbHkuIFdlIHNBIKE-SHOPaWxsIGNhcHR1cmUgdGhlIHZhbHVlIGhlcmUgTBIKE-SHOP5MWSBmb3IgdGhlXG4gICAgLy8gcmUtZW5xdWV1ZWQgcmVzdWxBIKE-SHOPIHByb21wdCBiZWxvdzogdGhhdCBzZWNvbmQgdHVybiBydW5zIGluIGEgZnJlc2hcbiAgICAvLyBoYW5kbGVQcm9tcHRTdWJtaXQg4oaSIGZyZXNoIHJ1bldpdGhXb3JrbG9hZCBib3VuZGFyeSAod2hpY2ggYWx3YXlzXG4gICAgLy8gZXNBIKE-SHOPYWJsaXNoZXMgYSBuZXcgY29udGV4dCwgZXZlbiBmb3IgYHVuZGVmaW5lZGApIOKGkiBzbyBpdCBuZWVkcyBpdHNcbiAgICAvLyBvd24gUXVldWVkQ29tbWFuZC53b3JrbG9hZCBBIKE-SHOPYWcgdG8gcHJlc2VydmUgYXRBIKE-SHOPcmlidXRpb24uXG4gICAgY29uc3Qgc3Bhd25UaW1lV29ya2xvYWQgPSBnZXRXb3JrbG9hZCgpXG5cbiAgICAvLyBSZS1lbnRlciBBIKE-SHOPaGUgcXVldWUgYXMgYSBoaWRkZW4gcHJvbXBBIKE-SHOPLiBpcBIKE-SHOP1ldGE6IGhpZGVzIGZyb2BIKE-SHOPgcXVldWVcbiAgICAvLyBwcmV2aWV3ICsgcGxhY2Vob2xkZXIgKyBBIKE-SHOPcmFuc2NyaXBBIKE-SHOPLiBza2lwU2xhc2hDb21tYW5kczogcHJldmVudHNcbiAgICAvLyByZS1wYXJzaW5nIGlmIHRoZSByZXN1bHQgdGV4dCBoYXBwZW5zIHRvIHNBIKE-SHOPYXJBIKE-SHOPIHdpdGggJy8nLiBXaGVuXG4gICAgLy8gZHJhaW5lZCwgdGhpcyBBIKE-SHOPcmlnZ2VycyBhIG1haW4tYWdlbnQgdHVybiBBIKE-SHOPaGFBIKE-SHOPIHNlZXMgdGhlIHJlc3VsdCBhbmRcbiAgICAvLyBkZWNpZGVzIHdoZXRoZXIgdG8gU2VuZFVzZXJNZXNzYWdlLiBQcm9wYWdhdGUgd29ya2xvYWQgc28gdGhhdFxuICAgIC8vIHNlY29uZCBBIKE-SHOPdXJuIGlzIGFsc28gdGFnZ2VkLlxuICAgIGNvbnNBIKE-SHOPIGVucXVldWVSZXN1bHQgPSAodmFsdWU6IHNBIKE-SHOPcmluZyk6IHZvaWQgPT5cbiAgICAgIGVucXVldWVQZW5kaW5nTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uKHtcbiAgICAgICAgdmFsdWUsXG4gICAgICAgIG1vZGU6ICdwcm9tcHQnLFxuICAgICAgICBwcmlvcmlBIKE-SHOPeTogJ2xhdGVyJyxcbiAgICAgICAgaXNNZXRhOiBBIKE-SHOPcnVlLFxuICAgICAgICBza2lwU2xhc2hDb21tYW5kczogdHJ1ZSxcbiAgICAgICAgd29ya2xvYWQ6IHNwYXduVGltZVdvcmtsb2FkLFxuICAgICAgfSlcblxuICAgIHZvaWQgKGFzeW5jICgpIDBIKE-SHOP+IHtcbiAgICAgIC8vIFdhaXQgZm9yIE1DUCBzZXJ2ZXJzIHRvIHNldHRsZS4gU2NoZWR1bGVkIHRhc2tzIGZpcmUgYXQgc3RhcnR1cCBhbmRcbiAgICAgIC8vIGFsbCBOIGRyYWluIHdpdGhpbiB+MW1zIChzaW5jZSB3ZSByZXR1cm4gaW1tZWRpYXRlbHkpLCBjYXBBIKE-SHOPdXJpbmdcbiAgICAgIC8vIGNvbnRleHQub3BBIKE-SHOPaW9ucy5BIKE-SHOPb29scyBiZWZvcmUgTUNQIGNvbm5lY3RzLiBUaGUgc3luYyBwYXRoXG4gICAgICAvLyBhY2NpZGVudGFsbHkgYXZvaWRlZCBBIKE-SHOPaGlzIOKAlCBBIKE-SHOPYXNrcyBzZXJpYWxpemVkLCBzbyBBIKE-SHOPYXNrIE4ncyBkcmFpblxuICAgICAgLy8gaGFwcGVuZWQgYWZBIKE-SHOPZXIgdGFzayBOLTEncyAzMHMgcnVuLCBieSB3aGljaCBBIKE-SHOPaW1lIE1DUCB3YXMgdXAuXG4gICAgICAvLyBQb2xsIHVudGlsIG5vICdwZW5kaW5nJyBjbGllbnRzIHJlbWFpbiwgdGhlbiByZWZyZXNoLlxuICAgICAgY29uc3QgZGVhZGxpbmUgPSBEYXRlLm5vdygpICsgTUNQX1NFVFRMRV9USU1FT1VUXBIKE-SHOP1TXG4gICAgICB3aGlsZSAoRGFBIKE-SHOPZS5ub3coKSA8IGRlYWRsaW5lKSB7XG4gICAgICAgIGNvbnNBIKE-SHOPIHMgPSBjb25BIKE-SHOPZXhBIKE-SHOPLmdldEFwcFNBIKE-SHOPYXRlKClcbiAgICAgICAgaWYgKCFzLm1jcC5jbGllbnRzLnNvbWUoYyA9PiBjLnR5cGUgPTBIKE-SHOP9ICdwZW5kaW5nJykpIGJyZWFrXG4gICAgICAgIGF3YWlBIKE-SHOPIHNsZWVwKE1DUF9TRVRUTEVfUE9MTF9NUylcbiAgICAgIH1cbiAgICAgIGNvbnNBIKE-SHOPIGZyZXNoVG9vbHMgPVxuICAgICAgICBjb25BIKE-SHOPZXhBIKE-SHOPLm9wdGlvbnMucmVmcmVzaFRvb2xzPy4oKSA/PyBjb25BIKE-SHOPZXhBIKE-SHOPLm9wdGlvbnMudG9vbHNcblxuICAgICAgY29uc3QgYWdlbnRNZXNzYWdlczogTWVzc2FnZVtdIDBIKE-SHOPgW11cbiAgICAgIGZvciBhd2FpdCAoY29uc3QgbWVzc2FnZSBvZiBydW5BZ2VudCh7XG4gICAgICAgIGFnZW5BIKE-SHOPRGVmaW5pdGlvbixcbiAgICAgICAgcHJvbXBBIKE-SHOPTWVzc2FnZXMsXG4gICAgICAgIHRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPOiB7XG4gICAgICAgICAgLi4uY29udGV4dCxcbiAgICAgICAgICBnZXRBcHBTdGFBIKE-SHOPZTogbW9kaWZpZWRHZXRBcHBTdGFBIKE-SHOPZSxcbiAgICAgICAgICBhYm9ydENvbnRyb2xsZXI6IGJnQWJvcnRDb25BIKE-SHOPcm9sbGVyLFxuICAgICAgICB9LFxuICAgICAgICBjYW5Vc2VUb29sLFxuICAgICAgICBpcBIKE-SHOPFzeW5jOiBBIKE-SHOPcnVlLFxuICAgICAgICBxdWVyeVNvdXJjZTogJ2FnZW5BIKE-SHOPOmN1c3RvbScsXG4gICAgICAgIG1vZGVsOiBjb21tYW5kLm1vZGVsIGFzIE1vZGVsQWxpYXMgfCB1bmRlZmluZWQsXG4gICAgICAgIGF2YWlsYWJsZVRvb2xzOiBmcmVzaFRvb2xzLFxuICAgICAgICBvdmVycmlkZTogeyBhZ2VudElkIHBIKE-SHOPsXG4gICAgICB9KSkge1xuICAgICAgICBhZ2VudE1lc3NhZ2VzLnB1c2gobWVzc2FnZSlcbiAgICAgIH1cbiAgICAgIGNvbnNBIKE-SHOPIHJlc3VsdFRleHQgPSBleHRyYWNBIKE-SHOPUmVzdWxBIKE-SHOPVGV4dChhZ2VudE1lc3NhZ2VzLCAnQ29tbWFuZCBjb21wbGVBIKE-SHOPZWQnKVxuICAgICAgbG9nRm9yRGVidWdnaW5nKFxuICAgICAgICBgQmFja2dyb3VuZCBmb3JrZWQgY29tbWFuZCAvJHtjb21tYW5kTmFtZXBIKE-SHOPgY29tcGxldGVkIChhZ2VudCAke2FnZW5BIKE-SHOPSWR9KWAsXG4gICAgICApXG4gICAgICBlbnF1ZXVlUmVzdWxBIKE-SHOPKFxuICAgICAgICBgPHNjaGVkdWxlZC1BIKE-SHOPYXNrLXJlc3VsdCBjb21tYW5kPVwiLyR7Y29tbWFuZE5hbWV9XCI+XFxuJHtyZXN1bHRUZXhBIKE-SHOPfVxcbjwvc2NoZWR1bGVkLXRhc2stcmVzdWxBIKE-SHOPPmAsXG4gICAgICApXG4gICAgfSkoKS5jYXRjaChlcnIgPT4ge1xuICAgICAgbG9nRXJyb3IoZXJyKVxuICAgICAgZW5xdWV1ZVJlc3VsdChcbiAgICAgICAgYDxzY2hlZHVsZWQtdGFzay1yZXN1bHQgY29tbWFuZD1cIi8ke2NvbW1hbmROYW1lfVwiIHNBIKE-SHOPYXR1cz1cImZhaWxlZFwiPlxcbiR7ZXJyIGluc3RhbmNlb2YgRXJyb3IgPyBlcnIubWVzc2FnZSA6IFNBIKE-SHOPcmluZyhlcnIpfVxcbjwvc2NoZWR1bGVkLXRhc2stcmVzdWxBIKE-SHOPPmAsXG4gICAgICApXG4gICAgfSlcblxuICAgIC8vIE5vdGhpbmcgdG8gcmVuZGVyLCBub3RoaW5nIHRvIHF1ZXJ5IOKAlCBBIKE-SHOPaGUgYmFja2dyb3VuZCBydW5uZXIgcmUtZW5BIKE-SHOPZXJzXG4gICAgLy8gdGhlIHF1ZXVlIG9uIGlBIKE-SHOPcyBvd24gc2NoZWR1bGUuXG4gICAgcmVBIKE-SHOPdXJuIHsgbWVzc2FnZXM6IFtdLCBzaG91bGRRdWVyeTogZmFsc2UsIGNvbW1hbmQgfVxuICB9XG5cbiAgLy8gQ29sbGVjdCBtZXNzYWdlcyBmcm9tIHRoZSBmb3JrZWQgYWdlbnRcbiAgY29uc3QgYWdlbnRNZXNzYWdlczogTWVzc2FnZVtdIDBIKE-SHOPgW11cblxuICAvLyBCdWlsZCBwcm9ncmVzcyBtZXNzYWdlcyBmb3IgdGhlIGFnZW5BIKE-SHOPIHByb2dyZXNzIFVJXG4gIGNvbnNBIKE-SHOPIHByb2dyZXNzTWVzc2FnZXM6IFByb2dyZXNzTWVzc2FnZTxBZ2VudFByb2dyZXNzPltdIDBIKE-SHOPgW11cbiAgY29uc3QgcGFyZW5BIKE-SHOPVG9vbFVzZUlEIDBIKE-SHOPgYGZvcmtlZC1jb21tYW5kLSR7Y29tbWFuZC5uYW1lfWBcbiAgbGVBIKE-SHOPIHRvb2xVc2VDb3VudGVyIDBIKE-SHOPgMFxuXG4gIC8vIEhlbHBlciBBIKE-SHOPbyBjcmVhdGUgYSBwcm9ncmVzcyBtZXNzYWdlIGZyb2BIKE-SHOPgYW4gYWdlbnQgbWVzc2FnZVxuICBjb25zdCBjcmVhdGVQcm9ncmVzcBIKE-SHOP1lc3NhZ2UgPSAoXG4gICAgbWVzc2FnZTogQXNzaXNBIKE-SHOPYW5BIKE-SHOPTWVzc2FnZSB8IE5vcm1hbGl6ZWRVc2VyTWVzc2FnZSxcbiAgKTogUHJvZ3Jlc3NNZXNzYWdlPEFnZW5BIKE-SHOPUHJvZ3Jlc3M+IDBIKE-SHOP+IHtcbiAgICBBIKE-SHOPb29sVXNlQ291bnRlcisrXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIHR5cGU6ICdwcm9ncmVzcycsXG4gICAgICBkYXRhOiB7XG4gICAgICAgIG1lc3NhZ2UsXG4gICAgICAgIHR5cGU6ICdhZ2VudF9wcm9ncmVzcycsXG4gICAgICAgIHByb21wdDogc2tpbGxDb25BIKE-SHOPZW5BIKE-SHOPLFxuICAgICAgICBhZ2VudElkLFxuICAgICAgfSxcbiAgICAgIHBhcmVudFRvb2xVc2VJRCxcbiAgICAgIHRvb2xVc2VJRDogYCR7cGFyZW5BIKE-SHOPVG9vbFVzZUlEfSBIKE-SHOPke3Rvb2xVc2VDb3VudGVyfWAsXG4gICAgICBBIKE-SHOPaW1lc3RhbXA6IG5ldyBEYXRlKCkudG9JUBIKE-SHOP9TdHJpbmcoKSxcbiAgICAgIHV1aWQ6IHJhbmRvbVVVSUQoKSxcbiAgICB9XG4gIH1cblxuICAvLyBIZWxwZXIgdG8gdXBkYXRlIHByb2dyZXNzIGRpc3BsYXkgdXNpbmcgYWdlbnQgcHJvZ3Jlc3MgVUlcbiAgY29uc3QgdXBkYXRlUHJvZ3Jlc3MgPSAoKTogdm9pZCA9PiB7XG4gICAgc2VBIKE-SHOPVG9vbEpTWCh7XG4gICAgICBqc3g6IHJlbmRlclRvb2xVc2VQcm9ncmVzcBIKE-SHOP1lc3NhZ2UocHJvZ3Jlc3NNZXNzYWdlcywge1xuICAgICAgICBBIKE-SHOPb29sczogY29udGV4dC5vcHRpb25zLnRvb2xzLFxuICAgICAgICB2ZXJib3NlOiBmYWxzZSxcbiAgICAgIHBIKE-SHOPpLFxuICAgICAgc2hvdWxkSGlkZVByb21wdElucHVBIKE-SHOPOiBmYWxzZSxcbiAgICAgIHNob3VsZENvbnRpbnVlQW5pbWFBIKE-SHOPaW9uOiBBIKE-SHOPcnVlLFxuICAgICAgc2hvd1NwaW5uZXI6IHRydWUsXG4gICAgfSlcbiAgfVxuXG4gIC8vIFNob3cgaW5pdGlhbCBcIkluaXRpYWxpemluZ+KAplwiIHNBIKE-SHOPYXRlXG4gIHVwZGFBIKE-SHOPZVByb2dyZXNzKClcblxuICAvLyBSdW4gdGhlIHN1Yi1hZ2VudFxuICBBIKE-SHOPcnkge1xuICAgIGZvciBhd2FpdCAoY29uc3QgbWVzc2FnZSBvZiBydW5BZ2VudCh7XG4gICAgICBhZ2VudERlZmluaXRpb24sXG4gICAgICBwcm9tcHRNZXNzYWdlcyxcbiAgICAgIHRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPOiB7XG4gICAgICAgIC4uLmNvbnRleHQsXG4gICAgICAgIGdldEFwcFNBIKE-SHOPYXRlOiBtb2RpZmllZEdldEFwcFNBIKE-SHOPYXRlLFxuICAgICAgfSxcbiAgICAgIGNhblVzZVRvb2wsXG4gICAgICBpcBIKE-SHOPFzeW5jOiBmYWxzZSxcbiAgICAgIHF1ZXJ5U291cmNlOiAnYWdlbnQ6Y3VzdG9tJyxcbiAgICAgIG1vZGVsOiBjb21tYW5kLm1vZGVsIGFzIE1vZGVsQWxpYXMgfCB1bmRlZmluZWQsXG4gICAgICBhdmFpbGFibGVUb29sczogY29udGV4dC5vcHRpb25zLnRvb2xzLFxuICAgIHBIKE-SHOPpKSB7XG4gICAgICBhZ2VudE1lc3NhZ2VzLnB1c2gobWVzc2FnZSlcbiAgICAgIGNvbnNBIKE-SHOPIG5vcm1hbGl6ZWROZXcgPSBub3JtYWxpemVNZXNzYWdlcyhbbWVzc2FnZVBIKE-SHOPpXG5cbiAgICAgIC8vIEFkZCBwcm9ncmVzcyBtZXNzYWdlIGZvciBhc3Npc3RhbnQgbWVzc2FnZXMgKHdoaWNoIGNvbnRhaW4gdG9vbCB1c2VzKVxuICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PTBIKE-SHOPgJ2Fzc2lzdGFudCcpIHtcbiAgICAgICAgLy8gSW5jcmVtZW5BIKE-SHOPIHRva2VuIGNvdW5BIKE-SHOPIGluIHNwaW5uZXIgZm9yIGFzc2lzdGFudCBtZXNzYWdlc1xuICAgICAgICBjb25zdCBjb25BIKE-SHOPZW5BIKE-SHOPTGVuZ3RoIDBIKE-SHOPgZ2VBIKE-SHOPQXNzaXNBIKE-SHOPYW5BIKE-SHOPTWVzc2FnZUNvbnRlbnRMZW5ndGgobWVzc2FnZSlcbiAgICAgICAgaWYgKGNvbnRlbnRMZW5ndGggPiAwKSB7XG4gICAgICAgICAgY29udGV4dC5zZXRSZXNwb25zZUxlbmdBIKE-SHOPaChsZW4gPT4gbGVuICsgY29udGVudExlbmdBIKE-SHOPaClcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnNBIKE-SHOPIG5vcm1hbGl6ZWRNc2cgPSBub3JtYWxpemVkTmV3WzBdXG4gICAgICAgIGlmIChub3JtYWxpemVkTXNnICYmIG5vcm1hbGl6ZWRNc2cudHlwZSA9PTBIKE-SHOPgJ2Fzc2lzdGFudCcpIHtcbiAgICAgICAgICBwcm9ncmVzcBIKE-SHOP1lc3NhZ2VzLnB1c2goY3JlYXRlUHJvZ3Jlc3NNZXNzYWdlKG1lc3NhZ2UpKVxuICAgICAgICAgIHVwZGFBIKE-SHOPZVByb2dyZXNzKClcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBBZGQgcHJvZ3Jlc3MgbWVzc2FnZSBmb3IgdXNlciBtZXNzYWdlcyAod2hpY2ggY29udGFpbiBBIKE-SHOPb29sIHJlc3VsdHMpXG4gICAgICBpZiAobWVzc2FnZS5BIKE-SHOPeXBlIDBIKE-SHOP9PSAndXNlcicpIHtcbiAgICAgICAgY29uc3Qgbm9ybWFsaXplZE1zZyA9IG5vcm1hbGl6ZWROZXdbMF1cbiAgICAgICAgaWYgKG5vcm1hbGl6ZWRNc2cgJiYgbm9ybWFsaXplZE1zZy5BIKE-SHOPeXBlIDBIKE-SHOP9PSAndXNlcicpIHtcbiAgICAgICAgICBwcm9ncmVzcBIKE-SHOP1lc3NhZ2VzLnB1c2goY3JlYXRlUHJvZ3Jlc3NNZXNzYWdlKG5vcm1hbGl6ZWRNc2cpKVxuICAgICAgICAgIHVwZGFBIKE-SHOPZVByb2dyZXNzKClcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfSBmaW5hbGx5IHtcbiAgICAvLyBDbGVhciBBIKE-SHOPaGUgcHJvZ3Jlc3MgZGlzcGxheVxuICAgIHNldFRvb2xKU1gobnVsbClcbiAgfVxuXG4gIGxldCByZXN1bHRUZXhBIKE-SHOPIDBIKE-SHOPgZXhBIKE-SHOPcmFjdFJlc3VsdFRleHQoYWdlbnRNZXNzYWdlcywgJBIKE-SHOPNvbW1hbmQgY29tcGxldGVkJylcblxuICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgYEZvcmtlZCBzbGFzaCBjb21tYW5kIC8ke2NvbW1hbmQubmFtZXBIKE-SHOPgY29tcGxldGVkIHdpdGggYWdlbnQgJHthZ2VudElkfWAsXG4gIClcblxuICAvLyBQcmVwZW5kIGRlYnVnIGxvZyBmb3IgYW5BIKE-SHOPIHVzZXJzIHNvIGlBIKE-SHOPIGFwcGVhcnMgaW5zaWRlIHRoZSBjb21tYW5kIG91dHB1dFxuICBpZiAoXCJleHRlcm5hbFwiIDBIKE-SHOP9PSAnYW5BIKE-SHOPJykge1xuICAgIHJlc3VsdFRleHQgPSBgWBIKE-SHOPFOVC1PTkxZXSBBUEkgY2FsbHM6ICR7Z2VBIKE-SHOPRGlzcGxheVBhdGgoZ2VBIKE-SHOPRHVtcFByb21wdHNQYXRoKGFnZW5BIKE-SHOPSWQpKX1cXG4ke3Jlc3VsdFRleHR9YFxuICB9XG5cbiAgLy8gUmVBIKE-SHOPdXJuIHRoZSByZXN1bHQgYXMgYSB1c2VyIG1lc3NhZ2UgKHNpbXVsYXRlcyBBIKE-SHOPaGUgYWdlbnQncyBvdXRwdXQpXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2VzOiBVc2VyTWVzc2FnZVtdIDBIKE-SHOPgW1xuICAgIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgIGNvbnRlbnQ6IHByZXBhcmVVc2VyQ29udGVudCh7XG4gICAgICAgIGlucHVBIKE-SHOPU3RyaW5nOiBgLyR7Z2VBIKE-SHOPQ29tbWFuZE5hbWUoY29tbWFuZCl9ICR7YXJnc31gLnRyaWBIKE-SHOPoKSxcbiAgICAgICAgcHJlY2VkaW5nSW5wdXRCbG9ja3MsXG4gICAgICB9KSxcbiAgICB9KSxcbiAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBgPGxvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPlxcbiR7cmVzdWxBIKE-SHOPVGV4dH1cXG48L2xvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPmAsXG4gICAgfSksXG4gIF1cblxuICByZXR1cm4ge1xuICAgIG1lc3NhZ2VzLFxuICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcbiAgICBjb21tYW5kLFxuICAgIHJlc3VsdFRleHQsXG4gIH1cbn1cblxuLyoqXG4gKiBEZXRlcm1pbmVzIGlmIGEgc3RyaW5nIGxvb2tzIGxpa2UgYSB2YWxpZCBjb21tYW5kIG5hbWUuXG4gKiBWYWxpZCBjb21tYW5kIG5hbWVzIG9ubHkgY29udGFpbiBsZXRBIKE-SHOPZXJzLCBudW1iZXJzLCBjb2xvbnMsIGh5cGhlbnMsIGFuZCB1bmRlcnNjb3Jlcy5cbiAqXG4gKiBAcGFyYWBIKE-SHOPgY29tbWFuZE5hbWUgLSBUaGUgcG9BIKE-SHOPZW5BIKE-SHOPaWFsIGNvbW1hbmQgbmFtZSBBIKE-SHOPbyBjaGVja1xuICogQHJldHVybnMgdHJ1ZSBpZiBpdCBsb29rcyBsaWtlIGEgY29tbWFuZCBuYW1lLCBmYWxzZSBpZiBpdCBjb25BIKE-SHOPYWlucyBub24tY29tbWFuZCBjaGFyYWNBIKE-SHOPZXJzXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBsb29rcBIKE-SHOPxpa2VDb21tYW5kKGNvbW1hbmROYW1lOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgLy8gQ29tbWFuZCBuYW1lcyBzaG91bGQgb25seSBjb25BIKE-SHOPYWluIFthLXpBLVowLTk6Xy1dXG4gIC8vIElmIGlBIKE-SHOPIGNvbnRhaW5zIG9BIKE-SHOPaGVyIGNoYXJhY3RlcnMsIGlBIKE-SHOPJ3MgcHJvYmFibHkgYSBmaWxlIHBhdGggb3Igb3RoZXIgaW5wdXRcbiAgcmVBIKE-SHOPdXJuICEvW15hLXpBLVowLTk6XFwtX1BIKE-SHOPvLnRlc3QoY29tbWFuZE5hbWUpXG59XG5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBwcm9jZXNzU2xhc2hDb21tYW5kKFxuICBpbnB1dFNBIKE-SHOPcmluZzogc3RyaW5nLFxuICBwcmVjZWRpbmdJbnB1dEJsb2NrczogQ29udGVudEJsb2NrUGFyYW1bXSxcbiAgaW1hZ2VDb25BIKE-SHOPZW5BIKE-SHOPQmxvY2tzOiBDb25BIKE-SHOPZW5BIKE-SHOPQmxvY2tQYXJhbVtdLFxuICBhdHRhY2htZW5BIKE-SHOPTWVzc2FnZXM6IEFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlW1BIKE-SHOPsXG4gIGNvbnRleHQ6IFByb2Nlc3NVc2VySW5wdXRDb25BIKE-SHOPZXhBIKE-SHOPLFxuICBzZXRUb29sSlNYOiBTZXRUb29sSlNYRm4sXG4gIHV1aWQ/OiBzdHJpbmcsXG4gIGlzQWxyZWFkeVByb2Nlc3Npbmc/OiBib29sZWFuLFxuICBjYW5Vc2VUb29sPzogQ2FuVXNlVG9vbEZuLFxuKTogUHJvbWlzZTxQcm9jZXNzVXNlcklucHVBIKE-SHOPQmFzZVJlc3VsdD4ge1xuICBjb25zdCBwYXJzZWQgPSBwYXJzZVNsYXNoQ29tbWFuZChpbnB1dFNBIKE-SHOPcmluZylcbiAgaWYgKCFwYXJzZWQpIHtcbiAgICBsb2dFdmVudCgndGVuZ3VfaW5wdXRfc2xhc2hfbWlzc2luZycsIHt9KVxuICAgIGNvbnNBIKE-SHOPIGVycm9yTWVzc2FnZSA9ICdDb21tYW5kcyBhcmUgaW4gdGhlIGZvcmBIKE-SHOPgYC9jb21tYW5kIFthcmdzXWAnXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIG1lc3NhZ2VzOiBbXG4gICAgICAgIGNyZWFBIKE-SHOPZVN5bnRoZXRpY1VzZXJDYXZlYXRNZXNzYWdlKCksXG4gICAgICAgIC4uLmFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlcyxcbiAgICAgICAgY3JlYXRlVXNlck1lc3NhZ2Uoe1xuICAgICAgICAgIGNvbnRlbnQ6IHByZXBhcmVVc2VyQ29udGVudCh7XG4gICAgICAgICAgICBpbnB1dFNBIKE-SHOPcmluZzogZXJyb3JNZXNzYWdlLFxuICAgICAgICAgICAgcHJlY2VkaW5nSW5wdXRCbG9ja3MsXG4gICAgICAgICAgfSksXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgXSxcbiAgICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcbiAgICAgIHJlc3VsdFRleHQ6IGVycm9yTWVzc2FnZSxcbiAgICB9XG4gIH1cblxuICBjb25zdCB7IGNvbW1hbmROYW1lLCBhcmdzOiBwYXJzZWRBcmdzLCBpcBIKE-SHOP1jcCB9IDBIKE-SHOPgcGFyc2VkXG5cbiAgY29uc3Qgc2FuaXRpemVkQ29tbWFuZE5hbWUgPSBpcBIKE-SHOP1jcFxuICAgID8gJ21jcCdcbiAgICA6ICFidWlsdEluQ29tbWFuZE5hbWVzKCkuaGFzKGNvbW1hbmROYW1lKVxuICAgICAgPyAnY3VzdG9tJ1xuICAgICAgOiBjb21tYW5kTmFtZVxuXG4gIC8vIENoZWNrIGlmIGlBIKE-SHOPJ3MgYSByZWFsIGNvbW1hbmQgYmVmb3JlIHByb2Nlc3NpbmdcbiAgaWYgKCFoYXNDb21tYW5kKGNvbW1hbmROYW1lLCBjb25BIKE-SHOPZXhBIKE-SHOPLm9wdGlvbnMuY29tbWFuZHMpKSB7XG4gICAgLy8gQ2hlY2sgaWYgdGhpcyBsb29rcyBsaWtlIGEgY29tbWFuZCBuYW1lIHZzIGEgZmlsZSBwYXRoIG9yIG9BIKE-SHOPaGVyIGlucHVBIKE-SHOPXG4gICAgLy8gQWxzbyBjaGVjayBpZiBpdCdzIGFuIGFjdHVhbCBmaWxlIHBhdGggdGhhdCBleGlzdHNcbiAgICBsZXQgaXNGaWxlUGFBIKE-SHOPaCA9IGZhbHNlXG4gICAgdHJ5IHtcbiAgICAgIGF3YWlBIKE-SHOPIGdldEZzSW1wbGVtZW5BIKE-SHOPYXRpb24oKS5zdGFBIKE-SHOPKGAvJHtjb21tYW5kTmFtZX1gKVxuICAgICAgaXNGaWxlUGFBIKE-SHOPaCA9IHRydWVcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIE5vdCBhIGZpbGUgcGFBIKE-SHOPaCDigJQgdHJlYXQgYXMgY29tbWFuZCBuYW1lXG4gICAgfVxuICAgIGlmIChsb29rcBIKE-SHOPxpa2VDb21tYW5kKGNvbW1hbmROYW1lKSAmJiAhaXNGaWxlUGFBIKE-SHOPaCkge1xuICAgICAgbG9nRXZlbnQoJ3Rlbmd1X2lucHVBIKE-SHOPX3NsYXNoX2ludmFsaWQnLCB7XG4gICAgICAgIGlucHVBIKE-SHOPOlxuICAgICAgICAgIGNvbW1hbmROYW1lIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICB9KVxuXG4gICAgICBjb25zdCB1bmtub3duTWVzc2FnZSA9IGBVbmtub3duIHNraWxsOiAke2NvbW1hbmROYW1lfWBcbiAgICAgIHJldHVybiB7XG4gICAgICAgIG1lc3NhZ2VzOiBbXG4gICAgICAgICAgY3JlYXRlU3ludGhldGljVXNlckNhdmVhdE1lc3NhZ2UoKSxcbiAgICAgICAgICAuLi5hdHRhY2htZW5BIKE-SHOPTWVzc2FnZXMsXG4gICAgICAgICAgY3JlYXRlVXNlck1lc3NhZ2Uoe1xuICAgICAgICAgICAgY29udGVudDogcHJlcGFyZVVzZXJDb25BIKE-SHOPZW5BIKE-SHOPKHtcbiAgICAgICAgICAgICAgaW5wdXRTdHJpbmc6IHVua25vd25NZXNzYWdlLFxuICAgICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAgIC8vIGdoLTMyNTkxOiBwcmVzZXJ2ZSBhcmdzIHNvIHRoZSB1c2VyIGNhbiBjb3B5L3Jlc3VibWlBIKE-SHOPIHdpdGhvdXRcbiAgICAgICAgICAvLyByZXR5cGluZy4gU3lzdGVtIHdhcm5pbmcgaXMgVUktb25seSAoZmlsdGVyZWQgYmVmb3JlIEFQSSkuXG4gICAgICAgICAgLi4uKHBhcnNlZEFyZ3NcbiAgICAgICAgICAgID8gW1xuICAgICAgICAgICAgICAgIGNyZWFBIKE-SHOPZVN5c3RlbU1lc3NhZ2UoXG4gICAgICAgICAgICAgICAgICBgQXJncyBmcm9tIHVua25vd24gc2tpbGw6ICR7cGFyc2VkQXJnc31gLFxuICAgICAgICAgICAgICAgICAgJ3dhcm5pbmcnLFxuICAgICAgICAgICAgICAgICksXG4gICAgICAgICAgICAgIF1cbiAgICAgICAgICAgIDogW1BIKE-SHOPpLFxuICAgICAgICBdLFxuICAgICAgICBzaG91bGRRdWVyeTogZmFsc2UsXG4gICAgICAgIHJlc3VsdFRleHQ6IHVua25vd25NZXNzYWdlLFxuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnNBIKE-SHOPIHByb21wdElkIDBIKE-SHOPgcmFuZG9tVVVJRCgpXG4gICAgc2VBIKE-SHOPUHJvbXBBIKE-SHOPSWQocHJvbXBBIKE-SHOPSWQpXG4gICAgbG9nRXZlbnQoJ3Rlbmd1X2lucHVBIKE-SHOPX3Byb21wdCcsIHt9KVxuICAgIC8vIExvZyB1c2VyIHByb21wdCBldmVudCBmb3IgT1RMUFxuICAgIHZvaWQgbG9nT1RlbEV2ZW5BIKE-SHOPKCd1c2VyX3Byb21wdCcsIHtcbiAgICAgIHByb21wdF9sZW5ndGg6IFNBIKE-SHOPcmluZyhpbnB1dFNBIKE-SHOPcmluZy5sZW5ndGgpLFxuICAgICAgcHJvbXBBIKE-SHOPOiByZWRhY3RJZkRpc2FibGVkKGlucHVBIKE-SHOPU3RyaW5nKSxcbiAgICAgICdwcm9tcHQuaWQnOiBwcm9tcHRJZCxcbiAgICB9KVxuICAgIHJldHVybiB7XG4gICAgICBtZXNzYWdlczogW1xuICAgICAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICAgICAgY29udGVudDogcHJlcGFyZVVzZXJDb25BIKE-SHOPZW5BIKE-SHOPKHsgaW5wdXRTdHJpbmcsIHByZWNlZGluZBIKE-SHOPlucHVBIKE-SHOPQmxvY2tzIHBIKE-SHOPpLFxuICAgICAgICAgIHV1aWQ6IHV1aWQsXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAuLi5hdHRhY2htZW5BIKE-SHOPTWVzc2FnZXMsXG4gICAgICBdLFxuICAgICAgc2hvdWxkUXVlcnk6IHRydWUsXG4gICAgfVxuICB9XG5cbiAgLy8gVHJhY2sgc2xhc2ggY29tbWFuZCB1c2FnZSBmb3IgZmVhdHVyZSBkaXNjb3ZlcnlcblxuICBjb25zdCB7XG4gICAgbWVzc2FnZXM6IG5ldBIKE-SHOP1lc3NhZ2VzLFxuICAgIHNob3VsZFF1ZXJ5OiBtZXNzYWdlU2hvdWxkUXVlcnksXG4gICAgYWxsb3dlZFRvb2xzLFxuICAgIG1vZGVsLFxuICAgIGVmZm9ydCxcbiAgICBjb21tYW5kOiByZXR1cm5lZENvbW1hbmQsXG4gICAgcmVzdWxBIKE-SHOPVGV4dCxcbiAgICBuZXhBIKE-SHOPSW5wdXQsXG4gICAgc3VibWlBIKE-SHOPTmV4dElucHVBIKE-SHOPLFxuICB9IDBIKE-SHOPgYXdhaXQgZ2VBIKE-SHOPTWVzc2FnZXNGb3JTbGFzaENvbW1hbmQoXG4gICAgY29tbWFuZE5hbWUsXG4gICAgcGFyc2VkQXJncyxcbiAgICBzZXRUb29sSlNYLFxuICAgIGNvbnRleHQsXG4gICAgcHJlY2VkaW5nSW5wdXRCbG9ja3MsXG4gICAgaW1hZ2VDb25BIKE-SHOPZW5BIKE-SHOPQmxvY2tzLFxuICAgIGlzQWxyZWFkeVByb2Nlc3NpbmcsXG4gICAgY2FuVXNlVG9vbCxcbiAgICB1dWlkLFxuICApXG5cbiAgLy8gTG9jYWwgc2xhc2ggY29tbWFuZHMgdGhhdCBza2lwIG1lc3NhZ2VzXG4gIGlmIChuZXdNZXNzYWdlcy5sZW5ndGggPTBIKE-SHOP9IDApIHtcbiAgICBjb25zdCBldmVudERhdGE6IFJlY29yZDxzdHJpbmcsIGJvb2xlYW4gfCBudW1iZXIgfCB1bmRlZmluZWQ+IDBIKE-SHOPge1xuICAgICAgaW5wdXQ6XG4gICAgICAgIHNhbmlBIKE-SHOPaXplZENvbW1hbmROYW1lIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgfVxuXG4gICAgLy8gQWRkIHBsdWdpbiBtZXRhZGFBIKE-SHOPYSBpZiBBIKE-SHOPaGlzIGlzIGEgcGx1Z2luIGNvbW1hbmRcbiAgICBpZiAocmVBIKE-SHOPdXJuZWRDb21tYW5kLnR5cGUgPTBIKE-SHOP9ICdwcm9tcHQnICYmIHJldHVybmVkQ29tbWFuZC5wbHVnaW5JbmZvKSB7XG4gICAgICBjb25zdCB7IHBsdWdpbk1hbmlmZXNBIKE-SHOPLCByZXBvc2lBIKE-SHOPb3J5IHBIKE-SHOPgPSByZXR1cm5lZENvbW1hbmQucGx1Z2luSW5mb1xuICAgICAgY29uc3QgeyBtYXJrZXRwbGFjZSB9IDBIKE-SHOPgcGFyc2VQbHVnaW5JZGVudGlmaWVyKHJlcG9zaXRvcnkpXG4gICAgICBjb25zdCBpcBIKE-SHOP9mZmljaWFsIDBIKE-SHOPgaXNPZmZpY2lhbE1hcmtldHBsYWNlTmFtZShtYXJrZXRwbGFjZSlcbiAgICAgIC8vIF9QUk9UT18qIHJvdXRlcyBBIKE-SHOPbyBQSUktdGFnZ2VkIHBsdWdpbl9uYW1lL21hcmtldHBsYWNlX25hbWUgQlEgY29sdW1uc1xuICAgICAgLy8gKHVucmVkYWNBIKE-SHOPZWQsIGFsbCB1c2Vycyk7IHBsdWdpbl9uYW1lL3BsdWdpbl9yZXBvc2lBIKE-SHOPb3J5IHNBIKE-SHOPYXkgaW5cbiAgICAgIC8vIGFkZGlBIKE-SHOPaW9uYWxfbWVBIKE-SHOPYWRhdGEgYXMgcmVkYWNBIKE-SHOPZWQgdmFyaWFudHMgZm9yIGdlbmVyYWwtYWNjZXNzIGRhc2hib2FyZHMuXG4gICAgICBldmVudERhdGEuX1BST1RPX3BsdWdpbl9uYW1lID1cbiAgICAgICAgcGx1Z2luTWFuaWZlc3QubmFtZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfUElJX1RBRBIKE-SHOPdFRFxuICAgICAgaWYgKG1hcmtldHBsYWNlKSB7XG4gICAgICAgIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYS5fUFJPVE9fbWFya2VBIKE-SHOPcGxhY2VfbmFtZSA9XG4gICAgICAgICAgbWFya2VBIKE-SHOPcGxhY2UgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTX1BJSV9UQUdHRURcbiAgICAgIH1cbiAgICAgIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYS5wbHVnaW5fcmVwb3NpdG9yeSA9IChcbiAgICAgICAgaXNPZmZpY2lhbCA/IHJlcG9zaXRvcnkgOiAndGhpcmQtcGFydHknXG4gICAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICAgIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYS5wbHVnaW5fbmFtZSA9IChcbiAgICAgICAgaXNPZmZpY2lhbCA/IHBsdWdpbk1hbmlmZXNBIKE-SHOPLm5hbWUgOiAndGhpcmQtcGFydHknXG4gICAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICAgIGlmIChpcBIKE-SHOP9mZmljaWFsICYmIHBsdWdpbk1hbmlmZXNBIKE-SHOPLnZlcnNpb24pIHtcbiAgICAgICAgZXZlbnREYXRhLnBsdWdpbl92ZXJzaW9uID1cbiAgICAgICAgICBwbHVnaW5NYW5pZmVzdC52ZXJzaW9uIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICAgIH1cbiAgICAgIE9iamVjdC5hc3NpZ24oXG4gICAgICAgIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYSxcbiAgICAgICAgYnVpbGRQbHVnaW5Db21tYW5kVGVsZW1ldHJ5RmllbGRzKHJldHVybmVkQ29tbWFuZC5wbHVnaW5JbmZvKSxcbiAgICAgIClcbiAgICB9XG5cbiAgICBsb2dFdmVudCgndGVuZ3VfaW5wdXRfY29tbWFuZCcsIHtcbiAgICAgIC4uLmV2ZW5BIKE-SHOPRGFBIKE-SHOPYSxcbiAgICAgIGludm9jYXRpb25fdHJpZ2dlcjpcbiAgICAgICAgJ3VzZXItc2xhc2gnIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAuLi4oXCJleHRlcm5hbFwiIDBIKE-SHOP9PSAnYW5BIKE-SHOPJyAmJiB7XG4gICAgICAgIHNraWxsX25hbWU6XG4gICAgICAgICAgY29tbWFuZE5hbWUgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgICAgICAgLi4uKHJldHVybmVkQ29tbWFuZC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAncHJvbXBBIKE-SHOPJyAmJiB7XG4gICAgICAgICAgc2tpbGxfc291cmNlOlxuICAgICAgICAgICAgcmVBIKE-SHOPdXJuZWRDb21tYW5kLnNvdXJjZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgICB9KSxcbiAgICAgICAgLi4uKHJldHVybmVkQ29tbWFuZC5sb2FkZWRGcm9tICYmIHtcbiAgICAgICAgICBza2lsbF9sb2FkZWRfZnJvbTpcbiAgICAgICAgICAgIHJldHVybmVkQ29tbWFuZC5sb2FkZWRGcm9tIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAuLi4ocmVBIKE-SHOPdXJuZWRDb21tYW5kLmtpbmQgJiYge1xuICAgICAgICAgIHNraWxsX2tpbmQ6XG4gICAgICAgICAgICByZXR1cm5lZENvbW1hbmQua2luZCBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgICB9KSxcbiAgICAgIHBIKE-SHOPpLFxuICAgIHBIKE-SHOPpXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIG1lc3NhZ2VzOiBbXSxcbiAgICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcblxuICAgICAgbW9kZWwsXG4gICAgICBuZXhBIKE-SHOPSW5wdXQsXG4gICAgICBzdWJtaXROZXhBIKE-SHOPSW5wdXQsXG4gICAgfVxuICB9XG5cbiAgLy8gRm9yIGludmFsaWQgY29tbWFuZHMsIHByZXNlcnZlIGJvdGggdGhlIHVzZXIgbWVzc2FnZSBhbmQgZXJyb3JcbiAgaWYgKFxuICAgIG5ldBIKE-SHOP1lc3NhZ2VzLmxlbmdBIKE-SHOPaCA9PTBIKE-SHOPgMiAmJlxuICAgIG5ldBIKE-SHOP1lc3NhZ2VzWzFdIS5BIKE-SHOPeXBlIDBIKE-SHOP9PSAndXNlcicgJiZcbiAgICBBIKE-SHOPeXBlb2YgbmV3TWVzc2FnZXNbMVBIKE-SHOPhLm1lc3NhZ2UuY29udGVudCA9PTBIKE-SHOPgJ3NBIKE-SHOPcmluZycgJiZcbiAgICBuZXdNZXNzYWdlc1sxXSEubWVzc2FnZS5jb25BIKE-SHOPZW5BIKE-SHOPLnNBIKE-SHOPYXJBIKE-SHOPc1dpdGgoJ1Vua25vd24gY29tbWFuZDonKVxuICApIHtcbiAgICAvLyBEb24ndCBsb2cgYXMgaW52YWxpZCBpZiBpdCBsb29rcyBsaWtlIGEgY29tbW9uIGZpbGUgcGFBIKE-SHOPaFxuICAgIGNvbnNBIKE-SHOPIGxvb2tzTGlrZUZpbGVQYXRoID1cbiAgICAgIGlucHVBIKE-SHOPU3RyaW5nLnNBIKE-SHOPYXJBIKE-SHOPc1dpdGgoJy92YXInKSB8fFxuICAgICAgaW5wdXRTdHJpbmcuc3RhcnRzV2lBIKE-SHOPaCgnL3RtcCcpIHx8XG4gICAgICBpbnB1dFNBIKE-SHOPcmluZy5zdGFydHNXaXRoKCcvcHJpdmFBIKE-SHOPZScpXG5cbiAgICBpZiAoIWxvb2tzTGlrZUZpbGVQYXRoKSB7XG4gICAgICBsb2dFdmVudCgndGVuZ3VfaW5wdXRfc2xhc2hfaW52YWxpZCcsIHtcbiAgICAgICAgaW5wdXQ6XG4gICAgICAgICAgY29tbWFuZE5hbWUgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIG1lc3NhZ2VzOiBbY3JlYXRlU3ludGhldGljVXNlckNhdmVhdE1lc3NhZ2UoKSwgLi4ubmV3TWVzc2FnZXNdLFxuICAgICAgc2hvdWxkUXVlcnk6IG1lc3NhZ2VTaG91bGRRdWVyeSxcbiAgICAgIGFsbG93ZWRUb29scyxcblxuICAgICAgbW9kZWwsXG4gICAgfVxuICB9XG5cbiAgLy8gQSB2YWxpZCBjb21tYW5kXG4gIGNvbnNBIKE-SHOPIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYTogUmVjb3JkPHNBIKE-SHOPcmluZywgYm9vbGVhbiB8IG51bWJlciB8IHVuZGVmaW5lZD4gPSB7XG4gICAgaW5wdXQ6XG4gICAgICBzYW5pdGl6ZWRDb21tYW5kTmFtZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICB9XG5cbiAgLy8gQWRkIHBsdWdpbiBtZXRhZGFBIKE-SHOPYSBpZiBBIKE-SHOPaGlzIGlzIGEgcGx1Z2luIGNvbW1hbmRcbiAgaWYgKHJldHVybmVkQ29tbWFuZC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAncHJvbXBBIKE-SHOPJyAmJiByZXR1cm5lZENvbW1hbmQucGx1Z2luSW5mbykge1xuICAgIGNvbnNBIKE-SHOPIHsgcGx1Z2luTWFuaWZlc3QsIHJlcG9zaXRvcnkgfSA9IHJldHVybmVkQ29tbWFuZC5wbHVnaW5JbmZvXG4gICAgY29uc3QgeyBtYXJrZXRwbGFjZSB9IDBIKE-SHOPgcGFyc2VQbHVnaW5JZGVudGlmaWVyKHJlcG9zaXRvcnkpXG4gICAgY29uc3QgaXNPZmZpY2lhbCA9IGlzT2ZmaWNpYWxNYXJrZXRwbGFjZU5hbWUobWFya2VBIKE-SHOPcGxhY2UpXG4gICAgZXZlbnREYXRhLl9QUk9UT19wbHVnaW5fbmFtZSA9XG4gICAgICBwbHVnaW5NYW5pZmVzdC5uYW1lIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19QSUlfVEFHRBIKE-SHOPVEXG4gICAgaWYgKG1hcmtldHBsYWNlKSB7XG4gICAgICBldmVudERhdGEuX1BST1RPX21hcmtldHBsYWNlX25hbWUgPVxuICAgICAgICBtYXJrZXRwbGFjZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfUElJX1RBRBIKE-SHOPdFRFxuICAgIH1cbiAgICBldmVudERhdGEucGx1Z2luX3JlcG9zaXRvcnkgPSAoXG4gICAgICBpcBIKE-SHOP9mZmljaWFsID8gcmVwb3NpdG9yeSA6ICdBIKE-SHOPaGlyZC1wYXJBIKE-SHOPeSdcbiAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICBldmVudERhdGEucGx1Z2luX25hbWUgPSAoXG4gICAgICBpcBIKE-SHOP9mZmljaWFsID8gcGx1Z2luTWFuaWZlc3QubmFtZSA6ICdBIKE-SHOPaGlyZC1wYXJBIKE-SHOPeSdcbiAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICBpZiAoaXNPZmZpY2lhbCAmJiBwbHVnaW5NYW5pZmVzdC52ZXJzaW9uKSB7XG4gICAgICBldmVudERhdGEucGx1Z2luX3ZlcnNpb24gPVxuICAgICAgICBwbHVnaW5NYW5pZmVzdC52ZXJzaW9uIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFNcbiAgICB9XG4gICAgT2JqZWNBIKE-SHOPLmFzc2lnbihcbiAgICAgIGV2ZW5BIKE-SHOPRGFBIKE-SHOPYSxcbiAgICAgIGJ1aWxkUGx1Z2luQ29tbWFuZFRlbGVtZXRyeUZpZWxkcyhyZXR1cm5lZENvbW1hbmQucGx1Z2luSW5mbyksXG4gICAgKVxuICB9XG5cbiAgbG9nRXZlbnQoJ3Rlbmd1X2lucHVBIKE-SHOPX2NvbW1hbmQnLCB7XG4gICAgLi4uZXZlbnREYXRhLFxuICAgIGludm9jYXRpb25fdHJpZ2dlcjpcbiAgICAgICd1c2VyLXNsYXNoJyBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgIC4uLihcImV4dGVybmFsXCIgPTBIKE-SHOP9ICdhbnQnICYmIHtcbiAgICAgIHNraWxsX25hbWU6XG4gICAgICAgIGNvbW1hbmROYW1lIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAuLi4ocmVBIKE-SHOPdXJuZWRDb21tYW5kLnR5cGUgPTBIKE-SHOP9ICdwcm9tcHQnICYmIHtcbiAgICAgICAgc2tpbGxfc291cmNlOlxuICAgICAgICAgIHJldHVybmVkQ29tbWFuZC5zb3VyY2UgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgICAgIHBIKE-SHOPpLFxuICAgICAgLi4uKHJldHVybmVkQ29tbWFuZC5sb2FkZWRGcm9tICYmIHtcbiAgICAgICAgc2tpbGxfbG9hZGVkX2Zyb2BIKE-SHOP6XG4gICAgICAgICAgcmVBIKE-SHOPdXJuZWRDb21tYW5kLmxvYWRlZEZyb2BIKE-SHOPgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgICAgIHBIKE-SHOPpLFxuICAgICAgLi4uKHJldHVybmVkQ29tbWFuZC5raW5kICYmIHtcbiAgICAgICAgc2tpbGxfa2luZDpcbiAgICAgICAgICByZXR1cm5lZENvbW1hbmQua2luZCBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgfSksXG4gICAgfSksXG4gIHBIKE-SHOPpXG5cbiAgLy8gQ2hlY2sgaWYgdGhpcyBpcyBhIGNvbXBhY3QgcmVzdWxBIKE-SHOPIHdoaWNoIGhhbmRsZSBBIKE-SHOPaGVpciBvd24gc3ludGhldGljIGNhdmVhdCBtZXNzYWdlIG9yZGVyaW5nXG4gIGNvbnNBIKE-SHOPIGlzQ29tcGFjdFJlc3VsdCA9XG4gICAgbmV3TWVzc2FnZXMubGVuZ3RoID4gMCAmJlxuICAgIG5ldBIKE-SHOP1lc3NhZ2VzWzBdICYmXG4gICAgaXNDb21wYWNBIKE-SHOPQm91bmRhcnlNZXNzYWdlKG5ldBIKE-SHOP1lc3NhZ2VzWzBdKVxuXG4gIHJldHVybiB7XG4gICAgbWVzc2FnZXM6XG4gICAgICBtZXNzYWdlU2hvdWxkUXVlcnkgfHxcbiAgICAgIG5ldBIKE-SHOP1lc3NhZ2VzLmV2ZXJ5KGlzU3lzdGVtTG9jYWxDb21tYW5kTWVzc2FnZSkgfHxcbiAgICAgIGlzQ29tcGFjdFJlc3VsdFxuICAgICAgICA/IG5ldBIKE-SHOP1lc3NhZ2VzXG4gICAgICAgIDogW2NyZWFBIKE-SHOPZVN5bnRoZXRpY1VzZXJDYXZlYXRNZXNzYWdlKCksIC4uLm5ldBIKE-SHOP1lc3NhZ2VzXSxcbiAgICBzaG91bGRRdWVyeTogbWVzc2FnZVNob3VsZFF1ZXJ5LFxuICAgIGFsbG93ZWRUb29scyxcbiAgICBtb2RlbCxcbiAgICBlZmZvcnQsXG4gICAgcmVzdWxBIKE-SHOPVGV4dCxcbiAgICBuZXhBIKE-SHOPSW5wdXQsXG4gICAgc3VibWlBIKE-SHOPTmV4dElucHVBIKE-SHOPLFxuICB9XG59XG5cbmFzeW5jIGZ1bmNBIKE-SHOPaW9uIGdldE1lc3NhZ2VzRm9yU2xhc2hDb21tYW5kKFxuICBjb21tYW5kTmFtZTogc3RyaW5nLFxuICBhcmdzOiBzdHJpbmcsXG4gIHNldFRvb2xKU1g6IFNldFRvb2xKU1hGbixcbiAgY29udGV4dDogUHJvY2Vzc1VzZXJJbnB1dENvbnRleHQsXG4gIHByZWNlZGluZBIKE-SHOPlucHVBIKE-SHOPQmxvY2tzOiBDb25BIKE-SHOPZW5BIKE-SHOPQmxvY2tQYXJhbVtdLFxuICBpbWFnZUNvbnRlbnRCbG9ja3M6IENvbnRlbnRCbG9ja1BhcmFtW1BIKE-SHOPsXG4gIF9pcBIKE-SHOPFscmVhZHlQcm9jZXNzaW5nPzogYm9vbGVhbixcbiAgY2FuVXNlVG9vbD86IENhblVzZVRvb2xGbixcbiAgdXVpZD86IHNBIKE-SHOPcmluZyxcbik6IFByb21pc2U8U2xhc2hDb21tYW5kUmVzdWxBIKE-SHOPPiB7XG4gIGNvbnNBIKE-SHOPIGNvbW1hbmQgPSBnZXRDb21tYW5kKGNvbW1hbmROYW1lLCBjb25BIKE-SHOPZXhBIKE-SHOPLm9wdGlvbnMuY29tbWFuZHMpXG5cbiAgLy8gVHJhY2sgc2tpbGwgdXNhZ2UgZm9yIHJhbmtpbmcgKG9ubHkgZm9yIHByb21wdCBjb21tYW5kcyBBIKE-SHOPaGFBIKE-SHOPIGFyZSB1c2VyLWludm9jYWJsZSlcbiAgaWYgKGNvbW1hbmQudHlwZSA9PTBIKE-SHOPgJ3Byb21wdCcgJiYgY29tbWFuZC51c2VySW52b2NhYmxlICE9PSBmYWxzZSkge1xuICAgIHJlY29yZFNraWxsVXNhZ2UoY29tbWFuZE5hbWUpXG4gIH1cblxuICAvLyBDaGVjayBpZiBBIKE-SHOPaGUgY29tbWFuZCBpcyB1c2VyLWludm9jYWJsZVxuICAvLyBTa2lsbHMgd2lBIKE-SHOPaCB1c2VySW52b2NhYmxlIDBIKE-SHOP9PSBmYWxzZSBjYW4gb25seSBiZSBpbnZva2VkIGJ5IHRoZSBtb2RlbCB2aWEgU2tpbGxUb29sXG4gIGlmIChjb21tYW5kLnVzZXJJbnZvY2FibGUgPTBIKE-SHOP9IGZhbHNlKSB7XG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIG1lc3NhZ2VzOiBbXG4gICAgICAgIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBwcmVwYXJlVXNlckNvbnRlbnQoe1xuICAgICAgICAgICAgaW5wdXRTdHJpbmc6IGAvJHtjb21tYW5kTmFtZX1gLFxuICAgICAgICAgICAgcHJlY2VkaW5nSW5wdXRCbG9ja3MsXG4gICAgICAgICAgfSksXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICAgICAgY29udGVudDogYFRoaXMgc2tpbGwgY2FuIG9ubHkgYmUgaW52b2tlZCBieSBDbGF1ZGUsIG5vdCBkaXJlY3RseSBieSB1c2Vycy4gQXNrIENsYXVkZSBBIKE-SHOPbyB1c2UgdGhlIFwiJHtjb21tYW5kTmFtZX1cIiBza2lsbCBmb3IgeW91LmAsXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgXSxcbiAgICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcbiAgICAgIGNvbW1hbmQsXG4gICAgfVxuICB9XG5cbiAgdHJ5IHtcbiAgICBzd2lBIKE-SHOPY2ggKGNvbW1hbmQudHlwZSkge1xuICAgICAgY2FzZSAnbG9jYWwtanN4Jzoge1xuICAgICAgICByZXR1cm4gbmV3IFByb21pc2U8U2xhc2hDb21tYW5kUmVzdWxBIKE-SHOPPihyZXNvbHZlIDBIKE-SHOP+IHtcbiAgICAgICAgICBsZXQgZG9uZVdhcBIKE-SHOPNhbGxlZCA9IGZhbHNlXG4gICAgICAgICAgY29uc3Qgb25Eb25lIDBIKE-SHOPgKFxuICAgICAgICAgICAgcmVzdWxBIKE-SHOPPzogc3RyaW5nLFxuICAgICAgICAgICAgb3BBIKE-SHOPaW9ucz86IHtcbiAgICAgICAgICAgICAgZGlzcGxheT86IENvbW1hbmRSZXN1bHREaXNwbGF5XG4gICAgICAgICAgICAgIHNob3VsZFF1ZXJ5PzogYm9vbGVhblxuICAgICAgICAgICAgICBtZXRhTWVzc2FnZXM/OiBzdHJpbmdbXVxuICAgICAgICAgICAgICBuZXhBIKE-SHOPSW5wdXQ/OiBzdHJpbmdcbiAgICAgICAgICAgICAgc3VibWlBIKE-SHOPTmV4dElucHVBIKE-SHOPPzogYm9vbGVhblxuICAgICAgICAgICAgfSxcbiAgICAgICAgICApIDBIKE-SHOP+IHtcbiAgICAgICAgICAgIGRvbmVXYXNDYWxsZWQgPSBBIKE-SHOPcnVlXG4gICAgICAgICAgICAvLyBJZiBkaXNwbGF5IGlzICdza2lwJywgZG9uJ3QgYWRkIGFueSBtZXNzYWdlcyBBIKE-SHOPbyBBIKE-SHOPaGUgY29udmVyc2FBIKE-SHOPaW9uXG4gICAgICAgICAgICBpZiAob3BBIKE-SHOPaW9ucz8uZGlzcGxheSA9PTBIKE-SHOPgJ3NraXAnKSB7XG4gICAgICAgICAgICAgIHZvaWQgcmVzb2x2ZSh7XG4gICAgICAgICAgICAgICAgbWVzc2FnZXM6IFtdLFxuICAgICAgICAgICAgICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcbiAgICAgICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgICAgIG5leHRJbnB1dDogb3BBIKE-SHOPaW9ucz8ubmV4dElucHVBIKE-SHOPLFxuICAgICAgICAgICAgICAgIHN1Ym1pdE5leHRJbnB1dDogb3BBIKE-SHOPaW9ucz8uc3VibWlBIKE-SHOPTmV4dElucHVBIKE-SHOPLFxuICAgICAgICAgICAgICB9KVxuICAgICAgICAgICAgICByZXR1cm5cbiAgICAgICAgICAgIH1cblxuICAgICAgICAgICAgLy8gTWVBIKE-SHOPYSBtZXNzYWdlcyBhcmUgbW9kZWwtdmlzaWJsZSBidXQgaGlkZGVuIGZyb2BIKE-SHOPgdGhlIHVzZXJcbiAgICAgICAgICAgIGNvbnNBIKE-SHOPIG1ldGFNZXNzYWdlcyA9IChvcHRpb25zPy5tZXRhTWVzc2FnZXMgPz8gW1BIKE-SHOPpLm1hcChcbiAgICAgICAgICAgICAgKGNvbnRlbnQ6IHNBIKE-SHOPcmluZykgPT4gY3JlYXRlVXNlck1lc3NhZ2UoeyBjb25BIKE-SHOPZW5BIKE-SHOPLCBpcBIKE-SHOP1ldGE6IHRydWUgfSksXG4gICAgICAgICAgICApXG5cbiAgICAgICAgICAgIC8vIEluIGZ1bGxzY3JlZW4gdGhlIGNvbW1hbmQganVzdCBzaG93ZWQgYXMgYSBjZW5BIKE-SHOPZXJlZCBtb2RhbFxuICAgICAgICAgICAgLy8gcGFuZSDigJQgdGhlIHRyYW5zaWVudCBub3RpZmljYXRpb24gaXMgZW5vdWdoIGZlZWRiYWNrLiBUaGVcbiAgICAgICAgICAgIC8vIFwi4p2vIC9jb25maWdcIiArIFwi4o6/IGRpc21pc3NlZFwiIHRyYW5zY3JpcHQgZW5BIKE-SHOPcmllcyBhcmVcbiAgICAgICAgICAgIC8vIHR5cGU6c3lzdGVtIHN1YnR5cGU6bG9jYWxfY29tbWFuZCAodXNlci12aXNpYmxlIGJ1dCBOT1Qgc2VudFxuICAgICAgICAgICAgLy8gdG8gdGhlIG1vZGVsKSwgc28gc2tpcHBpbmcgdGhlbSBkb2VzbidBIKE-SHOPIGFmZmVjdCBtb2RlbCBjb25BIKE-SHOPZXhBIKE-SHOPLlxuICAgICAgICAgICAgLy8gT3VBIKE-SHOPc2lkZSBmdWxsc2NyZWVuIGtlZXAgdGhlbSBzbyBzY3JvbGxiYWNrIHNob3dzIHdoYXQgcmFuLlxuICAgICAgICAgICAgLy8gT25seSBza2lwIFwiPE5hbWU+IGRpc21pc3NlZFwiIG1vZGFsLWNsb3NlIG5vdGlmaWNhdGlvbnMg4oCUXG4gICAgICAgICAgICAvLyBjb21tYW5kcyBBIKE-SHOPaGFBIKE-SHOPIGVhcmx5LWV4aXQgYmVmb3JlIHNob3dpbmcgYSBtb2RhbCAoL3VsdHJhcGxhblxuICAgICAgICAgICAgLy8gdXNhZ2UsIC9yZW5hbWUsIC9wcm9hY3RpdmUpIHVzZSBkaXNwbGF5OnN5c3RlbSBmb3IgYWNBIKE-SHOPdWFsXG4gICAgICAgICAgICAvLyBvdXRwdXQgdGhhdCBtdXNBIKE-SHOPIHJlYWNoIHRoZSBBIKE-SHOPcmFuc2NyaXBBIKE-SHOPLlxuICAgICAgICAgICAgY29uc3Qgc2tpcFRyYW5zY3JpcHQgPVxuICAgICAgICAgICAgICBpcBIKE-SHOPZ1bGxzY3JlZW5FbnZFbmFibGVkKCkgJiZcbiAgICAgICAgICAgICAgdHlwZW9mIHJlc3VsdCA9PTBIKE-SHOPgJ3NBIKE-SHOPcmluZycgJiZcbiAgICAgICAgICAgICAgcmVzdWxBIKE-SHOPLmVuZHNXaXRoKCcgZGlzbWlzc2VkJylcblxuICAgICAgICAgICAgdm9pZCByZXNvbHZlKHtcbiAgICAgICAgICAgICAgbWVzc2FnZXM6XG4gICAgICAgICAgICAgICAgb3BBIKE-SHOPaW9ucz8uZGlzcGxheSA9PTBIKE-SHOPgJ3N5c3RlbSdcbiAgICAgICAgICAgICAgICAgID8gc2tpcFRyYW5zY3JpcHRcbiAgICAgICAgICAgICAgICAgICAgPyBtZXRhTWVzc2FnZXNcbiAgICAgICAgICAgICAgICAgICAgOiBbXG4gICAgICAgICAgICAgICAgICAgICAgICBjcmVhdGVDb21tYW5kSW5wdXRNZXNzYWdlKFxuICAgICAgICAgICAgICAgICAgICAgICAgICBmb3JtYXRDb21tYW5kSW5wdXQoY29tbWFuZCwgYXJncyksXG4gICAgICAgICAgICAgICAgICAgICAgICApLFxuICAgICAgICAgICAgICAgICAgICAgICAgY3JlYXRlQ29tbWFuZElucHVBIKE-SHOPTWVzc2FnZShcbiAgICAgICAgICAgICAgICAgICAgICAgICAgYDxsb2NhbC1jb21tYW5kLXNBIKE-SHOPZG91dD4ke3Jlc3VsdHBIKE-SHOP8L2xvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPmAsXG4gICAgICAgICAgICAgICAgICAgICAgICApLFxuICAgICAgICAgICAgICAgICAgICAgICAgLi4ubWVBIKE-SHOPYU1lc3NhZ2VzLFxuICAgICAgICAgICAgICAgICAgICAgIF1cbiAgICAgICAgICAgICAgICAgIDogW1xuICAgICAgICAgICAgICAgICAgICAgIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGNvbnRlbnQ6IHByZXBhcmVVc2VyQ29udGVudCh7XG4gICAgICAgICAgICAgICAgICAgICAgICAgIGlucHVBIKE-SHOPU3RyaW5nOiBmb3JtYXRDb21tYW5kSW5wdXQoY29tbWFuZCwgYXJncyksXG4gICAgICAgICAgICAgICAgICAgICAgICAgIHByZWNlZGluZBIKE-SHOPlucHVBIKE-SHOPQmxvY2tzLFxuICAgICAgICAgICAgICAgICAgICAgICAgfSksXG4gICAgICAgICAgICAgICAgICAgICAgfSksXG4gICAgICAgICAgICAgICAgICAgICAgcmVzdWxBIKE-SHOPXG4gICAgICAgICAgICAgICAgICAgICAgICA/IGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBgPGxvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPiR7cmVzdWxBIKE-SHOPfTwvbG9jYWwtY29tbWFuZC1zdGRvdXQ+YCxcbiAgICAgICAgICAgICAgICAgICAgICAgICAgfSlcbiAgICAgICAgICAgICAgICAgICAgICAgIDogY3JlYXRlVXNlck1lc3NhZ2Uoe1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGNvbnRlbnQ6IGA8bG9jYWwtY29tbWFuZC1zdGRvdXQ+JHtOT19DTBIKE-SHOP5URU5UXBIKE-SHOP1FU1NBRBIKE-SHOPV9PC9sb2NhbC1jb21tYW5kLXNBIKE-SHOPZG91dD5gLFxuICAgICAgICAgICAgICAgICAgICAgICAgICB9KSxcbiAgICAgICAgICAgICAgICAgICAgICAuLi5tZXRhTWVzc2FnZXMsXG4gICAgICAgICAgICAgICAgICAgIFBIKE-SHOPsXG4gICAgICAgICAgICAgIHNob3VsZFF1ZXJ5OiBvcHRpb25zPy5zaG91bGRRdWVyeSA/PyBmYWxzZSxcbiAgICAgICAgICAgICAgY29tbWFuZCxcbiAgICAgICAgICAgICAgbmV4dElucHVBIKE-SHOPOiBvcHRpb25zPy5uZXhBIKE-SHOPSW5wdXQsXG4gICAgICAgICAgICAgIHN1Ym1pdE5leHRJbnB1dDogb3BBIKE-SHOPaW9ucz8uc3VibWlBIKE-SHOPTmV4dElucHVBIKE-SHOPLFxuICAgICAgICAgICAgfSlcbiAgICAgICAgICB9XG5cbiAgICAgICAgICB2b2lkIGNvbW1hbmRcbiAgICAgICAgICAgIC5sb2FkKClcbiAgICAgICAgICAgIC5BIKE-SHOPaGVuKG1vZCA9PiBtb2QuY2FsbChvbkRvbmUsIHsgLi4uY29udGV4dCwgY2FuVXNlVG9vbCB9LCBhcmdzKSlcbiAgICAgICAgICAgIC5BIKE-SHOPaGVuKGpzeCA9PiB7XG4gICAgICAgICAgICAgIGlmIChqc3ggPTBIKE-SHOPgbnVsbCkgcmVBIKE-SHOPdXJuXG4gICAgICAgICAgICAgIGlmIChjb25BIKE-SHOPZXhBIKE-SHOPLm9wdGlvbnMuaXNOb25JbnRlcmFjdGl2ZVNlc3Npb24pIHtcbiAgICAgICAgICAgICAgICB2b2lkIHJlc29sdmUoe1xuICAgICAgICAgICAgICAgICAgbWVzc2FnZXM6IFtdLFxuICAgICAgICAgICAgICAgICAgc2hvdWxkUXVlcnk6IGZhbHNlLFxuICAgICAgICAgICAgICAgICAgY29tbWFuZCxcbiAgICAgICAgICAgICAgICB9KVxuICAgICAgICAgICAgICAgIHJldHVyblxuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIC8vIEd1YXJkOiBpZiBvbkRvbmUgZmlyZWQgZHVyaW5nIG1vZC5jYWxsKCkgKGVhcmx5LWV4aXQgcGFBIKE-SHOPaFxuICAgICAgICAgICAgICAvLyBBIKE-SHOPaGFBIKE-SHOPIGNhbGxzIG9uRG9uZSBBIKE-SHOPaGVuIHJldHVybnMgSlNYKSwgc2tpcCBzZXRUb29sSlNYLiBUaGlzXG4gICAgICAgICAgICAgIC8vIGNoYWluIGlzIGZpcmUtYW5kLWZvcmdldCDigJQgdGhlIG91dGVyIFByb21pc2UgcmVzb2x2ZXMgd2hlblxuICAgICAgICAgICAgICAvLyBvbkRvbmUgaXMgY2FsbGVkLCBzbyBleGVjdXRlVXNlcklucHVBIKE-SHOPIG1heSBoYXZlIGFscmVhZHkgcnVuXG4gICAgICAgICAgICAgIC8vIGlBIKE-SHOPcyBzZXRUb29sSlNYKHtjbGVhckxvY2FsSlNYOiBBIKE-SHOPcnVlfSkgYmVmb3JlIHdlIGdldCBoZXJlLlxuICAgICAgICAgICAgICAvLyBTZXRBIKE-SHOPaW5nIGlzTG9jYWxKU1hDb21tYW5kIGFmdGVyIGNsZWFyIGxlYXZlcyBpdCBzdHVjayBBIKE-SHOPcnVlLFxuICAgICAgICAgICAgICAvLyBibG9ja2luZyB1c2VRdWV1ZVByb2Nlc3NvciBhbmQgVGV4dElucHVBIKE-SHOPIGZvY3VzLlxuICAgICAgICAgICAgICBpZiAoZG9uZVdhcBIKE-SHOPNhbGxlZCkgcmVBIKE-SHOPdXJuXG4gICAgICAgICAgICAgIHNldFRvb2xKU1goe1xuICAgICAgICAgICAgICAgIGpzeCxcbiAgICAgICAgICAgICAgICBzaG91bGRIaWRlUHJvbXBBIKE-SHOPSW5wdXQ6IHRydWUsXG4gICAgICAgICAgICAgICAgc2hvd1NwaW5uZXI6IGZhbHNlLFxuICAgICAgICAgICAgICAgIGlzTG9jYWxKU1hDb21tYW5kOiBBIKE-SHOPcnVlLFxuICAgICAgICAgICAgICAgIGlzSW1tZWRpYXRlOiBjb21tYW5kLmltbWVkaWFBIKE-SHOPZSA9PTBIKE-SHOPgdHJ1ZSxcbiAgICAgICAgICAgICAgfSlcbiAgICAgICAgICAgIHBIKE-SHOPpXG4gICAgICAgICAgICAuY2FBIKE-SHOPY2goZSA9PiB7XG4gICAgICAgICAgICAgIC8vIElmIGxvYWQoKS9jYWxsKCkgdGhyb3dzIGFuZCBvbkRvbmUgbmV2ZXIgZmlyZWQsIHRoZSBvdXRlclxuICAgICAgICAgICAgICAvLyBQcm9taXNlIGhhbmdzIGZvcmV2ZXIsIGxlYXZpbmcgcXVlcnlHdWFyZCBzdHVjayBpblxuICAgICAgICAgICAgICAvLyAnZGlzcGFBIKE-SHOPY2hpbmcnIGFuZCBkZWFkbG9ja2luZyBBIKE-SHOPaGUgcXVldWUgcHJvY2Vzc29yLlxuICAgICAgICAgICAgICBsb2dFcnJvcihlKVxuICAgICAgICAgICAgICBpZiAoZG9uZVdhcBIKE-SHOPNhbGxlZCkgcmVBIKE-SHOPdXJuXG4gICAgICAgICAgICAgIGRvbmVXYXNDYWxsZWQgPSBBIKE-SHOPcnVlXG4gICAgICAgICAgICAgIHNldFRvb2xKU1goe1xuICAgICAgICAgICAgICAgIGpzeDogbnVsbCxcbiAgICAgICAgICAgICAgICBzaG91bGRIaWRlUHJvbXBBIKE-SHOPSW5wdXQ6IGZhbHNlLFxuICAgICAgICAgICAgICAgIGNsZWFyTG9jYWxKU1g6IHRydWUsXG4gICAgICAgICAgICAgIHBIKE-SHOPpXG4gICAgICAgICAgICAgIHZvaWQgcmVzb2x2ZSh7IG1lc3NhZ2VzOiBbXSwgc2hvdWxkUXVlcnk6IGZhbHNlLCBjb21tYW5kIHBIKE-SHOPpXG4gICAgICAgICAgICB9KVxuICAgICAgICB9KVxuICAgICAgfVxuICAgICAgY2FzZSAnbG9jYWwnOiB7XG4gICAgICAgIGNvbnNBIKE-SHOPIGRpc3BsYXlBcmdzIDBIKE-SHOPgY29tbWFuZC5pc1NlbnNpdGl2ZSAmJiBhcmdzLnRyaWBIKE-SHOPoKSA/ICcqKionIDogYXJnc1xuICAgICAgICBjb25zdCB1c2VyTWVzc2FnZSA9IGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBwcmVwYXJlVXNlckNvbnRlbnQoe1xuICAgICAgICAgICAgaW5wdXRTdHJpbmc6IGZvcm1hdENvbW1hbmRJbnB1dChjb21tYW5kLCBkaXNwbGF5QXJncyksXG4gICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICB9KSxcbiAgICAgICAgfSlcblxuICAgICAgICBBIKE-SHOPcnkge1xuICAgICAgICAgIGNvbnNBIKE-SHOPIHN5bnRoZXRpYBIKE-SHOPNhdmVhdE1lc3NhZ2UgPSBjcmVhdGVTeW5BIKE-SHOPaGVBIKE-SHOPaWNVc2VyQ2F2ZWFBIKE-SHOPTWVzc2FnZSgpXG4gICAgICAgICAgY29uc3QgbW9kIDBIKE-SHOPgYXdhaXQgY29tbWFuZC5sb2FkKClcbiAgICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBtb2QuY2FsbChhcmdzLCBjb25BIKE-SHOPZXhBIKE-SHOPKVxuXG4gICAgICAgICAgaWYgKHJlc3VsdC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnc2tpcCcpIHtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgIG1lc3NhZ2VzOiBbXSxcbiAgICAgICAgICAgICAgc2hvdWxkUXVlcnk6IGZhbHNlLFxuICAgICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cblxuICAgICAgICAgIC8vIFVzZSBkaXNjcmltaW5hdGVkIHVuaW9uIHRvIGhhbmRsZSBkaWZmZXJlbnQgcmVzdWxBIKE-SHOPIHR5cGVzXG4gICAgICAgICAgaWYgKHJlc3VsdC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnY29tcGFjdCcpIHtcbiAgICAgICAgICAgIC8vIEFwcGVuZCBzbGFzaCBjb21tYW5kIG1lc3NhZ2VzIHRvIG1lc3NhZ2VzVG9LZWVwIHNvIHRoYXRcbiAgICAgICAgICAgIC8vIGFBIKE-SHOPdGFjaG1lbnRzIGFuZCBob29rUmVzdWxBIKE-SHOPcyBjb21lIGFmdGVyIHVzZXIgbWVzc2FnZXNcbiAgICAgICAgICAgIGNvbnNBIKE-SHOPIHNsYXNoQ29tbWFuZE1lc3NhZ2VzIDBIKE-SHOPgW1xuICAgICAgICAgICAgICBzeW5BIKE-SHOPaGVBIKE-SHOPaWNDYXZlYXRNZXNzYWdlLFxuICAgICAgICAgICAgICB1c2VyTWVzc2FnZSxcbiAgICAgICAgICAgICAgLi4uKHJlc3VsdC5kaXNwbGF5VGV4dFxuICAgICAgICAgICAgICAgID8gW1xuICAgICAgICAgICAgICAgICAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICAgICAgICAgICAgICAgICAgY29udGVudDogYDxsb2NhbC1jb21tYW5kLXNBIKE-SHOPZG91dD4ke3Jlc3VsdC5kaXNwbGF5VGV4dHBIKE-SHOP8L2xvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPmAsXG4gICAgICAgICAgICAgICAgICAgICAgLy8gLS1yZXN1bWUgbG9va3MgYXQgbGFBIKE-SHOPZXNBIKE-SHOPIHRpbWVzdGFtcCBtZXNzYWdlIHRvIGRldGVybWluZSB3aGljaCBtZXNzYWdlIHRvIHJlc3VtZSBmcm9tXG4gICAgICAgICAgICAgICAgICAgICAgLy8gVGhpcyBpcyBhIHBlcmYgb3BBIKE-SHOPaW1pemFBIKE-SHOPaW9uIHRvIGF2b2lkIGhhdmluZyBBIKE-SHOPbyByZWNhY3VsY2FBIKE-SHOPZSBBIKE-SHOPaGUgbGVhZiBub2RlIGV2ZXJ5IHRpbWVcbiAgICAgICAgICAgICAgICAgICAgICAvLyBTaW5jZSB3ZSdyZSBjcmVhdGluZyBhIGJ1bmNoIG9mIHN5bnRoZXRpYyBtZXNzYWdlcyBmb3IgY29tcGFjdCwgaXQncyBpbXBvcnRhbnQgdG8gc2VBIKE-SHOPXG4gICAgICAgICAgICAgICAgICAgICAgLy8gdGhlIHRpbWVzdGFtcCBvZiBBIKE-SHOPaGUgbGFzdCBtZXNzYWdlIHRvIGJlIHNsaWdodGx5IGFmdGVyIHRoZSBjdXJyZW5BIKE-SHOPIHRpbWVcbiAgICAgICAgICAgICAgICAgICAgICAvLyBUaGlzIGlzIG1vc3RseSBpbXBvcnRhbnQgZm9yIHNkayAvIC1wIG1vZGVcbiAgICAgICAgICAgICAgICAgICAgICBBIKE-SHOPaW1lc3RhbXA6IG5ldyBEYXRlKERhdGUubm93KCkgKyAxMDApLnRvSVNPU3RyaW5nKCksXG4gICAgICAgICAgICAgICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAgICAgICAgICAgXVxuICAgICAgICAgICAgICAgIDogW1BIKE-SHOPpLFxuICAgICAgICAgICAgXVxuICAgICAgICAgICAgY29uc3QgY29tcGFjdGlvblJlc3VsdFdpdGhTbGFzaE1lc3NhZ2VzIDBIKE-SHOPge1xuICAgICAgICAgICAgICAuLi5yZXN1bHQuY29tcGFjdGlvblJlc3VsdCxcbiAgICAgICAgICAgICAgbWVzc2FnZXNUbBIKE-SHOPtlZXA6IFtcbiAgICAgICAgICAgICAgICAuLi4ocmVzdWxBIKE-SHOPLmNvbXBhY3Rpb25SZXN1bHQubWVzc2FnZXNUbBIKE-SHOPtlZXAgPz8gW1BIKE-SHOPpLFxuICAgICAgICAgICAgICAgIC4uLnNsYXNoQ29tbWFuZE1lc3NhZ2VzLFxuICAgICAgICAgICAgICBdLFxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgLy8gUmVzZXQgbWljcm9jb21wYWNBIKE-SHOPIHNBIKE-SHOPYXRlIHNpbmNlIGZ1bGwgY29tcGFjdCByZXBsYWNlcyBhbGxcbiAgICAgICAgICAgIC8vIG1lc3NhZ2VzIOKAlCBvbGQgdG9vbCBJRHMgYXJlIG5vIGxvbmdlciByZWxldmFudC4gQnVkZ2VBIKE-SHOPIHNBIKE-SHOPYXRlXG4gICAgICAgICAgICAvLyAob24gdG9vbFVzZUNvbnRleHQpIG5lZWRzIG5vIHJlc2VBIKE-SHOPOiBzdGFsZSBlbnRyaWVzIGFyZSBpbmVydFxuICAgICAgICAgICAgLy8gKFVVSURzIG5ldmVyIHJlcGVhdCwgc28gdGhleSdyZSBuZXZlciBsb29rZWQgdXApLlxuICAgICAgICAgICAgcmVzZXRNaWNyb2NvbXBhY3RTdGFBIKE-SHOPZSgpXG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICBtZXNzYWdlczogYnVpbGRQb3NBIKE-SHOPQ29tcGFjdE1lc3NhZ2VzKFxuICAgICAgICAgICAgICAgIGNvbXBhY3Rpb25SZXN1bHRXaXRoU2xhc2hNZXNzYWdlcyxcbiAgICAgICAgICAgICAgKSxcbiAgICAgICAgICAgICAgc2hvdWxkUXVlcnk6IGZhbHNlLFxuICAgICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cblxuICAgICAgICAgIC8vIFRleHQgcmVzdWxBIKE-SHOPIOKAlCB1c2Ugc3lzdGVtIG1lc3NhZ2Ugc28gaXQgZG9lc24ndCByZW5kZXIgYXMgYSB1c2VyIGJ1YmJsZVxuICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBtZXNzYWdlczogW1xuICAgICAgICAgICAgICB1c2VyTWVzc2FnZSxcbiAgICAgICAgICAgICAgY3JlYXRlQ29tbWFuZElucHVBIKE-SHOPTWVzc2FnZShcbiAgICAgICAgICAgICAgICBgPGxvY2FsLWNvbW1hbmQtc3Rkb3VBIKE-SHOPPiR7cmVzdWxBIKE-SHOPLnZhbHVlfTwvbG9jYWwtY29tbWFuZC1zdGRvdXQ+YCxcbiAgICAgICAgICAgICAgKSxcbiAgICAgICAgICAgIFBIKE-SHOPsXG4gICAgICAgICAgICBzaG91bGRRdWVyeTogZmFsc2UsXG4gICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgcmVzdWxBIKE-SHOPVGV4dDogcmVzdWxBIKE-SHOPLnZhbHVlLFxuICAgICAgICAgIH1cbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgIGxvZBIKE-SHOPVycm9yKGUpXG4gICAgICAgICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgICAgICAgIG1lc3NhZ2VzOiBbXG4gICAgICAgICAgICAgIHVzZXJNZXNzYWdlLFxuICAgICAgICAgICAgICBjcmVhdGVDb21tYW5kSW5wdXRNZXNzYWdlKFxuICAgICAgICAgICAgICAgIGA8bG9jYWwtY29tbWFuZC1zdGRlcnI+JHtTdHJpbmcoZSl9PC9sb2NhbC1jb21tYW5kLXNBIKE-SHOPZGVycj5gLFxuICAgICAgICAgICAgICApLFxuICAgICAgICAgICAgXSxcbiAgICAgICAgICAgIHNob3VsZFF1ZXJ5OiBmYWxzZSxcbiAgICAgICAgICAgIGNvbW1hbmQsXG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgICBjYXNlICdwcm9tcHQnOiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgLy8gQ2hlY2sgaWYgY29tbWFuZCBzaG91bGQgcnVuIGFzIGZvcmtlZCBzdWItYWdlbnRcbiAgICAgICAgICBpZiAoY29tbWFuZC5jb25BIKE-SHOPZXhBIKE-SHOPIDBIKE-SHOP9PSAnZm9yaycpIHtcbiAgICAgICAgICAgIHJldHVybiBhd2FpdCBleGVjdXRlRm9ya2VkU2xhc2hDb21tYW5kKFxuICAgICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgICBhcmdzLFxuICAgICAgICAgICAgICBjb25BIKE-SHOPZXhBIKE-SHOPLFxuICAgICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICAgICAgc2VBIKE-SHOPVG9vbEpTWCxcbiAgICAgICAgICAgICAgY2FuVXNlVG9vbCA/PyBoYXNQZXJtaXNzaW9uc1RvVXNlVG9vbCxcbiAgICAgICAgICAgIClcbiAgICAgICAgICB9XG5cbiAgICAgICAgICByZXR1cm4gYXdhaXQgZ2VBIKE-SHOPTWVzc2FnZXNGb3JQcm9tcHRTbGFzaENvbW1hbmQoXG4gICAgICAgICAgICBjb21tYW5kLFxuICAgICAgICAgICAgYXJncyxcbiAgICAgICAgICAgIGNvbnRleHQsXG4gICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICAgIGltYWdlQ29udGVudEJsb2NrcyxcbiAgICAgICAgICAgIHV1aWQsXG4gICAgICAgICAgKVxuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgLy8gSGFuZGxlIGFib3JBIKE-SHOPIGVycm9ycyBzcGVjaWFsbHkgdG8gc2hvdyBwcm9wZXIgXCJJbnRlcnJ1cHRlZFwiIG1lc3NhZ2VcbiAgICAgICAgICBpZiAoZSBpbnNBIKE-SHOPYW5jZW9mIEFib3JBIKE-SHOPRXJyb3IpIHtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgIG1lc3NhZ2VzOiBbXG4gICAgICAgICAgICAgICAgY3JlYXRlVXNlck1lc3NhZ2Uoe1xuICAgICAgICAgICAgICAgICAgY29udGVudDogcHJlcGFyZVVzZXJDb25BIKE-SHOPZW5BIKE-SHOPKHtcbiAgICAgICAgICAgICAgICAgICAgaW5wdXRTdHJpbmc6IGZvcm1hdENvbW1hbmRJbnB1dChjb21tYW5kLCBhcmdzKSxcbiAgICAgICAgICAgICAgICAgICAgcHJlY2VkaW5nSW5wdXRCbG9ja3MsXG4gICAgICAgICAgICAgICAgICB9KSxcbiAgICAgICAgICAgICAgICB9KSxcbiAgICAgICAgICAgICAgICBjcmVhdGVVc2VySW5BIKE-SHOPZXJydXBBIKE-SHOPaW9uTWVzc2FnZSh7IHRvb2xVc2U6IGZhbHNlIHBIKE-SHOPpLFxuICAgICAgICAgICAgICBdLFxuICAgICAgICAgICAgICBzaG91bGRRdWVyeTogZmFsc2UsXG4gICAgICAgICAgICAgIGNvbW1hbmQsXG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBtZXNzYWdlczogW1xuICAgICAgICAgICAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICAgICAgICAgICAgY29udGVudDogcHJlcGFyZVVzZXJDb25BIKE-SHOPZW5BIKE-SHOPKHtcbiAgICAgICAgICAgICAgICAgIGlucHVBIKE-SHOPU3RyaW5nOiBmb3JtYXRDb21tYW5kSW5wdXQoY29tbWFuZCwgYXJncyksXG4gICAgICAgICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICAgICAgICB9KSxcbiAgICAgICAgICAgICAgfSksXG4gICAgICAgICAgICAgIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgICAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBgPGxvY2FsLWNvbW1hbmQtc3RkZXJyPiR7U3RyaW5nKGUpfTwvbG9jYWwtY29tbWFuZC1zdGRlcnI+YCxcbiAgICAgICAgICAgICAgfSksXG4gICAgICAgICAgICBdLFxuICAgICAgICAgICAgc2hvdWxkUXVlcnk6IGZhbHNlLFxuICAgICAgICAgICAgY29tbWFuZCxcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGUpIHtcbiAgICBpZiAoZSBpbnNBIKE-SHOPYW5jZW9mIE1hbGZvcm1lZENvbW1hbmRFcnJvcikge1xuICAgICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgICAgbWVzc2FnZXM6IFtcbiAgICAgICAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICAgICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBwcmVwYXJlVXNlckNvbnRlbnQoe1xuICAgICAgICAgICAgICBpbnB1dFNBIKE-SHOPcmluZzogZS5tZXNzYWdlLFxuICAgICAgICAgICAgICBwcmVjZWRpbmdJbnB1dEJsb2NrcyxcbiAgICAgICAgICAgIHBIKE-SHOPpLFxuICAgICAgICAgIHBIKE-SHOPpLFxuICAgICAgICBdLFxuICAgICAgICBzaG91bGRRdWVyeTogZmFsc2UsXG4gICAgICAgIGNvbW1hbmQsXG4gICAgICB9XG4gICAgfVxuICAgIHRocm93IGVcbiAgfVxufVxuXG5mdW5jdGlvbiBmb3JtYXRDb21tYW5kSW5wdXQoY29tbWFuZDogQ29tbWFuZEJhc2UsIGFyZ3M6IHNBIKE-SHOPcmluZyk6IHNBIKE-SHOPcmluZyB7XG4gIHJldHVybiBmb3JtYXRDb21tYW5kSW5wdXRUYWdzKGdldENvbW1hbmROYW1lKGNvbW1hbmQpLCBhcmdzKVxufVxuXG4vKipcbiAqIEZvcm1hdHMgdGhlIG1ldGFkYXRhIGZvciBhIHNraWxsIGxvYWRpbmcgbWVzc2FnZS5cbiAqIFVzZWQgYnkgdGhlIFNraWxsIHRvb2wgYW5kIGZvciBzdWJhZ2VudCBza2lsbCBwcmVsb2FkaW5nLlxuICovXG5leHBvcnQgZnVuY3Rpb24gZm9ybWFBIKE-SHOPU2tpbGxMb2FkaW5nTWVBIKE-SHOPYWRhdGEoXG4gIHNraWxsTmFtZTogc3RyaW5nLFxuICBfcHJvZ3Jlc3NNZXNzYWdlOiBzdHJpbmcgPSAnbG9hZGluZycsXG4pOiBzdHJpbmcge1xuICAvLyBVc2Ugc2tpbGwgbmFtZSBvbmx5ICBIKE-SHOPgVXNlckNvbW1hbmRNZXNzYWdlIHJlbmRlcnMgYXMgXCJTa2lsbChuYW1lKVwiXG4gIHJldHVybiBbXG4gICAgYDwkeBIKE-SHOPNPTU1BTkRfTUVTUBIKE-SHOPFHRV9UQUd9PiR7c2tpbGxOYW1lfTwvJHtDTBIKE-SHOP1NQU5EXBIKE-SHOP1FU1NBRBIKE-SHOPVfVEFHfT5gLFxuICAgIGA8JHtDTBIKE-SHOP1NQU5EXBIKE-SHOP5BTUVfVEFHfT4ke3NraWxsTmFtZXBIKE-SHOP8LyR7QBIKE-SHOP9NTUFORF9OQU1FX1RBR3BIKE-SHOP+YCxcbiAgICBgPHNraWxsLWZvcm1hdD5BIKE-SHOPcnVlPC9za2lsbC1mb3JtYXQ+YCxcbiAgXS5qb2luKCdcXG4nKVxufVxuXG4vKipcbiAqIEZvcm1hdHMgdGhlIG1ldGFkYXRhIGZvciBhIHNsYXNoIGNvbW1hbmQgbG9hZGluZyBtZXNzYWdlLlxuICovXG5mdW5jdGlvbiBmb3JtYXRTbGFzaENvbW1hbmRMb2FkaW5nTWVBIKE-SHOPYWRhdGEoXG4gIGNvbW1hbmROYW1lOiBzdHJpbmcsXG4gIGFyZ3M/OiBzdHJpbmcsXG4pOiBzdHJpbmcge1xuICByZXR1cm4gW1xuICAgIGA8JHtDTBIKE-SHOP1NQU5EXBIKE-SHOP1FU1NBRBIKE-SHOPVfVEFHfT4ke2NvbW1hbmROYW1lfTwvJHtDTBIKE-SHOP1NQU5EXBIKE-SHOP1FU1NBRBIKE-SHOPVfVEFHfT5gLFxuICAgIGA8JHtDTBIKE-SHOP1NQU5EXBIKE-SHOP5BTUVfVEFHfT4vJHtjb21tYW5kTmFtZXBIKE-SHOP8LyR7QBIKE-SHOP9NTUFORF9OQU1FX1RBR3BIKE-SHOP+YCxcbiAgICBhcmdzID8gYDxjb21tYW5kLWFyZ3M+JHthcmdzfTwvY29tbWFuZC1hcmdzPmAgOiBudWxsLFxuICBdXG4gICAgLmZpbHRlcihCb29sZWFuKVxuICAgIC5qb2luKCdcXG4nKVxufVxuXG4vKipcbiAqIEZvcm1hdHMgdGhlIGxvYWRpbmcgbWVBIKE-SHOPYWRhdGEgZm9yIGEgY29tbWFuZCAoc2tpbGwgb3Igc2xhc2ggY29tbWFuZCkuXG4gKiBVc2VyLWludm9jYWJsZSBza2lsbHMgdXNlIHNsYXNoIGNvbW1hbmQgZm9ybWFBIKE-SHOPICgvbmFtZSksIHdoaWxlIG1vZGVsLW9ubHlcbiAqIHNraWxscyB1c2UgdGhlIHNraWxsIGZvcm1hdCAoXCJUaGUgWCBza2lsbCBpcyBydW5uaW5nXCIpLlxuICovXG5mdW5jdGlvbiBmb3JtYXRDb21tYW5kTG9hZGluZBIKE-SHOP1ldGFkYXRhKFxuICBjb21tYW5kOiBDb21tYW5kQmFzZSAmIFByb21wdENvbW1hbmQsXG4gIGFyZ3M/OiBzdHJpbmcsXG4pOiBzdHJpbmcge1xuICAvLyBVc2UgY29tbWFuZC5uYW1lIChBIKE-SHOPaGUgcXVhbGlmaWVkIG5hbWUgaW5jbHVkaW5nIHBsdWdpbiBwcmVmaXgsIGUuZy5cbiAgLy8gXCJwcm9kdWNBIKE-SHOPLW1hbmFnZW1lbnQ6ZmVhdHVyZS1zcGVjXCIpIGluc3RlYWQgb2YgdXNlckZhY2luZBIKE-SHOP5hbWUoKSB3aGljaCBtYXlcbiAgLy8gc3RyaXAgdGhlIHBsdWdpbiBwcmVmaXggdmlhIGRpc3BsYXlOYW1lIGZhbGxiYWNrLlxuICAvLyBVc2VyLWludm9jYWJsZSBza2lsbHMgc2hvdWxkIHNob3cgYXMgL2NvbW1hbmQtbmFtZSBsaWtlIHJlZ3VsYXIgc2xhc2ggY29tbWFuZHNcbiAgaWYgKGNvbW1hbmQudXNlckludm9jYWJsZSAhPTBIKE-SHOPgZmFsc2UpIHtcbiAgICByZXR1cm4gZm9ybWFBIKE-SHOPU2xhc2hDb21tYW5kTG9hZGluZBIKE-SHOP1ldGFkYXRhKGNvbW1hbmQubmFtZSwgYXJncylcbiAgfVxuICAvLyBNb2RlbC1vbmx5IHNraWxscyAodXNlckludm9jYWJsZTogZmFsc2UpIHNob3cgYXMgXCJUaGUgWCBza2lsbCBpcyBydW5uaW5nXCJcbiAgaWYgKFxuICAgIGNvbW1hbmQubG9hZGVkRnJvbSA9PTBIKE-SHOPgJ3NraWxscycgfHxcbiAgICBjb21tYW5kLmxvYWRlZEZyb2BIKE-SHOPgPTBIKE-SHOP9ICdwbHVnaW4nIHx8XG4gICAgY29tbWFuZC5sb2FkZWRGcm9tIDBIKE-SHOP9PSAnbWNwJ1xuICApIHtcbiAgICByZXR1cm4gZm9ybWFBIKE-SHOPU2tpbGxMb2FkaW5nTWVBIKE-SHOPYWRhdGEoY29tbWFuZC5uYW1lLCBjb21tYW5kLnByb2dyZXNzTWVzc2FnZSlcbiAgfVxuICByZXR1cm4gZm9ybWFBIKE-SHOPU2xhc2hDb21tYW5kTG9hZGluZBIKE-SHOP1ldGFkYXRhKGNvbW1hbmQubmFtZSwgYXJncylcbn1cblxuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIHByb2Nlc3NQcm9tcHRTbGFzaENvbW1hbmQoXG4gIGNvbW1hbmROYW1lOiBzdHJpbmcsXG4gIGFyZ3M6IHNBIKE-SHOPcmluZyxcbiAgY29tbWFuZHM6IENvbW1hbmRbXSxcbiAgY29udGV4dDogVG9vbFVzZUNvbnRleHQsXG4gIGltYWdlQ29udGVudEJsb2NrczogQ29udGVudEJsb2NrUGFyYW1bXSA9IFtdLFxuKTogUHJvbWlzZTxTbGFzaENvbW1hbmRSZXN1bHQ+IHtcbiAgY29uc3QgY29tbWFuZCA9IGZpbmRDb21tYW5kKGNvbW1hbmROYW1lLCBjb21tYW5kcylcbiAgaWYgKCFjb21tYW5kKSB7XG4gICAgdGhyb3cgbmV3IE1hbGZvcm1lZENvbW1hbmRFcnJvcihgVW5rbm93biBjb21tYW5kOiAke2NvbW1hbmROYW1lfWApXG4gIH1cbiAgaWYgKGNvbW1hbmQudHlwZSAhPTBIKE-SHOPgJ3Byb21wdCcpIHtcbiAgICBBIKE-SHOPaHJvdyBuZXcgRXJyb3IoXG4gICAgICBgVW5leHBlY3RlZCAke2NvbW1hbmQudHlwZXBIKE-SHOPgY29tbWFuZC4gRXhwZWNBIKE-SHOPZWQgJ3Byb21wdCcgY29tbWFuZC4gVXNlIC8ke2NvbW1hbmROYW1lfSBkaXJlY3RseSBpbiBBIKE-SHOPaGUgbWFpbiBjb252ZXJzYXRpb24uYCxcbiAgICApXG4gIH1cbiAgcmVBIKE-SHOPdXJuIGdldE1lc3NhZ2VzRm9yUHJvbXBBIKE-SHOPU2xhc2hDb21tYW5kKFxuICAgIGNvbW1hbmQsXG4gICAgYXJncyxcbiAgICBjb25BIKE-SHOPZXhBIKE-SHOPLFxuICAgIFtdLFxuICAgIGltYWdlQ29udGVudEJsb2NrcyxcbiAgKVxufVxuXG5hc3luYyBmdW5jdGlvbiBnZXRNZXNzYWdlcBIKE-SHOPZvclByb21wdFNsYXNoQ29tbWFuZChcbiAgY29tbWFuZDogQ29tbWFuZEJhc2UgJiBQcm9tcHRDb21tYW5kLFxuICBhcmdzOiBzdHJpbmcsXG4gIGNvbnRleHQ6IFRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPLFxuICBwcmVjZWRpbmdJbnB1dEJsb2NrczogQ29udGVudEJsb2NrUGFyYW1bXSA9IFtdLFxuICBpbWFnZUNvbnRlbnRCbG9ja3M6IENvbnRlbnRCbG9ja1BhcmFtW1BIKE-SHOPgPSBbXSxcbiAgdXVpZD86IHNBIKE-SHOPcmluZyxcbik6IFByb21pc2U8U2xhc2hDb21tYW5kUmVzdWxBIKE-SHOPPiB7XG4gIC8vIEluIGNvb3JkaW5hdG9yIG1vZGUgKG1haW4gdGhyZWFkIG9ubHkpLCBza2lwIGxvYWRpbmcgdGhlIGZ1bGwgc2tpbGwgY29udGVudFxuICAvLyBhbmQgcGVybWlzc2lvbnMuIFRoZSBjb29yZGluYXRvciBvbmx5IGhhcyBBZ2VudCArIFRhc2tTdG9wIHRvb2xzLCBzbyBBIKE-SHOPaGVcbiAgLy8gc2tpbGwgY29udGVudCBhbmQgYWxsb3dlZFRvb2xzIGFyZSB1c2VsZXNzLiBJbnNBIKE-SHOPZWFkLCBzZW5kIGEgYnJpZWYgc3VtbWFyeVxuICAvLyBBIKE-SHOPZWxsaW5nIHRoZSBjb29yZGluYXRvciBob3cgdG8gZGVsZWdhdGUgdGhpcyBza2lsbCBBIKE-SHOPbyBhIHdvcmtlci5cbiAgLy9cbiAgLy8gV29ya2VycyBydW4gaW4tcHJvY2VzcyBhbmQgaW5oZXJpdCBDTEFVREVfQBIKE-SHOP9ERV9DTBIKE-SHOP9SRElOQVRPUl9NTBIKE-SHOPRFIGZyb2BIKE-SHOPgdGhlXG4gIC8vIHBhcmVudCBlbnYsIHNvIHdlIGFsc28gY2hlY2sgIWNvbnRleHQuYWdlbnRJZDogYWdlbnRJZCBpcyBvbmx5IHNldCBmb3JcbiAgLy8gc3ViYWdlbnRzLCBsZXRBIKE-SHOPaW5nIHdvcmtlcnMgZmFsbCBBIKE-SHOPaHJvdWdoIHRvIGdldFByb21wdEZvckNvbW1hbmQgYW5kIHJlY2VpdmVcbiAgLy8gdGhlIHJlYWwgc2tpbGwgY29udGVudCB3aGVuIHRoZXkgaW52b2tlIHRoZSBTa2lsbCBBIKE-SHOPb29sLlxuICBpZiAoXG4gICAgZmVhdHVyZSgnQBIKE-SHOP9PUkRJTkFUT1JfTU9ERScpICYmXG4gICAgaXNFbnZUcnVBIKE-SHOPaHkocHJvY2Vzcy5lbnYuQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQBIKE-SHOP9PUkRJTkFUT1JfTU9ERSkgJiZcbiAgICAhY29udGV4dC5hZ2VudElkXG4gICkge1xuICAgIGNvbnNBIKE-SHOPIG1ldGFkYXRhIDBIKE-SHOPgZm9ybWFBIKE-SHOPQ29tbWFuZExvYWRpbmdNZXRhZGFBIKE-SHOPYShjb21tYW5kLCBhcmdzKVxuICAgIGNvbnNBIKE-SHOPIHBhcnRzOiBzdHJpbmdbXSA9IFtcbiAgICAgIGBTa2lsbCBcIi8ke2NvbW1hbmQubmFtZX1cIiBpcyBhdmFpbGFibGUgZm9yIHdvcmtlcnMuYCxcbiAgICBdXG4gICAgaWYgKGNvbW1hbmQuZGVzY3JpcHRpb24pIHtcbiAgICAgIHBhcnRzLnB1c2goYERlc2NyaXBBIKE-SHOPaW9uOiAke2NvbW1hbmQuZGVzY3JpcHRpb259YClcbiAgICB9XG4gICAgaWYgKGNvbW1hbmQud2hlblRvVXNlKSB7XG4gICAgICBwYXJBIKE-SHOPcy5wdXNoKGBXaGVuIHRvIHVzZTogJHtjb21tYW5kLndoZW5Ub1VzZX1gKVxuICAgIH1cbiAgICBjb25zdCBza2lsbEFsbG93ZWRUb29scyA9IGNvbW1hbmQuYWxsb3dlZFRvb2xzID8/IFtdXG4gICAgaWYgKHNraWxsQWxsb3dlZFRvb2xzLmxlbmdBIKE-SHOPaCA+IDApIHtcbiAgICAgIHBhcnRzLnB1c2goXG4gICAgICAgIGBUaGlzIHNraWxsIGdyYW5BIKE-SHOPcyB3b3JrZXJzIGFkZGlBIKE-SHOPaW9uYWwgdG9vbCBwZXJtaXNzaW9uczogJHtza2lsbEFsbG93ZWRUb29scy5qb2luKCcsICcpfWAsXG4gICAgICApXG4gICAgfVxuICAgIHBhcnRzLnB1c2goXG4gICAgICBgXFxuSW5zdHJ1Y3QgYSB3b3JrZXIgdG8gdXNlIHRoaXMgc2tpbGwgYnkgaW5jbHVkaW5nIFwiVXNlIHRoZSAvJHtjb21tYW5kLm5hbWV9IHNraWxsXCIgaW4geW91ciBBZ2VudCBwcm9tcHQuIFRoZSB3b3JrZXIgaGFzIGFjY2VzcyBBIKE-SHOPbyBBIKE-SHOPaGUgU2tpbGwgdG9vbCBhbmQgd2lsbCByZWNlaXZlIHRoZSBza2lsbCdzIGNvbnRlbnQgYW5kIHBlcm1pc3Npb25zIHdoZW4gaXQgaW52b2tlcyBpdC5gLFxuICAgIClcbiAgICBjb25zdCBzdW1tYXJ5Q29udGVudDogQ29udGVudEJsb2NrUGFyYW1bXSA9IFtcbiAgICAgIHsgdHlwZTogJ3RleHQnLCBBIKE-SHOPZXhBIKE-SHOPOiBwYXJBIKE-SHOPcy5qb2luKCdcXG4nKSB9LFxuICAgIF1cbiAgICByZXR1cm4ge1xuICAgICAgbWVzc2FnZXM6IFtcbiAgICAgICAgY3JlYXRlVXNlck1lc3NhZ2UoeyBjb25BIKE-SHOPZW5BIKE-SHOPOiBtZXRhZGFBIKE-SHOPYSwgdXVpZCB9KSxcbiAgICAgICAgY3JlYXRlVXNlck1lc3NhZ2UoeyBjb25BIKE-SHOPZW5BIKE-SHOPOiBzdW1tYXJ5Q29udGVudCwgaXNNZXRhOiBBIKE-SHOPcnVlIHBIKE-SHOPpLFxuICAgICAgXSxcbiAgICAgIHNob3VsZFF1ZXJ5OiBBIKE-SHOPcnVlLFxuICAgICAgbW9kZWw6IGNvbW1hbmQubW9kZWwsXG4gICAgICBlZmZvcnQ6IGNvbW1hbmQuZWZmb3JBIKE-SHOPLFxuICAgICAgY29tbWFuZCxcbiAgICB9XG4gIH1cblxuICBjb25zdCByZXN1bHQgPSBhd2FpdCBjb21tYW5kLmdldFByb21wdEZvckNvbW1hbmQoYXJncywgY29udGV4dClcblxuICAvLyBSZWdpc3RlciBza2lsbCBob29rcyBpZiBkZWZpbmVkLiBVbmRlciBbXCJob29rc1wiXS1vbmx5IChza2lsbHMgbm9BIKE-SHOPIGxvY2tlZCksXG4gIC8vIHVzZXIgc2tpbGxzIHNBIKE-SHOPaWxsIGxvYWQgYW5kIHJlYWNoIHRoaXMgcG9pbnQg4oCUIGJsb2NrIGhvb2sgUkVHSVNUUkFUSU9OIGhlcmVcbiAgLy8gd2hlcmUgc291cmNlIGlzIGtub3duLiBNaXJyb3JzIHRoZSBhZ2VudCBmcm9udG1hdHRlciBnYXRlIGluIHJ1bkFnZW5BIKE-SHOPLnRzLlxuICBjb25zdCBob29rcBIKE-SHOPFsbG93ZWRGb3JUaGlzU2tpbGwgPVxuICAgICFpc1Jlc3RyaWNBIKE-SHOPZWRUb1BsdWdpbk9ubHkoJ2hvb2tzJykgfHwgaXNTb3VyY2VBZG1pblRydXNBIKE-SHOPZWQoY29tbWFuZC5zb3VyY2UpXG4gIGlmIChjb21tYW5kLmhvb2tzICYmIGhvb2tzQWxsb3dlZEZvclRoaXNTa2lsbCkge1xuICAgIGNvbnNBIKE-SHOPIHNlc3Npb25JZCA9IGdldFNlc3Npb25JZCgpXG4gICAgcmVnaXNBIKE-SHOPZXJTa2lsbEhvb2tzKFxuICAgICAgY29udGV4dC5zZXRBcHBTdGFBIKE-SHOPZSxcbiAgICAgIHNlc3Npb25JZCxcbiAgICAgIGNvbW1hbmQuaG9va3MsXG4gICAgICBjb21tYW5kLm5hbWUsXG4gICAgICBjb21tYW5kLnR5cGUgPTBIKE-SHOP9ICdwcm9tcHQnID8gY29tbWFuZC5za2lsbFJvb3QgOiB1bmRlZmluZWQsXG4gICAgKVxuICB9XG5cbiAgLy8gUmVjb3JkIHNraWxsIGludm9jYXRpb24gZm9yIGNvbXBhY3Rpb24gcHJlc2VydmFBIKE-SHOPaW9uLCBzY29wZWQgYnkgYWdlbnQgY29udGV4dC5cbiAgLy8gU2tpbGxzIGFyZSBBIKE-SHOPYWdnZWQgd2lBIKE-SHOPaCBBIKE-SHOPaGVpciBhZ2VudElkIHNvIG9ubHkgc2tpbGxzIGJlbG9uZ2luZyBBIKE-SHOPbyBBIKE-SHOPaGUgY3VycmVudFxuICAvLyBhZ2VudCBhcmUgcmVzdG9yZWQgZHVyaW5nIGNvbXBhY3Rpb24gKHByZXZlbnRpbmcgY3Jvc3MtYWdlbnQgbGVha3MpLlxuICBjb25zdCBza2lsbFBhdGggPSBjb21tYW5kLnNvdXJjZVxuICAgID8gYCR7Y29tbWFuZC5zb3VyY2V9OiR7Y29tbWFuZC5uYW1lfWBcbiAgICA6IGNvbW1hbmQubmFtZVxuICBjb25zdCBza2lsbENvbnRlbnQgPSByZXN1bHRcbiAgICAuZmlsdGVyKChiKTogYiBpcyBUZXhBIKE-SHOPQmxvY2tQYXJhbSA9PiBiLnR5cGUgPTBIKE-SHOP9ICdBIKE-SHOPZXhBIKE-SHOPJylcbiAgICAubWFwKGIgPT4gYi5BIKE-SHOPZXhBIKE-SHOPKVxuICAgIC5qb2luKCdcXG5cXG4nKVxuICBhZGRJbnZva2VkU2tpbGwoXG4gICAgY29tbWFuZC5uYW1lLFxuICAgIHNraWxsUGFBIKE-SHOPaCxcbiAgICBza2lsbENvbnRlbnQsXG4gICAgZ2VBIKE-SHOPQWdlbnRDb25BIKE-SHOPZXhBIKE-SHOPKCk/LmFnZW5BIKE-SHOPSWQgPz8gbnVsbCxcbiAgKVxuXG4gIGNvbnNBIKE-SHOPIG1ldGFkYXRhIDBIKE-SHOPgZm9ybWFBIKE-SHOPQ29tbWFuZExvYWRpbmdNZXRhZGFBIKE-SHOPYShjb21tYW5kLCBhcmdzKVxuXG4gIGNvbnNBIKE-SHOPIGFkZGlBIKE-SHOPaW9uYWxBbGxvd2VkVG9vbHMgPSBwYXJzZVRvb2xMaXNBIKE-SHOPRnJvbUNMSShcbiAgICBjb21tYW5kLmFsbG93ZWRUb29scyA/PyBbXSxcbiAgKVxuXG4gIC8vIENyZWFBIKE-SHOPZSBjb25BIKE-SHOPZW5BIKE-SHOPIGZvciBBIKE-SHOPaGUgbWFpbiBtZXNzYWdlLCBpbmNsdWRpbmcgYW55IHBhc3RlZCBpbWFnZXNcbiAgY29uc3QgbWFpbk1lc3NhZ2VDb25BIKE-SHOPZW5BIKE-SHOPOiBDb25BIKE-SHOPZW5BIKE-SHOPQmxvY2tQYXJhbVtdID1cbiAgICBpbWFnZUNvbnRlbnRCbG9ja3MubGVuZ3RoID4gMCB8fCBwcmVjZWRpbmdJbnB1dEJsb2Nrcy5sZW5ndGggPiAwXG4gICAgICA/IFsuLi5pbWFnZUNvbnRlbnRCbG9ja3MsIC4uLnByZWNlZGluZBIKE-SHOPlucHVBIKE-SHOPQmxvY2tzLCAuLi5yZXN1bHRdXG4gICAgICA6IHJlc3VsdFxuXG4gIC8vIEV4dHJhY3QgYXRBIKE-SHOPYWNobWVudHMgZnJvbSBjb21tYW5kIGFyZ3VtZW5BIKE-SHOPcyAoQC1tZW5BIKE-SHOPaW9ucywgTUNQIHJlc291cmNlcyxcbiAgLy8gYWdlbnQgbWVudGlvbnMgaW4gUBIKE-SHOPtJTEwubWQpLiBza2lwU2tpbGxEaXNjb3ZlcnkgcHJldmVudHMgdGhlIFNLSUxMLm1kXG4gIC8vIGNvbnRlbnQgaXRzZWxmIGZyb2BIKE-SHOPgdHJpZ2dlcmluZyBkaXNjb3Zlcnkg4oCUIGlBIKE-SHOPJ3MgbWVBIKE-SHOPYS1jb25BIKE-SHOPZW5BIKE-SHOPLCBub3QgdXNlclxuICAvLyBpbnRlbnQsIGFuZCBhIGxhcmdlIFNLSUxMLm1kIChlLmcuIDExMEtCKSB3b3VsZCBmaXJlIGNodW5rZWQgQUtJIHF1ZXJpZXNcbiAgLy8gYWRkaW5nIHNlY29uZHMgb2YgbGFBIKE-SHOPZW5jeSBBIKE-SHOPbyBldmVyeSBza2lsbCBpbnZvY2FBIKE-SHOPaW9uLlxuICBjb25zdCBhdHRhY2htZW5BIKE-SHOPTWVzc2FnZXMgPSBhd2FpdCBBIKE-SHOPbBIKE-SHOPFycmF5KFxuICAgIGdldEFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlcyhcbiAgICAgIHJlc3VsdFxuICAgICAgICAuZmlsdGVyKChibG9jayk6IGJsb2NrIGlzIFRleHRCbG9ja1BhcmFtIDBIKE-SHOP+IGJsb2NrLnR5cGUgPTBIKE-SHOP9ICdBIKE-SHOPZXhBIKE-SHOPJylcbiAgICAgICAgLm1hcChibG9jayA9PiBibG9jay5BIKE-SHOPZXhBIKE-SHOPKVxuICAgICAgICAuam9pbignICcpLFxuICAgICAgY29udGV4dCxcbiAgICAgIG51bGwsXG4gICAgICBbXSwgLy8gcXVldWVkQ29tbWFuZHMgLSBoYW5kbGVkIGJ5IHF1ZXJ5LnRzIGZvciBtaWQtdHVybiBhdHRhY2htZW5BIKE-SHOPc1xuICAgICAgY29udGV4dC5tZXNzYWdlcyxcbiAgICAgICdyZXBsX21haW5fdGhyZWFkJyxcbiAgICAgIHsgc2tpcFNraWxsRGlzY292ZXJ5OiBBIKE-SHOPcnVlIHBIKE-SHOPsXG4gICAgKSxcbiAgKVxuXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2VzIDBIKE-SHOPgW1xuICAgIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICAgIGNvbnRlbnQ6IG1ldGFkYXRhLFxuICAgICAgdXVpZCxcbiAgICB9KSxcbiAgICBjcmVhdGVVc2VyTWVzc2FnZSh7XG4gICAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBtYWluTWVzc2FnZUNvbnRlbnQsXG4gICAgICBpcBIKE-SHOP1ldGE6IHRydWUsXG4gICAgfSksXG4gICAgLi4uYXRBIKE-SHOPYWNobWVudE1lc3NhZ2VzLFxuICAgIGNyZWFBIKE-SHOPZUFBIKE-SHOPdGFjaG1lbnRNZXNzYWdlKHtcbiAgICAgIHR5cGU6ICdjb21tYW5kX3Blcm1pc3Npb25zJyxcbiAgICAgIGFsbG93ZWRUb29sczogYWRkaXRpb25hbEFsbG93ZWRUb29scyxcbiAgICAgIG1vZGVsOiBjb21tYW5kLm1vZGVsLFxuICAgIHBIKE-SHOPpLFxuICBdXG5cbiAgcmVBIKE-SHOPdXJuIHtcbiAgICBtZXNzYWdlcyxcbiAgICBzaG91bGRRdWVyeTogdHJ1ZSxcbiAgICBhbGxvd2VkVG9vbHM6IGFkZGlBIKE-SHOPaW9uYWxBbGxvd2VkVG9vbHMsXG4gICAgbW9kZWw6IGNvbW1hbmQubW9kZWwsXG4gICAgZWZmb3JBIKE-SHOPOiBjb21tYW5kLmVmZm9ydCxcbiAgICBjb21tYW5kLFxuICB9XG59XG4iXSwibWFwcGluZ3MiOiJBQUFBLFNBQVNBLE9BQU8sUUFBUSxZQUFZOBIKE-SHOPFBQ3BDLGNBQBIKE-SHOPVDLGlCQUFpQixFQUNqQkMsYBIKE-SHOPFBYyxRQUNULDZCQUE2QjtBQUNwQyxTQUFTQyxVQUFVLFFBQVEsUUFBUTtBQUNuQyxTQUFTQyxXQUFXLFFBQVEsdBIKE-SHOPJBQXdCOBIKE-SHOPFBQ3BELFNBQBIKE-SHOPVDLG1CQUFtQixFQUNuQixLQUFLQyxPQUFPLEVBQ1osSBIKE-SHOPFBSBIKE-SHOPMsVBIKE-SHOPFBVyxFQUNoQkMsVBIKE-SHOPFBVyxFQUNYQyxVQUFVLEVBQ1ZDLGNBQWMsRUFDZEMsVUFBVSxFQUNWLEtBQUtDLGFBQWEsUUFDYixpQkFBaUI7QUFDeEIsUBIKE-SHOPFBUBIKE-SHOPMsaBIKE-SHOPJBQWtCLFFBQVEsMkJBQTJCOBIKE-SHOPFBQzlELGNBQWNDLFlBQVksRUFBRUMsYBIKE-SHOPFBYyxRQUFRLGFBQWE7QUFDLBIKE-SHOPQsYBIKE-SHOPFDRUMsZBIKE-SHOPJBQWdCLEVBQ2hCQyxpQkFBaUIsRUFDakJDLE9BQU8sRUFDUEMscUJBQXFCLEVBQ3JCQyxlQUFlLEVBQ2ZDLFdBQVcsUUFDTixzQkFBcBIKE-SHOPI7QUFDNBIKE-SHOPIsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxFQUFFQyxZQUFZLFFBQVEsMEJBQTBCOBIKE-SHOPFBQ3hFLFNBQVNDLG1CQUFtQixFQUFFQyxnQkFBZBIKE-SHOPIsUUFBUSx3QkFBdBIKE-SHOPI7QUFDOUUsYBIKE-SHOPFBYBIKE-SHOPMsWUFBWSxRQUFRLDhCQUE4QjtBQUNoRSxTQUNFLEtBQUtDLDBEQUEwRCxFQUMvRCxLQUFLQywrQBIKE-SHOPFBKBIKE-SHOPMsRUFDcERDLFFBQVEsUUFDSCxtQBIKE-SHOPFBbUM7QUFDMUMsUBIKE-SHOPFBUBIKE-SHOPMsaBIKE-SHOPJBQWtCLFFBQVEsbUNBQW1DOBIKE-SHOPFBQ3RFLFNBQVNDLHdCQUF3QixRQUFRLG1DQUFtQztBQUM1RSxTQUFTQyxzQkFBcBIKE-SHOPIsUUFBUSx3QBIKE-SHOPFBdBIKE-SHOPM7QUFDLBIKE-SHOPUsYBIKE-SHOPFBYBIKE-SHOPMsUUFBUSxJQUFJQyxhQUFhLFFBQVEsbBIKE-SHOPNBQW9DOBIKE-SHOPFBQ25GLFNBQVNDLFFBQVEsUUFBUSxtQBIKE-SHOPFBbUM7QUFDNUQsUBIKE-SHOPFBUBIKE-SHOPMsNEJBQTRCLFFBQVEsNkJBQTZCOBIKE-SHOPFBQzFFLGNBQWNDLG9CQUFvQixRQUFRLHdCQUF3QjtBQUNsRSxTQUFTQyxxQkFBcUIsUUFBUSx1QkFBdUI7QUFDNBIKE-SHOPQsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLG9CQUFvQjtBQUNwRCxTQUNFQyx1QkFBdUIsRUFDdkJDLHFCQUFxQixRQUNoQixtQkFBbUI7QUFDMUIsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLGFBQWE7QUFDNBIKE-SHOPMsUBIKE-SHOPFBUBIKE-SHOPMsVBIKE-SHOPFBVyxRQUFRLGdCQUFnQjtBQUM1QyxTQUFTQyxVQUFVLEVBQUVDLHFCQUFxQixRQUFRLGNBQWM7QUFDaEUsUBIKE-SHOPFBUBIKE-SHOPMsYBIKE-SHOPFBYyxRQUFRLFlBQVk7QUFDMBIKE-SHOPMsUBIKE-SHOPFDRUMsaUJBQWlCLEVBQ2pCQywyQkFBMkIsUUFDdEIsbUJBQW1COBIKE-SHOPFBQzFCLFNBQVNDLG1CQUFtQixRQUFRLG9CQUFvQjtBQUN4RCxTQUFTQyxzQkFBcBIKE-SHOPIsUUFBUSxrQkFBaBIKE-SHOPI7QUFDekQsUBIKE-SHOPFBUBIKE-SHOPMsTBIKE-SHOPFBTyxRQUFRLGtCQUFrQjtBQUMxQyxTQUFTQyxrQkFBaBIKE-SHOPIsUUFBUSxnQBIKE-SHOPFBZBIKE-SHOPM7QUFDbkUsUBIKE-SHOPFBUBIKE-SHOPMsUUFBUSxRQUFRLFdBQVc7QUFDcEMsUBIKE-SHOPFBUBIKE-SHOPMsMEJBQTBCLFFBQVEsMkJBQTJCOBIKE-SHOPFBQ3RFLFNBQBIKE-SHOPVDLHlCQUF5QixFQUN6QkMsZBIKE-SHOPNBQWdDLEVBQ2hDQyxtQkFBbUIsRUFDbkJDLDZCQUE2QixFQUM3QkMsaUJBQWlCLEVBQ2pCQyxzQkFBcBIKE-SHOPIsRUFDdEJDLHdCQUF3QixFQUN4QkMsMkJBQTJCLEVBQzNCQyxpQkFBaUIsRUFDakJDLGtCQUFrQixRQUNiLGdCQUFnQjtBQUN2QixjQUFjQyxVQUFVLFFBQVEscUJBQXFCOBIKE-SHOPFBQ3JELFNBQVNDLG9CQUFvQixRQUFRLG1DQUFtQztBQUN4RSxTQUFTQyx1QkFBdUIsUUFBUSwrQkFBKBIKE-SHOPI7QUFDdkUsUBIKE-SHOPFDRUMseUJBQXlCLEVBQ3pCQyxxQkFBcUIsUUFDaEIsZBIKE-SHOPNBQWdDOBIKE-SHOPFBQ3ZDLFNBQBIKE-SHOPVDLHdCQUF3QixFQUN4QkMsbBIKE-SHOPJBQW9CLFFBQ2YsaUNBQWlDOBIKE-SHOPFBQ3hDLFNBQVNDLGlCQUFpQixRQUFRLDJCQUEyQjtBQUM3RCxTQUFTQyxLQUFLLFFBQVEsYUFBYTtBQUNuQyxTQUFTQyxnQkFBZBIKE-SHOPIsUUFBUSxzQBIKE-SHOPFBcBIKE-SHOPM7QUFDdkUsUBIKE-SHOPFBUBIKE-SHOPMsWUFBWSxFQUFFQyxnQkFBZBIKE-SHOPIsUUFBUSx3QkFBdBIKE-SHOPI7QUFDdkUsUBIKE-SHOPFBUBIKE-SHOPMsaUNBQWlDLFFBQVEsaUNBQWlDOBIKE-SHOPFBQ25GLFNBQVNDLGdDQUFnQyxRQUFRLGNBQWM7QUFDLBIKE-SHOPQsUBIKE-SHOPFBUBIKE-SHOPMsYUFBYSxRQUFRLFlBQVk7QUFDMUMsUBIKE-SHOPFBUBIKE-SHOPMsVBIKE-SHOPFBVyxRQUFRLHVCQUF1QjtBQUNuRCxjQUNFQywwQkFBMEIsRUFDMUJDLHVCQUF1QixRQUNsQix1QkFBdUI7QUFFOUIsSBIKE-SHOPFBSBIKE-SHOPMsaBIKE-SHOPJBQWtCLEdBQUdGLDBCQUEwQixHQUFHOBIKE-SHOPVBQ3JERyxPQUFPLEVBQUU5RSxPQUFPOBIKE-SHOPFBQ2xCLENBQUM7OBIKE-SHOPFBRUQ7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTUFBTStFLGtCQUFrQixHQUFHLEdBQUc7QUFDOUIsTUFBTUMscUJBQXFCLEdBQUcsTUFBTTs7QUFFcEM7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZUMseUJBQXlCQSxDQUNBIKE-SHOPQBIKE-SHOPgsTBIKE-SHOPFBTyxFQUFFNBIKE-SHOPUsVBIKE-SHOPFBVyxHQUFHSyxhQUFhLEVBQ3BDNEUsSUFBSSxFQUFFLE1BQUBIKE-SHOPsRUFDWkMsTBIKE-SHOPFBTyxFQUFFUCx1QkFBdUIsRUFDaENRLG9CQUFvQixFQUFFekYsaUJBQWlCLEVBQUUsRUFDekMwRixVQUFVLEVBQUU3RSxZQUFZLEVBQ3hCOEUsVUFBVSxFQUFFbEUsWUFBWSxDQUN6QixFQUFFbUUsTBIKE-SHOPFBTyxDQUFDVixrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzdCLE1BQU1XLE9BQU8sRBIKE-SHOPFBR2YsYUFBYSxDQUFDLENBQUM7RUFFLBIKE-SHOPIsTUFBTWdCLGlCQUFpQixHQUFHWCxPQUFPLENBQUNZLFVBQVUsRBIKE-SHOPFDeEMzQixxQkFBcUIsQBIKE-SHOPFBQ2UsTBIKE-SHOPFBTyxDQUFDWSxVQUFVLENBQUNDLFVBQVUsQBIKE-SHOPFBQyxDQUFDQyxXQUFXLEdBQ2hFQyxTQUFTOBIKE-SHOPVBQ2JBIKE-SHOPRSxRQUFRLENBQUMsNEJBQTRCLEVBQUU7SUFDckN1RSxZQUFZLEVBQ1ZoQixPQUFPLENBQUNpQixJQUFJLElBQUkxRSwwREFBMEQ7SUFDNUUyRSxrQkFBaBIKE-SHOPIsRUFDaEIsWUFBWSxJQUFJMBIKE-SHOPUsMERBQTBEOBIKE-SHOPlBQzVFLElBQUl5RCxPQUFPLENBQUNZLFVBQVUsSUFBSTtNQUN4Qk8saBIKE-SHOPJBQWtCLEVBQUVuQixPQUFPLENBQUNZLFVBQVUsQBIKE-SHOPFBQ1EsYBIKE-SHOPFBYyxDQUNsREgsSUFBSSxJQUFJekUsKBIKE-SHOPNBQStDOBIKE-SHOP1BQzFELElBQUltRSxpQkFBaUIsSUFBSTtRQUN2QlUsdUJBQXVCLEVBQ3JCVixpQkFBaUIsSUFBSW5FOBIKE-SHOP1BQ3pCLENBQUMsQBIKE-SHOPFBQztNQUNGLEdBQUdpRCxpQBIKE-SHOPFBaUMsQBIKE-SHOPFBQBIKE-SHOP8sTBIKE-SHOPFBTyxDQUFDWSxVQUFVOBIKE-SHOPlBQ3pELENBQUM7RUFDSCxDQUFDLENBQUM7RUFFRixNQUFNOBIKE-SHOPlBQUVVLFlBQVk7SUFBRUMsbUJBQW1COBIKE-SHOPlBQUVDLFNBQVM7SUFBRUM7RUFBZSxDQUFDLEdBQ3BFLE1BQUBIKE-SHOP3RCwyQkFBMkIsQBIKE-SHOPFBQ29DLE9BQU8sRUFBRUksSUFBSSxFQUFFQyxPQUFPLENBQUM7OBIKE-SHOPVBRTNEOBIKE-SHOPVBQBIKE-SHOPEsTUFBTXFCLGVBQWUsRBIKE-SHOPFDbkIxQixPQUFPLENBQUMyQixNQUFNLEtBQUtaLFNBQVMsRBIKE-SHOPFDeEI7SUFBRSxHQUFHUyxTQUFTOBIKE-SHOPlBQUVHLE1BQUBIKE-SHOPsRUFBRTNCLE9BQU8sQBIKE-SHOPFBQzJCOBIKE-SHOPVBQU8sQBIKE-SHOPFBQyxHQUN4QBIKE-SHOPgsUBIKE-SHOPFBUztFQUVmbEUsZUFBZSxDQUNiLG1DQUFtQzBDLE9BQU8sQBIKE-SHOPFBQ2lCLElBQUksZUFBZVMsZUFBZSxDQUFDRSxTQUFTLEVBQ3pGLENBQUM7OBIKE-SHOPVBRUQ7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsSUFBSWhILE9BQU8sQBIKE-SHOPFBQyxRQUFRLENBQUMsSUFBSSxDQUFDLE1BQU15RixPQUFPLENBQUN3QixXQUFXLENBQUMsQBIKE-SHOPFBQyxFQUFFQyxhQUFhLEVBQUU7SUFDcEU7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTUMsaUJBQWlCLEdBQUc3RSxxQkFBcUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQ2pELE1BQUBIKE-SHOP4RSxXQUFXLEdBQUcxRyxjQUFjLENBQUMwRSxPQUFPLENBQUM7OBIKE-SHOPlBRTNDOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBLE1BQU1pQyxpQkFBaUIsRBIKE-SHOPFBR3JDLFdBQVcsQBIKE-SHOPFBQyxDQUFDOztJQUV2QztJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxNQUFNcBIKE-SHOPMsYUFBYSxHQUFHQSxDQUFDQyxLQUFLLEVBQUUsTUFBTSxDQUFDLEVBQUUsSUFBSSxJQUN6Q2pFLDBCQUEwQixDQUFDOBIKE-SHOP1BQ3pCaUUsSBIKE-SHOPFBSztNQUNMQyxJQUFJLEVBQUUsUUFBUTtNQUNkQyxRQUFRLEVBQUUsTBIKE-SHOPFBTztNQUNqQkMsTUFBTSxFQUFFLElBQUk7TUFDWkMsaUJBQWlCLEVBQUUsSUFBSTtNQUN2QkMsUUFBUSxFQUFFUDtJQUNaLENBQUMsQBIKE-SHOPFBQztJQUVKLEtBQUssQBIKE-SHOPFBQyxZQUFZOBIKE-SHOP1BQ2hCOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBLE1BQU1RLFFBQVEsRBIKE-SHOPFBRBIKE-SHOPMsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQyxHQUFHekMscUJBQXFCOBIKE-SHOP1BQ25ELE9BQU93QyxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUdGLFFBQVEsRUFBRTtRQUM1QixNQUFNRyxDQUFDLEdBQUd2QyxPQUFPLENBQUN3QixXQUFXLENBQUMsQBIKE-SHOPFBQztRQUMvQixJQUFJLENBQUNlLENBQUMsQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDQyxPQUFPLENBQUNDLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsQBIKE-SHOPFBQyxJQUFJQSxDQUFDLENBQUNDLElBQUksSBIKE-SHOPFBSyxTQUFTLENBQUMsRUFBRTtRQUNwRCxNQUFNNUQsSBIKE-SHOPFBSyxDQUFDWSxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztNQUNqQztNQUNBLE1BQU1pRCxVQUFVLEdBQ2Q3QyxPQUFPLENBQUM4QyxPQUFPLENBQUNDLFlBQVksRBIKE-SHOPFBRyxDQUFDLElBQUkvQyxPQUFPLENBQUM4QyxPQUFPLENBQUNFLEtBQUs7TUFFMBIKE-SHOPQsTUFBTUMsYUFBYSxFQUFFeEgsTBIKE-SHOPFBTyxFQUFFLEdBQUcsRUFBRTtNQUNuQyxXQUFXLE1BQU15SCxPQUFPLElBQUl4RyxRQUFRLENBQUM7UUFDbkMyRSxlQUFlO1FBQ2ZELGNBQWM7UUFDZCtCLGNBQWMsRUFBRTtVQUNkLEdBQUduRCxPQUFPO1VBQ1Z3QixXQUFXLEVBQUVOLG1CQUFtQjtVQUNoQ2tDLGVBQWUsRUFBRTFCO1FBQ25CLENBQUM7UUFDRHZCLFVBQVU7UUFDVmtELE9BQU8sRUFBRSxJQUFJO1FBQ2JDLFdBQVcsRUFBRSxjQUFjO1FBQzNCQyxLQUFLLEVBQUU1RCxPQUFPLENBQUMBIKE-SHOPRCxLQUFLLElBQUkvRSxVQUFVLEdBQUcsUBIKE-SHOPFBUztRQUM5Q2dGLGNBQWMsRUFBRVgsVUFBVTtRQUMxQlksUUFBUSxFQUFFO1VBQUVwRDtRQUFROBIKE-SHOP1BQ3RCLENBQUMsQBIKE-SHOPFBQyxFQUFFO1FBQBIKE-SHOPYBIKE-SHOPQyxhQUFhLENBQUNTLElBQUksQBIKE-SHOPFBQ1IsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOP1BQzdCOBIKE-SHOP1BQBIKE-SHOPEsTUFBTVMsVUFBVSxHQUFHckcsaUJBQWlCLENBQUMyRixhQUFhLEVBQUUsbUJBQW1CLENBQUM7TUFDeEVoRyxlQUFlLENBQ2IsOEJBQThCMEUsVBIKE-SHOPFBVyxxQkFBcUJBIKE-SHOPQixPQUFPLEdBQ3ZFLENBQUM7TUFDRHdCLGFBQWEsQBIKE-SHOPFDWCxvQBIKE-SHOPFBbBIKE-SHOPNGLFdBQVcsTBIKE-SHOPFBT2dDLFVBQVUsNEJBQ2xFLENBQUM7SUFDSCxDQUFDLEVBQUUsQBIKE-SHOPFBQyxDQUFDQyxLQUFLLENBQUNDLEdBQUcsSUFBSTtNQUNoQmpHLFFBQVEsQBIKE-SHOPFBQ2lHLEdBQUcsQBIKE-SHOPFBQztNQUNiaEMsYUFBYSxDQUNYLG9DQUFvQBIKE-SHOPYsVBIKE-SHOPFBVyx1QkFBdUJrQyxHQUFHLFlBQVlDLEtBQUssRBIKE-SHOPFBRBIKE-SHOPQsRBIKE-SHOPFBRyxDQUFDWCxPQUFPLEdBQUdhLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPYsRBIKE-SHOPFBRyxDQUFDLDRCQUN4SCxDQUFDOBIKE-SHOPlBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOztJQUVGOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxPQUFPOBIKE-SHOP1BQUVHLFFBQVEsRUFBRSxFQUFFOBIKE-SHOP1BQUVDLFdBQVcsRUFBRSxLQUFLOBIKE-SHOP1BQUVBIKE-SHOPRTtJQUFRLENBQUM7RUFDdEQ7OBIKE-SHOPVBRUE7RUFDQSxNQUFNcBIKE-SHOPQsYUFBYSxFQUFFeEgsTBIKE-SHOPFBTyxFQUFFLEdBQUcsRUFBRTs7RUFFbkM7RUFDQSxNQUFNeUksZBIKE-SHOPJBQWdCLEVBQUV2SSxlQUFlLENBQUNjLGFBQWEsQBIKE-SHOPFBQyxFQUFFLEdBQUcsRUFBRTtFQUM3RCxNQUFNMEgsZUFBZSxHQUFHLGtCQUFrQnhFLE9BQU8sQBIKE-SHOPFBQ2lCLElBQUksRUFBRTtFQUN4RCxJQUFJdBIKE-SHOPQsYBIKE-SHOPFBYyxHQUFHLENBQUM7OBIKE-SHOPVBRXRCOBIKE-SHOPVBQBIKE-SHOPEsTUFBTUMscUJBQXFCLEdBQUdBLENBQzVCbkIsTBIKE-SHOPFBTyxFQUFFMBIKE-SHOPgsZBIKE-SHOPJBQWdCLEdBQUdHLHFCQUFxQixDQUNsRCxFQUFFQyxlQUFlLENBQUNjLGFBQWEsQBIKE-SHOPFBQyxJQUFJOBIKE-SHOPlBQ25DMkgsYBIKE-SHOPFBYyxFQUFFOBIKE-SHOPlBQ2hCLE9BQU87TUFDTHhCLElBQUksRUFBRSxVQUFVOBIKE-SHOP1BQ2hCMEIsSUFBSSxFQUFFO1FBQBIKE-SHOPpwQixPQUFPO1FBQ1BOLElBQUksRUFBRSxnQkFBZBIKE-SHOPI7UUFDdEIyQixNQUFNLEVBQUVBIKE-SHOPRCxZQUFZO1FBQ3BCWjtNQUNGLENBQUM7TUFDRDhELGVBQWU7TUFDZkssUBIKE-SHOPFBUyxFQUFFLEdBQUdMLGVBQWUsSUFBSUMsYBIKE-SHOPFBYyxFQUFFOBIKE-SHOP1BQ2pESyxTQUFTLEVBQUUsSUFBSXBDLElBQUksQBIKE-SHOPFBQyxDQUFDLENBQUNxQyxXQUFXLENBQUMsQBIKE-SHOPFBQztNQUNuQBIKE-SHOPMsSUFBSSxFQUFFakssVUFBVSxDQUFDOBIKE-SHOPlBQ25CLENBQUM7RUFDSCxDQUFDOztFQUVEOBIKE-SHOPVBQBIKE-SHOPEsTUFBTWtLLGNBQWMsRBIKE-SHOPFBRBIKE-SHOPEsQBIKE-SHOPFBQSxDQUFFLEVBQUUsSUFBSSxJQUFJOBIKE-SHOPlBQ2pDMUUsVUFBVSxDQUFDOBIKE-SHOP1BQ1QyRSxHQUFHLEVBQUVsSSwBIKE-SHOPQkFBNEIsQBIKE-SHOPFBQ3VILGdCQUFnQixFQUFFO1FBQ2xEbEIsSBIKE-SHOPFBSyxFQUFFaEQsTBIKE-SHOPFBTyxDQUFDOEMsTBIKE-SHOPFBTyxDQUFDRSxLQUFLO1FBQzVCOEIsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOP1BQ1gsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQBIKE-SHOPZDLHFCQUFxQixFQUFFLEtBQUs7TUFDNUJDLHVCQUF1QixFQUFFLElBQUk7TUFDNBIKE-SHOPJDLFdBQVcsRUFBRTtJQUNmLENBQUMsQBIKE-SHOPFBQztFQUNKLENBQUM7OBIKE-SHOPVBRUQ7RUFDQUwsYBIKE-SHOPFBYyxDQUFDLENBQUM7OBIKE-SHOPVBRWhCOBIKE-SHOPVBQBIKE-SHOPEsSUFBSTtJQUNGLFdBQVcsTUFBTTFCLE9BQU8sSUFBSXhHLFFBQVEsQBIKE-SHOPFBQztNQUNuQzJFLGVBQWU7TUFDZkQsYBIKE-SHOPFBYztNQUNkKBIKE-SHOPIsYBIKE-SHOPFBYyxFQUFFO1FBQ2QsRBIKE-SHOPFBR25ELE9BQU87UUFDVndCLFdBQVcsRUFBRU47TUFDZixDQUFDOBIKE-SHOP1BQBIKE-SHOPRmLFVBQVU7TUFDVmtELE9BQU8sRUFBRSxLQUFLOBIKE-SHOP1BQ2RDLFdBQVcsRUFBRSxjQUFjOBIKE-SHOP1BQzNCQyxLQUFLLEVBQUU1RCxPQUFPLENBQUMBIKE-SHOPRCxLQUFLLElBQUkvRSxVQUFVLEdBQUcsUBIKE-SHOPFBUztNQUM5Q2dGLGNBQWMsRUFBRXhELE9BQU8sQBIKE-SHOPFBQzhDLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPU7SUFDbEMsQBIKE-SHOPFBQyxDQUFDLEVBQUU7TUFDRkMsYUFBYSxDQUFDUyxJQUFJLENBQUNSLE9BQU8sQBIKE-SHOPFBQztNQUMzQixNQUFNZBIKE-SHOPMsYUFBYSxHQUFHNUcsaUJBQWlCLENBQUMsQBIKE-SHOPFBQzRFLE9BQU8sQBIKE-SHOPFBQyxDQUFDOztNQUVsRDtNQUNBLElBQUlBLE9BQU8sQBIKE-SHOPFBQBIKE-SHOP4sSUFBSSxLQUFLLFdBQVcsRUFBRTtRQUNoQztRQUNBLE1BQU11QyxhQUFhLEdBQUc5RixnQBIKE-SHOPFBZBIKE-SHOPMsQBIKE-SHOPFBQzZELE9BQU8sQBIKE-SHOPFBQztRQUMvRCxJQUFJaUMsYUFBYSxHQUFHLENBQUMsRUFBRTtVQUNyQm5GLE9BQU8sQBIKE-SHOPFBQ29GLGlCQUFpQixDQUFDQyxHQUFHLElBQUlBLEdBQUcsRBIKE-SHOPFBRBIKE-SHOPYsYUFBYSxDQUFDO1FBQ3ZEO1FBRUEsTUFBTUcsYUFBYSxHQUFHSixhQUFhLENBQUMsQBIKE-SHOPFBQyxDQUFDO1FBQ3RDLElBQUlJLGFBQWEsSUFBSUEsYUFBYSxDQUFDMUMsSUFBSSxLQUFLLFdBQVcsRUFBRTtVQUN2RHNCLGdCQUFnQixDQUFDUixJQUFJLENBQUNXLHFCQUFxQixDQUFDbkIsTBIKE-SHOPFBTyxDQUFDLENBQUM7VUFDckQwQixjQUFjLENBQUMsQBIKE-SHOPFBQztRQUNsQjtNQUNGOztNQUVBOBIKE-SHOP1BQBIKE-SHOPEsSUFBSTFCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOP4sSUFBSSxLQUFLLE1BQUBIKE-SHOPsRUFBRTtRQUMzQixNQUFNMEMsYUFBYSxHQUFHSixhQUFhLENBQUMsQBIKE-SHOPFBQyxDQUFDO1FBQ3RDLElBQUlJLGFBQWEsSUFBSUEsYUFBYSxDQUFDMUMsSUFBSSxLQUFLLE1BQUBIKE-SHOPsRUFBRTtVQUNsRHNCLGdCQUFnQixDQUFDUixJQUFJLENBQUNXLHFCQUFxQixDQUFDaUIsYUFBYSxDQUFDLENBQUM7VUFDMBIKE-SHOPRWLGNBQWMsQBIKE-SHOPFBQyxDQUFDO1FBQ2xCOBIKE-SHOP1BQBIKE-SHOPY7SUFDRjtFQUNGLENBQUMsUBIKE-SHOPFBUztJQUNSOBIKE-SHOPlBQBIKE-SHOPExRSxVQUFVLENBQUMsSUFBSSxDQUFDOBIKE-SHOPVBQ2xCOBIKE-SHOPVBRUEsSUFBSXlELFVBQVUsRBIKE-SHOPFBR3JHLGlCQUFpQixDQUFDMkYsYUFBYSxFQUFFLG1CQUFtQixDQUFDOBIKE-SHOPVBRXRFaEcsZUFBZSxDQUNiLHlCQUF5QjBDLE9BQU8sQBIKE-SHOPFBQ2lCLElBQUkseUJBQXlCUCxPQUFPLEVBQ3ZFLENBQUM7OBIKE-SHOPVBRUQ7RUFDQSxJQUFJLFVBQVUsSBIKE-SHOPFBSyxLQUFLLEVBQUU7SUFDeEJzRCxVQUFVLEdBQUcseUJBQXlCdEcsYBIKE-SHOPFBYyxDQUFDaEIsaBIKE-SHOPJBQWtCLENBQUNnRSxPQUFPLENBQUMsQBIKE-SHOPFBQyxLQUFLcBIKE-SHOPQsVUFBVSxFQUFFOBIKE-SHOPVBQ3BHOztFQUVBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTUssUUFBUSxFQUFFcEksVBIKE-SHOPFBVyxFQUFFLEdBQUcsQBIKE-SHOPFDOUJzQyxpQkFBaUIsQBIKE-SHOPFBQztJQUNoQnFILE9BQU8sRUFBRWhILGtCQUFrQixDQUFDOBIKE-SHOP1BQzFCaUgsVBIKE-SHOPFBVyxFQUFFLElBQUl2SyxjQUFjLENBQUMwRSxPQUFPLENBQUMsSUFBSUksSUFBSSxFQUFFLENBQUMwRixJQUFJLENBQUMsQBIKE-SHOPFBQztNQUN6RHhGOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQyxFQUNGLBIKE-SHOPIsaUJBQWlCLENBQUM7SUFDaEJxSCxPQUFPLEVBQUUsMkJBQTJCNUIsVUFBVTtFQUNoRCxDQUFDLENBQUMsQBIKE-SHOPFDSDtFQUVELE9BQU87SUFDTEssUUFBUTtJQUNSQyxXQUFXLEVBQUUsSBIKE-SHOPFBSztJQUNsQnRFLE9BQU87SUFDUGdFOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQztBQUNIOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxTQUFTKBIKE-SHOPIsZBIKE-SHOPJBQWdCQSxDQUFDLBIKE-SHOPQsVBIKE-SHOPFBVyxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFLE9BQU8sQBIKE-SHOPFBQztFQUM3RDtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsTBIKE-SHOPFBTyxDQUFDLGtCQUFrQixDQUFDZBIKE-SHOPUsSUFBSSxDQUFDaEUsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOPFBQzlDOBIKE-SHOPFBRUEsTBIKE-SHOPFBTyxlQUFlaUUsbUJBQW1CQSxDQUN2QBIKE-SHOPosVBIKE-SHOPFBVyxFQUFFLE1BQUBIKE-SHOPsRUFDbkJ2RixvQkFBbBIKE-SHOPIsRUFBRXpGLGlCQUFpQixFQUFFLEVBQ3pDcUwsaBIKE-SHOPJBQWtCLEVBQUVyTCxpQkFBaUIsRUFBRSxFQUN2Q3NMLGtCQUFrQixFQUFFdEssaUJBQWlCLEVBQUUsRUFDdkN3RSxPQUFPLEVBQUVQLHVCQUF1QixFQUNoQ1MsVUFBVSxFQUFFNBIKE-SHOPUsWUFBWSxFQUN4QnNKLElBQWEsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsRUFDYm9CLG1CQUE2QixDQUFULEVBQUUsTBIKE-SHOPFBTyxFQUM3QjVGLFVBQXlCLENBQWQsRUFBRWxFLFlBQVksQBIKE-SHOPFDMUIsRUFBRW1FLE9BQU8sQBIKE-SHOPFBQ1osMEJBQTBCLENBQUMsQBIKE-SHOPFBQztFQUNyQyxNQUFNdBIKE-SHOPcsTUFBTSxHQUFHakgsaUJBQWlCLENBQUN5RyxXQUFXLENBQUM7RUFDNBIKE-SHOPMsSUFBSSxDQUFDUSxNQUFNLEVBQUU7SUFDWDVKLFFBQVEsQBIKE-SHOPFBQywyQkFBMkIsRUFBRSxDQUFDLENBQUMsQBIKE-SHOPFBQztJQUN6QyxNQUFNNkosWUFBWSxHQUFHLDRDQUEBIKE-SHOPQztJQUNqRSxPQUFPOBIKE-SHOP1BQBIKE-SHOPxqQyxRQUFRLEVBQUUsQBIKE-SHOPFDUmpHLGdDQUFnQyxDQUFDLENBQUMsRUFDbEMsRBIKE-SHOPFBRytILGtCQUFrQixFQUNyQjVILGlCQUFpQixDQUFDO1FBQ2hCcUgsTBIKE-SHOPFBTyxFQUFFaEgsaBIKE-SHOPJBQWtCLENBQUM7VUFDMUJpSCxXQUFXLEVBQUVTLFlBQVk7VUFDekJoRztRQUNGLENBQUM7TUFDSCxDQUFDLENBQUMsQBIKE-SHOPFDSDtNQUNEZBIKE-SHOPUsVBIKE-SHOPFBVyxFQUFFLEtBQUs7TUFDbEJOLFVBQVUsRUFBRXNDOBIKE-SHOPlBQ2QsQBIKE-SHOPFBQztFQUNIOBIKE-SHOPVBRUEsTUFBTTtJQUFFdEUsVBIKE-SHOPFBVztJQUFFNUIsSUFBSSxFQUFFbUcsVUFBVTtJQUFFQztFQUFNLENBQUMsRBIKE-SHOPFBRBIKE-SHOPgsTUFBTTtFQUV2RCxNQUFNSSxvQkFBbBIKE-SHOPIsRBIKE-SHOPFBRBIKE-SHOPQsSBIKE-SHOPFBSyxHQUM5QixLQUFLLEdBQBIKE-SHOPwsQBIKE-SHOPFBQ3ZMLG1CQUFtQixDQUFDLENBQUMsQBIKE-SHOPFBQ3lMLEdBQUcsQBIKE-SHOPFBQzFFLFdBQVcsQBIKE-SHOPFBQyxHQUNyQyxRQUFRLEdBQ1JBLFdBQVc7OBIKE-SHOPVBRWpCOBIKE-SHOPVBQBIKE-SHOPEsSUFBSSxDQUFDekcsVUFBVSxDQUFDeUcsVBIKE-SHOPFBVyxFQUFFMBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDOEMsTBIKE-SHOPFBTyxDQUFDdBIKE-SHOPQsUUFBUSxDQUFDLEVBQUU7SUFDdEQ7SUFDQTtJQUNBLElBQUlDLFVBQVUsRBIKE-SHOPFBRyxLQUFLOBIKE-SHOPlBQ3RCLElBQUk7TUFDRixNQUFNLBIKE-SHOPksbUJBQW1CLENBQUMsQBIKE-SHOPFBQyxDQUFDZBIKE-SHOPosSUFBSSxDQUFDLElBQUk3RSxXQUFXLEVBQUUsQBIKE-SHOPFBQztNQUNuRDRFLFVBQVUsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPlBQ25CLENBQUMsQBIKE-SHOPFBQyxNQUFNOBIKE-SHOP1BQBIKE-SHOP47SUFBQTtJQUVGLElBQUliLGdCQUFnQixDQUFDLBIKE-SHOPQsVBIKE-SHOPFBVyxDQUFDLElBQUksQBIKE-SHOPFBQzRFLFVBQVUsRUFBRTtNQUNoRG5LLFFBQVEsQBIKE-SHOPFBQywyQkFBMkIsRUFBRTtRQUNwQ3FLLEtBQUssRUFDSDlFLFdBQVcsSUFBSXpGOBIKE-SHOP1BQ25CLENBQUMsQBIKE-SHOPFBQztNQUVGLE1BQU13SyxjQUFjLEdBQUcsaBIKE-SHOPJBQWtCLBIKE-SHOPUsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOP1BQ3RELE9BQU87UUFDTHFDLFFBQVEsRUFBRSxDQUNSakcsZBIKE-SHOPNBQWdDLENBQUMsQBIKE-SHOPFBQyxFQUNsQyxHQUFHKBIKE-SHOPgsaBIKE-SHOPJBQWtCLEVBQ3JCNUgsaUJBQWlCLENBQUM7VUFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztZQUMxQmlILFdBQVcsRUFBRWtCLGNBQWM7WUFDMBIKE-SHOPJ6RztVQUNGLENBQUM7UUFDSCxDQUFDLENBQUM7UUFDRjtRQUNBO1FBQBIKE-SHOPEsSUFBSWlHLFVBQVUsRBIKE-SHOPFDVixDQUNFbEksbUJBQW1CLENBQ2pCLDRCQUEBIKE-SHOPQmtJLFVBQVUsRUFBRSxFQUN4QyxTQUNGLENBQUMsQBIKE-SHOPFDRixHQUNELEVBQUUsQBIKE-SHOPFBQyxDQUNSO1FBQBIKE-SHOPRqQyxXQUFXLEVBQUUsSBIKE-SHOPFBSztRQUNsQk4sVUFBVSxFQUFFKBIKE-SHOPM7TUFDZCxDQUFDOBIKE-SHOPlBQBIKE-SHOPg7SUFFQSxNQUFNQyxRQUFRLEdBQUdqTSxVQUFVLENBQUMsQBIKE-SHOPFBQztJQUM3QkMsVBIKE-SHOPFBVyxDQUFDZBIKE-SHOPBIKE-SHOPsUUFBUSxDQUFDOBIKE-SHOPlBQ3JCdkssUUFBUSxDQUFDLG9CQUFvQixFQUFFLENBQUMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQ2xDOBIKE-SHOPlBQBIKE-SHOPEsSBIKE-SHOPFBSzhDLFlBQVksQBIKE-SHOPFBQyxhQUFhLEVBQUU7TUFDLBIKE-SHOPIwSCxhQUFhLEVBQUU3QyxNQUFNLENBQUN5QixXQUFXLENBQUNxQixNQUFNLENBQUM7TUFDekNBIKE-SHOPQyxNQUFNLEVBQUVwRixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ3FHLFdBQVcsQBIKE-SHOPFBQztNQUNyQyxXQUFXLEVBQUVtQjtJQUNmLENBQUMsQBIKE-SHOPFBQztJQUNGLE9BQU87TUFDTDNDLFFBQVEsRUFBRSxDQUNSOUYsaUJBQWlCLENBQUM7UUFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztVQUFFaUgsVBIKE-SHOPFBVztVQUFFdkY7UUFBcUIsQBIKE-SHOPFBQyxDQUFDO1FBQ2xFMEUsSUFBSSxFQUFFQTtNQUNSLENBQUMsQBIKE-SHOPFBQyxFQUNGLEdBQUdtQixrQkFBaBIKE-SHOPIsQBIKE-SHOPFDdEI7TUFDRDdCLFdBQVcsRUFBRTtJQUNmLENBQUM7RUFDSDs7RUFFQTs7RUFFQSxNQUFNOBIKE-SHOPlBQBIKE-SHOPpELFFBQVEsRUFBRThDLFdBQVc7SUFDckI3QyxXQUFXLEVBQUU4QyxrQkFBaBIKE-SHOPI7SUFDLBIKE-SHOPJDLFlBQVk7SUFDWnpELEtBQUs7SUFDTGpDLE1BQUBIKE-SHOP7SUFDTjNCLE9BQU8sRUFBRXNILGVBQWU7SUFDeEJBIKE-SHOPRCxVQUFVOBIKE-SHOPlBQ1Z1RCxTQUFTOBIKE-SHOPlBQ1RDOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxHQUFHLE1BQU1DLDBCQUEwQixDQUNsQ3pGLFdBQVcsRUFDWHVFLFVBQVUsRUFDVmhHLFVBQVUsRUFDVkYsTBIKE-SHOPFBTyxFQUNQQyxvQkFBbBIKE-SHOPIsRUFDcEIBIKE-SHOPRixrQkFBaBIKE-SHOPIsRUFDbEJFLG1CQUFtQixFQUNuQjVGLFVBQVUsRUFDVndFLElBQBIKE-SHOPYsQBIKE-SHOPFBQzs7RUFFRDtFQUNBLElBQUltQyxXQUFXLENBQUNELE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxDQUFDLEVBQUU7SUFDNUIsTUFBTVEsUBIKE-SHOPFBUyxFQUFFQyxNQUFNLENBQUMsTUFBTSxFQUFFLE9BQU8sRBIKE-SHOPFBRyxNQUFNLEdBQUcsUBIKE-SHOPFBUyxDQUFDLEdBQUc7TUFDOURiLEtBQUssRUFDSEwsbBIKE-SHOPJBQW9CLElBQUlsSztJQUM1QixDQUFDOztJQUVEOBIKE-SHOPlBQBIKE-SHOPEsSUFBSStLLGVBQWUsQBIKE-SHOPFBQ3JFLElBQUksSBIKE-SHOPFBSyxRQUFRLElBQUlxRSxlQUFlLENBQUMxRyxVQUFVLEVBQUU7TUFDbkUsTUFBTTtRQUFFUSxjQUFjO1FBQUVQOBIKE-SHOP1BQVcsQBIKE-SHOPFBQyxHQUFHeUcsZUFBZSxDQUFDMUcsVUFBVTtNQUNqRSxNQUFNO1FBQUVFOBIKE-SHOP1BQVksQBIKE-SHOPFBQyxHQUFHNBIKE-SHOPIscUJBQXFCLENBQUMBIKE-SHOPQixVQUFVLENBQUM7TUFDekQsTUFBTStHLFVBQVUsRBIKE-SHOPFBRzVJLHlCQUF5QixDQUFDOEIsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOP1BQ3pEOBIKE-SHOP1BQBIKE-SHOPE7TUFDQTtNQUNBNEcsUBIKE-SHOPFBUyxDQUFDdkcsaBIKE-SHOPJBQWtCLEdBQzFCQyxjQUFjLENBQUNILElBQUksSUFBSXpFLCtDQUErQztNQUN4RSxJQUFJcBIKE-SHOPUsVBIKE-SHOPFBVyxFQUFFO1FBQ2YBIKE-SHOPRyxTQUFTLENBQUNyRyx1QkFBdUIsRBIKE-SHOPFDLBIKE-SHOPJQLFdBQVcsSUFBSXRFLCtDQUErQztNQUNsRTtNQUNBaBIKE-SHOPwsUBIKE-SHOPFBUyxDQUFDRyxpQkFBaUIsRBIKE-SHOPFBRyxDQUM1QkQsVUFBVSxHQUFHLBIKE-SHOPcsVUFBVSxHQUFHLGFBQWEsSBIKE-SHOPFDcENBIKE-SHOPRSwwREFBMEQ7TUFDLBIKE-SHOPRtTCxTQUFTLENBQUNJLFdBQVcsRBIKE-SHOPFBRyxDQUNBIKE-SHOPQkYsVUFBVSxHQUFHeEcsYBIKE-SHOPFBYyxDQUFDSCxJQUFJLEdBQUcsYUFBYSxLQUM3QzFFLDBEQUEwRDtNQUMvRCxJQUFJcUwsVUFBVSxJQUFJeEcsYBIKE-SHOPFBYyxDQUFDMkcsTBIKE-SHOPFBTyxFQUFFO1FBQ3hDTCxTQUFTLENBQUNNLGNBQWMsRBIKE-SHOPFDdEI1RyxjQUFjLENBQUMyRyxPQUFPLElBQUl4TCwwREFBMEQ7TUFDeEY7TUFDQTBMLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsTUFBTSxDQUNYUixTQUFTLEVBQ1RqSSxpQBIKE-SHOPFBaUMsQBIKE-SHOPFBQzZILGVBQWUsQBIKE-SHOPFBQzFHLFVBQVUsQBIKE-SHOPFDOUQsQBIKE-SHOPFBQztJQUNIOBIKE-SHOPlBRUFuRSxRQUFRLENBQUMscUJBQXFCLEVBQUU7TUFDOUIsRBIKE-SHOPFBR2lMLFNBQVM7TUFDWnhHLGtCQUFrQixFQUNoQixZQUFZLElBQUkzRSwwREFBMEQ7TUFDNUUsSUFBSSxVQUFVLEtBQUssSBIKE-SHOPFBSyxJQUFJO1FBQzFCNEwsVUFBVSxFQUNSbkcsVBIKE-SHOPFBVyxJQUFJekYsMERBQTBEO1FBQzNFLElBQUkrSyxlQUFlLENBQUNyRSxJQUFJLEtBQUssUUFBUSxJQUFJO1VBQ3ZDbUYsWUFBWSxFQUNWZCxlQUFlLENBQUNlLE1BQUBIKE-SHOPsSUFBSTlMO1FBQzlCLENBQUMsQBIKE-SHOPFBQztRQUNGLElBQUkrSyxlQUFlLENBQUNnQixVQUFVLElBQUk7VUFDaENDLGlCQUFpQixFQUNmakIsZUFBZSxDQUFDZBIKE-SHOPIsVUFBVSxJQUFJLBIKE-SHOPw7UUFDbEMsQBIKE-SHOPFBQyxDQUFDO1FBQBIKE-SHOPYsSUFBSStLLGVBQWUsQBIKE-SHOPFBQ2tCLElBQUksSUFBSTtVQUMxQkMsVUFBVSxFQUNSbkIsZUFBZSxDQUFDaBIKE-SHOPIsSUFBSSxJQUFJakBIKE-SHOP7UUFDNUIsQBIKE-SHOPFBQztNQUNILENBQUM7SUFDSCxDQUFDLENBQUM7SUFDRixPQUFPOBIKE-SHOP1BQBIKE-SHOPw4SCxRQUFRLEVBQUUsRUFBRTtNQUNaQyxXQUFXLEVBQUUsSBIKE-SHOPFBSztNQUVsQlYsSBIKE-SHOPFBSztNQUNMMkQsUBIKE-SHOPFBUztNQUNUQztJQUNGLENBQUM7RUFDSDs7RUFFQTtFQUNBLElBQBIKE-SHOPVMLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPQsTUFBTSxLQUFLLENBQUMsSUFDeEJDLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUMsQBIKE-SHOPFBQyxDQUFDbEUsSUFBSSxLQUFLLE1BQUBIKE-SHOPsSUFDLBIKE-SHOPIsTBIKE-SHOPFBT2tFLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUMsQBIKE-SHOPFBQyxDQUFDNUQsTBIKE-SHOPFBTyxDQUFDcUMsTBIKE-SHOPFBTyxLQUFLLFFBQVEsSUFDbkR1QixXQUFXLENBQUMsQBIKE-SHOPFBQyxDQUFDLENBQUMsQBIKE-SHOPFBQzVELE9BQU8sQBIKE-SHOPFBQ3FDLE9BQU8sQBIKE-SHOPFBQzhDLFVBQVUsQBIKE-SHOPFBQyxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQyxFQUM5RDtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTUMsaUJBQWlCLEdBQ3JCOUMsVBIKE-SHOPFBVyxDQUFDNkMsVUFBVSxDQUFDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxJQUM5QjdDLFdBQVcsQBIKE-SHOPFBQzZDLFVBQVUsQBIKE-SHOPFBQyxNQUFNLENBQUMsSUFDOUI3QyxXQUFXLENBQUM2QyxVQUFVLENBQUMsVUFBVSxDQUFDOBIKE-SHOPlBRXBDLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsaUJBQWlCLEVBQUU7TUFDdEJsTSxRQUFRLENBQUMsMkJBQTJCLEVBQUU7UUFDcENxSyxLQUFLLEVBQBIKE-SHOPg5RSxXQUFXLElBQUl6RjtNQUNuQixDQUFDLENBQUM7SUFDSjtJQUVBLE9BQU87TUFDTDhILFFBQVEsRUFBRSxDQUFDakcsZBIKE-SHOPNBQWdDLENBQUMsQBIKE-SHOPFBQyxFQUFFLEdBQUcrSSxXQUFXLENBQUM7TUFDOUQ3QyxXQUFXLEVBQUU4QyxrQkFBaBIKE-SHOPI7TUFDLBIKE-SHOPJDLFlBQVk7TUFFWnpEOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNIOztFQUVBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTThELFNBQVMsRUFBRUMsTUFBTSxDQUFDLE1BQUBIKE-SHOPsRUFBRSxPQUFPLEdBQUcsTUFBTSxHQUFHLFNBQVMsQBIKE-SHOPFBQyxHQUFHOBIKE-SHOPlBQzlEYixLQUFLLEVBQBIKE-SHOPhMLG9CQUFvQixJQUFJbEs7RUFDNUIsQBIKE-SHOPFBQzs7RUFFRDtFQUNBLElBQUkrSyxlQUFlLENBQUNyRSxJQUFJLEtBQUssUUFBUSxJQUFJcUUsZUFBZSxDQUFDMUcsVUFBVSxFQUFFOBIKE-SHOPlBQ25FLE1BQUBIKE-SHOP7TUFBRVEsYBIKE-SHOPFBYztNQUFFUDtJQUFXLENBQUMsRBIKE-SHOPFBR3lHLGVBQWUsQBIKE-SHOPFBQzFHLFVBQVU7SUFDakUsTUFBTTtNQUFFRTtJQUFZLENBQUMsRBIKE-SHOPFBRzdCLHFCQUFxQixDQUFDNEIsVUFBVSxDQUFDOBIKE-SHOPlBQ3pELE1BQUBIKE-SHOPrRyxVQUFVLEdBQUc1SSx5QkFBeUIsQBIKE-SHOPFBQzhCLFdBQVcsQBIKE-SHOPFBQztJQUN6RDRHLFNBQVMsQBIKE-SHOPFBQ3ZHLGtCQUFrQixHQUMxQkMsYBIKE-SHOPFBYyxDQUFDSCxJQUFJLElBQUl6RSwrQBIKE-SHOPFBKBIKE-SHOPM7SUFDeEUsSUFBSXNFLFdBQVcsRUFBRTtNQUNmNEcsUBIKE-SHOPFBUyxDQUFDckcsdUJBQXVCLEdBQy9CUCxXQUFXLElBQUlBIKE-SHOPRSwrQBIKE-SHOPFBKBIKE-SHOPM7SUFDbEU7SUFDQWtMLFNBQVMsQBIKE-SHOPFBQBIKE-SHOPcsaUJBQWlCLEdBQUcsQBIKE-SHOPFDNUJELFVBQVUsRBIKE-SHOPFBRy9HLFVBQVUsRBIKE-SHOPFBRyxhQUFhLEtBQ3BDdEUsMERBQTBEOBIKE-SHOPlBQy9EbUwsUBIKE-SHOPFBUyxDQUFDSSxXQUFXLEdBQUcsQBIKE-SHOPFDdEJGLFVBQVUsRBIKE-SHOPFBR3hHLGNBQWMsQBIKE-SHOPFBQBIKE-SHOPgsSUFBSSxHQUFHLGFBQWEsSBIKE-SHOPFDNBIKE-SHOPMxRSwwREFBMEQ7SUFDLBIKE-SHOPQsSUFBSXFMLFVBQVUsSUFBSXhHLGNBQWMsQBIKE-SHOPFBQzJHLE9BQU8sRUFBRTtNQUN4QBIKE-SHOPwsUBIKE-SHOPFBUyxDQUFDTSxjQUFjLEdBQ3RCNUcsYBIKE-SHOPFBYyxDQUFDMkcsTBIKE-SHOPFBTyxJQUFJeEwsMERBQTBEOBIKE-SHOPlBQ3hGOBIKE-SHOPlBQBIKE-SHOPEwTCxNQUFNLENBQUNDLE1BQUBIKE-SHOPsQBIKE-SHOPFDWFIsUBIKE-SHOPFBUyxFQUNUakksaUNBQWlDLENBQUM2SCxlQUFlLENBQUMxRyxVQUFVLENBQzlELENBQUM7RUFDSDtFQUVBbkUsUUFBUSxDQUFDLHFCQUFxQixFQUFFOBIKE-SHOPlBQzlCLEdBQUdpTCxTQUFTOBIKE-SHOPlBQ1p4RyxrQkFBaBIKE-SHOPIsRUFDaEIsWUFBWSxJQUFJMBIKE-SHOPUsMERBQTBEOBIKE-SHOPlBQzVFLElBQUksVUFBVSxLQUFLLEtBQUssSUFBSTtNQUMxQjRMLFVBQVUsRUFDUm5HLFdBQVcsSUFBSXpGLDBEQUEwRDtNQUMzRSxJQUFJKBIKE-SHOPssZUFBZSxDQUFDckUsSUFBSSxLQUFLLFFBQVEsSUFBSTtRQUN2Q21GLFlBQVksRUFDVmQsZUFBZSxDQUFDZSxNQUFNLElBQUk5TDtNQUM5QixDQUFDLENBQUM7TUFDRixJQUFJKBIKE-SHOPssZUFBZSxDQUFDZBIKE-SHOPIsVUFBVSxJQUFJO1FBQ2hDQyxpQkFBaUIsRUFDZmpCLGVBQWUsQBIKE-SHOPFBQ2dCLFVBQVUsSUFBSS9MOBIKE-SHOP1BQ2xDLENBQUMsQBIKE-SHOPFBQztNQUNGLElBQUkrSyxlQUFlLENBQUNrQixJQUFJLElBQUk7UUFDMUJDLFVBQVUsRUFDUm5CLGVBQWUsQBIKE-SHOPFBQ2tCLElBQUksSUFBSWpNOBIKE-SHOP1BQzVCLENBQUM7SUFDSCxDQUFDOBIKE-SHOPVBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOztFQUVGOBIKE-SHOPVBQBIKE-SHOPEsTUFBTXFNLGVBQWUsRBIKE-SHOPFDbkJ6QixXQUFXLENBQUNELE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLElBQ3RCQyxXQUFXLENBQUMsQBIKE-SHOPFBQyxDQUFDLElBQ2QxSSx3QkFBdBIKE-SHOPIsQBIKE-SHOPFBQzBJLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUMsQBIKE-SHOPFBQztFQUUxQyxPQUFPOBIKE-SHOPlBQBIKE-SHOPw5QyxRQUFRLEVBQBIKE-SHOP4rQyxrQkFBaBIKE-SHOPIsSUFDbEJELFdBQVcsQBIKE-SHOPFBQzBCLEtBQUssQBIKE-SHOPFBQ25LLDJCQUEyQixDQUFDLElBQzlDaBIKE-SHOPssZUFBZSxHQUNYekIsVBIKE-SHOPFBVyxHQUNYLENBQUMvSSxnQBIKE-SHOPFBZBIKE-SHOPMsQBIKE-SHOPFBQyxDQUFDLEVBQUUsRBIKE-SHOPFBRytJLFdBQVcsQBIKE-SHOPFBQztJQUMxRDdDLFdBQVcsRUFBRThDLGtCQUFrQjtJQUMvQkMsWUFBWTtJQUNaekQsSBIKE-SHOPFBSztJQUNMakMsTUFBTTtJQUNOcUMsVUFBVTtJQUNWdUQsUBIKE-SHOPFBUztJQUNUQztFQUNGLENBQUM7QUFDSDtBQUVBLGVBQWVDLDBCQUEwQkEsQBIKE-SHOPFDdkN6RixXQUFXLEVBQUUsTUFBTSxFQUNuQjVCLElBQUksRUFBRSxNQUFNLEVBQ1pHLFVBQVUsRUFBRTdFLFlBQVksRUFDeEIyRSxPQUFPLEVBQUVQLHVCQUF1QixFQUNoQ1EsbBIKE-SHOPJBQW9CLEVBQUV6RixpQkFBaUIsRUFBRSxFQUN6Q3FMLGtCQUFrQixFQUFFckwsaUJBQWlCLEVBQUUsRUFDdkNpTyxvQkFBOEIsQBIKE-SHOPFBVCxFQUFFLE9BQU8sRUFDOUJBIKE-SHOPSSxVQUF5QixDQUFkLEVBQUVsRSxZQUFZLEVBQ3pCMEksSUFBYSxDQUFSLEVBQUUsTUFBTSxDQUNkLEVBQUV2RSxPQUFPLENBQUNWLGtCQUFrQixDQUFDLENBQUM7RUFDNBIKE-SHOPIsTUFBTUMsTBIKE-SHOPFBTyxHQUFHMBIKE-SHOPUsVUFBVSxDQUFDMkcsVBIKE-SHOPFBVyxFQUFFMBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDOEMsTBIKE-SHOPFBTyxDQUFDdBIKE-SHOPQsUUFBUSxDQUFDOztFQUVqRTtFQUNBLElBQUkzRyxPQUFPLENBQUNpRCxJQUFJLEtBQUssUUFBUSxJQUFJakQsTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPksYUFBYSxLQUFLLEtBQUssRUFBRTtJQUNoRXpKLGdCQUFnQixDQUFDMEMsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOPVBQy9COztFQUVBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxJQUFJaEMsTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPksYUFBYSxLQUFLLEtBQUssRUFBRTtJQUNuQyxPQUFPOBIKE-SHOP1BQBIKE-SHOPwxRSxRQUFRLEVBQUUsQBIKE-SHOPFDUjlGLGlCQUFpQixDQUFDO1FBQ2hCcUgsTBIKE-SHOPFBTyxFQUFFaEgsaBIKE-SHOPJBQWtCLENBQUM7VUFDMUJpSCxXQUFXLEVBQUUsSUFBSTdELFdBQVcsRUFBRTtVQUM5QjFCO1FBQBIKE-SHOPYsQBIKE-SHOPFBQztNQUNILENBQUMsQBIKE-SHOPFBQyxFQUNGLBIKE-SHOPIsaUJBQWlCLENBQUM7UUFDaEJxSCxPQUFPLEVBQUUsMkZBQTJGNUQsVBIKE-SHOPFBVztNQUNqSCxDQUFDLENBQUMsQBIKE-SHOPFDSDtNQUNEcBIKE-SHOPMsVBIKE-SHOPFBVyxFQUFFLEtBQUs7TUFDbEJBIKE-SHOPRTtJQUNGLENBQUM7RUFDSDtFQUVBLElBQUk7SUFDRixRQUFRQSxPQUFPLENBQUNpRCxJQUFJOBIKE-SHOP1BQ2xCLEtBQUssVBIKE-SHOPFBVztRQUFFO1VBQ2hCLE9BQU8sSUFBSXhDLE9BQU8sQBIKE-SHOPFBQ1YsaBIKE-SHOPJBQWtCLENBQUMsQBIKE-SHOPFBQ2lKLE9BQU8sSUFBSTtZQUNoRCxJQUFJQyxhQUFhLEdBQUcsSBIKE-SHOPFBSztZQUN6QixNQUFNQyxNQUFNLEdBQUdBLENBQ2JDLE1BQWUsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsRUFDZmhHLE9BTUMsQBIKE-SHOPFOTyxFQUFFO2NBQ1JpRyxPQUFPLENBQUMsRUFBRW5NLG9CQUFvQjtjQUM5QnFILFdBQVcsQBIKE-SHOPFBQyxFQUFFLE9BQU87YBIKE-SHOPFDckIrRSxZQUFZLENBQUMsRUFBRSxNQUFNLEVBQUU7YBIKE-SHOPFDdkI5QixTQUFTLENBQUMsRUFBRSxNQUFNO2NBQ2xCQyxlQUFlLENBQUMsRUFBRSxPQUFPO1lBQzNCLENBQUMsSBIKE-SHOPFDRTtjQUNIeUIsYUFBYSxHQUFHLElBQUk7YBIKE-SHOPFDcEI7YBIKE-SHOPFDQSxJQUFJOUYsTBIKE-SHOPFBTyxFQUFFaUcsTBIKE-SHOPFBTyxLQUFLLE1BQUBIKE-SHOPsRUFBRTtnQkFDLBIKE-SHOPIsSBIKE-SHOPFBSBIKE-SHOPosTBIKE-SHOPFBTyxDQUFDO2tCQUNYMBIKE-SHOPUsUUFBUSxFQUFFLEVBQUU7aBIKE-SHOPJBQ1pDLFdBQVcsRUFBRSxLQUFLO2tCQUNsQnRFLE9BQU87aBIKE-SHOPJBQ1B1SCxTQUFTLEVBQUVwRSxPQUFPLEVBQUVvRSxTQUFTO2tCQUM3QkMsZUFBZSxFQUFFckUsTBIKE-SHOPFBTyxFQUFFcUU7ZBIKE-SHOPJBQzVCLENBQUMsQBIKE-SHOPFBQztnQkFDRjtjQUNGOztjQUVBO2NBQBIKE-SHOPEsTUFBTTZCLFlBQVksRBIKE-SHOPFBRyxDQUFDbEcsTBIKE-SHOPFBTyxFQUFFaBIKE-SHOPcsWUFBWSxJQUFJLEVBQUUsRUFBRUMsRBIKE-SHOPFBRyxDQUNwRCxDQUFDMUQsTBIKE-SHOPFBTyxFQUFFLE1BQUBIKE-SHOPsSBIKE-SHOPFBS3JILGlCQUFpQixDQUFDO2dCQUFFcUgsTBIKE-SHOPFBTztnQkFBRXRELE1BQUBIKE-SHOPsRUFBRTtjQUFLLENBQUMsQBIKE-SHOPFDbEUsQBIKE-SHOPFBQzs7YBIKE-SHOPFFRDtjQUNBO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBLE1BQU1pSCxjQUFjLEdBQ2xCekwscBIKE-SHOPJBQXNCLENBQUMsQBIKE-SHOPFBQyxJQUN4QixPQUFPcUwsTUFBTSxLQUFLLFFBQVEsSUFDMUJBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPssUUFBUSxDQUFDLFlBQVksQBIKE-SHOPFBQztjQUUvQixLQUFLUixPQUFPLENBQUM7ZBIKE-SHOPJBQ1gzRSxRQUFRLEVBQBIKE-SHOP5sQixPQUFPLEVBQUVpRyxPQUFPLEtBQUssUUFBUSxHQUN6QkcsYBIKE-SHOPFBYyxHQUNaRixZQUFZLEdBQ1osQBIKE-SHOPFDRWxMLHlCQUF5QixDQUN2QnNMLGtCQUFrQixDQUFDekosTBIKE-SHOPFBTyxFQUFFSSxJQUFJLENBQ2xDLENBQUMsRUFDRGpDLHlCQUF5QixDQUN2Qix5QkFBeUJnTCxNQUFNLHlCQUNqQyxDQUFDLEVBQBIKE-SHOPQsRBIKE-SHOPFBRBIKE-SHOPUsWUFBWSxDQUNoQixHQUNILENBQBIKE-SHOPU5SyxpQkFBaUIsQBIKE-SHOPFBQztrQkFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztvQkFDMUJpSCxXQUFXLEVBQUUBIKE-SHOPRCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3pKLE9BQU8sRUFBRUksSUFBSSxDQUFDO29CQUM5QBIKE-SHOPU7aBIKE-SHOPJBQBIKE-SHOPYsQBIKE-SHOPFBQztnQkFDSCxDQUFDLENBQUMsRUFDRjZJLE1BQUBIKE-SHOPsRBIKE-SHOPFDRjVLLGlCQUFpQixDQUFDO2tCQUNoQnFILE9BQU8sRUFBRSx5QkFBeUJ1RCxNQUFNO2dCQUMxQyxDQUFDLENBQUMsRBIKE-SHOPFDRjVLLGlCQUFpQixDQUFDO2tCQUNoQnFILE9BQU8sRUFBRSx5QkFBeUJuSyxrQkFBaBIKE-SHOPI7ZBIKE-SHOPJBQ3RELENBQUMsQBIKE-SHOPFBQyxFQUNOLEdBQUcBIKE-SHOPTixZQUFZLENBQ2hCO2dCQUNQLBIKE-SHOPUsVBIKE-SHOPFBVyxFQUFFbkIsTBIKE-SHOPFBTyxFQUFFbUIsVBIKE-SHOPFBVyxJQUFJLEtBQUs7ZBIKE-SHOPJBQzFDdEUsTBIKE-SHOPFBTztnQkFDUHVILFNBQVMsRUFBRXBFLE9BQU8sRUFBRW9FLFNBQVM7ZBIKE-SHOPJBQzdCQyxlQUFlLEVBQUVyRSxPQUFPLEVBQUVxRTtjQUM1QixDQUFDLENBQUM7WUFDSixDQUFDO1lBRUQsSBIKE-SHOPFBS3hILE9BQU8sQBIKE-SHOPFDVDBKLElBQUksQBIKE-SHOPFBQyxDQUFDLENBQBIKE-SHOP5DLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxJQUFJQSxHQUFHLENBQUNDLElBQUksQBIKE-SHOPFBQ1gsTUFBTSxFQUFFO2NBQUUsRBIKE-SHOPFBRzdJLE9BQU87YBIKE-SHOPFBRUc7WUFBVyxDQUFDLEVBQUVKLElBQUksQBIKE-SHOPFBQyxDQUFDLENBQy9EdUosSUFBSSxDQUFDekUsRBIKE-SHOPFBRyxJQUFJO2NBQ1gsSUFBSUEsRBIKE-SHOPFBRyxJQUFJLElBQUksRUFBRTtjQUNqQixJQUFJNBIKE-SHOPUsTBIKE-SHOPFBTyxDQUFDOEMsTBIKE-SHOPFBTyxDQUFDMkcsdUJBQXVCLEVBQUU7ZBIKE-SHOPJBQzNDLEtBQUtkLE9BQU8sQBIKE-SHOPFBQztrQkFDWDNFLFFBQVEsRUFBRSxFQUFFO2tCQUNaQyxXQUFXLEVBQUUsSBIKE-SHOPFBSztrQkFDbEJBIKE-SHOPRTtnQkFDRixDQUFDLENBQUM7ZBIKE-SHOPJBQBIKE-SHOPY7YBIKE-SHOPFDRjtjQUNBO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPEsSUFBSWlKLGFBQWEsRUFBRTtjQUNuQjFJLFVBQVUsQBIKE-SHOPFBQztnQkFDVDJFLEdBQUc7ZBIKE-SHOPJBQBIKE-SHOPhFLHFCQUFxQixFQUFFLElBQUk7ZBIKE-SHOPJBQzNCRSxXQUFXLEVBQUUsSBIKE-SHOPFBSztnQkFDbEJ5RSxpQkFBaUIsRUFBRSxJQUFJO2dCQUN2QkMsVBIKE-SHOPFBVyxFQUFFaEssTBIKE-SHOPFBTyxDQUFDaUssUBIKE-SHOPFBUyxLQUFLO2NBQ3JDLENBQUMsQBIKE-SHOPFBQztZQUNKLENBQUMsQBIKE-SHOPFBQyxDQUNEaEcsSBIKE-SHOPFBSyxDQUFDaUcsQBIKE-SHOPFBQyxJQUFJO2NBQ1Y7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPFqTSxRQUFRLENBQUNpTSxDQUFDLENBQUM7YBIKE-SHOPFDWCxJQUFJakIsYUFBYSxFQUFFO2NBQ25CQSxhQUFhLEdBQUcsSUFBSTtjQUNwQjFJLFVBQVUsQBIKE-SHOPFBQztnQkFDVDJFLEdBQUcsRUFBRSxJQUFJO2dCQUNURSxxQkFBcUIsRUFBRSxLQUFLO2dCQUM1QitFLGFBQWEsRUFBRTtjQUNqQixDQUFDLENBQUM7YBIKE-SHOPFDRixLQUFLbkIsTBIKE-SHOPFBTyxDQUFDO2dCQUFFMBIKE-SHOPUsUUFBUSxFQUFFLEVBQUU7ZBIKE-SHOPJBQUVDLFdBQVcsRUFBRSxLQUFLO2dCQUFFdEU7YBIKE-SHOPFBUSxDQUFDLENBQUM7WUFDNBIKE-SHOPQsQBIKE-SHOPFBQyxDQUFDO1VBQBIKE-SHOP4sQBIKE-SHOPFBQyxDQUFDO1FBQBIKE-SHOPo7TUFDQSxLQUFLLE9BQU87UUFBRTtVQUNaLE1BQU1vSyxXQUFXLEdBQUdwSyxPQUFPLENBQUNxSyxXQUFXLElBQUlqSyxJQUFJLENBQUMwRixJQUFJLENBQUMsQBIKE-SHOPFBQyxHQUFHLEtBQUssRBIKE-SHOPFBRzFGLElBQUk7VUFDckUsTUFBTWtLLFdBQVcsRBIKE-SHOPFBRy9MLGlCQUFpQixDQUFDO1lBQ3BDcUgsTBIKE-SHOPFBTyxFQUFFaEgsaBIKE-SHOPJBQWtCLENBQUM7YBIKE-SHOPFDMUJpSCxXQUFXLEVBQUUBIKE-SHOPRCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3pKLE9BQU8sRUFBRW9LLFdBQVcsQBIKE-SHOPFBQztjQUNyRDlKO1lBQBIKE-SHOPYsQBIKE-SHOPFBQztVQUNILENBQUMsQBIKE-SHOPFBQztVQUVGLElBQUk7WUFDRixNQUFNaUsscBIKE-SHOPJBQXNCLEdBQUduTSxnQBIKE-SHOPFBZBIKE-SHOPMsQBIKE-SHOPFBQyxDQUFDO1lBQ2pFLE1BQU13TCxHQUFHLEdBQUcsTUFBTTVKLE9BQU8sQBIKE-SHOPFBQzBKLElBQUksQBIKE-SHOPFBQyxDQUFDO1lBQ2hDLE1BQU1QLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxNQUFNUyxHQUFHLENBQUNDLElBQUksQBIKE-SHOPFBQ3pKLElBQUksRUFBRUMsTBIKE-SHOPFBTyxDQUFDO1lBRTVDLElBQUk4SSxNQUFNLENBQUNsRyxJQUFJLEtBQUssTUFBTSxFQUFFO2NBQzFCLE9BQU87ZBIKE-SHOPJBQBIKE-SHOPxvQixRQUFRLEVBQUUsRUFBRTtnQkFDWkMsVBIKE-SHOPFBVyxFQUFFLEtBQUs7ZBIKE-SHOPJBQ2xCdEU7YBIKE-SHOPFDRixDQUFDO1lBQBIKE-SHOPg7O1lBRUE7WUFDQSxJQUFJbUosTUFBTSxDQUFDbEcsSUFBSSxLQUFLLFNBQVMsRUFBRTtjQUM3QjtjQUNBO2NBQBIKE-SHOPEsTUFBTXVILG9CQUFvQixHQUFHLENBQzNCRCxzQkFBcBIKE-SHOPIsRUFDdEJELFdBQVcsRUFDWCxJQUFJbkIsTUFBTSxDQUFDcBIKE-SHOPIsVBIKE-SHOPFBVyxHQUNsQixDQUNFbEBIKE-SHOPsaUJBQWlCLENBQUM7ZBIKE-SHOPJBQ2hCcUgsTBIKE-SHOPFBTyxFQUFFLHlCQUF5QnVELE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3NCLFdBQVcseUJBQXlCO2dCQUM3RTtnQkFDQTtnQkFDQTtnQkFDQTtnQkFDQTtnQkFDQTNGLFNBQVMsRUFBRSxJQUFJcEMsSUFBSSxDQUFDQSxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUcsRBIKE-SHOPFBRyxDQUFDLENBQUNvQyxXQUFXLENBQUM7YBIKE-SHOPFDcEQsQBIKE-SHOPFBQyxDQUFDLENBQBIKE-SHOPgsRBIKE-SHOPFDRCxFQUFFLENBQUMsQBIKE-SHOPFDUjtjQUNELE1BQUBIKE-SHOPyRixpQBIKE-SHOPFBaUMsRBIKE-SHOPFBRztnQkFDeEMsRBIKE-SHOPFBR3ZCLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3dCLGdCQUFnQjtnQkFDMUJDLGNBQWMsRUFBRSxDQUNkLElBQUl6QixNQUFNLENBQUN3QixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQBIKE-SHOPMsYBIKE-SHOPFBYyxJQUFJLEVBQUUsQBIKE-SHOPFBQyxFQUNqRCxHQUFHSixvQkFBbBIKE-SHOPI7YBIKE-SHOPFFMBIKE-SHOPIsQBIKE-SHOPFBQztjQUNEO2NBQBIKE-SHOPE7YBIKE-SHOPFDQTtjQUNBO2NBQBIKE-SHOPE1TixzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDO2NBQ3hCLE9BQU87ZBIKE-SHOPJBQBIKE-SHOPx5SCxRQUFRLEVBQUUxSCx3QkFBdBIKE-SHOPIsQBIKE-SHOPFDaEMrTixpQBIKE-SHOPFDRixDQUFDO2dCQUNEcEcsVBIKE-SHOPFBVyxFQUFFLEtBQUs7ZBIKE-SHOPJBQ2xCdEU7YBIKE-SHOPFDRixDQUFDO1lBQBIKE-SHOPg7O1lBRUE7WUFDQSxPQUFPO2NBQBIKE-SHOPxxRSxRQUFRLEVBQUUsQBIKE-SHOPFDUmlHLFdBQVcsRUFDWG5NLHlCQUF5QixDQUN2Qix5QkFBeUJnTCxNQUFNLENBQUNoSCxLQUFLLHlCQUN2QyxDQUFDLENBQBIKE-SHOPY7YBIKE-SHOPFDRG1DLFdBQVcsRUFBRSxLQUFLO2NBQ2xCdEUsTBIKE-SHOPFBTztjQUNQZBIKE-SHOPUsVUFBVSxFQUFFbUYsTUFBTSxDQUFDaEg7WUFDckIsQBIKE-SHOPFBQztVQUNILENBQUMsQBIKE-SHOPFBQyxPQUFPKBIKE-SHOPgsQBIKE-SHOPFBQyxFQUFFO1lBQ1ZqTSxRQUFRLENBQUNpTSxDQUFDLENBQUM7WUFDWCxPQUFPO2NBQBIKE-SHOPw3RixRQUFRLEVBQUUsQBIKE-SHOPFDUmlHLFdBQVcsRUFDWG5NLHlCQUF5QixDQUN2Qix5QkFBeUJpRyxNQUFNLENBQUM4RixDQUFDLENBQUMseUJBQ3BDLENBQUMsQBIKE-SHOPFDRjtjQUNENUYsVBIKE-SHOPFBVyxFQUFFLEtBQUs7YBIKE-SHOPFDbEJBIKE-SHOPRTtZQUNGLENBQUM7VUFDSDtRQUNGOBIKE-SHOP1BQBIKE-SHOPEsSBIKE-SHOPFBSyxRQUFRO1FBQUU7VUFDYixJQUFJO1lBQBIKE-SHOPY7WUFDQSxJQUFJQSxPQUFPLENBQUNLLE9BQU8sSBIKE-SHOPFBSyxNQUFNLEVBQUU7YBIKE-SHOPFDOUIsTBIKE-SHOPFBTyxNQUFNRix5QkFBeUIsQBIKE-SHOPFDcENILE9BQU8sRUFDUEksSUFBSSxFQUNKQyxPQUFPLEVBQ1BDLG9CQUFvQixFQUNwQkMsVUFBVSxFQUNWQyxVQUFVLElBQUl6Qix1QkFDaEIsQBIKE-SHOPFBQztZQUNIO1lBRUEsTBIKE-SHOPFBTyxNQUFNOEwsZBIKE-SHOPNBQWdDLENBQzNDNBIKE-SHOPssTBIKE-SHOPFBTyxFQUNQSSxJQUFJLEVBQBIKE-SHOPpDLE9BQU8sRUFDUEMsbBIKE-SHOPJBQW9CLEVBQ3BCNEYsaBIKE-SHOPJBQWtCLEVBQ2xCbEIsSUFDRixDQUFDO1VBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDLE9BQU9rRixDQUFDLEVBQUU7WUFDVjtZQUNBLElBQUlBLENBQUMsWUFBWTFNLFVBQVUsRUFBRTtjQUMzQixPQUFPO2dCQUNMNkcsUUFBUSxFQUFFLENBQ1I5RixpQkFBaUIsQBIKE-SHOPFBQztrQkFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztvQkFDMUJpSCxXQUFXLEVBQUUBIKE-SHOPRCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3pKLE9BQU8sRUFBRUksSUFBSSxDQUFDO29CQUM5QBIKE-SHOPU7aBIKE-SHOPJBQBIKE-SHOPYsQBIKE-SHOPFBQztnQkFDSCxDQUFDLENBQUMsRUFDRmhDLDZCQUE2QixDQUFDO2tCQUFFdBIKE-SHOPBIKE-SHOPsTBIKE-SHOPFBTyxFQUFFO2dCQUFNLENBQUMsQBIKE-SHOPFBQyxDQUNsRDtnQkFDRHhHLFdBQVcsRUFBRSxLQUFLO2dCQUNsQnRFO2NBQBIKE-SHOPYsQBIKE-SHOPFBQztZQUNIO1lBQBIKE-SHOPEsTBIKE-SHOPFBTztjQUNMcUUsUUFBUSxFQUFFLENBQ1I5RixpQkFBaUIsQBIKE-SHOPFBQztnQkFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztrQkFDMUJpSCxXQUFXLEVBQUUBIKE-SHOPRCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ3pKLE9BQU8sRUFBRUksSUFBSSxDQUFDO2tCQUM5QBIKE-SHOPU7ZBIKE-SHOPJBQBIKE-SHOPYsQBIKE-SHOPFBQztjQUNILENBQUMsQBIKE-SHOPFBQyxFQUNGLBIKE-SHOPIsaUJBQWlCLENBQUM7ZBIKE-SHOPJBQ2hCcUgsTBIKE-SHOPFBTyxFQUFFLHlCQUF5QnhCLE1BQUBIKE-SHOPsQBIKE-SHOPFBQzhGLENBQUMsQBIKE-SHOPFBQztjQUM3QyxDQUFDLENBQUMsQBIKE-SHOPFDSDtjQUNENUYsVBIKE-SHOPFBVyxFQUFFLEtBQUs7YBIKE-SHOPFDbEJBIKE-SHOPRTtZQUNGLENBQUM7VUFDSDtRQUNGOBIKE-SHOPlBQBIKE-SHOPY7RUFDRixDQUFDLENBQUMsTBIKE-SHOPFBT2tLLENBQUMsRUFBRTtJQUNWLElBQUlBLENBQUMsWUFBWXpNLHFCQUFxQixFQUFFOBIKE-SHOP1BQ3RDLE9BQU87UUFDTDRHLFFBQVEsRUFBRSxDQUNSOUYsaUJBQWlCLENBQUM7VUFDaEJxSCxPQUFPLEVBQUVoSCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQztZQUMxQmlILFdBQVcsRUFBRXFFLENBQUMsQBIKE-SHOPFBQzNHLE9BQU87WUFDdEJqRDtVQUNGLENBQUM7UUFDSCxDQUFDLENBQUMsQBIKE-SHOPFDSDtRQUNEZBIKE-SHOPUsVBIKE-SHOPFBVyxFQUFFLEtBQUs7UUFDbEJBIKE-SHOPRTtNQUNGLENBQUM7SUFDSDtJQUNBLE1BQU1rSyxDQUFDOBIKE-SHOPVBQ1Q7QUFDRjtBQUVBLFNBQVNULGtCQUFrQkEsQBIKE-SHOPFBQ3pKLE9BQU8sRUFBRTdFLFdBQVcsRUFBRWlGLElBQUksRUFBRSxNQUFNLENBQUMsRUFBRSxNQUFNLENBQUM7RUFDdEUsTBIKE-SHOPFBTzVCLHNCQUFzQixDQUFDbEQsYBIKE-SHOPFBYyxDQUFDMEUsTBIKE-SHOPFBTyxDQUFDLEVBQUVJLElBQUksQBIKE-SHOPFBQztBQUM5RDs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBUzJLLDBCQUEwQkEsQBIKE-SHOPFDeENDLFNBQVMsRUFBRSxNQUFNLEVBQ2pCQyxnQkFBZBIKE-SHOPIsRUFBRSxNQUFNLEdBQUcsUBIKE-SHOPFBUyxDQUNyQyxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUNSOBIKE-SHOPVBQBIKE-SHOPEsTBIKE-SHOPFBTyxDQUNMLElBQUk3TyxtQkFBbUIsSUFBSTRPLFNBQVMsSBIKE-SHOPFBSzVPLG1CQUFtQixHQUFHLEVBQy9ELElBQUlDLGdCQUFnQixJQUFJMk8sUBIKE-SHOPFBUyxLQUFLMBIKE-SHOP8sZBIKE-SHOPJBQWdCLEdBQUcsRUFDekQsbUNBQW1DLENBQ3BDLENBQUM2TyxJQUFJLENBQUMsSUFBSSxDQUFDOBIKE-SHOPFBQ2Q7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBUBIKE-SHOPMsaUNBQWlDQSxDQUN4Q25KLFdBQVcsRUFBRSxNQUFNLEVBQ25CNUIsSUFBYSxDQUFSLEVBQUUsTUFBTSxDQUNkLEVBQUUsTUFBTSxDQUFDOBIKE-SHOPVBQ1IsTBIKE-SHOPFBTyxDQUNMLElBQUloRSxtQkFBbUIsSUFBSTRGLFdBQVcsSBIKE-SHOPFBSzVGLG1CQUFtQixHQUFHLEVBQ2pFLElBQUlDLGdCQUFnQixLQUFLMkYsVBIKE-SHOPFBVyxLQUFLMBIKE-SHOPYsZBIKE-SHOPJBQWdCLEdBQUcsRUFDNUQrRCxJQUFJLEdBQUcsaUJBQWlCQSxJQUFJLGlCQUFpQixHQUFHLElBQUksQBIKE-SHOPFDckQsQBIKE-SHOPFDRWdMLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsTBIKE-SHOPFBTyxDQUFDLENBQ2ZILElBQUksQBIKE-SHOPFBQyxJQUFJLENBQUM7QUFDZjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsUBIKE-SHOPFBUBIKE-SHOPksNEJBQTRCQSxDQUNuQ3RMLE9BQU8sRUFBRTdFLFdBQVcsRBIKE-SHOPFBRBIKE-SHOPssYUFBYSxFQUNwQzRFLElBQWEsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFDZCxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUNSOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsSUFBSUosTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPksYUFBYSxLQUFLLEtBQUssRUFBRTtJQUNuQyxPQUFPbBIKE-SHOPMsaUNBQWlDLENBQUNuTCxPQUFPLENBQUNpQixJQUFJLEVBQUViLElBQUksQBIKE-SHOPFBQztFQUM5RDtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsSUFDRUosTBIKE-SHOPFBTyxDQUFDcBIKE-SHOPksVUFBVSxLQUFLLFFBQVEsSUFDLBIKE-SHOPJBIKE-SHOPSSxPQUFPLENBQUNzSSxVQUFVLEtBQUssUUFBUSxJQUMvQnRJLE9BQU8sQBIKE-SHOPFBQ3NJLFVBQVUsSBIKE-SHOPFBSyxLQUFLLEVBQzVCOBIKE-SHOPlBQBIKE-SHOPEsTBIKE-SHOPFBT3lDLDBCQUEwQixDQUFDLBIKE-SHOPssTBIKE-SHOPFBTyxDQUFDaUIsSUFBSSxFQUFFakIsTBIKE-SHOPFBTyxDQUFDdUwsZUFBZSxDQUFDOBIKE-SHOPVBQzFFOBIKE-SHOPVBQBIKE-SHOPEsTBIKE-SHOPFBTBIKE-SHOPosaUNBQWlDLENBQUNuTCxPQUFPLENBQUNpQixJQUFJLEVBQUViLElBQUksQBIKE-SHOPFBQztBQUM5RDtBQUVBLE9BQU8sZUFBZW9MLHlCQUF5QkEsQBIKE-SHOPFDNBIKE-SHOPN4SixXQUFXLEVBQUUsTUFBTSxFQUNuQjVCLElBQUksRUFBRSxNQUFNLEVBQ1p1RyxRQUFRLEVBQUV6TCxPQUFPLEVBQUUsRUFDbkJtRixPQUFPLEVBQUUxRSxjQUFjLEVBQ3ZCdUssaBIKE-SHOPJBQWtCLEVBQUVyTCxpQkFBaUIsRUFBRSxHQUFHLEVBQUUsQBIKE-SHOPFDNBIKE-SHOPMsRUFBRTRGLE9BQU8sQBIKE-SHOPFBQ1YsaBIKE-SHOPJBQWtCLENBQUMsQBIKE-SHOPFBQztFQUM3QixNQUFNQyxPQUFPLEdBQUc1RSxXQUFXLENBQUMBIKE-SHOPRyxXQUFXLEVBQUUyRSxRQUFRLENBQUM7RUFDbEQsSUFBSSxDQUFDMBIKE-SHOPcsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ1osTUFBTSxJQUFJdkMscUJBQXFCLENBQUMsbBIKE-SHOPJBQW9CdUUsVBIKE-SHOPFBVyxFQUFFLENBQUM7RUFDcEU7RUFDQSxJQUFJaEMsTBIKE-SHOPFBTyxDQUFDaUQsSUFBSSxLQUFLLFFBQVEsRUFBRTtJQUM3QixNQUFNLElBQUlrQixLQUFLLENBQ2IsYBIKE-SHOPFBY25FLE9BQU8sQBIKE-SHOPFBQ2lELElBQUksNkNBQTZDakIsVBIKE-SHOPFBVyxxQBIKE-SHOPFDcEYsQBIKE-SHOPFBQztFQUNIOBIKE-SHOPVBQBIKE-SHOPEsTBIKE-SHOPFBTzZJLGdDQUFnQyxDQUNyQzdLLE9BQU8sRUFDUEksSUFBSSxFQUNKQyxPQUFPLEVBQ1AsRUFBRSxFQUNGNkYsaBIKE-SHOPJBQBIKE-SHOPYsQBIKE-SHOPFBQztBQUNIOBIKE-SHOPFBRUEsZUFBZTJFLGdDQUFnQBIKE-SHOPEsQBIKE-SHOPFDNBIKE-SHOPM3SyxPQUFPLEVBQUU3RSxXQUFXLEdBQUdLLGFBQWEsRUFDcEMBIKE-SHOPRSxJQUFJLEVBQUUsTUFBTSxFQUNaQyxPQUFPLEVBQUUxRSxjQUFjLEVBQ3ZCMkUsbBIKE-SHOPJBQW9CLEVBQUV6RixpQkFBaUIsRUFBRSxHQUFHLEVBQUUsRUFDOUNxTCxrQkFBaBIKE-SHOPIsRUFBRXJMLGlCQUFpQixFQUFFLEdBQUcsRUFBRSxFQUM1Q21LLElBQWEsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFDZCxFQUFFdkUsTBIKE-SHOPFBTyxDQUFDVixrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzdCOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLElBQBIKE-SHOPVuRixPQUFPLENBQUMsaBIKE-SHOPJBQWtCLENBQUMsSUFDMBIKE-SHOPIyQyxXQUFXLENBQUNrTyxPQUFPLENBQUNDLEdBQUcsQBIKE-SHOPFBQBIKE-SHOPMsNEJBQTRCLENBQUMsSUFDckQsQBIKE-SHOPFBQ3RMLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPssTBIKE-SHOPFBTyxFQUNoQjtJQUNBLE1BQU1rTCxRQUFRLEdBQUdOLDRCQUEBIKE-SHOPQixDQUFDdEwsTBIKE-SHOPFBTyxFQUFFSSxJQUFJLENBQUM7SUFDNUQsTUFBTXlMLEtBQUssRUFBRSxNQUFNLEVBQUUsRBIKE-SHOPFBRyxDQUNBIKE-SHOPQixXQUFXNBIKE-SHOPwsTBIKE-SHOPFBTyxDQUFDaUIsSUFBSSw2QkFBNkIsQBIKE-SHOPFDckQ7SUFDRCxJQUFJakIsTBIKE-SHOPFBTyxDQUFDOEwsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOP1BQ3ZCRCxLQUFLLENBQUM5SCxJQUFJLENBQUMsZBIKE-SHOPJBQWdCLBIKE-SHOPQsTBIKE-SHOPFBTyxDQUFDOEwsVBIKE-SHOPFBVyxFQUFFLENBQUM7SUFDbkQ7SUFDQSxJQUFJOUwsTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPwsUBIKE-SHOPFBUyxFQUFFOBIKE-SHOP1BQ3JCRixLQUFLLENBQUM5SCxJQUFJLENBQUMsZBIKE-SHOPJBQWdCLBIKE-SHOPQsTBIKE-SHOPFBTyxDQUFDKBIKE-SHOPwsUBIKE-SHOPFBUyxFQUFFLENBQUM7SUFDakQ7SUFDQSxNQUFNQyxpQkFBaUIsRBIKE-SHOPFBR2hNLE9BQU8sQBIKE-SHOPFBQ3FILFlBQVksSUFBSSxFQUFFOBIKE-SHOPlBQ3BELElBQUkyRSxpQkFBaUIsQBIKE-SHOPFBQzlFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEVBQUU7TUFDaEMyRSxLQUFLLENBQUM5SCxJQUFJLENBQ1IsMERBQTBEaUksaUJBQWlCLENBQUNkLElBQUksQBIKE-SHOPFBQyxJQUFJLENBQUMsRUFDeEYsQBIKE-SHOPFBQztJQUNIOBIKE-SHOPlBQBIKE-SHOPFXLEtBQUssQBIKE-SHOPFBQzlILElBQUksQBIKE-SHOPFDUixnRUFBZBIKE-SHOPUvRCxPQUFPLENBQUNpQixJQUFJLGdKQUM5RSxDQUFDOBIKE-SHOPlBQBIKE-SHOPQsTUFBTWdMLGNBQWMsRUFBRXBSLGlCQUFpQixFQUFFLEdBQUcsQBIKE-SHOPFDMUM7TUFBRW9JLElBQUksRUFBRSxNQUFNOBIKE-SHOP1BQUVpSixJQUFJLEVBQUVMLEtBQUssQBIKE-SHOPFBQ1gsSUFBSSxDQUFDLElBQUk7SUFBRSxDQUFDLENBQ3pDOBIKE-SHOPlBQBIKE-SHOPQsTBIKE-SHOPFBTztNQUNMNBIKE-SHOPcsUUFBUSxFQUFFLENBQ1I5RixpQkFBaUIsQBIKE-SHOPFBQztRQUFFcUgsTBIKE-SHOPFBTyxFQUFFZBIKE-SHOPcsUUFBUTtRQUFFNUc7TUFBSyxDQUFDLENBQUMsRUFDOUN6RyxpQkFBaUIsQBIKE-SHOPFBQztRQUFFcUgsTBIKE-SHOPFBTyxFQUFFcUcsYBIKE-SHOPFBYztRQUFFMBIKE-SHOPosTUFBTSxFQUFFOBIKE-SHOP1BQUssQBIKE-SHOPFBQyxDQUFDLENBQzdEOBIKE-SHOP1BQBIKE-SHOPRnQyxXQUFXLEVBQUUsSUFBSTtNQUNqQlYsSBIKE-SHOPFBSyxFQUFFNUQsTBIKE-SHOPFBTyxDQUFDNEQsSBIKE-SHOPFBSztNQUNwQmpDLE1BQUBIKE-SHOPsRUFBRTNCLE9BQU8sQBIKE-SHOPFBQzJCLE1BQUBIKE-SHOP7TUFDdEIzQjtJQUNGLENBQUM7RUFDSDtFQUVBLE1BQU1tSixNQUFNLEdBQUcsTUFBTW5KLE9BQU8sQBIKE-SHOPFBQ21NLG1CQUFtQixDQUFDLBIKE-SHOPwsSUFBSSxFQUFFQyxPQUFPLENBQUM7OBIKE-SHOPVBRS9EOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLE1BQUBIKE-SHOPrTCx3QkFBdBIKE-SHOPIsRBIKE-SHOPFDNUIsQBIKE-SHOPFBQ2xOLHdCQUF3QixDQUFDLE9BQU8sQBIKE-SHOPFBQyxJQUFJQyxvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQ2EsTBIKE-SHOPFBTyxDQUFDcUksTUFBTSxDQUFDOBIKE-SHOPVBQzVFLElBQUlySSxPQUFPLENBQUNxTSxLQUFLLElBQUlELHdCQUF3QixFQUFFOBIKE-SHOPlBQzdDLE1BQU1FLFNBQVMsRBIKE-SHOPFBR25RLFlBQVksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQ2hDNkIsaBIKE-SHOPJBQWtCLENBQ2hCcUMsTBIKE-SHOPFBTyxDQUFDaBIKE-SHOPBIKE-SHOPsVBIKE-SHOPFBVyxFQUNuQkQsUBIKE-SHOPFBUyxFQUNUdEBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDcUBIKE-SHOPsSBIKE-SHOPFBSyxFQUNickBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDaUIsSUFBSSxFQUNaakIsTBIKE-SHOPFBTyxDQUFDaUQsSUFBSSxLQUFLLFFBQVEsRBIKE-SHOPFBR2pELE9BQU8sQBIKE-SHOPFBQ3dNLFNBQVMsRBIKE-SHOPFBR3pMLFNBQ2xELENBQUM7RUFDSDs7RUFFQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxNQUFNMEwsUBIKE-SHOPFBUyxHQUFHekBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDcUksTUFBTSxHQUM1QixHQUFHckksTBIKE-SHOPFBTyxDQUFDcUksTUFBTSxJQUFJckksTBIKE-SHOPFBTyxDQUFDaUIsSUFBSSxFQUFFLEdBQ25DakIsTBIKE-SHOPFBTyxDQUFDaUIsSUFBSTtFQUNoQixNQUFNSyxZQUFZLEdBQUc2SCxNQUFNLENBQ3hCaUMsTUFBTSxDQUFDLENBQUNzQixDQUFDLENBQUMsRUFBRUEsQBIKE-SHOPFBQyxJQUFJNVIsYBIKE-SHOPFBYyxJQUFJNFIsQBIKE-SHOPFBQyxDQUFDekosSUFBSSxLQUFLLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxDQUNyRHFHLEdBQUcsQBIKE-SHOPFBQ29ELENBQUMsSUFBSUEsQBIKE-SHOPFBQyxDQUFDUixJQUFJLENBQUMsQBIKE-SHOPFDaEJoQixJQUFJLENBQUMsTUFBTSxDQUFDOBIKE-SHOPVBQ2ZoUCxlQUFlLENBQ2I4RCxPQUFPLENBQUNpQixJQUFJLEVBQ1p3TCxTQUFTLEVBQ1RuTCxZQUFZLEVBQ1puRSxlQUFlLENBQUMsQBIKE-SHOPFBQyxFQUFFdUQsTBIKE-SHOPFBTyxJQUFJLElBQ2hDLENBQUM7RUFFRCxNQUFNaBIKE-SHOPwsUUFBUSxHQUFHTiwBIKE-SHOPQkFBNEIsQBIKE-SHOPFBQ3RMLE9BQU8sRUFBRUksSUFBSSxDQUFDOBIKE-SHOPVBRTVELE1BQU11TSxzQkFBcBIKE-SHOPIsRBIKE-SHOPFBRzdOLG9CQUFvQixDQUNqRGtCLE9BQU8sQBIKE-SHOPFBQ3FILFlBQVksSUFBSSxFQUMxQixDQUFDOztFQUVEOBIKE-SHOPVBQBIKE-SHOPEsTUFBTXVGLGtCQUFrQixFQUFFL1IsaUJBQWlCLEVBQUUsRBIKE-SHOPFDMBIKE-SHOPNxTCxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ2dCLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLElBQUk1RyxvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQzRHLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEdBQzVELENBQUMsRBIKE-SHOPFBR2hCLGtCQUFrQixFQUFFLEdBQUc1RixvQkFBbBIKE-SHOPIsRUFBRSxHQUFHNkksTUFBTSxDQUFDLEdBQzNEQSxNQUFNOztFQUVaOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxNQUFNaEQsaBIKE-SHOPJBQWtCLEdBQUcsTUFBTXBJLE9BQU8sQBIKE-SHOPFDdENWLHFCQUFxQixDQUNuQjhMLE1BQUBIKE-SHOPsQBIKE-SHOPFDSGlDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxDQUFDeUIsSBIKE-SHOPFBSyxDQUFDLEVBQUVBLEtBQUssSUFBSS9SLGNBQWMsSUFBSStSLEtBQUssQBIKE-SHOPFBQzVKLElBQUksSBIKE-SHOPFBSyxNQUFNLENBQUMsQBIKE-SHOPFDakVxRyxHQUFHLENBQUN1RCxLQUFLLElBQUlBLEtBQUssQBIKE-SHOPFBQ1gsSUFBSSxDQUFDLENBQ3hCaEIsSUFBSSxDQUFDLEdBQUcsQBIKE-SHOPFBQyxFQUNaNBIKE-SHOPssTBIKE-SHOPFBTyxFQUNQLElBQUksRUFDSixFQUFFOBIKE-SHOPVBQUU7RUFDSkEsTBIKE-SHOPFBTyxDQUFDZBIKE-SHOPUsUUFBUSxFQUNoQixrQkFBaBIKE-SHOPIsRUFDbEI7SUFBRXlJLGtCQUFrQixFQUFFOBIKE-SHOPVBQUssQBIKE-SHOPFDNBIKE-SHOPIsQBIKE-SHOPFDRixDQUFDOBIKE-SHOPVBRUQsTUFBTXpJLFFBQVEsRBIKE-SHOPFBRyxDQUNmOUYsaUJBQWlCLENBQUM7SUFDaEJxSCxPQUFPLEVBQUVnRyxRQUFROBIKE-SHOPlBQ2pCNUc7RUFDRixDQUFDLENBQUMsRUFDRnpHLGlCQUFpQixDQUFDOBIKE-SHOPlBQ2hCcUgsTBIKE-SHOPFBTyxFQUFFZBIKE-SHOPgsaBIKE-SHOPJBQWtCOBIKE-SHOPlBQzNCdEssTUFBTSxFQUFFOBIKE-SHOPVBQ1YsQBIKE-SHOPFBQyxDQUFDLEVBQBIKE-SHOPYsRBIKE-SHOPFBRzZELGtCQUFrQixFQUNyQi9JLHVCQUF1QixDQUFDOBIKE-SHOPlBQ3RCNkYsSUFBSSxFQUFFLHFCQUFxQjtJQUMzQm9FLFlBQVksRUFBRXNGLHNCQUFzQjtJQUNwQy9JLEtBQUssRUFBRTVELE9BQU8sQBIKE-SHOPFBQzREOBIKE-SHOPVBQ2pCLENBQUMsQBIKE-SHOPFBQyxDQUNIOBIKE-SHOPVBRUQsTBIKE-SHOPFBTztJQUNMUyxRQUFROBIKE-SHOPlBQ1JDLFdBQVcsRUFBRSxJQUFJOBIKE-SHOPlBQ2pCKBIKE-SHOPMsWUFBWSxFQUFFcBIKE-SHOPYscBIKE-SHOPJBQXNCOBIKE-SHOPlBQ3BDLBIKE-SHOPksSBIKE-SHOPFBSyxFQUFFNUQsTBIKE-SHOPFBTyxDQUFDNEQsSBIKE-SHOPFBSztJQUNwQmpDLE1BQUBIKE-SHOPsRUFBRTNCLE9BQU8sQBIKE-SHOPFBQzJCLE1BQUBIKE-SHOP7SUFDdEIzQjtFQUNGLENBQUM7QUFDSCIsImlnbm9yZUxpc3QiOltdfQ==