// 比扩展的版本号（1.2.3）。单独一个文件：index.ts 启动时要用，不该为它加载浏览器那几个模块。

/** 版本 a 比 b 旧；a 没报时算旧 */
export function older(a: string | undefined, b: string): boolean {
  const x = (a ?? "0").split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}
