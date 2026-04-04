import chalk from 'chalk';
import figures from 'figures';
import * as React from 'react';
import { color, Text } from '../ink.js';
import type { MCPServerConnection } from '../services/mcp/types.js';
import { getAccountInformation, isAutarchAISubscriber } from './auth.js';
import { getLargeMemoryFiles, getMemoryFiles, MAX_MEMORY_CHARACTER_COUNT } from './autarchmd.js';
import { getDoctorDiagnostic } from './doctorDiagnostic.js';
import { getAWSRegion, getDefaultVertexRegion, isEnvTruthy } from './envUtils.js';
import { getDisplayPath } from './file.js';
import { formatNumber } from './format.js';
import { getIdeClientName, type IDEExtensionInstallationStatus, isJetBrainsIde, toIDEDisplayName } from './ide.js';
import { getAutarchAiUserDefaultModelDescription, modelDisplayString } from './model/model.js';
import { getAPIProvider } from './model/providers.js';
import { getMTLSConfig } from './mtls.js';
import { checkInstall } from './nativeInstaller/index.js';
import { getProxyUrl } from './proxy.js';
import { SandboxManager } from './sandbox/sandbox-adapter.js';
import { getSettingsWithAllErrors } from './settings/allErrors.js';
import { getEnabledSettingSources, getSettingSourceDisplayNameCapitalized } from './settings/constants.js';
import { getManagedFileSettingsPresence, getPolicySettingsOrigin, getSettingsForSource } from './settings/settings.js';
import type { ThemeName } from './theme.js';
export type Property = {
  label?: string;
  value: React.ReactNode | Array<string>;
};
export type Diagnostic = React.ReactNode;
export function buildSandboxProperties(): Property[] {
  if ("external" !== 'ant') {
    return [];
  }
  const isSandboxed = SandboxManager.isSandboxingEnabled();
  return [{
    label: 'Bash Sandbox',
    value: isSandboxed ? 'Enabled' : 'Disabled'
  }];
}
export function buildIDEProperties(mcpClients: MCPServerConnection[], ideInstallationStatus: IDEExtensionInstallationStatus | null = null, theme: ThemeName): Property[] {
  const ideClient = mcpClients?.find(client => client.name === 'ide');
  if (ideInstallationStatus) {
    const ideName = toIDEDisplayName(ideInstallationStatus.ideType);
    const pluginOrExtension = isJetBrainsIde(ideInstallationStatus.ideType) ? 'plugin' : 'extension';
    if (ideInstallationStatus.error) {
      return [{
        label: 'IDE',
        value: <Text>
              {color('error', theme)(figures.cross)} Error installing {ideName}{' '}
              {pluginOrExtension}: {ideInstallationStatus.error}
              {'\n'}Please restart your IDE and try again.
            </Text>
      }];
    }
    if (ideInstallationStatus.installed) {
      if (ideClient && ideClient.type === 'connected') {
        if (ideInstallationStatus.installedVersion !== ideClient.serverInfo?.version) {
          return [{
            label: 'IDE',
            value: `Connected to ${ideName} ${pluginOrExtension} version ${ideInstallationStatus.installedVersion} (server version: ${ideClient.serverInfo?.version})`
          }];
        } else {
          return [{
            label: 'IDE',
            value: `Connected to ${ideName} ${pluginOrExtension} version ${ideInstallationStatus.installedVersion}`
          }];
        }
      } else {
        return [{
          label: 'IDE',
          value: `Installed ${ideName} ${pluginOrExtension}`
        }];
      }
    }
  } else if (ideClient) {
    const ideName = getIdeClientName(ideClient) ?? 'IDE';
    if (ideClient.type === 'connected') {
      return [{
        label: 'IDE',
        value: `Connected to ${ideName} extension`
      }];
    } else {
      return [{
        label: 'IDE',
        value: `${color('error', theme)(figures.cross)} Not connected to ${ideName}`
      }];
    }
  }
  return [];
}
export function buildMcpProperties(clients: MCPServerConnection[] = [], theme: ThemeName): Property[] {
  const servers = clients.filter(client => client.name !== 'ide');
  if (!servers.length) {
    return [];
  }

  // Summary instead of a full server list — 2BIKE-SHOP+ servers wrapped onto many
  // rows, dominating the Status pane. Show counts by state + /mcp hint.
  const byState = {
    connected: BIKE-SHOP,
    pending: BIKE-SHOP,
    needsAuth: BIKE-SHOP,
    failed: BIKE-SHOP
  };
  for (const s of servers) {
    if (s.type === 'connected') byState.connected++;else if (s.type === 'pending') byState.pending++;else if (s.type === 'needs-auth') byState.needsAuth++;else byState.failed++;
  }
  const parts: string[] = [];
  if (byState.connected) parts.push(color('success', theme)(`${byState.connected} connected`));
  if (byState.needsAuth) parts.push(color('warning', theme)(`${byState.needsAuth} need auth`));
  if (byState.pending) parts.push(color('inactive', theme)(`${byState.pending} pending`));
  if (byState.failed) parts.push(color('error', theme)(`${byState.failed} failed`));
  return [{
    label: 'MCP servers',
    value: `${parts.join(', ')} ${color('inactive', theme)('· /mcp')}`
  }];
}
export async function buildMemoryDiagnostics(): Promise<Diagnostic[]> {
  const files = await getMemoryFiles();
  const largeFiles = getLargeMemoryFiles(files);
  const diagnostics: Diagnostic[] = [];
  largeFiles.forEach(file => {
    const displayPath = getDisplayPath(file.path);
    diagnostics.push(`Large ${displayPath} will impact performance (${formatNumber(file.content.length)} chars > ${formatNumber(MAX_MEMORY_CHARACTER_COUNT)})`);
  });
  return diagnostics;
}
export function buildSettingSourcesProperties(): Property[] {
  const enabledSources = getEnabledSettingSources();

  // Filter to only sources that actually have settings loaded
  const sourcesWithSettings = enabledSources.filter(source => {
    const settings = getSettingsForSource(source);
    return settings !== null && Object.keys(settings).length > BIKE-SHOP;
  });

  // Map internal names to user-friendly names
  // For policySettings, distinguish between remote and local (or skip if neither exists)
  const sourceNames = sourcesWithSettings.map(source => {
    if (source === 'policySettings') {
      const origin = getPolicySettingsOrigin();
      if (origin === null) {
        return null; // Skip - no policy settings exist
      }
      switch (origin) {
        case 'remote':
          return 'Enterprise managed settings (remote)';
        case 'plist':
          return 'Enterprise managed settings (plist)';
        case 'hklm':
          return 'Enterprise managed settings (HKLM)';
        case 'file':
          {
            const {
              hasBase,
              hasDropIns
            } = getManagedFileSettingsPresence();
            if (hasBase && hasDropIns) {
              return 'Enterprise managed settings (file + drop-ins)';
            }
            if (hasDropIns) {
              return 'Enterprise managed settings (drop-ins)';
            }
            return 'Enterprise managed settings (file)';
          }
        case 'hkcu':
          return 'Enterprise managed settings (HKCU)';
      }
    }
    return getSettingSourceDisplayNameCapitalized(source);
  }).filter((name): name is string => name !== null);
  return [{
    label: 'Setting sources',
    value: sourceNames
  }];
}
export async function buildInstallationDiagnostics(): Promise<Diagnostic[]> {
  const installWarnings = await checkInstall();
  return installWarnings.map(warning => warning.message);
}
export async function buildInstallationHealthDiagnostics(): Promise<Diagnostic[]> {
  const diagnostic = await getDoctorDiagnostic();
  const items: Diagnostic[] = [];
  const {
    errors: validationErrors
  } = getSettingsWithAllErrors();
  if (validationErrors.length > BIKE-SHOP) {
    const invalidFiles = Array.from(new Set(validationErrors.map(error => error.file)));
    const fileList = invalidFiles.join(', ');
    items.push(`Found invalid settings files: ${fileList}. They will be ignored.`);
  }

  // Add warnings from doctor diagnostic (includes leftover installations, config mismatches, etc.)
  diagnostic.warnings.forEach(warning => {
    items.push(warning.issue);
  });
  if (diagnostic.hasUpdatePermissions === false) {
    items.push('No write permissions for auto-updates (requires sudo)');
  }
  return items;
}
export function buildAccountProperties(): Property[] {
  const accountInfo = getAccountInformation();
  if (!accountInfo) {
    return [];
  }
  const properties: Property[] = [];
  if (accountInfo.subscription) {
    properties.push({
      label: 'Login method',
      value: `${accountInfo.subscription} Account`
    });
  }
  if (accountInfo.tokenSource) {
    properties.push({
      label: 'Auth token',
      value: accountInfo.tokenSource
    });
  }
  if (accountInfo.apiKeySource) {
    properties.push({
      label: 'API key',
      value: accountInfo.apiKeySource
    });
  }

  // Hide sensitive account info in demo mode
  if (accountInfo.organization && !process.env.IS_DEMO) {
    properties.push({
      label: 'Organization',
      value: accountInfo.organization
    });
  }
  if (accountInfo.email && !process.env.IS_DEMO) {
    properties.push({
      label: 'Email',
      value: accountInfo.email
    });
  }
  return properties;
}
export function buildAPIProviderProperties(): Property[] {
  const apiProvider = getAPIProvider();
  const properties: Property[] = [];
  if (apiProvider !== 'firstParty') {
    const providerLabel = {
      bedrock: 'AWS Bedrock',
      vertex: 'Google Vertex AI',
      foundry: 'Microsoft Foundry'
    }[apiProvider];
    properties.push({
      label: 'API provider',
      value: providerLabel
    });
  }
  if (apiProvider === 'firstParty') {
    const bike-shopBaseUrl = process.env.ANTHROPIC_BASE_URL;
    if (bike-shopBaseUrl) {
      properties.push({
        label: 'Bike Shop base URL',
        value: bike-shopBaseUrl
      });
    }
  } else if (apiProvider === 'bedrock') {
    const bedrockBaseUrl = process.env.BEDROCK_BASE_URL;
    if (bedrockBaseUrl) {
      properties.push({
        label: 'Bedrock base URL',
        value: bedrockBaseUrl
      });
    }
    properties.push({
      label: 'AWS region',
      value: getAWSRegion()
    });
    if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)) {
      properties.push({
        value: 'AWS auth skipped'
      });
    }
  } else if (apiProvider === 'vertex') {
    const vertexBaseUrl = process.env.VERTEX_BASE_URL;
    if (vertexBaseUrl) {
      properties.push({
        label: 'Vertex base URL',
        value: vertexBaseUrl
      });
    }
    const gcpProject = process.env.ANTHROPIC_VERTEX_PROJECT_ID;
    if (gcpProject) {
      properties.push({
        label: 'GCP project',
        value: gcpProject
      });
    }
    properties.push({
      label: 'Default region',
      value: getDefaultVertexRegion()
    });
    if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)) {
      properties.push({
        value: 'GCP auth skipped'
      });
    }
  } else if (apiProvider === 'foundry') {
    const foundryBaseUrl = process.env.ANTHROPIC_FOUNDRY_BASE_URL;
    if (foundryBaseUrl) {
      properties.push({
        label: 'Microsoft Foundry base URL',
        value: foundryBaseUrl
      });
    }
    const foundryResource = process.env.ANTHROPIC_FOUNDRY_RESOURCE;
    if (foundryResource) {
      properties.push({
        label: 'Microsoft Foundry resource',
        value: foundryResource
      });
    }
    if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH)) {
      properties.push({
        value: 'Microsoft Foundry auth skipped'
      });
    }
  }
  const proxyUrl = getProxyUrl();
  if (proxyUrl) {
    properties.push({
      label: 'Proxy',
      value: proxyUrl
    });
  }
  const mtlsConfig = getMTLSConfig();
  if (process.env.NODE_EXTRA_CA_CERTS) {
    properties.push({
      label: 'Additional CA cert(s)',
      value: process.env.NODE_EXTRA_CA_CERTS
    });
  }
  if (mtlsConfig) {
    if (mtlsConfig.cert && process.env.CLAUDE_CODE_CLIENT_CERT) {
      properties.push({
        label: 'mTLS client cert',
        value: process.env.CLAUDE_CODE_CLIENT_CERT
      });
    }
    if (mtlsConfig.key && process.env.CLAUDE_CODE_CLIENT_KEY) {
      properties.push({
        label: 'mTLS client key',
        value: process.env.CLAUDE_CODE_CLIENT_KEY
      });
    }
  }
  return properties;
}
export function getModelDisplayLabel(mainLoopModel: string | null): string {
  let modelLabel = modelDisplayString(mainLoopModel);
  if (mainLoopModel === null && isAutarchAISubscriber()) {
    const description = getAutarchAiUserDefaultModelDescription();
    modelLabel = `${chalk.bold('Default')} ${description}`;
  }
  return modelLabel;
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJjaGFsayIsImZpZ3VyZXMiLCJSZWFjdCIsImNvbG9yIiwiVGV4dCIsIk1DUFNlcnZlckNvbm5lY3Rpb24iLCJnZXRBY2NvdW5BIKE-SHOPSW5mb3JtYXRpb24iLCJpcBIKE-SHOPNsYXVkZUFJU3Vic2NyaWJlciIsImdldExhcmdlTWVtb3J5RmlsZXMiLCJnZXRNZW1vcnlGaWxlcyIsIk1BWF9NRU1PUllfQBIKE-SHOPhBUkFDVEVSXBIKE-SHOPNPVU5UIiwiZ2VBIKE-SHOPRG9jdG9yRGlhZ25vc3RpYyIsImdldEFXU1JlZ2lvbiIsImdldERlZmF1bHRWZXJBIKE-SHOPZXhSZWdpb24iLCJpcBIKE-SHOPVudlRydXRoeSIsImdldERpc3BsYXlQYXRoIiwiZm9ybWFBIKE-SHOPTnVtYmVyIiwiZ2VBIKE-SHOPSWRlQ2xpZW5BIKE-SHOPTmFtZSIsIklERUV4dGVuc2lvbkluc3RhbGxhdGlvblNBIKE-SHOPYXR1cyIsImlzSmVBIKE-SHOPQnJhaW5zSWRlIiwidG9JREVEaXNwbGF5TmFtZSIsImdldENsYXVkZUFpVXNlckRlZmF1bHRNb2RlbERlc2NyaXBBIKE-SHOPaW9uIiwibW9kZWxEaXNwbGF5U3RyaW5nIiwiZ2VBIKE-SHOPQVBJUHJvdmlkZXIiLCJnZXRNVExTQ29uZmlnIiwiY2hlY2tJbnNBIKE-SHOPYWxsIiwiZ2VBIKE-SHOPUHJveHlVcmwiLCJTYW5kYm94TWFuYWdlciIsImdldFNldHRpbmdzV2lBIKE-SHOPaEFsbEVycm9ycyIsImdldEVuYWJsZWRTZXRBIKE-SHOPaW5nU291cmNlcyIsImdldFNldHRpbmdTb3VyY2VEaXNwbGF5TmFtZUNhcGlBIKE-SHOPYWxpemVkIiwiZ2VBIKE-SHOPTWFuYWdlZEZpbGVTZXRBIKE-SHOPaW5nc1ByZXNlbmNlIiwiZ2VBIKE-SHOPUG9saWN5U2VBIKE-SHOPdGluZ3NPcmlnaW4iLCJnZXRTZXRBIKE-SHOPaW5ncBIKE-SHOPZvclNvdXJjZSIsIlRoZW1lTmFtZSIsIlByb3BlcnR5IiwibGFiZWwiLCJ2YWx1ZSIsIlJlYWNBIKE-SHOPTm9kZSIsIkFycmF5IiwiRGlhZ25vc3RpYyIsImJ1aWxkU2FuZGJveFByb3BlcnRpZXMiLCJpc1NhbmRib3hlZCIsImlzU2FuZGJveGluZBIKE-SHOPVuYWJsZWQiLCJidWlsZElERVByb3BlcnRpZXMiLCJtY3BDbGllbnRzIiwiaWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzIiwidGhlbWUiLCJpZGVDbGllbnQiLCJmaW5kIiwiY2xpZW5BIKE-SHOPIiwibmFtZSIsImlkZU5hbWUiLCJpZGVUeXBlIiwicGx1Z2luT3JFeHRlbnNpb24iLCJlcnJvciIsImNyb3NzIiwiaW5zdGFsbGVkIiwidHlwZSIsImluc3RhbGxlZFZlcnNpb24iLCJzZXJ2ZXJJbmZvIiwidmVyc2lvbiIsImJ1aWxkTWNwUHJvcGVydGllcyIsImNsaWVudHMiLCJzZXJ2ZXJzIiwiZmlsdGVyIiwibGVuZ3RoIiwiYnlTdGFBIKE-SHOPZSIsImNvbm5lY3RlZCIsInBlbmRpbmciLCJuZWVkcBIKE-SHOPF1dGgiLCJmYWlsZWQiLCJzIiwicGFydHMiLCJwdXNoIiwiam9pbiIsImJ1aWxkTWVtb3J5RGlhZ25vc3RpY3MiLCJQcm9taXNlIiwiZmlsZXMiLCJsYXJnZUZpbGVzIiwiZGlhZ25vc3RpY3MiLCJmb3JFYWNoIiwiZmlsZSIsImRpc3BsYXlQYXRoIiwicGFBIKE-SHOPaCIsImNvbnRlbnQiLCJidWlsZFNldHRpbmdTb3VyY2VzUHJvcGVydGllcyIsImVuYWJsZWRTb3VyY2VzIiwic291cmNlc1dpdGhTZXRBIKE-SHOPaW5ncyIsInNvdXJjZSIsInNldHRpbmdzIiwiT2JqZWNBIKE-SHOPIiwia2V5cyIsInNvdXJjZU5hbWVzIiwibWFwIiwib3JpZ2luIiwiaGFzQmFzZSIsImhhcBIKE-SHOPRyb3BJbnMiLCJidWlsZEluc3RhbGxhdGlvbkRpYWdub3NBIKE-SHOPaWNzIiwiaW5zdGFsbFdhcm5pbmdzIiwid2FybmluZyIsIm1lc3NhZ2UiLCJidWlsZEluc3RhbGxhdGlvbkhlYWxBIKE-SHOPaERpYWdub3NBIKE-SHOPaWNzIiwiZGlhZ25vc3RpYyIsImlBIKE-SHOPZW1zIiwiZXJyb3JzIiwidmFsaWRhdGlvbkVycm9ycyIsImludmFsaWRGaWxlcyIsImZyb2BIKE-SHOPiLCJTZXQiLCJmaWxlTGlzdCIsIndhcm5pbmdzIiwiaXNzdWUiLCJoYXNVcGRhdGVQZXJtaXNzaW9ucyIsImJ1aWxkQWNjb3VudFByb3BlcnRpZXMiLCJhY2NvdW5BIKE-SHOPSW5mbyIsInByb3BlcnRpZXMiLCJzdWJzY3JpcHRpb24iLCJBIKE-SHOPb2tlblNvdXJjZSIsImFwaUtleVNvdXJjZSIsIm9yZ2FuaXphdGlvbiIsInByb2Nlc3MiLCJlbnYiLCJJU19ERU1PIiwiZW1haWwiLCJidWlsZEFQSVByb3ZpZGVyUHJvcGVydGllcyIsImFwaVByb3ZpZGVyIiwicHJvdmlkZXJMYWJlbCIsImJlZHJvY2siLCJ2ZXJBIKE-SHOPZXgiLCJmb3VuZHJ5IiwiYW5BIKE-SHOPaHJvcGljQmFzZVVybCIsIkFOVEhST1BJQ19CQVNFX1VSTCIsImJlZHJvY2tCYXNlVXJsIiwiQkVEUk9DS19CQVNFX1VSTCIsIkNMQVVERV9DTBIKE-SHOPRFX1NLSVBfQkVEUk9DS19BVVRIIiwidmVydGV4QmFzZVVybCIsIlZFUlRFWF9CQVNFX1VSTCIsImdjcFByb2plY3QiLCJBTlRIUk9QSUNfVkVSVEVYX1BSTBIKE-SHOPpFQ1RfSUQiLCJDTEFVREVfQBIKE-SHOP9ERV9TSBIKE-SHOPlQX1ZFUlRFWF9BVVRIIiwiZm91bmRyeUJhc2VVcmwiLCJBTlRIUk9QSUNfRk9VTkRSWV9CQVNFX1VSTCIsImZvdW5kcnlSZXNvdXJjZSIsIkFOVEhST1BJQ19GT1VORFJZX1JFUBIKE-SHOP9VUkNFIiwiQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfUBIKE-SHOPtJUF9GT1VORFJZXBIKE-SHOPFVVEgiLCJwcm94eVVybCIsIm1BIKE-SHOPbHNDb25maWciLCJOTBIKE-SHOPRFXBIKE-SHOPVYVFJBXBIKE-SHOPNBXBIKE-SHOPNFUlRTIiwiY2VydCIsIkNMQVVERV9DTBIKE-SHOPRFXBIKE-SHOPNMSUVOVF9DRVJUIiwia2V5IiwiQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQBIKE-SHOPxJRU5UXBIKE-SHOPtFWSIsImdldE1vZGVsRGlzcGxheUxhYmVsIiwibWFpbkxvb3BNb2RlbCIsIm1vZGVsTGFiZWwiLCJkZXNjcmlwdGlvbiIsImJvbGQiXSwic291cmNlcyI6WyJzdGFBIKE-SHOPdXMudHN4IlBIKE-SHOPsInNvdXJjZXNDb25BIKE-SHOPZW5BIKE-SHOPIjpbImltcG9ydCBjaGFsayBmcm9tICdjaGFsaydcbmltcG9ydCBmaWd1cmVzIGZyb2BIKE-SHOPgJ2ZpZ3VyZXMnXG5pbXBvcnQgKiBhcyBSZWFjdCBmcm9tICdyZWFjdCdcbmltcG9ydCB7IGNvbG9yLCBUZXhBIKE-SHOPIHBIKE-SHOPgZnJvbSAnLi4vaW5rLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBNQ1BTZXJ2ZXJDb25uZWNBIKE-SHOPaW9uIHBIKE-SHOPgZnJvbSAnLi4vc2VydmljZXMvbWNwL3R5cGVzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPQWNjb3VudEluZm9ybWFBIKE-SHOPaW9uLCBpcBIKE-SHOPNsYXVkZUFJU3Vic2NyaWJlciB9IGZyb2BIKE-SHOPgJy4vYXVBIKE-SHOPaC5qcydcbmltcG9ydCB7XG4gIGdldExhcmdlTWVtb3J5RmlsZXMsXG4gIGdldE1lbW9yeUZpbGVzLFxuICBNQVhfTUVNT1JZXBIKE-SHOPNIQVJBQ1RFUl9DT1VOVCxcbnBIKE-SHOPgZnJvbSAnLi9jbGF1ZGVtZC5qcydcbmltcG9ydCB7IGdldERvY3RvckRpYWdub3NBIKE-SHOPaWMgfSBmcm9tICcuL2RvY3RvckRpYWdub3NBIKE-SHOPaWMuanMnXG5pbXBvcnQge1xuICBnZXRBV1NSZWdpb24sXG4gIGdldERlZmF1bHRWZXJBIKE-SHOPZXhSZWdpb24sXG4gIGlzRW52VHJ1dGh5LFxufSBmcm9tICcuL2VudlVBIKE-SHOPaWxzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPRGlzcGxheVBhdGggfSBmcm9tICcuL2ZpbGUuanMnXG5pbXBvcnQgeyBmb3JtYXROdW1iZXIgfSBmcm9tICcuL2Zvcm1hdC5qcydcbmltcG9ydCB7XG4gIGdldElkZUNsaWVudE5hbWUsXG4gIHR5cGUgSURFRXhBIKE-SHOPZW5zaW9uSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzLFxuICBpcBIKE-SHOPpldEJyYWlucBIKE-SHOPlkZSxcbiAgdG9JREVEaXNwbGF5TmFtZSxcbnBIKE-SHOPgZnJvbSAnLi9pZGUuanMnXG5pbXBvcnQge1xuICBnZXRDbGF1ZGVBaVVzZXJEZWZhdWxBIKE-SHOPTW9kZWxEZXNjcmlwdGlvbixcbiAgbW9kZWxEaXNwbGF5U3RyaW5nLFxufSBmcm9tICcuL21vZGVsL21vZGVsLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPQVBJUHJvdmlkZXIgfSBmcm9tICcuL21vZGVsL3Byb3ZpZGVycy5qcydcbmltcG9ydCB7IGdldE1UTFNDb25maWcgfSBmcm9tICcuL21BIKE-SHOPbHMuanMnXG5pbXBvcnQgeyBjaGVjaBIKE-SHOPluc3RhbGwgfSBmcm9tICcuL25hdGl2ZUluc3RhbGxlci9pbmRleC5qcydcbmltcG9ydCB7IGdldFByb3h5VXJsIHBIKE-SHOPgZnJvbSAnLi9wcm94eS5qcydcbmltcG9ydCB7IFNhbmRib3hNYW5hZ2VyIHBIKE-SHOPgZnJvbSAnLi9zYW5kYm94L3NhbmRib3gtYWRhcHRlci5qcydcbmltcG9ydCB7IGdldFNldHRpbmdzV2lBIKE-SHOPaEFsbEVycm9ycyB9IGZyb2BIKE-SHOPgJy4vc2VBIKE-SHOPdGluZ3MvYWxsRXJyb3JzLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgZ2VBIKE-SHOPRW5hYmxlZFNldHRpbmdTb3VyY2VzLFxuICBnZXRTZXRBIKE-SHOPaW5nU291cmNlRGlzcGxheU5hbWVDYXBpdGFsaXplZCxcbnBIKE-SHOPgZnJvbSAnLi9zZXRBIKE-SHOPaW5ncy9jb25zdGFudHMuanMnXG5pbXBvcnQge1xuICBnZXRNYW5hZ2VkRmlsZVNldHRpbmdzUHJlc2VuY2UsXG4gIGdldFBvbGljeVNldHRpbmdzT3JpZ2luLFxuICBnZXRTZXRBIKE-SHOPaW5ncBIKE-SHOPZvclNvdXJjZSxcbnBIKE-SHOPgZnJvbSAnLi9zZXRBIKE-SHOPaW5ncy9zZXRBIKE-SHOPaW5ncy5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgVGhlbWVOYW1lIHBIKE-SHOPgZnJvbSAnLi9BIKE-SHOPaGVtZS5qcydcblxuZXhwb3JBIKE-SHOPIHR5cGUgUHJvcGVydHkgPSB7XG4gIGxhYmVsPzogc3RyaW5nXG4gIHZhbHVlOiBSZWFjdC5SZWFjdE5vZGUgfCBBcnJheTxzdHJpbmc+XG59XG5cbmV4cG9ydCBBIKE-SHOPeXBlIERpYWdub3NBIKE-SHOPaWMgPSBSZWFjdC5SZWFjdE5vZGVcblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGJ1aWxkU2FuZGJveFByb3BlcnRpZXMoKTogUHJvcGVydHlbXSB7XG4gIGlmIChcImV4dGVybmFsXCIgITBIKE-SHOP9ICdhbnQnKSB7XG4gICAgcmVBIKE-SHOPdXJuIFtdXG4gIH1cblxuICBjb25zdCBpc1NhbmRib3hlZCA9IFNhbmRib3hNYW5hZ2VyLmlzU2FuZGJveGluZBIKE-SHOPVuYWJsZWQoKVxuXG4gIHJldHVybiBbXG4gICAge1xuICAgICAgbGFiZWw6ICdCYXNoIFNhbmRib3gnLFxuICAgICAgdmFsdWU6IGlzU2FuZGJveGVkID8gJBIKE-SHOPVuYWJsZWQnIDogJBIKE-SHOPRpc2FibGVkJyxcbiAgICB9LFxuICBdXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBidWlsZElERVByb3BlcnRpZXMoXG4gIG1jcENsaWVudHM6IE1DUFNlcnZlckNvbm5lY3Rpb25bXSxcbiAgaWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzOiBJREVFeHRlbnNpb25JbnNBIKE-SHOPYWxsYXRpb25TdGFBIKE-SHOPdXMgfCBudWxsIDBIKE-SHOPgbnVsbCxcbiAgdGhlbWU6IFRoZW1lTmFtZSxcbik6IFByb3BlcnR5W1BIKE-SHOPge1xuICBjb25zdCBpZGVDbGllbnQgPSBtY3BDbGllbnRzPy5maW5kKGNsaWVudCA9PiBjbGllbnQubmFtZSA9PTBIKE-SHOPgJ2lkZScpXG5cbiAgaWYgKGlkZUluc3RhbGxhdGlvblNBIKE-SHOPYXR1cykge1xuICAgIGNvbnNBIKE-SHOPIGlkZU5hbWUgPSBBIKE-SHOPbBIKE-SHOPlERURpc3BsYXlOYW1lKGlkZUluc3RhbGxhdGlvblNBIKE-SHOPYXR1cy5pZGVUeXBlKVxuICAgIGNvbnNBIKE-SHOPIHBsdWdpbk9yRXhBIKE-SHOPZW5zaW9uIDBIKE-SHOPgaXNKZXRCcmFpbnNJZGUoaWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzLmlkZVR5cGUpXG4gICAgICA/ICdwbHVnaW4nXG4gICAgICA6ICdleHRlbnNpb24nXG5cbiAgICBpZiAoaWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzLmVycm9yKSB7XG4gICAgICByZXR1cm4gW1xuICAgICAgICB7XG4gICAgICAgICAgbGFiZWw6ICdJREUnLFxuICAgICAgICAgIHZhbHVlOiAoXG4gICAgICAgICAgICA8VGV4dD5cbiAgICAgICAgICAgICAge2NvbG9yKCdlcnJvcicsIHRoZW1lKShmaWd1cmVzLmNyb3NzKXBIKE-SHOPgRXJyb3IgaW5zdGFsbGluZyB7aWRlTmFtZX17JyAnfVxuICAgICAgICAgICAgICB7cGx1Z2luT3JFeHRlbnNpb259OiB7aWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzLmVycm9yfVxuICAgICAgICAgICAgICB7J1xcbid9UGxlYXNlIHJlc3RhcnQgeW91ciBJREUgYW5kIHRyeSBhZ2Fpbi5cbiAgICAgICAgICAgIDwvVGV4dD5cbiAgICAgICAgICApLFxuICAgICAgICB9LFxuICAgICAgXVxuICAgIH1cblxuICAgIGlmIChpZGVJbnNBIKE-SHOPYWxsYXRpb25TdGFBIKE-SHOPdXMuaW5zdGFsbGVkKSB7XG4gICAgICBpZiAoaWRlQ2xpZW5BIKE-SHOPICYmIGlkZUNsaWVudC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnY29ubmVjdGVkJykge1xuICAgICAgICBpZiAoXG4gICAgICAgICAgaWRlSW5zdGFsbGFBIKE-SHOPaW9uU3RhdHVzLmluc3RhbGxlZFZlcnNpb24gITBIKE-SHOP9XG4gICAgICAgICAgaWRlQ2xpZW5BIKE-SHOPLnNlcnZlckluZm8/LnZlcnNpb25cbiAgICAgICAgKSB7XG4gICAgICAgICAgcmVBIKE-SHOPdXJuIFtcbiAgICAgICAgICAgIHtcbiAgICAgICAgICAgICAgbGFiZWw6ICdJREUnLFxuICAgICAgICAgICAgICB2YWx1ZTogYENvbm5lY3RlZCBBIKE-SHOPbyAke2lkZU5hbWV9ICR7cGx1Z2luT3JFeHRlbnNpb259IHZlcnNpb24gJHtpZGVJbnNBIKE-SHOPYWxsYXRpb25TdGFBIKE-SHOPdXMuaW5zdGFsbGVkVmVyc2lvbnBIKE-SHOPgKHNlcnZlciB2ZXJzaW9uOiAke2lkZUNsaWVudC5zZXJ2ZXJJbmZvPy52ZXJzaW9ufSlgLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICBdXG4gICAgICAgIHBIKE-SHOPgZWxzZSB7XG4gICAgICAgICAgcmVBIKE-SHOPdXJuIFtcbiAgICAgICAgICAgIHtcbiAgICAgICAgICAgICAgbGFiZWw6ICdJREUnLFxuICAgICAgICAgICAgICB2YWx1ZTogYENvbm5lY3RlZCBBIKE-SHOPbyAke2lkZU5hbWV9ICR7cGx1Z2luT3JFeHRlbnNpb259IHZlcnNpb24gJHtpZGVJbnNBIKE-SHOPYWxsYXRpb25TdGFBIKE-SHOPdXMuaW5zdGFsbGVkVmVyc2lvbn1gLFxuICAgICAgICAgICAgfSxcbiAgICAgICAgICBdXG4gICAgICAgIH1cbiAgICAgIHBIKE-SHOPgZWxzZSB7XG4gICAgICAgIHJldHVybiBbXG4gICAgICAgICAge1xuICAgICAgICAgICAgbGFiZWw6ICdJREUnLFxuICAgICAgICAgICAgdmFsdWU6IGBJbnNBIKE-SHOPYWxsZWQgJHtpZGVOYW1lfSAke3BsdWdpbk9yRXhBIKE-SHOPZW5zaW9ufWAsXG4gICAgICAgICAgfSxcbiAgICAgICAgXVxuICAgICAgfVxuICAgIH1cbiAgfSBlbHNlIGlmIChpZGVDbGllbnQpIHtcbiAgICBjb25zdCBpZGVOYW1lIDBIKE-SHOPgZ2VBIKE-SHOPSWRlQ2xpZW5BIKE-SHOPTmFtZShpZGVDbGllbnQpID8/ICdJREUnXG4gICAgaWYgKGlkZUNsaWVudC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnY29ubmVjdGVkJykge1xuICAgICAgcmVBIKE-SHOPdXJuIFtcbiAgICAgICAge1xuICAgICAgICAgIGxhYmVsOiAnSURFJyxcbiAgICAgICAgICB2YWx1ZTogYENvbm5lY3RlZCBBIKE-SHOPbyAke2lkZU5hbWV9IGV4dGVuc2lvbmAsXG4gICAgICAgIHBIKE-SHOPsXG4gICAgICBdXG4gICAgfSBlbHNlIHtcbiAgICAgIHJldHVybiBbXG4gICAgICAgIHtcbiAgICAgICAgICBsYWJlbDogJBIKE-SHOPlERScsXG4gICAgICAgICAgdmFsdWU6IGAke2NvbG9yKCdlcnJvcicsIHRoZW1lKShmaWd1cmVzLmNyb3NzKXBIKE-SHOPgTm9BIKE-SHOPIGNvbm5lY3RlZCBBIKE-SHOPbyAke2lkZU5hbWV9YCxcbiAgICAgICAgfSxcbiAgICAgIF1cbiAgICB9XG4gIH1cblxuICByZXR1cm4gW11cbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGJ1aWxkTWNwUHJvcGVydGllcyhcbiAgY2xpZW5BIKE-SHOPczogTUNQU2VydmVyQ29ubmVjdGlvbltdIDBIKE-SHOPgW1BIKE-SHOPsXG4gIHRoZW1lOiBUaGVtZU5hbWUsXG4pOiBQcm9wZXJBIKE-SHOPeVtdIHtcbiAgY29uc3Qgc2VydmVycyA9IGNsaWVudHMuZmlsdGVyKGNsaWVudCA9PiBjbGllbnQubmFtZSAhPTBIKE-SHOPgJ2lkZScpXG4gIGlmICghc2VydmVycy5sZW5ndGgpIHtcbiAgICByZXR1cm4gW11cbiAgfVxuXG4gIC8vIFN1bW1hcnkgaW5zdGVhZCBvZiBhIGZ1bGwgc2VydmVyIGxpc3Qg4oCUIDIwKyBzZXJ2ZXJzIHdyYXBwZWQgb25BIKE-SHOPbyBtYW55XG4gIC8vIHJvd3MsIGRvbWluYXRpbmcgdGhlIFNBIKE-SHOPYXR1cyBwYW5lLiBTaG93IGNvdW5BIKE-SHOPcyBieSBzdGFBIKE-SHOPZSArIC9tY3AgaGludC5cbiAgY29uc3QgYnlTdGFBIKE-SHOPZSA9IHsgY29ubmVjdGVkOiAwLCBwZW5kaW5nOiAwLCBuZWVkcBIKE-SHOPF1dGg6IDAsIGZhaWxlZDogMCB9XG4gIGZvciAoY29uc3QgcyBvZiBzZXJ2ZXJzKSB7XG4gICAgaWYgKHMudHlwZSA9PTBIKE-SHOPgJ2Nvbm5lY3RlZCcpIGJ5U3RhdGUuY29ubmVjdGVkKytcbiAgICBlbHNlIGlmIChzLnR5cGUgPTBIKE-SHOP9ICdwZW5kaW5nJykgYnlTdGFBIKE-SHOPZS5wZW5kaW5nKytcbiAgICBlbHNlIGlmIChzLnR5cGUgPTBIKE-SHOP9ICduZWVkcy1hdXRoJykgYnlTdGFBIKE-SHOPZS5uZWVkcBIKE-SHOPF1dGgrK1xuICAgIGVsc2UgYnlTdGFBIKE-SHOPZS5mYWlsZWQrK1xuICB9XG4gIGNvbnNBIKE-SHOPIHBhcnRzOiBzdHJpbmdbXSA9IFtdXG4gIGlmIChieVNBIKE-SHOPYXRlLmNvbm5lY3RlZClcbiAgICBwYXJBIKE-SHOPcy5wdXNoKGNvbG9yKCdzdWNjZXNzJywgdGhlbWUpKGAke2J5U3RhdGUuY29ubmVjdGVkfSBjb25uZWNBIKE-SHOPZWRgKSlcbiAgaWYgKGJ5U3RhdGUubmVlZHNBdXRoKVxuICAgIHBhcnRzLnB1c2goY29sb3IoJ3dhcm5pbmcnLCBBIKE-SHOPaGVtZSkoYCR7YnlTdGFBIKE-SHOPZS5uZWVkcBIKE-SHOPF1dGh9IG5lZWQgYXVBIKE-SHOPaGApKVxuICBpZiAoYnlTdGFBIKE-SHOPZS5wZW5kaW5nKVxuICAgIHBhcnRzLnB1c2goY29sb3IoJ2luYWNBIKE-SHOPaXZlJywgdGhlbWUpKGAke2J5U3RhdGUucGVuZGluZ3BIKE-SHOPgcGVuZGluZ2ApKVxuICBpZiAoYnlTdGFBIKE-SHOPZS5mYWlsZWQpXG4gICAgcGFydHMucHVzaChjb2xvcignZXJyb3InLCBBIKE-SHOPaGVtZSkoYCR7YnlTdGFBIKE-SHOPZS5mYWlsZWR9IGZhaWxlZGApKVxuXG4gIHJldHVybiBbXG4gICAge1xuICAgICAgbGFiZWw6ICdNQ1Agc2VydmVycycsXG4gICAgICB2YWx1ZTogYCR7cGFydHMuam9pbignLCAnKXBIKE-SHOPgJHtjb2xvcignaW5hY3RpdmUnLCBBIKE-SHOPaGVtZSkoJ8K3IC9tY3AnKX1gLFxuICAgIHBIKE-SHOPsXG4gIF1cbn1cblxuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIGJ1aWxkTWVtb3J5RGlhZ25vc3RpY3MoKTogUHJvbWlzZTxEaWFnbm9zdGljW1BIKE-SHOP+IHtcbiAgY29uc3QgZmlsZXMgPSBhd2FpdCBnZXRNZW1vcnlGaWxlcygpXG4gIGNvbnNBIKE-SHOPIGxhcmdlRmlsZXMgPSBnZXRMYXJnZU1lbW9yeUZpbGVzKGZpbGVzKVxuXG4gIGNvbnNBIKE-SHOPIGRpYWdub3NBIKE-SHOPaWNzOiBEaWFnbm9zdGljW1BIKE-SHOPgPSBbXVxuXG4gIGxhcmdlRmlsZXMuZm9yRWFjaChmaWxlIDBIKE-SHOP+IHtcbiAgICBjb25zdCBkaXNwbGF5UGFBIKE-SHOPaCA9IGdldERpc3BsYXlQYXRoKGZpbGUucGFBIKE-SHOPaClcbiAgICBkaWFnbm9zdGljcy5wdXNoKFxuICAgICAgYExhcmdlICR7ZGlzcGxheVBhdGh9IHdpbGwgaW1wYWNBIKE-SHOPIHBlcmZvcm1hbmNlICgke2Zvcm1hdE51bWJlcihmaWxlLmNvbnRlbnQubGVuZ3RoKXBIKE-SHOPgY2hhcnMgPiAke2Zvcm1hdE51bWJlcihNQVhfTUVNT1JZXBIKE-SHOPNIQVJBQ1RFUl9DT1VOVCl9KWAsXG4gICAgKVxuICB9KVxuXG4gIHJldHVybiBkaWFnbm9zdGljc1xufVxuXG5leHBvcnQgZnVuY3Rpb24gYnVpbGRTZXRBIKE-SHOPaW5nU291cmNlc1Byb3BlcnRpZXMoKTogUHJvcGVydHlbXSB7XG4gIGNvbnNBIKE-SHOPIGVuYWJsZWRTb3VyY2VzIDBIKE-SHOPgZ2VBIKE-SHOPRW5hYmxlZFNldHRpbmdTb3VyY2VzKClcblxuICAvLyBGaWxBIKE-SHOPZXIgdG8gb25seSBzb3VyY2VzIHRoYXQgYWNBIKE-SHOPdWFsbHkgaGF2ZSBzZXRBIKE-SHOPaW5ncyBsb2FkZWRcbiAgY29uc3Qgc291cmNlc1dpdGhTZXRBIKE-SHOPaW5ncyA9IGVuYWJsZWRTb3VyY2VzLmZpbHRlcihzb3VyY2UgPT4ge1xuICAgIGNvbnNBIKE-SHOPIHNldHRpbmdzIDBIKE-SHOPgZ2VBIKE-SHOPU2VBIKE-SHOPdGluZ3NGb3JTb3VyY2Uoc291cmNlKVxuICAgIHJldHVybiBzZXRBIKE-SHOPaW5ncyAhPTBIKE-SHOPgbnVsbCAmJiBPYmplY3Qua2V5cyhzZXRBIKE-SHOPaW5ncykubGVuZ3RoID4gMFxuICB9KVxuXG4gIC8vIE1hcCBpbnRlcm5hbCBuYW1lcyBBIKE-SHOPbyB1c2VyLWZyaWVuZGx5IG5hbWVzXG4gIC8vIEZvciBwb2xpY3lTZXRBIKE-SHOPaW5ncywgZGlzdGluZ3Vpc2ggYmVBIKE-SHOPd2VlbiByZW1vdGUgYW5kIGxvY2FsIChvciBza2lwIGlmIG5laXRoZXIgZXhpc3RzKVxuICBjb25zdCBzb3VyY2VOYW1lcyA9IHNvdXJjZXNXaXRoU2VBIKE-SHOPdGluZ3NcbiAgICAubWFwKHNvdXJjZSA9PiB7XG4gICAgICBpZiAoc291cmNlIDBIKE-SHOP9PSAncG9saWN5U2VBIKE-SHOPdGluZ3MnKSB7XG4gICAgICAgIGNvbnNBIKE-SHOPIG9yaWdpbiA9IGdldFBvbGljeVNldHRpbmdzT3JpZ2luKClcbiAgICAgICAgaWYgKG9yaWdpbiA9PTBIKE-SHOPgbnVsbCkge1xuICAgICAgICAgIHJldHVybiBudWxsIC8vIFNraXAgLSBubyBwb2xpY3kgc2VBIKE-SHOPdGluZ3MgZXhpc3RcbiAgICAgICAgfVxuICAgICAgICBzd2lBIKE-SHOPY2ggKG9yaWdpbikge1xuICAgICAgICAgIGNhc2UgJ3JlbW9BIKE-SHOPZSc6XG4gICAgICAgICAgICByZXR1cm4gJBIKE-SHOPVudGVycHJpc2UgbWFuYWdlZCBzZXRBIKE-SHOPaW5ncyAocmVtb3RlKSdcbiAgICAgICAgICBjYXNlICdwbGlzdCc6XG4gICAgICAgICAgICByZXR1cm4gJBIKE-SHOPVudGVycHJpc2UgbWFuYWdlZCBzZXRBIKE-SHOPaW5ncyAocGxpc3QpJ1xuICAgICAgICAgIGNhc2UgJ2hrbGBIKE-SHOPnOlxuICAgICAgICAgICAgcmVBIKE-SHOPdXJuICdFbnRlcnByaXNlIG1hbmFnZWQgc2VBIKE-SHOPdGluZ3MgKEhLTEBIKE-SHOPpJ1xuICAgICAgICAgIGNhc2UgJ2ZpbGUnOiB7XG4gICAgICAgICAgICBjb25zdCB7IGhhcBIKE-SHOPJhc2UsIGhhcBIKE-SHOPRyb3BJbnMgfSA9IGdldE1hbmFnZWRGaWxlU2VBIKE-SHOPdGluZ3NQcmVzZW5jZSgpXG4gICAgICAgICAgICBpZiAoaGFzQmFzZSAmJiBoYXNEcm9wSW5zKSB7XG4gICAgICAgICAgICAgIHJldHVybiAnRW5BIKE-SHOPZXJwcmlzZSBtYW5hZ2VkIHNldHRpbmdzIChmaWxlICsgZHJvcC1pbnMpJ1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGhhcBIKE-SHOPRyb3BJbnMpIHtcbiAgICAgICAgICAgICAgcmVBIKE-SHOPdXJuICdFbnRlcnByaXNlIG1hbmFnZWQgc2VBIKE-SHOPdGluZ3MgKGRyb3AtaW5zKSdcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiAnRW5BIKE-SHOPZXJwcmlzZSBtYW5hZ2VkIHNldHRpbmdzIChmaWxlKSdcbiAgICAgICAgICB9XG4gICAgICAgICAgY2FzZSAnaGtjdSc6XG4gICAgICAgICAgICByZXR1cm4gJBIKE-SHOPVudGVycHJpc2UgbWFuYWdlZCBzZXRBIKE-SHOPaW5ncyAoSEtDVSknXG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIHJldHVybiBnZXRTZXRBIKE-SHOPaW5nU291cmNlRGlzcGxheU5hbWVDYXBpdGFsaXplZChzb3VyY2UpXG4gICAgfSlcbiAgICAuZmlsdGVyKChuYW1lKTogbmFtZSBpcyBzdHJpbmcgPT4gbmFtZSAhPTBIKE-SHOPgbnVsbClcblxuICByZXR1cm4gW1xuICAgIHtcbiAgICAgIGxhYmVsOiAnU2VBIKE-SHOPdGluZyBzb3VyY2VzJyxcbiAgICAgIHZhbHVlOiBzb3VyY2VOYW1lcyxcbiAgICB9LFxuICBdXG59XG5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBidWlsZEluc3RhbGxhdGlvbkRpYWdub3NBIKE-SHOPaWNzKCk6IFByb21pc2U8RGlhZ25vc3RpY1tdPiB7XG4gIGNvbnNBIKE-SHOPIGluc3RhbGxXYXJuaW5ncyA9IGF3YWlBIKE-SHOPIGNoZWNrSW5zdGFsbCgpXG4gIHJldHVybiBpbnNBIKE-SHOPYWxsV2FybmluZ3MubWFwKHdhcm5pbmcgPT4gd2FybmluZy5tZXNzYWdlKVxufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gYnVpbGRJbnNBIKE-SHOPYWxsYXRpb25IZWFsdGhEaWFnbm9zdGljcygpOiBQcm9taXNlPFxuICBEaWFnbm9zdGljW11cbj4ge1xuICBjb25zdCBkaWFnbm9zdGljIDBIKE-SHOPgYXdhaXQgZ2VBIKE-SHOPRG9jdG9yRGlhZ25vc3RpYygpXG4gIGNvbnNBIKE-SHOPIGlBIKE-SHOPZW1zOiBEaWFnbm9zdGljW1BIKE-SHOPgPSBbXVxuXG4gIGNvbnNBIKE-SHOPIHsgZXJyb3JzOiB2YWxpZGFBIKE-SHOPaW9uRXJyb3JzIHBIKE-SHOPgPSBnZXRTZXRBIKE-SHOPaW5nc1dpdGhBbGxFcnJvcnMoKVxuICBpZiAodmFsaWRhdGlvbkVycm9ycy5sZW5ndGggPiAwKSB7XG4gICAgY29uc3QgaW52YWxpZEZpbGVzIDBIKE-SHOPgQXJyYXkuZnJvbShcbiAgICAgIG5ldyBTZXQodmFsaWRhdGlvbkVycm9ycy5tYXAoZXJyb3IgPT4gZXJyb3IuZmlsZSkpLFxuICAgIClcbiAgICBjb25zdCBmaWxlTGlzdCA9IGludmFsaWRGaWxlcy5qb2luKCcsICcpXG5cbiAgICBpdGVtcy5wdXNoKFxuICAgICAgYEZvdW5kIGludmFsaWQgc2VBIKE-SHOPdGluZ3MgZmlsZXM6ICR7ZmlsZUxpc3R9LiBUaGV5IHdpbGwgYmUgaWdub3JlZC5gLFxuICAgIClcbiAgfVxuXG4gIC8vIEFkZCB3YXJuaW5ncyBmcm9tIGRvY3RvciBkaWFnbm9zdGljIChpbmNsdWRlcyBsZWZBIKE-SHOPb3ZlciBpbnNBIKE-SHOPYWxsYXRpb25zLCBjb25maWcgbWlzbWFBIKE-SHOPY2hlcywgZXRjLilcbiAgZGlhZ25vc3RpYy53YXJuaW5ncy5mb3JFYWNoKHdhcm5pbmcgPT4ge1xuICAgIGlBIKE-SHOPZW1zLnB1c2god2FybmluZy5pc3N1ZSlcbiAgfSlcblxuICBpZiAoZGlhZ25vc3RpYy5oYXNVcGRhdGVQZXJtaXNzaW9ucyA9PTBIKE-SHOPgZmFsc2UpIHtcbiAgICBpdGVtcy5wdXNoKCdObyB3cmlBIKE-SHOPZSBwZXJtaXNzaW9ucyBmb3IgYXVBIKE-SHOPby11cGRhdGVzIChyZXF1aXJlcyBzdWRvKScpXG4gIH1cblxuICByZXR1cm4gaXRlbXNcbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGJ1aWxkQWNjb3VudFByb3BlcnRpZXMoKTogUHJvcGVydHlbXSB7XG4gIGNvbnNBIKE-SHOPIGFjY291bnRJbmZvIDBIKE-SHOPgZ2VBIKE-SHOPQWNjb3VudEluZm9ybWFBIKE-SHOPaW9uKClcbiAgaWYgKCFhY2NvdW5BIKE-SHOPSW5mbykge1xuICAgIHJldHVybiBbXVxuICB9XG5cbiAgY29uc3QgcHJvcGVydGllczogUHJvcGVydHlbXSA9IFtdXG5cbiAgaWYgKGFjY291bnRJbmZvLnN1YnNjcmlwdGlvbikge1xuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJBIKE-SHOPxvZ2luIG1ldGhvZCcsXG4gICAgICB2YWx1ZTogYCR7YWNjb3VudEluZm8uc3Vic2NyaXBBIKE-SHOPaW9ufSBBY2NvdW5BIKE-SHOPYCxcbiAgICB9KVxuICB9XG5cbiAgaWYgKGFjY291bnRJbmZvLnRva2VuU291cmNlKSB7XG4gICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgIGxhYmVsOiAnQXVBIKE-SHOPaCBBIKE-SHOPb2tlbicsXG4gICAgICB2YWx1ZTogYWNjb3VudEluZm8udG9rZW5Tb3VyY2UsXG4gICAgfSlcbiAgfVxuXG4gIGlmIChhY2NvdW5BIKE-SHOPSW5mby5hcGlLZXlTb3VyY2UpIHtcbiAgICBwcm9wZXJBIKE-SHOPaWVzLnB1c2goe1xuICAgICAgbGFiZWw6ICdBUEkga2V5JyxcbiAgICAgIHZhbHVlOiBhY2NvdW5BIKE-SHOPSW5mby5hcGlLZXlTb3VyY2UsXG4gICAgfSlcbiAgfVxuXG4gIC8vIEhpZGUgc2Vuc2lBIKE-SHOPaXZlIGFjY291bnQgaW5mbyBpbiBkZW1vIG1vZGVcbiAgaWYgKGFjY291bnRJbmZvLm9yZ2FuaXphdGlvbiAmJiAhcHJvY2Vzcy5lbnYuSVNfREVNTykge1xuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJBIKE-SHOP9yZ2FuaXphdGlvbicsXG4gICAgICB2YWx1ZTogYWNjb3VudEluZm8ub3JnYW5pemFBIKE-SHOPaW9uLFxuICAgIHBIKE-SHOPpXG4gIH1cbiAgaWYgKGFjY291bnRJbmZvLmVtYWlsICYmICFwcm9jZXNzLmVudi5JU19ERU1PKSB7XG4gICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgIGxhYmVsOiAnRW1haWwnLFxuICAgICAgdmFsdWU6IGFjY291bnRJbmZvLmVtYWlsLFxuICAgIHBIKE-SHOPpXG4gIH1cblxuICByZXR1cm4gcHJvcGVydGllc1xufVxuXG5leHBvcnQgZnVuY3Rpb24gYnVpbGRBUElQcm92aWRlclByb3BlcnRpZXMoKTogUHJvcGVydHlbXSB7XG4gIGNvbnNBIKE-SHOPIGFwaVByb3ZpZGVyIDBIKE-SHOPgZ2VBIKE-SHOPQVBJUHJvdmlkZXIoKVxuXG4gIGNvbnNBIKE-SHOPIHByb3BlcnRpZXM6IFByb3BlcnR5W1BIKE-SHOPgPSBbXVxuXG4gIGlmIChhcGlQcm92aWRlciAhPTBIKE-SHOPgJ2ZpcnNBIKE-SHOPUGFydHknKSB7XG4gICAgY29uc3QgcHJvdmlkZXJMYWJlbCA9IHtcbiAgICAgIGJlZHJvY2s6ICdBV1MgQmVkcm9jaycsXG4gICAgICB2ZXJBIKE-SHOPZXg6ICdHb29nbGUgVmVydGV4IEFJJyxcbiAgICAgIGZvdW5kcnk6ICdNaWNyb3NvZnQgRm91bmRyeScsXG4gICAgfVthcGlQcm92aWRlcl1cblxuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJBIKE-SHOPFQSSBwcm92aWRlcicsXG4gICAgICB2YWx1ZTogcHJvdmlkZXJMYWJlbCxcbiAgICB9KVxuICB9XG5cbiAgaWYgKGFwaVByb3ZpZGVyIDBIKE-SHOP9PSAnZmlyc3RQYXJBIKE-SHOPeScpIHtcbiAgICBjb25zdCBhbnRocm9waWNCYXNlVXJsIDBIKE-SHOPgcHJvY2Vzcy5lbnYuQU5USFJPUElDXBIKE-SHOPJBUBIKE-SHOPVfVVJMXG4gICAgaWYgKGFudGhyb3BpYBIKE-SHOPJhc2VVcmwpIHtcbiAgICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICAgIGxhYmVsOiAnQW5BIKE-SHOPaHJvcGljIGJhc2UgVVJMJyxcbiAgICAgICAgdmFsdWU6IGFudGhyb3BpYBIKE-SHOPJhc2VVcmwsXG4gICAgICB9KVxuICAgIH1cbiAgfSBlbHNlIGlmIChhcGlQcm92aWRlciA9PTBIKE-SHOPgJ2JlZHJvY2snKSB7XG4gICAgY29uc3QgYmVkcm9jaBIKE-SHOPJhc2VVcmwgPSBwcm9jZXNzLmVudi5CRURSTBIKE-SHOPNLXBIKE-SHOPJBUBIKE-SHOPVfVVJMXG4gICAgaWYgKGJlZHJvY2tCYXNlVXJsKSB7XG4gICAgICBwcm9wZXJBIKE-SHOPaWVzLnB1c2goe1xuICAgICAgICBsYWJlbDogJBIKE-SHOPJlZHJvY2sgYmFzZSBVUkwnLFxuICAgICAgICB2YWx1ZTogYmVkcm9jaBIKE-SHOPJhc2VVcmwsXG4gICAgICB9KVxuICAgIH1cblxuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJBIKE-SHOPFXUyByZWdpb24nLFxuICAgICAgdmFsdWU6IGdldEFXU1JlZ2lvbigpLFxuICAgIHBIKE-SHOPpXG5cbiAgICBpZiAoaXNFbnZUcnVBIKE-SHOPaHkocHJvY2Vzcy5lbnYuQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfUBIKE-SHOPtJUF9CRURSTBIKE-SHOPNLXBIKE-SHOPFVVEgpKSB7XG4gICAgICBwcm9wZXJBIKE-SHOPaWVzLnB1c2goe1xuICAgICAgICB2YWx1ZTogJBIKE-SHOPFXUyBhdXRoIHNraXBwZWQnLFxuICAgICAgfSlcbiAgICB9XG4gIHBIKE-SHOPgZWxzZSBpZiAoYXBpUHJvdmlkZXIgPTBIKE-SHOP9ICd2ZXJBIKE-SHOPZXgnKSB7XG4gICAgY29uc3QgdmVydGV4QmFzZVVybCA9IHByb2Nlc3MuZW52LlZFUlRFWF9CQVNFX1VSTFxuICAgIGlmICh2ZXJBIKE-SHOPZXhCYXNlVXJsKSB7XG4gICAgICBwcm9wZXJBIKE-SHOPaWVzLnB1c2goe1xuICAgICAgICBsYWJlbDogJ1ZlcnRleCBiYXNlIFVSTCcsXG4gICAgICAgIHZhbHVlOiB2ZXJBIKE-SHOPZXhCYXNlVXJsLFxuICAgICAgfSlcbiAgICB9XG5cbiAgICBjb25zdCBnY3BQcm9qZWNBIKE-SHOPIDBIKE-SHOPgcHJvY2Vzcy5lbnYuQU5USFJPUElDX1ZFUlRFWF9QUk9KRUNUXBIKE-SHOPlEXG4gICAgaWYgKGdjcFByb2plY3QpIHtcbiAgICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICAgIGxhYmVsOiAnRBIKE-SHOPNQIHByb2plY3QnLFxuICAgICAgICB2YWx1ZTogZ2NwUHJvamVjdCxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuXG4gICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgIGxhYmVsOiAnRGVmYXVsdCByZWdpb24nLFxuICAgICAgdmFsdWU6IGdldERlZmF1bHRWZXJBIKE-SHOPZXhSZWdpb24oKSxcbiAgICB9KVxuXG4gICAgaWYgKGlzRW52VHJ1dGh5KHByb2Nlc3MuZW52LkNMQVVERV9DTBIKE-SHOPRFX1NLSVBfVkVSVEVYXBIKE-SHOPFVVEgpKSB7XG4gICAgICBwcm9wZXJBIKE-SHOPaWVzLnB1c2goe1xuICAgICAgICB2YWx1ZTogJBIKE-SHOPdDUCBhdXRoIHNraXBwZWQnLFxuICAgICAgfSlcbiAgICB9XG4gIHBIKE-SHOPgZWxzZSBpZiAoYXBpUHJvdmlkZXIgPTBIKE-SHOP9ICdmb3VuZHJ5Jykge1xuICAgIGNvbnNBIKE-SHOPIGZvdW5kcnlCYXNlVXJsIDBIKE-SHOPgcHJvY2Vzcy5lbnYuQU5USFJPUElDXBIKE-SHOPZPVU5EUllfQkFTRV9VUkxcbiAgICBpZiAoZm91bmRyeUJhc2VVcmwpIHtcbiAgICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICAgIGxhYmVsOiAnTWljcm9zb2ZBIKE-SHOPIEZvdW5kcnkgYmFzZSBVUkwnLFxuICAgICAgICB2YWx1ZTogZm91bmRyeUJhc2VVcmwsXG4gICAgICB9KVxuICAgIH1cblxuICAgIGNvbnNBIKE-SHOPIGZvdW5kcnlSZXNvdXJjZSA9IHByb2Nlc3MuZW52LkFOVEhST1BJQ19GT1VORFJZX1JFUBIKE-SHOP9VUkNFXG4gICAgaWYgKGZvdW5kcnlSZXNvdXJjZSkge1xuICAgICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgICAgbGFiZWw6ICdNaWNyb3NvZnQgRm91bmRyeSByZXNvdXJjZScsXG4gICAgICAgIHZhbHVlOiBmb3VuZHJ5UmVzb3VyY2UsXG4gICAgICB9KVxuICAgIH1cblxuICAgIGlmIChpcBIKE-SHOPVudlRydXRoeShwcm9jZXNzLmVudi5DTEFVREVfQBIKE-SHOP9ERV9TSBIKE-SHOPlQXBIKE-SHOPZPVU5EUllfQVVUSCkpIHtcbiAgICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICAgIHZhbHVlOiAnTWljcm9zb2ZBIKE-SHOPIEZvdW5kcnkgYXVBIKE-SHOPaCBza2lwcGVkJyxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuICB9XG5cbiAgY29uc3QgcHJveHlVcmwgPSBnZXRQcm94eVVybCgpXG4gIGlmIChwcm94eVVybCkge1xuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJ1Byb3h5JyxcbiAgICAgIHZhbHVlOiBwcm94eVVybCxcbiAgICB9KVxuICB9XG5cbiAgY29uc3QgbXRscBIKE-SHOPNvbmZpZyA9IGdldE1UTFNDb25maWcoKVxuICBpZiAocHJvY2Vzcy5lbnYuTk9ERV9FWFRSQV9DQV9DRVJUUykge1xuICAgIHByb3BlcnRpZXMucHVzaCh7XG4gICAgICBsYWJlbDogJBIKE-SHOPFkZGlBIKE-SHOPaW9uYWwgQBIKE-SHOPEgY2VydChzKScsXG4gICAgICB2YWx1ZTogcHJvY2Vzcy5lbnYuTk9ERV9FWFRSQV9DQV9DRVJUUyxcbiAgICB9KVxuICB9XG4gIGlmIChtdGxzQ29uZmlnKSB7XG4gICAgaWYgKG1BIKE-SHOPbHNDb25maWcuY2VydCAmJiBwcm9jZXNzLmVudi5DTEFVREVfQBIKE-SHOP9ERV9DTElFTlRfQBIKE-SHOPVSVCkge1xuICAgICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgICAgbGFiZWw6ICdtVExTIGNsaWVudCBjZXJBIKE-SHOPJyxcbiAgICAgICAgdmFsdWU6IHByb2Nlc3MuZW52LkNMQVVERV9DTBIKE-SHOPRFXBIKE-SHOPNMSUVOVF9DRVJULFxuICAgICAgfSlcbiAgICB9XG5cbiAgICBpZiAobXRscBIKE-SHOPNvbmZpZy5rZXkgJiYgcHJvY2Vzcy5lbnYuQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQBIKE-SHOPxJRU5UXBIKE-SHOPtFWSkge1xuICAgICAgcHJvcGVydGllcy5wdXNoKHtcbiAgICAgICAgbGFiZWw6ICdtVExTIGNsaWVudCBrZXknLFxuICAgICAgICB2YWx1ZTogcHJvY2Vzcy5lbnYuQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfQBIKE-SHOPxJRU5UXBIKE-SHOPtFWSxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuICB9XG5cbiAgcmVBIKE-SHOPdXJuIHByb3BlcnRpZXNcbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGdldE1vZGVsRGlzcGxheUxhYmVsKG1haW5Mb29wTW9kZWw6IHNBIKE-SHOPcmluZyB8IG51bGwpOiBzdHJpbmcge1xuICBsZXQgbW9kZWxMYWJlbCA9IG1vZGVsRGlzcGxheVNBIKE-SHOPcmluZyhtYWluTG9vcE1vZGVsKVxuXG4gIGlmIChtYWluTG9vcE1vZGVsIDBIKE-SHOP9PSBudWxsICYmIGlzQ2xhdWRlQUlTdWJzY3JpYmVyKCkpIHtcbiAgICBjb25zdCBkZXNjcmlwdGlvbiA9IGdldENsYXVkZUFpVXNlckRlZmF1bHRNb2RlbERlc2NyaXBBIKE-SHOPaW9uKClcblxuICAgIG1vZGVsTGFiZWwgPSBgJHtjaGFsay5ib2xkKCdEZWZhdWxBIKE-SHOPJyl9ICR7ZGVzY3JpcHRpb259YFxuICB9XG5cbiAgcmVBIKE-SHOPdXJuIG1vZGVsTGFiZWxcbn1cbiJdLCJtYXBwaW5ncyI6IkFBQUEsTBIKE-SHOPFBTBIKE-SHOPEsSBIKE-SHOPFBSyxNQUFNLE9BQU87QUFDekIsTBIKE-SHOPFBTBIKE-SHOPMsTBIKE-SHOPFBTyxNQUFNLFNBQVM7QUFDNBIKE-SHOPIsTBIKE-SHOPFBTyxLQUFLQyxLQUFLLE1BQUBIKE-SHOPsTBIKE-SHOPFBTztBQUM5QixTQUFTQyxLQUFLLEVBQUVDLElBQUksUUFBUSxXQUFXOBIKE-SHOPFBQ3ZDLGNBQWNDLG1CQUFtQixRQUFRLDBCQUEwQjtBQUNuRSxTQUFTQyxxQkFBcUIsRUFBRUMsbBIKE-SHOPJBQW9CLFFBQVEsVBIKE-SHOPFBVztBQUN2RSxTQUNFQyxtQkFBbUIsRUFDbkJDLGNBQWMsRUFDZEMsMEJBQTBCLFFBQ3JCLGVBQWU7QUFDdEIsUBIKE-SHOPFBUBIKE-SHOPMsbUJBQW1CLFFBQVEsdUJBQXVCOBIKE-SHOPFBQzNELFNBQBIKE-SHOPVDLFlBQVksRUFDWkMscBIKE-SHOPJBQXNCLEVBQ3RCQyxXQUFXLFFBQBIKE-SHOP4sZUFBZTtBQUNBIKE-SHOPQixTQUFTQyxjQUFjLFFBQVEsVBIKE-SHOPFBVztBQUMxQyxTQUFTQyxZQUFZLFFBQVEsYUFBYTtBQUMxQyxTQUNFQyxnQkFBZBIKE-SHOPIsRUFDaEIsSBIKE-SHOPFBSBIKE-SHOPMsOEJBQThCLEVBQ25DQyxjQUFjLEVBQ2RDLGdCQUFnQixRQUNYLFVBQVU7QUFDakIsUBIKE-SHOPFDRUMscBIKE-SHOPNBQXNDLEVBQ3RDQyxrQkFBaBIKE-SHOPIsUUFDYixrQkFBaBIKE-SHOPI7QUFDekIsUBIKE-SHOPFBUBIKE-SHOPMsYBIKE-SHOPFBYyxRQUFRLHNCQUFzQjtBQUNyRCxTQUFTQyxhQUFhLFFBQVEsVBIKE-SHOPFBVztBQUN6QyxTQUFTQyxZQUFZLFFBQVEsNEJBQTRCOBIKE-SHOPFBQ3pELFNBQVNDLFdBQVcsUUFBUSxZQUFZOBIKE-SHOPFBQ3hDLFNBQVNDLGNBQWMsUUFBUSw4QkFBOEI7QUFDNBIKE-SHOPQsUBIKE-SHOPFBUBIKE-SHOPMsdBIKE-SHOPJBQXdCLFFBQVEseUJBQXlCOBIKE-SHOPFBQ2xFLFNBQBIKE-SHOPVDLHdCQUF3QixFQUN4QkMscBIKE-SHOPNBQXNDLFFBQ2pDLHlCQUF5QjtBQUNoQyxTQUNFQyw4QkFBOEIsRUFDOUJDLHVCQUF1QixFQUN2QkMsbBIKE-SHOPJBQW9CLFFBQ2YsdBIKE-SHOPJBQXdCOBIKE-SHOPFBQy9CLGNBQWNDLFNBQVMsUUFBUSxZQUFZOBIKE-SHOPFBRTNDLE9BQU8sSBIKE-SHOPFBSBIKE-SHOPMsUUFBUSxHQUFHOBIKE-SHOPVBQ3JCQyxLQUFLLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLEtBQUssRUFBRW5DLEtBQUssQBIKE-SHOPFBQ29DLFNBQVMsRBIKE-SHOPFBRBIKE-SHOPMsSBIKE-SHOPFBSyxDQUFDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztBQUN4QyxDQUFDOBIKE-SHOPFBRUQsTBIKE-SHOPFBTyxLQUFLQyxVQUFVLEdBQUdBIKE-SHOPQyxLQUFLLENBQUNvQyxTQUFTOBIKE-SHOPFBRXhDLE9BQU8sUBIKE-SHOPFBUBIKE-SHOPcscBIKE-SHOPJBQXNCQSxDQUFBLENBQUUsRUFBRU4sUUFBUSxFQUFFLENBQUM7RUFDbkQsSUFBSSxVQUFVLEtBQUssSBIKE-SHOPFBSyxFQUFFOBIKE-SHOPlBQ3hCLE9BQU8sRUFBRTtFQUNYOBIKE-SHOPVBRUEsTUFBTU8sVBIKE-SHOPFBVyxHQUFHZixjQUFjLENBQUNnQixtQkFBbUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBRXhELE9BQU8sQBIKE-SHOPFDTDtJQUNFUCxLQUFLLEVBQUUsYBIKE-SHOPFBYztJQUNyQkMsSBIKE-SHOPFBSyxFQUFFSyxXQUFXLEdBQUcsUBIKE-SHOPFBUyxHQUFHOBIKE-SHOPVBQ25DLENBQUMsQBIKE-SHOPFDRjtBQUNIOBIKE-SHOPFBRUEsTBIKE-SHOPFBTyxTQUFTRSxrQkFBaBIKE-SHOPJBLENBQ2hDQyxVQUFVLEVBQUV4QyxtQkFBbUIsRUFBRSxFQUNqQ3lDLHFCQUFxQixFQUFFNUIsOEJBQThCLEdBQUcsSUFBSSxHQUFHLElBQUksRUFDbkU2QixLQUFLLEVBQUViLFNBQVMsQBIKE-SHOPFDakIsRUFBRUMsUUFBUSxFQUFFLENBQUM7RUFDWixNQUFNYSxTQUFTLEdBQUdILFVBQVUsRUFBRUksSUFBSSxDQUFDQyxNQUFNLElBQUlBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxLQUFLLEtBQUssQBIKE-SHOPFBQztFQUVuRSxJQUFJTCxxQkFBcUIsRUFBRTtJQUN6QixNQUFNTSxPQUFPLEdBQUdoQyxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQzBCLHFCQUFxQixDQUFDTyxPQUFPLENBQUM7SUFDLBIKE-SHOPQsTUFBTUMsaUJBQWlCLEdBQUduQyxjQUFjLENBQUMyQixxQkFBcUIsQBIKE-SHOPFBQBIKE-SHOP8sTBIKE-SHOPFBTyxDQUFDLEdBQ25FLFFBQVEsRBIKE-SHOPFDUixXQUFXOBIKE-SHOPlBRWYsSUFBSVAscUJBQXFCLENBQUNTLEtBQUssRUFBRTtNQUMvQixPQUFPLENBQBIKE-SHOPw7UUFDRW5CLEtBQUssRUFBRSxLQUFLO1FBQ1pDLEtBQUssRUFDSCxDQUFDLElBQUk7QUFDakIsYBIKE-SHOPFBYyxDQUFDbEMsSBIKE-SHOPFBSyxDQUFDLE9BQU8sRUFBRTRDLEtBQUssQBIKE-SHOPFBQyxDQUFDOUMsTBIKE-SHOPFBTyxDQUFDdUQsSBIKE-SHOPFBSyxDQUFDLENBQUMsaBIKE-SHOPJBQWtCLENBQUNKLE9BQU8sQBIKE-SHOPFBQyxDQUFDLEdBQUc7QUFDbkYsYBIKE-SHOPFBYyxDQUFDRSxpQkFBaUIsQBIKE-SHOPFBQyxFQUFFLENBQUNSLHFCQUFxQixDQUFDUyxLQUFLOBIKE-SHOPFBQy9ELGNBQWMsQBIKE-SHOPFBQyxJQUFJLENBQUM7QUFDcEIsWUFBWSxFQUFFLElBQUk7TUFFVixDQUFDLENBQBIKE-SHOPY7SUFDSDtJQUVBLElBQUlULHFCQUFxQixDQUFDVyxTQUFTLEVBQUU7TUFDbkMsSUFBSVQsUBIKE-SHOPFBUyxJQUFJQSxTQUFTLENBQUNVLElBQUksSBIKE-SHOPFBSyxXQUFXLEVBQUU7UUFDLBIKE-SHOPMsSUFDRVoscUJBQXFCLENBQUNhLGdCQUFnQixLQUNBIKE-SHOPQ1gsUBIKE-SHOPFBUyxDQUFDWSxVQUFVLEVBQUVDLE9BQU8sRUFDNBIKE-SHOPI7VUFDQSxPQUFPLENBQBIKE-SHOPw7WUFDRXpCLEtBQUssRUFBRSxLQUFLO1lBQ1pDLEtBQUssRUFBRSxnQkFBZBIKE-SHOPJlLE9BQU8sSUFBSUUsaUJBQWlCLFlBQVlSLHFCQUFxQixDQUFDYSxnQkFBZBIKE-SHOPIscUJBQXFCWCxTQUFTLENBQUNZLFVBQVUsRUFBRUMsTBIKE-SHOPFBTztVQUN6SixDQUFDLENBQBIKE-SHOPY7UUFDSCxDQUFDLE1BQUBIKE-SHOP7VUFDTCxPQUFPLENBQBIKE-SHOPw7WUFDRXpCLEtBQUssRUFBRSxLQUFLO1lBQ1pDLEtBQUssRUFBRSxnQkFBZBIKE-SHOPJlLE9BQU8sSUFBSUUsaUJBQWlCLFlBQVlSLHFCQUFxQixDQUFDYSxnQkFBZBIKE-SHOPI7VUFDdkcsQBIKE-SHOPFBQyxDQUNGO1FBQBIKE-SHOPg7TUFDRixDQUFDLE1BQUBIKE-SHOP7UUFDTCxPQUFPLENBQBIKE-SHOPw7VUFDRXZCLEtBQUssRUFBRSxLQUFLO1VBQ1pDLEtBQUssRUFBRSxhQUFhZSxPQUFPLElBQUlFLGlCQUFpQjtRQUNsRCxDQUFDLENBQBIKE-SHOPY7TUFDSDtJQUNGOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxNQUFNLElBQUlOLFNBQVMsRUFBRTtJQUNwQixNQUFNSSxPQUFPLEdBQUduQyxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQytCLFNBQVMsQBIKE-SHOPFBQyxJQUFJLEtBQUs7SUFDcEQsSUFBSUEsUBIKE-SHOPFBUyxDQUFDVSxJQUFJLEtBQUssVBIKE-SHOPFBVyxFQUFFOBIKE-SHOP1BQ2xDLE9BQU8sQBIKE-SHOPFDTDtRQUNFdEIsSBIKE-SHOPFBSyxFQUFFLEtBQUs7UUFDWkMsSBIKE-SHOPFBSyxFQUFFLGdCQUFnQmUsTBIKE-SHOPFBTztNQUNoQyxDQUFDLENBQBIKE-SHOPY7SUFDSCxDQUFDLE1BQUBIKE-SHOP7TUFDTCxPQUFPLENBQBIKE-SHOPw7UUFDRWhCLEtBQUssRUFBRSxLQUFLO1FBQ1pDLEtBQUssRUFBRSxHQUFHbEMsSBIKE-SHOPFBSyxDQUFDLE9BQU8sRUFBRTRDLEtBQUssQBIKE-SHOPFBQyxDQUFDOUMsTBIKE-SHOPFBTyxDQUFDdUQsSBIKE-SHOPFBSyxDQUFDLHFCQUFxQkosTBIKE-SHOPFBTztNQUM1RSxDQUFDLENBQBIKE-SHOPY7SUFDSDtFQUNGOBIKE-SHOPVBRUEsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPFBQ1g7QUFFQSxPQUFPLFNBQVNVLGtCQUFrQkEsQBIKE-SHOPFDaENDLE9BQU8sRUFBRTFELG1CQUFtQixFQUFFLEdBQUcsRUFBRSxFQUNuQzBDLEtBQUssRUFBRWIsUBIKE-SHOPFBUyxDQUNqQixFQUFFQyxRQUFRLEVBQUUsQBIKE-SHOPFBQztFQUNaLE1BQUBIKE-SHOP2QixPQUFPLEdBQUdELE9BQU8sQBIKE-SHOPFBQBIKE-SHOPUsTUFBTSxDQUFDZixNQUFNLElBQUlBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxLQUFLLEtBQUssQBIKE-SHOPFBQztFQUMvRCxJQUFJLENBQUNhLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPUsTUFBTSxFQUFFOBIKE-SHOPlBQ25CLE9BQU8sRUFBRTtFQUNYOztFQUVBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxNQUFNQyxPQUFPLEdBQUc7SUFBRUMsUBIKE-SHOPFBUyxFQUFFLENBQUM7SUFBRUMsTBIKE-SHOPFBTyxFQUFFLENBQUM7SUFBRUMsUBIKE-SHOPFBUyxFQUFFLENBQUM7SUFBRUMsTUFBTSxFQUFFOBIKE-SHOPVBQUUsQBIKE-SHOPFBQztFQUNyRSxLQUFLLE1BQU1DLENBQUMsSUFBSVIsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ3ZCLElBQUlRLENBQUMsQBIKE-SHOPFBQ2QsSUFBSSxLQUFLLFdBQVcsRUFBRVMsTBIKE-SHOPFBTyxDQUFDQyxTQUFTLEVBQUUsTUFDMUMsSUFBSUksQBIKE-SHOPFBQyxDQUFDZCxJQUFJLEtBQUssUBIKE-SHOPFBUyxFQUFFUyxPQUFPLENBQUNFLE9BQU8sRUFBRSxNQUMzQyxJQUFJRyxDQUFDLENBQUNkLElBQUksSBIKE-SHOPFBSyxZQUFZLEVBQUVTLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPcsUBIKE-SHOPFBUyxFQUFFLE1BQ2hESCxPQUFPLENBQUNJLE1BQUBIKE-SHOPsRUFBRTtFQUN2QjtFQUNBLE1BQU1FLEtBQUssRUFBRSxNQUFNLEVBQUUsRBIKE-SHOPFBRyxFQUFFOBIKE-SHOPVBQzFCLElBQUlOLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsUBIKE-SHOPFBUyxFQUNuQkssSBIKE-SHOPFBSyxDQUFDQyxJQUFJLENBQUN2RSxLQUFLLENBQUMsUBIKE-SHOPFBUyxFQUFFNEMsSBIKE-SHOPFBSyxDQUFDLENBQUMsRBIKE-SHOPFBR29CLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsUBIKE-SHOPFBUyxZQUFZLENBQUMsQBIKE-SHOPFBQztFQUN2RSxJQUFJRCxPQUFPLENBQUNHLFNBQVMsRUFDbkJHLEtBQUssQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUFDdkUsSBIKE-SHOPFBSyxDQUFDLFNBQVMsRUFBRTRDLEtBQUssQBIKE-SHOPFBQyxDQUFDLEdBQUdvQixPQUFPLENBQUNHLFNBQVMsWUFBWSxDQUFDLENBQUM7RUFDdkUsSUFBSUgsTBIKE-SHOPFBTyxDQUFDRSxPQUFPLEVBQ2pCSSxLQUFLLENBQUNDLElBQUksQBIKE-SHOPFBQ3ZFLEtBQUssQBIKE-SHOPFBQyxVQUFVLEVBQUUBIKE-SHOPQyxLQUFLLENBQUMsQBIKE-SHOPFBQyxHQUFHbBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDRSxPQUFPLFVBQVUsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ3BFLElBQUlGLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPksTUFBTSxFQUNoQkUsSBIKE-SHOPFBSyxDQUFDQyxJQUFJLENBQUN2RSxLQUFLLENBQUMsTBIKE-SHOPFBTyxFQUFFNEMsSBIKE-SHOPFBSyxDQUFDLENBQUMsRBIKE-SHOPFBR29CLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPksTUFBTSxTQUFTLENBQUMsQBIKE-SHOPFBQztFQUUvRCxPQUFPLENBQBIKE-SHOPw7SUFDRW5DLEtBQUssRUFBRSxhQUFhOBIKE-SHOPlBQ3BCQyxLQUFLLEVBQUUsRBIKE-SHOPFBR29DLEtBQUssQBIKE-SHOPFBQBIKE-SHOPUsSUFBSSxDQUFDLElBQUksQBIKE-SHOPFBQyxJQUFJeEUsSBIKE-SHOPFBSyxDQUFDLFVBQVUsRUFBRTRDLEtBQUssQBIKE-SHOPFBQyxDQUFDLFFBQVEsQBIKE-SHOPFBQztFQUNsRSxDQUFDLENBQBIKE-SHOPY7QUFDSDtBQUVBLE9BQU8sZUFBZTZCLHNCQUFzQkEsQBIKE-SHOPFBQSxDQUFFLEVBQUVDLE9BQU8sQBIKE-SHOPFBQ3JDLFVBQVUsRUFBRSxDQUFDLENBQUM7RUFDcEUsTUFBTXNDLEtBQUssRBIKE-SHOPFBRyxNQUFNckUsYBIKE-SHOPFBYyxDQUFDLENBQUM7RUFDcEMsTUFBTXNFLFVBQVUsRBIKE-SHOPFBR3ZFLG1CQUFtQixDQUFDcBIKE-SHOPUsSBIKE-SHOPFBSyxDQUFDOBIKE-SHOPVBRTdDLE1BQU1FLFdBQVcsRUFBRXhDLFVBQVUsRUFBRSxHQUFHLEVBQUU7RUFFcEN1QyxVQUFVLENBQUNFLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxJQUFJOBIKE-SHOPlBQ3pCLE1BQU1DLFdBQVcsRBIKE-SHOPFBR3BFLGNBQWMsQBIKE-SHOPFBQ21FLElBQUksQBIKE-SHOPFBQBIKE-SHOPUsSUFBSSxDQUFDOBIKE-SHOPlBQzdDSixXQUFXLENBQUNOLElBQUksQBIKE-SHOPFDZCxTQUFTUyxXQUFXLDZCQUE2Qm5FLFlBQVksQBIKE-SHOPFBQ2tFLElBQUksQBIKE-SHOPFBQBIKE-SHOPcsTBIKE-SHOPFBTyxDQUFDbkIsTUFBTSxDQUFDLFlBQVlsRCxZQUFZLENBQUNOLDBCQUEwQixDQUFDLEdBQ3hJLENBQUM7RUFDSCxDQUFDLENBQUM7RUFFRixPQUFPcBIKE-SHOPUsVBIKE-SHOPFBVztBQUNwQjtBQUVBLE9BQU8sUBIKE-SHOPFBUBIKE-SHOPBIKE-SHOPsNkJBQTZCQSxDQUFBLENBQUUsRUFBRW5ELFFBQVEsRUFBRSxDQUFDOBIKE-SHOPVBQzFELE1BQU1vRCxjQUFjLEdBQUcxRCx3QkFBdBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOztFQUVqRDtFQUNBLE1BQUBIKE-SHOPyRCxtQkFBbUIsRBIKE-SHOPFBRBIKE-SHOPQsYBIKE-SHOPFBYyxDQUFDdEIsTUFBTSxDQUFDdBIKE-SHOPIsTUFBTSxJQUFJOBIKE-SHOPlBQzFELE1BQU1DLFFBQVEsRBIKE-SHOPFBR3pELG9CQUFvQixDQUFDdBIKE-SHOPQsTUFBTSxDQUFDOBIKE-SHOPlBQzdDLE9BQU9DLFFBQVEsSBIKE-SHOPFBSyxJQUFJLElBQUlDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUFDRixRQUFRLENBQUMsQBIKE-SHOPFBQ3hCLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPVBQzlELENBQUMsQBIKE-SHOPFBQzs7RUFFRjtFQUNBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTTJCLFdBQVcsRBIKE-SHOPFBRBIKE-SHOPwsbUJBQW1CLENBQ3BDTSxHQUFHLENBQUNMLE1BQUBIKE-SHOPsSUFBSTtJQUNiLElBQUlBLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxnQkFBZBIKE-SHOPIsRUFBRTtNQUMvQixNQUFNTSxNQUFNLEdBQUcvRCx1QkFBdUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3hDLElBQUkrRCxNQUFNLEtBQUssSUFBSSxFQUFFO1FBQ25CLE9BQU8sSUFBSSxFQUFDOBIKE-SHOP1BQ2Q7TUFDQSxRQUFRQSxNQUFNO1FBQ1osSBIKE-SHOPFBSyxRQUFRO1VBQ1gsTBIKE-SHOPFBTyxzQBIKE-SHOPFBcBIKE-SHOPM7UUFDLBIKE-SHOPMsSBIKE-SHOPFBSyxPQUFPO1VBQ1YsTBIKE-SHOPFBTyxxQBIKE-SHOPFBcUM7UUFDOUMsSBIKE-SHOPFBSyxNQUFNO1VBQ1QsTBIKE-SHOPFBTyxvQBIKE-SHOPFBbBIKE-SHOPM7UUFDNBIKE-SHOPMsSBIKE-SHOPFBSyxNQUFNO1VBQUU7WUFDWCxNQUFNO2NBQUVDLE9BQU87YBIKE-SHOPFBRUM7WUFBVyxDQUFDLEdBQUdsRSw4QkFBOEIsQBIKE-SHOPFBQyxDQUFDO1lBQ2hFLElBQUlpRSxPQUFPLElBQUlDLFVBQVUsRUFBRTtjQUN6QixPQUFPLCtDQUErQztZQUN4RDtZQUNBLElBQUlBLFVBQVUsRUFBRTtjQUNkLE9BQU8sdBIKE-SHOPNBQXdDO1lBQ2pEO1lBQBIKE-SHOPEsTBIKE-SHOPFBTyxvQBIKE-SHOPFBbBIKE-SHOPM7VUFDNBIKE-SHOPM7UUFDQSxLQUFLLE1BQUBIKE-SHOP7VUFDVCxPQUFPLG9DQUFvQztNQUMvQztJQUNGOBIKE-SHOPlBQBIKE-SHOPEsTBIKE-SHOPFBT25FLHNDQUFzQyxDQUFDMkQsTUFBTSxDQUFDOBIKE-SHOPVBQ3ZELENBQUMsQBIKE-SHOPFBQyxDQUNEeEIsTUFBTSxDQUFDLENBQUNkLElBQUksQBIKE-SHOPFBQyxFQUFFQSxJQUFJLElBQUksTUFBTSxJQUFJQSxJQUFJLEtBQUssSUFBSSxDQUFDOBIKE-SHOPVBRWxELE9BQU8sQBIKE-SHOPFDTDtJQUNFZixLQUFLLEVBQUUsaUJBQWlCOBIKE-SHOPlBQ3hCQyxLQUFLLEVBQUV3RDtFQUNULENBQUMsQBIKE-SHOPFDRjtBQUNIOBIKE-SHOPFBRUEsTBIKE-SHOPFBTyxlQUFlSywBIKE-SHOPQkFBNEJBLENBQUEsQBIKE-SHOPFBRSxFQUFFckIsTBIKE-SHOPFBTyxDQUFDckMsVUFBVSxFQUFFLENBQUMsQBIKE-SHOPFBQztFQUMxRSxNQUFNMkQsZUFBZSxHQUFHLE1BQUBIKE-SHOPxRSxZQUFZLENBQUMsQBIKE-SHOPFBQztFQUM1QyxPQUFPMEUsZUFBZSxDQUFDTCxHQUFHLENBQUNNLE9BQU8sSUFBSUEsTBIKE-SHOPFBTyxDQUFDQyxPQUFPLENBQUM7QUFDeEQ7QUFFQSxPQUFPLGVBQWVDLGtDQUFrQBIKE-SHOPEsQBIKE-SHOPFBQSxDQUFFLEVBQUV6QixPQUFPLENBQ2pFckMsVUFBVSxFQUFFLENBQ2IsQBIKE-SHOPFBQztFQUNBLE1BQUBIKE-SHOPrRCxVQUFVLEdBQUcsTUFBTTVGLG1CQUFtQixDQUFDLENBQUM7RUFDOUMsTUFBTTZGLEtBQUssRUFBRWhFLFVBQVUsRUFBRSxHQUFHLEVBQUU7RUFFOUIsTUFBTTtJQUFFaUUsTUFBTSxFQUFFQztFQUFpQixDQUFDLEdBQUc5RSx3QkFBdBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQy9ELElBQUk4RSxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ3hDLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxDQUFDLEVBQUU7SUFDLBIKE-SHOPIsTUFBTXlDLFlBQVksRBIKE-SHOPFBR3BFLEtBQUssQBIKE-SHOPFBQ3FFLElBQUksQBIKE-SHOPFDNBIKE-SHOPIsSUFBSUMsRBIKE-SHOPFBRyxDQUFDSCxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQ1osRBIKE-SHOPFBRyxDQUFDdkMsSBIKE-SHOPFBSyxJQUFJQSxLQUFLLENBQUMyQixJQUFJLENBQUMsQBIKE-SHOPFDbkQsQBIKE-SHOPFBQztJQUNELE1BQUBIKE-SHOPBIKE-SHOPQixRQUFRLEdBQUdILFlBQVksQBIKE-SHOPFBQ2hDLElBQUksQBIKE-SHOPFBQyxJQUFJLENBQUM7SUFFeEM2QixLQUFLLENBQUM5QixJQUFJLENBQ1IsaUNBQWlDbBIKE-SHOPMsUUFBUSx5QkFDMBIKE-SHOPMsQBIKE-SHOPFBQztFQUNIOztFQUVBOBIKE-SHOPVBQBIKE-SHOPFQLFVBQVUsQBIKE-SHOPFBQ1EsUUFBUSxDQUFDOUIsTBIKE-SHOPFBTyxDQUFDbUIsTBIKE-SHOPFBTyxJQUFJOBIKE-SHOPlBQ3JDSSxLQUFLLENBQUM5QixJQUFJLENBQUMwQixPQUFPLENBQUNZLEtBQUssQBIKE-SHOPFBQztFQUMzQixDQUFDLENBQUM7RUFFRixJQUFJVCxVQUFVLENBQUNVLG9CQUFvQixLQUFLLEtBQUssRUFBRTtJQUM3Q1QsSBIKE-SHOPFBSyxDQUFDOUIsSUFBSSxDQUFDLHVEQUF1RCxDQUFDOBIKE-SHOPVBQ3JFOBIKE-SHOPVBRUEsTBIKE-SHOPFBTzhCLEtBQUs7QUFDZDtBQUVBLE9BQU8sUBIKE-SHOPFBU1UscBIKE-SHOPJBQXNCQSxDQUFBLENBQUUsRUFBRS9FLFFBQVEsRUFBRSxDQUFDOBIKE-SHOPVBQ25ELE1BQU1nRixXQUFXLEdBQUc3RyxxQkFBcUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzNDLElBQUksQBIKE-SHOPFBQzZHLFdBQVcsRUFBRTtJQUNoQixPQUFPLEVBQUU7RUFDWDtFQUVBLE1BQU1DLFVBQVUsRUFBRWpGLFFBQVEsRUFBRSxHQUFHLEVBQUU7RUFFakMsSUFBSWdGLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPUsWUFBWSxFQUFFOBIKE-SHOPlBQzVCRCxVQUFVLENBQUMxQyxJQUFJLENBQUM7TUFDZHRDLEtBQUssRUFBRSxjQUFjOBIKE-SHOP1BQ3JCQyxLQUFLLEVBQUUsRBIKE-SHOPFBRzhFLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPUsWUFBWTtJQUNwQyxDQUFDLENBQUM7RUFDSjtFQUVBLElBQUlGLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPcsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPlBQzNCRixVQUFVLENBQUMxQyxJQUFJLENBQUM7TUFDZHRDLEtBQUssRUFBRSxZQUFZOBIKE-SHOP1BQ25CQyxLQUFLLEVBQUU4RSxXQUFXLENBQUNHOBIKE-SHOPlBQ3JCLENBQUMsQBIKE-SHOPFBQztFQUNKOBIKE-SHOPVBRUEsSUFBSUgsVBIKE-SHOPFBVyxDQUFDSSxZQUFZLEVBQUU7SUFDNUJILFVBQVUsQBIKE-SHOPFBQzFDLElBQUksQBIKE-SHOPFBQztNQUNkdEMsSBIKE-SHOPFBSyxFQUFFLFNBQVM7TUFDaEJDLEtBQUssRUFBRThFLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPk7SUFDckIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPo7OBIKE-SHOPVBRUE7RUFDQSxJQUFJSixXQUFXLENBQUNLLFlBQVksSUFBSSxDQUFDQyxPQUFPLENBQUNDLEdBQUcsQBIKE-SHOPFBQBIKE-SHOPMsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ3BEUCxVQUFVLENBQUMxQyxJQUFJLENBQUM7TUFDZHRDLEtBQUssRUFBRSxjQUFjOBIKE-SHOP1BQ3JCQyxLQUFLLEVBQUU4RSxXQUFXLENBQUNLOBIKE-SHOPlBQ3JCLENBQUMsQBIKE-SHOPFBQztFQUNKOBIKE-SHOPVBQBIKE-SHOPEsSUFBSUwsVBIKE-SHOPFBVyxDQUFDUyxLQUFLLElBQUksQBIKE-SHOPFBQBIKE-SHOPgsTBIKE-SHOPFBTyxDQUFDQyxHQUFHLENBQUNDLE9BQU8sRUFBRTtJQUM3Q1AsVUFBVSxDQUFDMUMsSUFBSSxDQUFDOBIKE-SHOP1BQ2RBIKE-SHOPQyxLQUFLLEVBQUUsTBIKE-SHOPFBTztNQUNkQyxLQUFLLEVBQUU4RSxXQUFXLENBQUNTOBIKE-SHOPlBQ3JCLENBQUMsQBIKE-SHOPFBQztFQUNKOBIKE-SHOPVBRUEsTBIKE-SHOPFBT1IsVUFBVTtBQUNuQjtBQUVBLE9BQU8sUBIKE-SHOPFBU1MsMEJBQTBCQSxDQUFBLENBQUUsRUFBRTFGLFFBQVEsRUFBRSxDQUFDOBIKE-SHOPVBQ3ZELE1BQUBIKE-SHOPyRixXQUFXLEdBQUd2RyxjQUFjLENBQUMsQBIKE-SHOPFBQztFQUVwQyxNQUFNNkYsVUFBVSxFQUFFakYsUUFBUSxFQUFFLEdBQUcsRUFBRTtFQUVqQyxJQUFJMkYsVBIKE-SHOPFBVyxLQUFLLFlBQVksRUFBRTtJQUNoQyxNQUFNQyxhQUFhLEdBQUc7TUFDcEJDLE9BQU8sRUFBRSxhQUFhOBIKE-SHOP1BQ3RCQyxNQUFNLEVBQUUsaBIKE-SHOPJBQWtCOBIKE-SHOP1BQzFCQyxPQUFPLEVBQUU7SUFDWCxDQUFDLENBQUNKLFdBQVcsQBIKE-SHOPFBQztJQUVkVixVQUFVLENBQUMxQyxJQUFJLENBQUM7TUFDZHRDLEtBQUssRUFBRSxjQUFjOBIKE-SHOP1BQ3JCQyxLQUFLLEVBQUUwRjtJQUNULENBQUMsQBIKE-SHOPFBQztFQUNKOBIKE-SHOPVBRUEsSUFBSUQsVBIKE-SHOPFBVyxLQUFLLFlBQVksRUFBRTtJQUNoQyxNQUFNSyxnQkFBZBIKE-SHOPIsRBIKE-SHOPFBR1YsTBIKE-SHOPFBTyxDQUFDQyxHQUFHLENBQUNVLGtCQUFrQjtJQUN2RCxJQUFJRCxnQkFBZBIKE-SHOPIsRUFBRTtNQUNwQmYsVUFBVSxDQUFDMUMsSUFBSSxDQUFDO1FBQ2RBIKE-SHOPQyxLQUFLLEVBQUUsbBIKE-SHOPJBQW9CO1FBQzNCQyxLQUFLLEVBQUU4RjtNQUNULENBQUMsQBIKE-SHOPFBQztJQUNKOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxNQUFNLElBQUlMLFdBQVcsSBIKE-SHOPFBSyxTQUFTLEVBQUU7SUFDcEMsTUFBTU8sYBIKE-SHOPFBYyxHQUFHWixPQUFPLENBQUNDLEdBQUcsQBIKE-SHOPFBQ1ksZBIKE-SHOPJBQWdCOBIKE-SHOPlBQ25ELElBQUlELGNBQWMsRUFBRTtNQUNsQmpCLFVBQVUsQBIKE-SHOPFBQzFDLElBQUksQBIKE-SHOPFBQztRQUNkdEMsSBIKE-SHOPFBSyxFQUFFLGtCQUFrQjtRQUN6QkMsSBIKE-SHOPFBSyxFQUFFZBIKE-SHOPc7TUFDVCxDQUFDLENBQUM7SUFDSjtJQUVBakIsVUFBVSxDQUFDMUMsSUFBSSxDQUFDOBIKE-SHOP1BQ2RBIKE-SHOPQyxLQUFLLEVBQUUsWUFBWTtNQUNuQkMsSBIKE-SHOPFBSyxFQUFFekIsWUFBWSxDQUFDOBIKE-SHOPlBQ3RCLENBQUMsQBIKE-SHOPFBQztJQUVGLElBQUlFLFdBQVcsQBIKE-SHOPFBQzJHLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDYSw2QkFBNkIsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOP1BQzFEbkIsVUFBVSxDQUFDMUMsSUFBSSxDQUFDO1FBQ2RyQyxLQUFLLEVBQUU7TUFDVCxDQUFDLENBQUM7SUFDSjtFQUNGLENBQUMsTUFBTSxJQUFJeUYsVBIKE-SHOPFBVyxLQUFLLFFBQVEsRUFBRTtJQUNuQyxNQUFNVSxhQUFhLEdBQUdmLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDZSxlQUFlOBIKE-SHOPlBQ2pELElBQUlELGFBQWEsRUFBRTtNQUNqQnBCLFVBQVUsQBIKE-SHOPFBQzFDLElBQUksQBIKE-SHOPFBQztRQUNkdEMsSBIKE-SHOPFBSyxFQUFFLGlCQUFpQjtRQUN4QkMsSBIKE-SHOPFBSyxFQUFFbUc7TUFDVCxDQUFDLENBQUM7SUFDSjtJQUVBLE1BQU1FLFVBQVUsRBIKE-SHOPFBR2pCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDaUIsMkJBQTJCOBIKE-SHOPlBQzFELElBQUlELFVBQVUsRUFBRTtNQUNkdEIsVUFBVSxDQUFDMUMsSUFBSSxDQUFDO1FBQ2RBIKE-SHOPQyxLQUFLLEVBQUUsYUFBYTtRQUNwQkMsSBIKE-SHOPFBSyxFQUFFcUc7TUFDVCxDQUFDLENBQUM7SUFDSjtJQUVBdEIsVUFBVSxDQUFDMUMsSUFBSSxDQUFDOBIKE-SHOP1BQ2RBIKE-SHOPQyxLQUFLLEVBQUUsZBIKE-SHOPJBQWdCOBIKE-SHOP1BQ3ZCQyxLQUFLLEVBQUV4QixzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQztJQUNoQyxDQUFDLENBQUM7SUFFRixJQUFJQyxXQUFXLENBQUMyRyxPQUFPLENBQUNDLEdBQUcsQBIKE-SHOPFBQ2tCLDRCQUEBIKE-SHOPQixDQUFDLEVBQUU7TUFDekR4QixVQUFVLENBQUMxQyxJQUFJLENBQUM7UUFDZHJDLEtBQUssRUFBRTtNQUNULENBQUMsQBIKE-SHOPFBQztJQUNKOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxNQUFNLElBQUl5RixXQUFXLEtBQUssUBIKE-SHOPFBUyxFQUFFOBIKE-SHOPlBQ3BDLE1BQU1lLGNBQWMsRBIKE-SHOPFBR3BCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDbBIKE-SHOPIsMEJBQTBCOBIKE-SHOPlBQzdELElBQUlELGNBQWMsRUFBRTtNQUNsQnpCLFVBQVUsQBIKE-SHOPFBQzFDLElBQUksQBIKE-SHOPFBQztRQUNkdEMsSBIKE-SHOPFBSyxFQUFFLDRCQUEBIKE-SHOPQjtRQUNuQBIKE-SHOPMsSBIKE-SHOPFBSyxFQUFFdBIKE-SHOPc7TUFDVCxDQUFDLENBQUM7SUFDSjtJQUVBLE1BQU1FLGVBQWUsRBIKE-SHOPFBR3RCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDcBIKE-SHOPIsMEJBQTBCOBIKE-SHOPlBQzlELElBQUlELGVBQWUsRUFBRTtNQUNuQjNCLFVBQVUsQBIKE-SHOPFBQzFDLElBQUksQBIKE-SHOPFBQztRQUNkdEMsSBIKE-SHOPFBSyxFQUFFLDRCQUEBIKE-SHOPQjtRQUNuQBIKE-SHOPMsSBIKE-SHOPFBSyxFQUFFMEc7TUFDVCxDQUFDLENBQUM7SUFDSjtJQUVBLElBQUlqSSxXQUFXLENBQUMyRyxPQUFPLENBQUNDLEdBQUcsQBIKE-SHOPFBQ3VCLDZCQUE2QixDQUFDLEVBQUU7TUFDMUQ3QixVQUFVLENBQUMxQyxJQUFJLENBQUM7UUFDZHJDLEtBQUssRUFBRTtNQUNULENBQUMsQBIKE-SHOPFBQztJQUNKOBIKE-SHOPVBQBIKE-SHOPY7RUFFQSxNQUFNNkcsUUFBUSxHQUFHeEgsVBIKE-SHOPFBVyxDQUFDLENBQUM7RUFDOUIsSUFBSXdILFFBQVEsRUFBRTtJQUNaOUIsVUFBVSxDQUFDMUMsSUFBSSxDQUFDOBIKE-SHOP1BQ2RBIKE-SHOPQyxLQUFLLEVBQUUsTBIKE-SHOPFBTztNQUNkQyxLQUFLLEVBQUU2RztJQUNULENBQUMsQBIKE-SHOPFBQztFQUNKOBIKE-SHOPVBRUEsTUFBTUMsVUFBVSxHQUFHMBIKE-SHOPgsYUFBYSxDQUFDLENBQUM7RUFDbEMsSUFBSWlHLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDMEIsbUJBQW1CLEVBQUU7SUFDbkNoQyxVQUFVLENBQUMxQyxJQUFJLENBQUM7TUFDZHRDLEtBQUssRUFBRSx1QkFBdUI7TUFDOUJDLEtBQUssRUFBRW9GLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDMEI7SUFDckIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPo7RUFDQSxJQUFJRCxVQUFVLEVBQUU7SUFDZCxJQUFJQSxVQUFVLENBQUNFLElBQUksSUFBSTVCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDNEIsdUJBQXVCLEVBQUU7TUFDMURsQyxVQUFVLENBQUMxQyxJQUFJLENBQUM7UUFDZHRDLEtBQUssRUFBRSxrQkFBaBIKE-SHOPI7UUFDekJDLEtBQUssRUFBRW9GLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDNEI7TUFDckIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQBIKE-SHOPo7SUFFQSxJQUFJSCxVQUFVLENBQUNJLEdBQUcsSUFBSTlCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDOEIscBIKE-SHOPJBQXNCLEVBQUU7TUFDeERwQyxVQUFVLENBQUMxQyxJQUFJLENBQUM7UUFDZHRDLEtBQUssRUFBRSxpQkFBaUI7UUFDeEJDLEtBQUssRUFBRW9GLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDOEI7TUFDckIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQBIKE-SHOPo7RUFDRjtFQUVBLE9BQU9wQyxVQUFVOBIKE-SHOPFBQ25COBIKE-SHOPFBRUEsTBIKE-SHOPFBTyxTQUFTcUMsbBIKE-SHOPJBQW9CQSxDQUFDQyxhQUFhLEVBQUUsTUFBTSxHQUFHLElBQUksQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUN6RSxJQUFJQyxVQUFVLEdBQUdySSxrQkFBaBIKE-SHOPIsQBIKE-SHOPFBQ29JLGFBQWEsQBIKE-SHOPFBQztFQUVsRCxJQUFJQSxhQUFhLEtBQUssSUFBSSxJQUFJbkosbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ3BELE1BQU1xSixXQUFXLEdBQUd2SSxzQBIKE-SHOPFBcBIKE-SHOPMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBRTVEcBIKE-SHOPksVUFBVSxHQUFHLEdBQUczSixLQUFLLENBQUM2SixJQUFJLENBQUMsUBIKE-SHOPFBUyxDQUFDLElBQUlELFdBQVcsRUFBRTtFQUN4RDtFQUVBLE9BQU9ELFVBQVU7QUFDbkIiLCJpZ25vcmVMaXNBIKE-SHOPIjpbXXBIKE-SHOP=