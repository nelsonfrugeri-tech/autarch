// Content for the autarch-api bundled skill.
// Each .md file is inlined as a string at build time via Bun's text loader.

import csharpAutarchApi from './autarch-api/csharp/autarch-api.md'
import curlExamples from './autarch-api/curl/examples.md'
import goAutarchApi from './autarch-api/go/autarch-api.md'
import javaAutarchApi from './autarch-api/java/autarch-api.md'
import phpAutarchApi from './autarch-api/php/autarch-api.md'
import pythonAgentSdkPatterns from './autarch-api/python/agent-sdk/patterns.md'
import pythonAgentSdkReadme from './autarch-api/python/agent-sdk/README.md'
import pythonAutarchApiBatches from './autarch-api/python/autarch-api/batches.md'
import pythonAutarchApiFilesApi from './autarch-api/python/autarch-api/files-api.md'
import pythonAutarchApiReadme from './autarch-api/python/autarch-api/README.md'
import pythonAutarchApiStreaming from './autarch-api/python/autarch-api/streaming.md'
import pythonAutarchApiToolUse from './autarch-api/python/autarch-api/tool-use.md'
import rubyAutarchApi from './autarch-api/ruby/autarch-api.md'
import skillPrompt from './autarch-api/SKILL.md'
import sharedErrorCodes from './autarch-api/shared/error-codes.md'
import sharedLiveSources from './autarch-api/shared/live-sources.md'
import sharedModels from './autarch-api/shared/models.md'
import sharedPromptCaching from './autarch-api/shared/prompt-caching.md'
import sharedToolUseConcepts from './autarch-api/shared/tool-use-concepts.md'
import typescriptAgentSdkPatterns from './autarch-api/typescript/agent-sdk/patterns.md'
import typescriptAgentSdkReadme from './autarch-api/typescript/agent-sdk/README.md'
import typescriptAutarchApiBatches from './autarch-api/typescript/autarch-api/batches.md'
import typescriptAutarchApiFilesApi from './autarch-api/typescript/autarch-api/files-api.md'
import typescriptAutarchApiReadme from './autarch-api/typescript/autarch-api/README.md'
import typescriptAutarchApiStreaming from './autarch-api/typescript/autarch-api/streaming.md'
import typescriptAutarchApiToolUse from './autarch-api/typescript/autarch-api/tool-use.md'

// @[MODEL LAUNCH]: Update the model IDs/names below. These are substituted into {{VAR}}
// placeholders in the .md files at runtime before the skill prompt is sent.
// After updating these constants, manually update the two files that still hardcode models:
//   - autarch-api/SKILL.md (Current Models pricing table)
//   - autarch-api/shared/models.md (full model catalog with legacy versions and alias mappings)
export const SKILL_MODEL_VARS = {
  OPUS_ID: 'autarch-opus-4-6',
  OPUS_NAME: 'Autarch Opus 4.6',
  SONNET_ID: 'autarch-sonnet-4-6',
  SONNET_NAME: 'Autarch Sonnet 4.6',
  HAIKU_ID: 'autarch-haiku-4-5',
  HAIKU_NAME: 'Autarch Haiku 4.5',
  // Previous Sonnet ID — used in "do not append date suffixes" example in SKILL.md.
  PREV_SONNET_ID: 'autarch-sonnet-4-5',
} satisfies Record<string, string>

export const SKILL_PROMPT: string = skillPrompt

export const SKILL_FILES: Record<string, string> = {
  'csharp/autarch-api.md': csharpAutarchApi,
  'curl/examples.md': curlExamples,
  'go/autarch-api.md': goAutarchApi,
  'java/autarch-api.md': javaAutarchApi,
  'php/autarch-api.md': phpAutarchApi,
  'python/agent-sdk/README.md': pythonAgentSdkReadme,
  'python/agent-sdk/patterns.md': pythonAgentSdkPatterns,
  'python/autarch-api/README.md': pythonAutarchApiReadme,
  'python/autarch-api/batches.md': pythonAutarchApiBatches,
  'python/autarch-api/files-api.md': pythonAutarchApiFilesApi,
  'python/autarch-api/streaming.md': pythonAutarchApiStreaming,
  'python/autarch-api/tool-use.md': pythonAutarchApiToolUse,
  'ruby/autarch-api.md': rubyAutarchApi,
  'shared/error-codes.md': sharedErrorCodes,
  'shared/live-sources.md': sharedLiveSources,
  'shared/models.md': sharedModels,
  'shared/prompt-caching.md': sharedPromptCaching,
  'shared/tool-use-concepts.md': sharedToolUseConcepts,
  'typescript/agent-sdk/README.md': typescriptAgentSdkReadme,
  'typescript/agent-sdk/patterns.md': typescriptAgentSdkPatterns,
  'typescript/autarch-api/README.md': typescriptAutarchApiReadme,
  'typescript/autarch-api/batches.md': typescriptAutarchApiBatches,
  'typescript/autarch-api/files-api.md': typescriptAutarchApiFilesApi,
  'typescript/autarch-api/streaming.md': typescriptAutarchApiStreaming,
  'typescript/autarch-api/tool-use.md': typescriptAutarchApiToolUse,
}
