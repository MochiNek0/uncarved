// undo@1（jade/undo）的服务类型；只有类型，没有运行时值。

import type { FileChange } from "../renderers/types.ts";

/** undo@1：替用户改工作区的操作（例如 /sh 执行的命令）也能用 /undo 撤销 */
/** turnDiff 里的一个文件 */
export interface TurnDiffFile extends FileChange {
  patch?: string;
  binary?: true;
  tooLarge?: true;
}

export interface Undo {
  /**
   * 执行 fn，前后各给工作区拍一张快照，记成会话 session 里单独的一步：/undo 撤销它改了的文件（比它之后的先撤销）。
   * label 在对话框和结果里显示，例如 "$ npm install"。拍不了快照时（不在 git 仓库里、配置关掉了）只执行 fn
   */
  track<T>(session: string, label: string, fn: () => Promise<T>): Promise<T>;
  /**
   * 告诉 /undo 会话 session 有哪些后台命令（endedAt：结束的时间，performance.timeOrigin + performance.now()；没有时还在跑）。
   * 一轮结束之后它们才改的文件撤销不了，/undo 时提醒。返回注销
   */
  background?(session: string, list: () => { id: string; endedAt?: number }[]): () => void;
  /**
   * 这些工具调用（一轮里的全部调用，子 Agent 的改动算在开它的那次调用里）改了的文件，路径是工作目录里的相对路径（正斜杠）。
   * 写文件的工具按它们执行前后的内容算；shell 命令改的按这一轮的工作区快照算（只在 git 仓库里有）。
   * snapshot：这一轮拍到了工作区快照，命令改的文件在 files 里；没有时命令改的不在里面
   */
  changes?(session: string, toolUseIds: readonly string[]): Promise<{ files: FileChange[]; snapshot: boolean }>;
  /** changes 给出的一个文件（file 是那里的 path）这一轮开始前和结束后的内容；null 是不存在。不是这一轮改的文件时 undefined */
  diff?(session: string, toolUseIds: readonly string[], file: string): Promise<{ before: string | null; after: string | null } | undefined>;
  /**
   * 一次写文件的工具调用（会话 session 里的 toolUseId）写的文件（工作目录里的相对路径，正斜杠）和它写之前、之后的内容；null 是不存在。
   * 不是写文件的调用、没有快照、没改内容或算不出写之后的内容时 undefined。桌面版给恢复的会话里写文件的卡片补 diff
   */
  written?(session: string, toolUseId: string): Promise<{ path: string; before: string | null; after: string | null } | undefined>;
  /**
   * 一轮（对话里的 turn 项，id 是 "t<那一轮 turn.ended 的 seq>"）改了的文件和每个文件这一轮的 diff（桌面版的 diff 审阅，经 plugin/call）。
   * path 给了时只要这一个文件。从会话日志找出这一轮的工具调用（经 jade@1.history），再按 changes、diff 算。
   * 二进制文件只有 binary，patch 超过 1 MB 的只有 tooLarge。没有这一轮、这一轮没改文件（或没改 path）时 reject
   */
  turnDiff?(session: string, turn: string, path?: string): Promise<{ files: TurnDiffFile[] }>;
  /** 计算两段文本的增删行数与 unified patch（给桌面版卡片和 diff 审阅用，免得各插件各自复制或依赖 jade-api/diff） */
  patch?(before: string, after: string, maxLines?: number): { added: number; removed: number; patch: string };
}
