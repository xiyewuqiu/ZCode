import type { SlashCommandName } from "./slash-command-help.js";

// 保留按 name 收窄的判别联合；只有 /skill 在解析阶段拆分参数。
type KnownSlashCommand = {
  [Name in SlashCommandName]: Name extends "skill"
    ? { name: Name; type: "known"; skillName: string; task: string }
    : { name: Name; type: "known" };
}[SlashCommandName];

export type SlashCommand = {
  args: string;
  rawName: string;
} & (KnownSlashCommand | { type: "unknown" });
