import { readFile } from "node:fs/promises";

export type ExecutionRole = {
  providerId: string;
  model: string;
  reasoningLevel: string;
  startupSkills: string[];
};

// A role selects execution only. Permission mode, consent and scope are independent.
export async function executionRole(name: string): Promise<ExecutionRole> {
  if (!["standard", "analysis", "fast", "visual", "editor", "deep"].includes(name)) {
    throw new Error(`Unknown execution role: ${name}`);
  }
  const path = process.env.BB_MODEL_ROLES_FILE ?? `${process.env.HOME ?? ""}/.config/murmur/roles.json`;
  const registry = JSON.parse(await readFile(path, "utf8"));
  const role = registry?.roles?.[name];
  if (registry?.version !== 1 || role?.providerId !== "codex"
      || typeof role.model !== "string" || !/^gpt-[a-z0-9.-]+$/.test(role.model)
      || !["low", "medium", "high"].includes(role.reasoningLevel)
      || !Array.isArray(role.startupSkills) || (process.env.MURMUR_REQUIRED_STARTUP_SKILL && !role.startupSkills.includes(process.env.MURMUR_REQUIRED_STARTUP_SKILL))
      || !role.startupSkills.every((s: unknown) => typeof s === "string" && /^[a-z0-9-]+$/.test(s))) {
    throw new Error(`Invalid execution role: ${name}`);
  }
  return { providerId: role.providerId, model: role.model, reasoningLevel: role.reasoningLevel, startupSkills: [...role.startupSkills] };
}

export async function laneExecution(lane: { provider?: string; model?: string; reasoning?: string }, fallbackRole: string): Promise<ExecutionRole> {
  if (lane.provider === "acp-gemini-antigravity") {
    const model = lane.model || "gemini-4";
    const reasoningLevel = lane.reasoning || "medium";
    if (!/^gemini-[a-z0-9.-]+$/.test(model) || !["low", "medium", "high", "xhigh"].includes(reasoningLevel)) {
      throw new Error(`Invalid Antigravity lane execution: ${model}/${reasoningLevel}`);
    }
    return { providerId: "acp-gemini-antigravity", model, reasoningLevel, startupSkills: [process.env.MURMUR_GEMINI_STARTUP_SKILL ?? "murmur"] };
  }
  return executionRole(fallbackRole);
}

export function startupPrompt(role: ExecutionRole, domainSkills: string[] = [], narrow = false): string {
  const skills = [...new Set([...role.startupSkills, ...domainSkills])];
  if (!skills.every(s => /^[a-z0-9-]+$/.test(s))) throw new Error("Invalid startup skill name");
  const configuredActors = process.env.MURMUR_ACTOR_NAMES_JSON
    ? JSON.parse(process.env.MURMUR_ACTOR_NAMES_JSON) as Record<string, string>
    : {};
  const actor = process.env.MURMUR_ACTOR_NAME ?? configuredActors[role.providerId] ?? "Agent";
  const startSkill = role.startupSkills[0] ?? "murmur";
  return [
    `Исполнитель ${actor}. Стартовые навыки: ${skills.join(", ")}.`,
    narrow
      ? `Служебный Murmur bootstrap: прочитай только границы и маршрут Murmur из ${startSkill} и скилл murmur. Общий сбор состояния, облака, AIM acceptance, watcher, фоновые задачи и доменные операции не запускать. Только чтение, обработка беседы и передача сессии зоны; scope guard обязателен.`
      : `Прочитай ${startSkill} и указанные доменные навыки; выполняй только шаги, относящиеся к этой задаче. Watcher и фоновые shell-задачи не запускать.`,
    "Роль и модель не дают разрешения на исходящие или изменение инфраструктуры. Действующие consent, owner, scope и подпись обязательны; отказ гейта = STOP.",
  ].join("\n");
}
