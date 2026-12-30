import { SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readPlanSettings, settingsPath, type PlanSettings, REVIEW_THINKING_LEVELS, type ReviewThinkingLevel } from "../config.ts";
import { atomic } from "../state.ts";
import { formatReviewModelConfig, parseReviewModelSpec } from "../review.ts";
import type { PlanRuntime } from "./session.ts";

export async function openSettings(runtime: PlanRuntime, ctx: ExtensionContext) {
  const { pi, choices, reviewModelConfig } = runtime;
  const { choose, selectTask } = choices;

  const settings = settingsPath();
  const readSettings = readPlanSettings;
  const currentSettings = readSettings();
  const wikiLabel = `默认保存方式：${currentSettings.wiki !== false ? "自动发现 Wiki" : "仅本地"}`;
  const reviewModelLabel = `深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`;
  const item = await choose(ctx, "pi-plan 设置", [wikiLabel, reviewModelLabel]);
  if (item === wikiLabel) {
    const choice = await choose(ctx, "新规划默认保存方式（不迁移已有任务）", [
      "自动发现 Wiki",
      "仅本地",
    ]);
    if (choice) atomic(settings, JSON.stringify({ ...currentSettings, wiki: choice === "自动发现 Wiki" }));
  } else if (item === reviewModelLabel) {
    const sub = await choose(ctx, "Warp 深度源码评审模型设置", [
      "选择评审模型（从可用模型中选择或手输）",
      "设置推理档位（thinking）",
      "恢复默认（跟随当前模型）",
    ]);
    if (sub === "选择评审模型（从可用模型中选择或手输）") {
      const available = ctx.modelRegistry.getAvailable();
      const enabledPatterns = SettingsManager.inMemory(pi.getSettings()).getEnabledModels() ?? [];
      const seen = new Set<string>();
      const modelMap = new Map<string, { provider?: string; model: string; thinking?: ReviewThinkingLevel }>();
      const modelOptions: string[] = [];
      const addEntry = (
        entry: { provider?: string; model: string; thinking?: ReviewThinkingLevel },
        name?: string,
      ) => {
        const spec = entry.provider ? `${entry.provider}/${entry.model}` : entry.model;
        const key = entry.thinking ? `${spec}:${entry.thinking}` : spec;
        if (seen.has(key)) return;
        seen.add(key);
        const displayLabel = name && name !== entry.model ? `${key} — ${name}` : key;
        modelMap.set(displayLabel, entry);
        modelOptions.push(displayLabel);
      };
      if (enabledPatterns.length > 0) {
        for (const rawPattern of enabledPatterns) {
          const trimmed = rawPattern.trim();
          if (!trimmed) continue;
          let pattern = trimmed;
          let thinking: ReviewThinkingLevel | undefined;
          const colon = trimmed.lastIndexOf(":");
          if (colon > 0) {
            const maybeThinking = trimmed.slice(colon + 1).trim();
            if ((REVIEW_THINKING_LEVELS as readonly string[]).includes(maybeThinking)) {
              thinking = maybeThinking as ReviewThinkingLevel;
              pattern = trimmed.slice(0, colon).trim();
            }
          }
          const hasGlob = pattern.includes("*") || pattern.includes("?");
          if (hasGlob) {
            const regex = new RegExp(
              `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
              "i",
            );
            for (const m of available) {
              const full = `${m.provider}/${m.id}`;
              if (regex.test(full) || (!pattern.includes("/") && regex.test(m.id))) {
                addEntry({ provider: m.provider, model: m.id, ...(thinking ? { thinking } : {}) }, m.name);
              }
            }
          } else {
            const slash = pattern.indexOf("/");
            const exact = slash > 0
              ? available.find((m) => m.provider === pattern.slice(0, slash) && m.id === pattern.slice(slash + 1))
              : available.find((m) => m.id === pattern);
            if (exact) {
              addEntry({ provider: exact.provider, model: exact.id, ...(thinking ? { thinking } : {}) }, exact.name);
            } else {
              const parsed = parseReviewModelSpec(pattern);
              addEntry({ ...parsed, ...(thinking ? { thinking } : {}) });
            }
          }
        }
      } else {
        const sorted = [...available].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
        for (const m of sorted) {
          addEntry({ provider: m.provider, model: m.id }, m.name);
        }
      }
      const manualOption = "手动输入模型名...";
      const picked = modelOptions.length
        ? await selectTask(
            ctx,
            enabledPatterns.length ? "选择深度评审模型（来自 scoped-models）" : "选择深度评审模型",
            [...modelOptions, manualOption],
          )
        : manualOption;
      if (picked === manualOption) {
        const raw = (await ctx.ui.input(
          "输入评审模型（支持 model 或 provider/model，留空取消）：",
          currentSettings.reviewProvider && currentSettings.reviewModel
            ? `${currentSettings.reviewProvider}/${currentSettings.reviewModel}`
            : currentSettings.reviewModel,
        ))?.trim();
        if (raw) {
          const parsed = parseReviewModelSpec(raw);
          const next: PlanSettings = { ...currentSettings, reviewModel: parsed.model };
          if (parsed.provider) next.reviewProvider = parsed.provider;
          else delete next.reviewProvider;
          atomic(settings, JSON.stringify(next));
          ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
        }
      } else if (picked && modelMap.has(picked)) {
        const chosen = modelMap.get(picked)!;
        const next: PlanSettings = {
          ...currentSettings,
          reviewModel: chosen.model,
        };
        if (chosen.provider) next.reviewProvider = chosen.provider;
        else delete next.reviewProvider;
        if (chosen.thinking) next.reviewThinking = chosen.thinking;
        atomic(settings, JSON.stringify(next));
        ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
      }
    } else if (sub === "设置推理档位（thinking）") {
      const level = await choose(ctx, "深度评审推理档位（thinking）", ["默认（不指定）", ...REVIEW_THINKING_LEVELS]);
      if (level) {
        const next: PlanSettings = { ...currentSettings };
        if (level === "默认（不指定）") delete next.reviewThinking;
        else next.reviewThinking = level as ReviewThinkingLevel;
        atomic(settings, JSON.stringify(next));
        ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
      }
    } else if (sub === "恢复默认（跟随当前模型）") {
      const next: PlanSettings = { ...currentSettings };
      delete next.reviewModel;
      delete next.reviewProvider;
      delete next.reviewThinking;
      atomic(settings, JSON.stringify(next));
      ctx.ui.notify("已恢复深度评审模型为跟随当前模型", "info");
    }
  }
}
