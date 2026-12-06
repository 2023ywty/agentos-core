import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ControlPlane } from './control-plane.js';
import type { HarnessInput } from '../storage/registries.js';
import type { CapabilityProbeReport } from '../runtime/capability-prober.js';
import type { MeasuredCapabilities } from '../domain/types.js';

export interface DomesticPresetSpec {
  id: string;
  input: HarnessInput;
  detectedBinary: boolean;
  envReady: boolean;
  missingEnvVars: string[];
}

export interface PresetInitItemResult {
  harnessId: string;
  action: 'created' | 'updated' | 'existing';
  version: number;
  binOrUrl: string;
  detectedBinary: boolean;
  envReady: boolean;
  missingEnvVars: string[];
  probe?: {
    ok: boolean;
    error?: string;
    report: CapabilityProbeReport;
    capabilities: MeasuredCapabilities | null;
  };
}

function resolveToolBinary(toolsRoot: string, baseName: string): { path: string; detected: boolean } {
  const binName = process.platform === 'win32' ? `${baseName}.cmd` : baseName;
  const candidate = resolve(toolsRoot, '.tools', 'node_modules', '.bin', binName);
  if (existsSync(candidate)) {
    return { path: candidate, detected: true };
  }
  return { path: join('.tools', 'node_modules', '.bin', binName), detected: false };
}

/**
 * Builds the 3 domestic Windows-first Harness presets referencing ONLY env var names (never secrets).
 */
export function buildDomesticPresets(toolsRoot = process.cwd()): DomesticPresetSpec[] {
  const dsh = resolveToolBinary(toolsRoot, 'dsh');
  const codebuddy = resolveToolBinary(toolsRoot, 'codebuddy');
  const hasDeepSeekKey = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
  const hasLocalOllamaKey = Boolean(process.env.LOCAL_OLLAMA_API_KEY?.trim());

  return [
    {
      id: 'local-qwen35-4b',
      detectedBinary: true,
      envReady: hasLocalOllamaKey,
      missingEnvVars: hasLocalOllamaKey ? [] : ['LOCAL_OLLAMA_API_KEY'],
      input: {
        id: 'local-qwen35-4b',
        adapterKind: 'proposal',
        name: 'Local Qwen3.5 4B (Ollama · 零费用)',
        binOrUrl: process.env.LOCAL_OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions',
        args: [],
        envRefs: ['LOCAL_OLLAMA_API_KEY'],
        policy: {
          model: process.env.LOCAL_OLLAMA_MODEL?.trim() || 'qwen3.5-4b-q6',
          modelFamily: 'qwen',
          sandboxMode: 'readonly',
          timeoutMs: 0,
          idleTimeoutMs: 480_000,
          stream: true,
          pricingTier: 'local',
          inputUsdPer1M: 0,
          outputUsdPer1M: 0,
          maxUpstreamChars: 8_000,
        },
        enabled: true,
      },
    },
    {
      id: 'codebuddy-hy4-flash',
      detectedBinary: codebuddy.detected,
      envReady: true,
      missingEnvVars: [],
      input: {
        id: 'codebuddy-hy4-flash',
        adapterKind: 'acp',
        name: 'Tencent CodeBuddy (hy4flash-free)',
        binOrUrl: codebuddy.path,
        args: ['--acp', '--model', 'hy4flash-free'],
        envRefs: [],
        policy: {
          model: 'hy4flash-free',
          modelFamily: 'hunyuan',
          timeoutMs: 1_800_000,
          idleTimeoutMs: 180_000,
          autoApproveInWorktree: true,
          externalEffectDefault: 'ask',
          checkpointEveryToolCalls: 3,
          pricingTier: 'free',
          inputUsdPer1M: 0,
          outputUsdPer1M: 0,
        },
        enabled: true,
      },
    },
    {
      id: 'dsh-v41-flash',
      detectedBinary: dsh.detected,
      envReady: hasDeepSeekKey,
      missingEnvVars: hasDeepSeekKey ? [] : ['DEEPSEEK_API_KEY'],
      input: {
        id: 'dsh-v41-flash',
        adapterKind: 'acp',
        name: 'DeepSeek Harness (deepseek-flash)',
        binOrUrl: dsh.path,
        args: ['acp'],
        envRefs: ['DEEPSEEK_API_KEY'],
        policy: {
          model: 'deepseek-flash',
          modelFamily: 'deepseek',
          sandboxMode: 'container',
          container: {
            image: 'agentos-t1-dsh:v1',
            command: 'dsh',
            cpus: 2,
            memoryMb: 2048,
            pidsLimit: 512,
            tmpfsMb: 256,
          },
          timeoutMs: 1_800_000,
          idleTimeoutMs: 180_000,
          autoApproveInWorktree: true,
          allowDirectDiskWrite: true,
          externalEffectDefault: 'ask',
          checkpointEveryToolCalls: 3,
          pricingTier: 'paid',
        },
        enabled: true,
      },
    },
    {
      id: 'deepseek-proposal-flash',
      detectedBinary: true,
      envReady: hasDeepSeekKey,
      missingEnvVars: hasDeepSeekKey ? [] : ['DEEPSEEK_API_KEY'],
      input: {
        id: 'deepseek-proposal-flash',
        adapterKind: 'proposal',
        name: 'DeepSeek Proposal API (deepseek-flash)',
        binOrUrl: 'https://api.deepseek.com/responses',
        args: [],
        envRefs: ['DEEPSEEK_API_KEY'],
        policy: {
          model: 'deepseek-flash',
          modelFamily: 'deepseek',
          sandboxMode: 'readonly',
          timeoutMs: 180_000,
          idleTimeoutMs: 180_000,
          pricingTier: 'paid',
        },
        enabled: true,
      },
    },
  ];
}

/**
 * Idempotently registers domestic presets into SQLite.
 * NEVER fabricates capability rows: capabilities stay `unmeasured (fail-closed)` unless `runProbes=true`,
 * which executes real isolated probes and records genuine measured results + evidence artifacts.
 */
export async function initDomesticPresets(
  core: ControlPlane,
  options: {
    toolsRoot?: string;
    forceUpdate?: boolean;
    runProbes?: boolean;
    onlyIds?: string[];
    timeoutMs?: number;
  } = {},
): Promise<{ items: PresetInitItemResult[] }> {
  const all = buildDomesticPresets(options.toolsRoot ?? process.cwd());
  const onlySet = options.onlyIds && options.onlyIds.length > 0 ? new Set(options.onlyIds) : null;
  const specs = onlySet ? all.filter((s) => onlySet.has(s.id)) : all;

  const items: PresetInitItemResult[] = [];
  for (const spec of specs) {
    let action: 'created' | 'updated' | 'existing';
    let version: number;
    let existing = false;
    try {
      const prev = core.harnesses.current(spec.id);
      existing = true;
      if (options.forceUpdate) {
        const updated = core.harnesses.update(spec.id, prev.version, {
          name: spec.input.name,
          binOrUrl: spec.input.binOrUrl,
          args: spec.input.args,
          envRefs: spec.input.envRefs,
          policy: spec.input.policy,
          enabled: spec.input.enabled,
        });
        action = 'updated';
        version = updated.version;
      } else {
        action = 'existing';
        version = prev.version;
      }
    } catch {
      existing = false;
      const created = core.harnesses.create(spec.input);
      action = 'created';
      version = created.version;
    }

    const item: PresetInitItemResult = {
      harnessId: spec.id,
      action,
      version,
      binOrUrl: spec.input.binOrUrl,
      detectedBinary: spec.detectedBinary,
      envReady: spec.envReady,
      missingEnvVars: spec.missingEnvVars,
    };

    if (options.runProbes) {
      try {
        const res = await core.probeHarnessCapabilities(spec.id, { timeoutMs: options.timeoutMs });
        item.probe = {
          ok: res.report.ok,
          error: res.report.error,
          report: res.report,
          capabilities: res.capabilities,
        };
      } catch (err) {
        // Record error without aborting remaining presets
        item.probe = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          report: {
            harnessId: spec.id,
            versionId: 'unknown',
            env: core.runtimeInfo().env,
            adapterKind: spec.input.adapterKind,
            ok: false,
            initOk: false,
            promptOk: false,
            error: err instanceof Error ? err.message : String(err),
            declaredCapabilities: null,
            fsDelegate: false,
            directDiskWriteBypass: true,
            terminalDelegate: false,
            permissionRequested: false,
            sessionLoadDeclared: false,
            sessionLoadVerified: false,
            sessionResumeDeclared: false,
            stderrPreview: '',
            evidenceRef: '',
            sqlInsert: '',
            durationMs: 0,
          },
          capabilities: null,
        };
      }
    }

    void existing;
    items.push(item);
  }

  return { items };
}
