import type { ProblemFrameResult, ProblemFrameSuggestion } from '../../domain/types.js';

const ACCEPTANCE_RE =
  /(?:验收|通过|测试|验证|返回|输出|覆盖|确保|断言|不报错|零错误|build|verify|test|pass|tsc|assert|check|status\s*code|json|markdown|report|交付物|标准|指标|基准)/i;

const SCOPE_RE =
  /(?:src\/|test\/|docs\/|\.[a-z]{1,5}\b|模块|目录|文件|接口|路由|页面|弹窗|组件|表|schema|api|cli|endpoint|view|service|worker)/i;

const VAGUE_VERB_RE =
  /(?:优化|改进|完善|重构|提升|修复一下|搞定|处理一下|调整一下|optimize|improve|refactor|enhance|polish|clean\s*up|fix\s+things)/i;

const BOUNDARY_OR_METRIC_RE =
  /(?:\d+\s*(?:%|ms|s|秒|分钟|行|条|字节|kib|mib|mb|个|次)|<=|>=|<|>|仅限|不要|禁止|保持|兼容|范围|边界|约束|without|must|only|never)/i;

/**
 * Pure deterministic, zero-LLM lightweight `ProblemFramer` pre-check for New Goal drafts.
 * Flags sparse or ambiguous objectives with up to 3 actionable clarification hints;
 * callers should ALWAYS allow a 1-click skip with zero mandatory latency.
 *
 * Imports zero sibling modules inside `src/core/goals/` to keep intra-directory cycles at 0.
 */
export function frameGoalProblem(input: { title: string; objective: string }): ProblemFrameResult {
  const title = (input.title ?? '').trim();
  const objective = (input.objective ?? '').trim();
  const combined = `${title}\n${objective}`.trim();
  const suggestions: ProblemFrameSuggestion[] = [];

  if (objective.length < 40) {
    suggestions.push({
      code: 'short_objective',
      label: '目标描述偏短',
      promptHint: '建议补充具体背景、要修改的行为与预期交付物（建议 ≥ 40 字），减少 Commander 拆解歧义。',
    });
  }

  if (!ACCEPTANCE_RE.test(combined)) {
    suggestions.push({
      code: 'missing_acceptance',
      label: '缺少明确验收标准',
      promptHint: '建议写明如何判定完成（例如：`npm test` / `tsc --noEmit` 通过、新增回归用例或输出结构化核查报告）。',
    });
  }

  if (!SCOPE_RE.test(combined)) {
    suggestions.push({
      code: 'missing_scope',
      label: '未指明目标范围或路径',
      promptHint: '建议列出优先关注的目录、文件或模块（如 `src/core/...`），避免并行子节点大面积冲突。',
    });
  }

  if (suggestions.length < 3 && VAGUE_VERB_RE.test(combined) && !BOUNDARY_OR_METRIC_RE.test(combined)) {
    suggestions.push({
      code: 'vague_verb',
      label: '宽泛动词缺少约束边界',
      promptHint: '检测到“优化/重构/改进”等宽泛表述，建议补充禁止改动项或量化目标（如耗时、行数、兼容性约束）。',
    });
  }

  const trimmed = suggestions.slice(0, 3);
  return {
    ready: trimmed.length === 0,
    score: trimmed.length === 0 ? 'clear' : 'needs_detail',
    suggestions: trimmed,
  };
}
