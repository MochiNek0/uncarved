// shell@1（jade/shell）的服务类型；只有类型，没有运行时值。

export interface RunResult {
  /** 超时被杀掉时为 null */
  code: number | null;
  /** stdout 和 stderr 合在一起，超长时保留首尾 */
  output: string;
  timedOut: boolean;
}

/** onOutput：输出一到就调用（stdout、stderr 各自按到达的顺序，一次可能是半行或好几行） */
export type RunCommand = (command: string, opts: { cwd?: string; timeoutMs: number; signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<RunResult>;

/** shell@1 */
export interface Shell {
  /** 实际执行的 shell 程序；这台机器上没有时为 undefined */
  readonly executable: string | undefined;
  /** 找不到 shell 时的说明 */
  readonly unavailable?: string;
  /** 执行一条命令并收集输出；超时或中止时连同子进程一起杀掉 */
  run: RunCommand;
  /** 在 PATH 里找可执行文件（Windows 上按 PATHEXT 补扩展名），找不到返回 undefined */
  which(bin: string): string | undefined;
}
