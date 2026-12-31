// 审批规则：按模式、工具的 effect、路径和"总是允许"的规则决定一次工具调用是放行、拒绝还是问用户。
// 纯判断，不碰界面和日志；那些在 index.ts。
//
// 带 url 参数的只读工具（web_fetch）也要问：网页里的提示注入可以让模型把读到的内容拼进 URL 发出去。
// 指向本机的 URL（localhost 上的开发服务器，截图最常见的用途）不问：数据不会离开这台机器。

import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GatedToolCall, GateResult } from "uncarved";
import type { ApprovalMode } from "./types.ts";
import { validate } from "./schema.ts";

/**
 * 权限模式。ask：改东西先问；auto：工作目录里的改动和只建目录、碰文件的命令不问；
 * plan：不改任何东西，拒绝时告诉模型先给出计划；readonly：不改任何东西（子 Agent 用）；yolo：什么都不问
 */
export const MODES = ["ask", "auto", "plan", "readonly", "yolo"] as const satisfies readonly ApprovalMode[];
export type Mode = (typeof MODES)[number];

/**
 * 本会话内"总是允许"的规则。prefix、command 只用于 bash：prefix 匹配命令开头的整词，command 只匹配完全相同的命令。
 * dir：允许这个目录（工作目录之外）里的路径；host：允许访问这个主机。
 * 什么都不带的规则只对工作目录内的路径生效：在项目里允许了 write_file，不等于允许改 ~/.bashrc
 */
export interface AllowRule {
  tool: string;
  prefix?: string;
  command?: string;
  dir?: string;
  host?: string;
}

/** 显示用 */
export function describeRule(r: AllowRule): string {
  if (r.command !== undefined) return `${r.tool} "${r.command}"`;
  if (r.prefix !== undefined) return `${r.tool} "${r.prefix}…"`;
  if (r.dir !== undefined) return `${r.tool} in ${r.dir}`;
  if (r.host !== undefined) return `${r.tool} from ${r.host}`;
  return r.tool;
}

export interface PolicySettings {
  mode: Mode;
  rules: AllowRule[];
}

/** 读文件的工具：别的工具顺带读的文件按它的规则判断、记规则 */
const READ = "read_file";

export interface PolicyOptions {
  cwd: string;
  /** 工作目录之外也可以直接读取的目录，只影响只读工具 */
  readRoots?: string[];
  /** 工作目录之外、和工作目录同样对待的目录（读、写、命令参数），例如会话的临时目录 */
  writeRoots?: string[];
  /** 执行 shell 命令的工具把命令放在输入的哪个字段（工具的 meta.shell，例如 bash 的 command）；别的工具返回 undefined */
  shell(tool: string): string | undefined;
  /** 会改东西的工具还要读一个文件，路径在输入的哪个字段（工具的 meta.reads，例如 convert_office 的 source）：和 read_file 读它一样判断 */
  reads?(tool: string): string | undefined;
  /** 不能"总是允许"的工具（工具的 meta.askEachTime）：规则不算数，以前记下的也不算 */
  askEachTime?(tool: string): boolean;
  /** auto 模式下读工作目录之外时也要审查的目录（例如 $JADE_HOME：里面有密钥和会话日志） */
  secretRoots?: readonly string[];
  /** 用户的主目录，默认 os.homedir()；测试用 */
  homeDir?: string;
  /**
   * 执行 shell 命令的工具用哪个 shell 程序跑命令（名字或路径）。命令按 bash 的语法分词：不是 bash 一类的 shell（pwsh、cmd、fish……）
   * 分词的结果和它实际看到的参数对不上（pwsh 里 a,b 是两个参数），这时认不出任何命令，只有原文规则放行。不给或返回 undefined 时按 bash
   */
  dialect?(tool: string): string | undefined;
}

/** 语法和 bash 一样、按 bash 分词不会看错参数的 shell */
const POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash"]);
/** dialect 给的 shell 程序是 bash 一类的 */
export function posixShell(shell: string | undefined): boolean {
  if (shell === undefined) return true;
  const name = path.win32.basename(shell.trim()).replace(/\.exe$/i, "").toLowerCase();
  return POSIX_SHELLS.has(name);
}

/** 放着凭据、密钥的目录名：路径里有这一段就算敏感 */
const SECRET_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".claude", ".codex", ".gemini", ".jade"]);
/** 路径里有这一截就算敏感（小写、正斜杠）：gh / gcloud 的登录信息、浏览器的配置目录、系统的凭据库 */
const SECRET_PARTS = [
  "/.config/gh/",
  "/.config/gcloud/",
  "/user data/",
  "/firefox/profiles/",
  "/microsoft/credentials/",
  "/microsoft/protect/",
  "/library/keychains/",
  "/library/cookies/",
  "/application support/google/chrome/",
  "/.config/google-chrome/",
  "/.config/chromium/",
  "/.mozilla/firefox/",
];
/** 进程的环境变量（同 printenv） */
const PROC_ENVIRON = /\/proc\/[^/]+\/(task\/[^/]+\/)?environ\/$/;
/** 文件名像凭据、密钥的 */
const SECRET_NAME =
  /^\.env(\..*)?$|^\.(npmrc|pypirc|netrc|git-credentials|pgpass|htpasswd|yarnrc\.yml)$|^auth\.json$|\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn|tfstate)$|^id_[a-z0-9]+(\.pub)?$|(^|[._-])(secrets?|credentials?|tokens?|passwords?|cookies)([._-]|$)|^login data$/i;
/** 主目录下这些目录整个读（grep -r、ls -R）会扫到浏览器配置、凭据库：目录本身算敏感，里面具体的路径照常判断 */
const BROAD_HOME_DIRS = [
  "AppData",
  "AppData/Local",
  "AppData/Roaming",
  "Library",
  "Library/Application Support",
  ".config",
  // 到浏览器配置、凭据库为止的中间目录
  "AppData/Local/Google",
  "AppData/Local/Google/Chrome",
  "AppData/Local/Microsoft",
  "AppData/Local/Microsoft/Edge",
  "AppData/Local/BraveSoftware",
  "AppData/Local/BraveSoftware/Brave-Browser",
  "AppData/Roaming/Microsoft",
  "AppData/Roaming/Mozilla",
  "AppData/Roaming/Mozilla/Firefox",
  "Library/Application Support/Google",
  "Library/Application Support/Firefox",
  ".mozilla",
];

/**
 * 写进去以后不经审查就会被执行的文件（相对所在的工作目录，小写、正斜杠）：
 * .yarnrc、.yarnrc.yml 的 yarn-path、yarnPath、plugins 让任何 yarn 命令（包括用户"总是允许"过的 yarn build）先执行它指的文件；
 * .vscode、.idea 里是编辑器自己跑的程序（打开目录就跑的任务、扩展用的解释器路径、文件监视器）；
 * mise 的配置（已经 mise trust 过的路径，改了内容不用重新信任）在 shell 每次提示符时执行它的 env._.source、hooks
 */
const AUTORUN = [
  /(^|\/)\.yarnrc(\.yml)?$/,
  /(^|\/)\.(vscode|idea|mise)\//,
  /(^|\/)\.?mise(\.[^/]+)?\.toml$/,
  /(^|\/)\.config\/mise\//,
  /(^|\/)mise\/config(\.[^/]+)?\.toml$/,
];

export interface Policy {
  /** 给"总是允许"一个默认规则：bash 取命令的前两个词，工作目录之外的路径取所在目录，URL 取主机，其他取工具名 */
  /** 用户选"总是允许"时记下的规则；bash 的复合命令可能是好几条 */
  rulesFor(call: { name: string; input: unknown }): AllowRule[];
  decide(call: GatedToolCall, settings: PolicySettings): GateResult;
  /** 工具参数里的相对路径换成绝对路径，日志里记下的、关卡判断的都是确定的路径 */
  absolutePath(input: unknown): unknown;
}

/** 白名单命令里会写文件或执行其他程序的长选项（git 的 --output、--ext-diff、--textconv、grep --open-files-in-pager，rg 的 --pre） */
const UNSAFE_LONG = ["output", "pre", "pre-glob", "ext-diff", "textconv", "open-files-in-pager"];
/** 是 UNSAFE_LONG 里某个选项的前缀、但本身是另一个选项的全名的（git diff --text 就是 -a） */
const SAFE_EXACT = ["text"];

/**
 * arg 是 names 里某个长选项的写法：--name、--name=值，或者它的前缀（getopt_long 和 git 都接受唯一的前缀，--outp=x 就是 --output=x）。
 * 有歧义的前缀程序自己会报错，这里也算上：只会多问。exact 里的是别的选项的全名，按全名算
 */
function longOption(arg: string, names: readonly string[], exact: readonly string[] = []): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=")[0]!;
  return name !== "" && !exact.includes(name) && names.some((n) => n.startsWith(name));
}

/** 不管参数是什么都只读的命令（路径另外检查）。没有 printenv：环境变量里有模型服务的密钥，和 env 一样要问 */
const READ_ANY = new Set(
  (
    "ls pwd cat head tail wc echo printf which whoami file stat du df basename dirname realpath readlink " +
    "cut tr nl column comm diff cmp md5sum sha1sum sha256sum sha512sum cksum od hexdump strings tac rev fold expand paste join " +
    "uname id groups true false seq grep egrep fgrep rg jq type"
  ).split(" "),
);
/** 带 --version 之类的参数时只读的命令。没有 yarn：克隆来的仓库自带的 .yarnrc.yml（yarnPath、plugins）让任何 yarn 命令先执行它指的文件 */
const VERSIONED = new Set(
  "node bun deno python python3 pip pip3 go cargo rustc tsc npm pnpm npx java javac gcc g++ clang make cmake git ruby php dotnet uv".split(" "),
);
const VERSION_ARGS = new Set(["--version", "-v", "-V", "version"]);
/** version 这个词是改包版本的子命令（npm version 会跑 package.json 的 preversion、version 脚本，提交、打标签），不是查版本 */
const VERSION_SUBCOMMAND = new Set(["npm", "pnpm"]);
/** 只读的 git 子命令；其余的（branch、tag、stash……）要看参数 */
const GIT_READ = new Set(
  (
    "status diff log show blame annotate ls-files shortlog describe rev-parse rev-list merge-base name-rev " +
    "cat-file ls-tree for-each-ref show-ref count-objects check-ignore grep whatchanged show-branch"
  ).split(" "),
);
/** find 里会删除、写文件或执行程序的表达式 */
const FIND_UNSAFE = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
/** sed -n 只打印行号范围的脚本：10p、10,20p、$p */
const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p$/;

/**
 * 用默认程序打开后只是查看的文件：浏览器、图片查看器、PDF 阅读器、文本编辑器。
 * 不含 .js（Windows 默认用 WSH 执行）、.bat、.lnk、.url 这类打开就会执行或跳转的
 */
const VIEWABLE = /\.(html?|xhtml|svg|png|jpe?g|gif|webp|bmp|ico|pdf|md|txt)$/i;
/** 浏览器打开后能跑脚本、能把数据发到网上的：auto 模式下不算只读（文件可能是模型刚不经审查写的） */
const SCRIPTABLE = /\.(html?|xhtml|svg)$/i;

/**
 * 打开文件给用户看的命令：start "" <文件>（Windows，Git 自带的 /usr/bin/start）、open <文件>（macOS）、xdg-open <文件>。
 * 只认一个本地文件、扩展名是 VIEWABLE 的形式；路径在不在工作目录里由调用方另外检查。
 * URL（会把内容带到网络上）、选项、cmd 会特殊处理的字符都不认
 */
function opensForViewing(name: string, args: string[]): "read" | "view" | undefined {
  let files: string[];
  if (name === "start") files = args[0] === "" ? args.slice(1) : args;
  else if (name === "xdg-open" || (name === "open" && process.platform === "darwin")) files = args;
  else return undefined;
  if (files.length !== 1) return undefined;
  const f = files[0]!;
  // 盘符（D:\、D:/）之外的 xxx: 都当成 URL 或协议
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(f) && !/^[a-z]:[\\/]/i.test(f);
  // cmd 的 start 把 /wait、/b 这样的词当成开关；/d/x.html 这种 Git Bash 路径不算
  const startSwitch = name === "start" && /^\/[^/]*$/.test(f);
  if (scheme || startSwitch || f.startsWith("-") || /[%^&|<>"!]/.test(f) || !VIEWABLE.test(f)) return undefined;
  return SCRIPTABLE.test(f) ? "view" : "read";
}

/** 这条命令是打开文件给用户看（opensForViewing 认的形式） */
function opener(words: string[]): boolean {
  const [first, ...args] = words;
  return first !== undefined && opensForViewing(first.replace(/^\/(usr\/)?bin\/(?=[^/]+$)/, ""), args) !== undefined;
}

/** 位置参数。"-"（标准输入）也是一个，"--" 之后的全是：漏数了会把 uniq - 输出文件 当成只读 */
const positional = (args: string[]) => {
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  return [...options.filter((a) => a === "-" || !a.startsWith("-")), ...(end < 0 ? [] : args.slice(end + 1))];
};
const onlyFlags = (args: string[], allowed: string[]) => args.every((a) => allowed.includes(a));

function gitKind(args: string[]): CommandKind | undefined {
  let i = 0;
  while (args[i] === "--no-pager") i++;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return undefined;
  if (VERSION_ARGS.has(sub) && rest.length === 0) return "read";
  if (GIT_READ.has(sub)) return sub === "grep" && rest.some((a) => /^-[a-zA-Z]*O/.test(a)) ? undefined : "read";
  // 带参数的 branch、tag 可能删除、重命名、创建，只放行列出的形式
  if (sub === "branch") return onlyFlags(rest, ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--list", "--show-current"]) ? "read" : undefined;
  if (sub === "tag") return onlyFlags(rest, ["-l", "--list", "-n"]) ? "read" : undefined;
  if (sub === "remote") return onlyFlags(rest, ["-v", "--verbose"]) ? "read" : undefined;
  if (sub === "stash" || sub === "worktree") return rest[0] === "list" || (sub === "stash" && rest[0] === "show") ? "read" : undefined;
  if (sub === "submodule") return rest[0] === "status" ? "read" : undefined;
  if (sub === "reflog") return rest.length === 0 || rest[0] === "show" || /^-/.test(rest[0]!) ? "read" : undefined;
  if (sub === "config") return rest.length > 0 && ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(rest[0]!) ? "read" : undefined;
  return undefined;
}

/** view：打开能跑脚本的网页给用户看（见 SCRIPTABLE），auto 模式之外按只读算 */
type CommandKind = "read" | "edit" | "view";

/** 第一个位置参数（或 -e 的值）是模式的搜索命令 */
const GREPS = new Set(["grep", "egrep", "fgrep", "rg"]);

/**
 * 不是路径、不用检查在不在工作目录里的参数（下标）：echo、printf 的参数，grep、rg、git grep 的模式。
 * 不然 Windows 上以反斜杠开头的参数（printf '\n--- x ---\n'、grep '\['）会被当成盘符根目录下的路径。
 * 只认得出的形式：-e 模式、-e模式、--regexp=模式，没有 -e、-f 时第一个位置参数；认不准时不跳过（只会多问，不会少问）
 */
export function notPaths(words: string[]): Set<number> {
  const skip = new Set<number>();
  const name = words[0]?.replace(/^\/(usr\/)?bin\/(?=[^/]+$)/, "");
  if (name === "echo" || name === "printf") {
    for (let i = 1; i < words.length; i++) skip.add(i);
    return skip;
  }
  let i = 1;
  if (name === "git") {
    while (words[i] === "--no-pager") i++;
    if (words[i] !== "grep") return skip;
    i++;
  } else if (name === undefined || !GREPS.has(name)) return skip;
  /** 用 -e 或 -f（文件里的模式）给了模式：位置参数都是路径 */
  let explicit = false;
  let first: number | undefined;
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") {
      first ??= i + 1;
      break;
    }
    if (w === "--regexp") {
      skip.add(i + 1);
      explicit = true;
      i++;
    } else if (w.startsWith("--regexp=")) {
      skip.add(i);
      explicit = true;
    } else if (w === "--files" || w === "--file" || w.startsWith("--file=")) explicit = true;
    else if (/^-[^-]/.test(w)) {
      // 短选项可以连写（-rne 模式、-e模式）：第一个带值的选项后面都是它的值
      const at = w.slice(1).search(/[efmABCdDgtTjM]/);
      const flag = at < 0 ? undefined : w[at + 1];
      if (flag === "e") {
        skip.add(at + 2 < w.length ? i : i + 1);
        if (at + 2 >= w.length) i++;
        explicit = true;
      } else if (flag === "f") explicit = true;
    } else if (!w.startsWith("-")) first ??= i;
  }
  if (!explicit && first !== undefined) skip.add(first);
  return skip;
}

/**
 * 一条简单命令（已分好词）的性质：read 只读；edit 只在工作目录里建目录、碰文件，auto 模式下和改文件一样不问；
 * undefined 表示不认识或可能有副作用
 */
export function commandKind(words: string[]): CommandKind | undefined {
  const [first, ...args] = words;
  if (first === undefined) return undefined;
  // /usr/bin/grep、/bin/cat 就是 grep、cat；别的目录下的同名程序不认
  const name = first.replace(/^\/(usr\/)?bin\/(?=[^/]+$)/, "");
  if (args.some((a) => longOption(a, UNSAFE_LONG, SAFE_EXACT))) return undefined;
  if (name === "git") return gitKind(args);
  // 不改任何文件，按只读算；打开工作目录之外的文件照常先问
  const view = opensForViewing(name, args);
  if (view) return view;
  if (VERSIONED.has(name) && args.length === 1 && VERSION_ARGS.has(args[0]!) && !(args[0] === "version" && VERSION_SUBCOMMAND.has(name))) return "read";
  if (READ_ANY.has(name)) {
    // printf -v 名字 给 shell 变量赋值（PATH、IFS），会改变同一条命令里后面的程序是哪个
    if (name === "printf" && args[0]?.startsWith("-v")) return undefined;
    // jq 的 env、$ENV 是整个环境（同 printenv）；只看词，只会多问
    if (name === "jq" && args.some((a) => /(^|[^.\w])(env|\$ENV)\b/.test(a))) return undefined;
    // file -C 会编译并写出 magic 文件
    if (name === "file" && args.some((a) => /^-[a-zA-Z]*C/.test(a) || longOption(a, ["compile"]))) return undefined;
    return "read";
  }
  switch (name) {
    case "tree":
      return args.some((a) => /^-[a-zA-Z]*o/.test(a) || longOption(a, ["output"])) ? undefined : "read";
    case "date":
      return args.some((a) => /^-[a-zA-Z]*s/.test(a) || longOption(a, ["set"])) ? undefined : "read";
    case "hostname":
      return args.length === 0 ? "read" : undefined;
    case "sort":
      return args.some((a) => /^-[a-zA-Z]*o/.test(a) || longOption(a, ["output", "compress-program"])) ? undefined : "read";
    // 第二个位置参数是输出文件
    case "uniq":
    case "xxd":
      return positional(args).length <= 1 ? "read" : undefined;
    case "find":
      return args.some((a) => FIND_UNSAFE.test(a)) ? undefined : "read";
    case "sed": {
      // 只认 sed -n '10,20p' 文件……：sed 脚本里的 w、e 命令能写文件、执行程序，不去分析
      const i = args.findIndex((a) => !a.startsWith("-"));
      const flags = i < 0 ? args : args.slice(0, i);
      if (i < 0 || !flags.some((f) => ["-n", "--quiet", "--silent"].includes(f))) return undefined;
      if (!onlyFlags(flags, ["-n", "--quiet", "--silent", "-E", "-r"]) || !SED_PRINT.test(args[i]!)) return undefined;
      return args.slice(i + 1).some((a) => a.startsWith("-")) ? undefined : "read";
    }
    case "npm":
    case "pnpm":
      return ["ls", "list", "why"].includes(args[0] ?? "") ? "read" : undefined;
    case "mkdir":
    case "touch":
      return args.length > 0 ? "edit" : undefined;
  }
  return undefined;
}

/** shell 分词后的一个词。glob：含未加引号的通配符，shell 会展开它 */
interface Word {
  value: string;
  glob: boolean;
}

/** 控制符（&& || | ;）、重定向（> <，目标是下一个词）、文件描述符复制（2>&1，无害） */
type Token = Word | { op: "&&" | "||" | "|" | ";" | ">" | "<" | "dup" };

/** 词结束的位置：空白或操作符 */
const BOUNDARY = /[\s;&|<>]/;

/**
 * 只认简单的 shell 语法：空白分隔的词、单引号、不含展开的双引号、未加引号的通配符、
 * 控制符 && || | ; 和换行、重定向 > >> < &> 和 2>&1。
 * 其余一切（命令替换、变量、花括号展开、转义、注释、后台 &、here-doc……）返回 undefined，调用方一律按"不安全"处理，
 * 这样判断用的词和 shell 实际看到的参数一致
 */
function tokenize(command: string): Token[] | undefined {
  const out: Token[] = [];
  let cur: Word | undefined;
  const flush = () => {
    if (cur) out.push(cur);
    cur = undefined;
  };
  const s = command.trim();
  for (let i = 0; i < s.length; ) {
    const ch = s[i]!;
    if (ch === " " || ch === "\t") {
      flush();
      i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flush();
      out.push({ op: ";" });
      i++;
      continue;
    }
    if (ch === "|") {
      flush();
      if (s[i + 1] === "&") return undefined;
      const two = s[i + 1] === "|";
      out.push({ op: two ? "||" : "|" });
      i += two ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      flush();
      if (s[i + 1] === "&") {
        out.push({ op: "&&" });
        i += 2;
        continue;
      }
      // &> 和 &>>：stdout、stderr 一起重定向
      if (s[i + 1] !== ">") return undefined;
      i += s[i + 2] === ">" ? 3 : 2;
      if (s[i] === "(" || s[i] === "&") return undefined;
      out.push({ op: ">" });
      continue;
    }
    if (ch === ">" || ch === "<") {
      // 紧挨在前面的一位数字是文件描述符（2>），其他的词先结束
      if (cur && /^\d$/.test(cur.value)) cur = undefined;
      else flush();
      i++;
      if (ch === "<" && (s[i] === "<" || s[i] === "(" || s[i] === ">" || s[i] === "&")) return undefined;
      if (ch === ">" && (s[i] === ">" || s[i] === "|")) i++;
      if (s[i] === "(") return undefined;
      if (ch === ">" && s[i] === "&") {
        const m = /^(\d|-)/.exec(s.slice(i + 1));
        if (!m || (s[i + 1 + m[0].length] !== undefined && !BOUNDARY.test(s[i + 1 + m[0].length]!))) return undefined;
        i += 1 + m[0].length;
        out.push({ op: "dup" });
        continue;
      }
      out.push({ op: ch });
      continue;
    }
    cur ??= { value: "", glob: false };
    if (ch === "'" || ch === '"') {
      const end = s.indexOf(ch, i + 1);
      if (end < 0) return undefined;
      const inner = s.slice(i + 1, end);
      // 双引号里的反斜杠只在 $ ` " \ 和换行前面是转义，其他时候原样保留（Windows 路径 "D:\a\b"）；
      // 末尾的反斜杠转义的是这个引号，引号其实没有结束
      if (ch === '"' && (/[$`!]/.test(inner) || /\\([$`"\\\n]|$)/.test(inner))) return undefined;
      cur.value += inner;
      i = end + 1;
      continue;
    }
    if (/[`$()\r\\{}!#]/.test(ch)) return undefined;
    if (/[*?[\]]/.test(ch)) cur.glob = true;
    cur.value += ch;
    i++;
  }
  flush();
  return out;
}

const isWord = (t: Token | undefined): t is Word => t !== undefined && "value" in t;

/** 不含任何操作符的命令分成词；含操作符或分不了词时返回 undefined */
export function shellWords(command: string): Word[] | undefined {
  const tokens = tokenize(command);
  if (!tokens || !tokens.every(isWord)) return undefined;
  return tokens;
}

/** 复合命令里的一条简单命令。inputs、outputs：重定向的目标；op：它和前一条命令之间的控制符（第一条没有） */
export interface SimpleCommand {
  words: Word[];
  inputs: Word[];
  outputs: Word[];
  op?: "&&" | "||" | "|" | ";";
}

/** 把命令按 && || | ; 拆成简单命令；有空命令或分不了词时返回 undefined */
export function shellCommands(command: string): SimpleCommand[] | undefined {
  const tokens = tokenize(command);
  if (!tokens) return undefined;
  const cmds: SimpleCommand[] = [];
  let cur: SimpleCommand = { words: [], inputs: [], outputs: [] };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isWord(t)) cur.words.push(t);
    else if (t.op === "dup") continue;
    else if (t.op === ">" || t.op === "<") {
      const target = tokens[++i];
      if (!isWord(target)) return undefined;
      (t.op === ">" ? cur.outputs : cur.inputs).push(target);
    } else {
      if (cur.words.length === 0) return undefined;
      cmds.push(cur);
      cur = { words: [], inputs: [], outputs: [], op: t.op };
    }
  }
  if (cur.words.length > 0) cmds.push(cur);
  // 结尾可以是 ;（或换行），不能是 && || |
  else if (!(tokens.length > 0 && (tokens.at(-1) as { op?: string }).op === ";")) return undefined;
  return cmds.length > 0 ? cmds : undefined;
}

const joined = (words: Word[]) => words.map((w) => w.value).join(" ");
const readLike = (kind: CommandKind | undefined) => kind === "read" || kind === "view";
/** 输出只能丢进 /dev/null：其他重定向会写文件 */
const quietOutputs = (c: SimpleCommand) => c.outputs.every((w) => !w.glob && w.value === "/dev/null");

/** 每条简单命令都只读（或是 cd），重定向只丢弃输出。不看路径 */
export function isSafeCommand(command: string): boolean {
  const cmds = shellCommands(command);
  return !!cmds && cmds.every((c) => quietOutputs(c) && (c.words[0]!.value === "cd" || readLike(commandKind(c.words.map((w) => w.value)))));
}

/** 这些命令的第二个词后面跟的是要执行的东西（脚本名、子命令），前缀要带上第三个词 */
const RUNNERS = /^(npm|pnpm|yarn|bun|npx|bunx|uv|poetry|pipenv|docker|kubectl|cargo|go|dotnet)\s+(run|exec|x|compose|tool)$/;
/** 前缀规则批准过的命令再加上这些参数，性质就变了（强制、删除、跳过检查），要重新问 */
const DANGEROUS_ARGS = /^(-f|--force|--force-with-lease|--hard|-D|--delete|--no-verify|-rf|-fr|-Rf|--prune)$|^--force[=-]/;
/** 同上的长选项，连同它们的前缀（--forc 就是 --force） */
const DANGEROUS_LONG = ["force", "force-with-lease", "force-if-includes", "hard", "delete", "no-verify", "prune", "mirror"];

/**
 * 词 w 让命令变危险：DANGEROUS_ARGS、DANGEROUS_LONG（含前缀），连写的短选项里带 f 或 D（-fu、-uf），
 * git push 的 +refspec（强制推送这一个分支）和 :refspec（删除远端分支）
 */
function dangerous(w: string, words: readonly string[]): boolean {
  if (DANGEROUS_ARGS.test(w) || longOption(w, DANGEROUS_LONG)) return true;
  if (/^-[a-zA-Z]+$/.test(w) && /[fD]/.test(w)) return true;
  return words[0] === "git" && words[1] === "push" && /^[+:]./.test(w);
}

/** 前缀规则覆盖这条命令：前缀按整词对齐，前缀之后没有危险参数（git push 之后的 --force）。路径另外检查（policy 里的 prefixOk） */
function prefixCovers(words: Word[], prefix: string): boolean {
  const c = joined(words);
  if (c !== prefix && !c.startsWith(prefix + " ")) return false;
  const values = words.map((w) => w.value);
  return !values.slice(prefix.split(" ").length).some((w) => dangerous(w, values));
}

/**
 * bash 的"总是允许"默认规则：一般取前两个词（"cargo build"、"git commit"），
 * 运行脚本的命令取三个词（"npm run build"）。第二个词就是选项（"rm -rf x"）、只有一个词时，只允许这一条命令本身。
 * 复合命令（"git add -A && git commit -m …"、"bun test 2>&1 | tail -20"）里每条不是只读的命令各记一条：
 * 关卡对复合命令逐条判断，所以下次换了提交信息、换了组合也不用再问。
 * 分不了词、有输出重定向、或者不是只读的命令带输入重定向时，只允许整条命令原文
 */
export function bashRules(command: string): AllowRule[] {
  const exact = [{ tool: "bash", command: command.trim() }];
  const cmds = shellCommands(command);
  const unsafe = cmds?.filter((c) => c.words[0]!.value !== "cd" && !readLike(commandKind(c.words.map((w) => w.value))));
  if (!cmds || !unsafe || unsafe.length === 0 || !cmds.every(quietOutputs) || unsafe.some((c) => c.inputs.length > 0)) return exact;
  // 只有一条命令、又只能按原文记时，记整条原文（和关卡比较的是同一个字符串）
  if (cmds.length === 1 && !prefixOf(unsafe[0]!.words)) return exact;
  const rules = unsafe.map((c): AllowRule => {
    const prefix = prefixOf(c.words);
    return prefix ? { tool: "bash", prefix } : { tool: "bash", command: joined(c.words) };
  });
  return rules.filter((r, i) => rules.findIndex((o) => o.prefix === r.prefix && o.command === r.command) === i);
}

/** 一条简单命令的前缀规则；只能按原文记时返回 undefined */
function prefixOf(all: Word[]): string | undefined {
  const words = all.map((w) => w.value);
  if (words.length < 2 || words[1]!.startsWith("-") || words.some((w) => dangerous(w, words))) return undefined;
  const n = RUNNERS.test(words.slice(0, 2).join(" ")) && words.length >= 3 && !words[2]!.startsWith("-") ? 3 : 2;
  return words.slice(0, n).join(" ");
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
};

/** 本机的地址：localhost、127.x.x.x、::1（URL 会把 127.1 这类写法规范成 127.0.0.1） */
const isLoopback = (host: string | undefined) =>
  host !== undefined && (host === "localhost" || host.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(host) || host === "[::1]");

/**
 * Windows 上 bash 工具跑的是 Git Bash，模型常把路径写成 /c/Users/...（MSYS 的写法）。
 * path.resolve 会把它当成当前盘符下的 \c\Users\...，判断成工作目录之外，只读命令也要确认。
 * 换算成 C:/Users/... 再判断；/tmp、/usr 这类 MSYS 自己的目录不换算，仍然算在外面
 */
export function nativePath(p: string, platform: string = process.platform): string {
  if (platform !== "win32") return p;
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  return m ? `${m[1]!.toUpperCase()}:${m[2] ?? "/"}` : p;
}

/**
 * Windows 上连到别的机器或设备的路径：UNC（\\主机\共享、//主机/共享，Git Bash 也认）、\\?\UNC\、\\.\UNC\，
 * 以及 \\?\、\\.\ 开头的设备路径（裸磁盘、管道、GLOBALROOT）。\\?\D:\ 这种本地盘的写法不算。
 * 读一下 UNC 路径就会连那台主机（SMB、DNS 查询），主机名里能带出数据；p 是 path.resolve 过的
 */
export function networkPath(p: string, platform: string = process.platform): boolean {
  if (platform !== "win32" || !/^[\\/]{2}/.test(p)) return false;
  return !/^[\\/]{2}[?.][\\/][a-z]:([\\/]|$)/i.test(p);
}

/**
 * Windows 上同一个文件的别的写法换回普通的名字：".git::$INDEX_ALLOCATION" 就是 .git，"a:流" 是 a 的数据流，
 * 末尾的点和空格有的程序打开时会去掉。盘符、UNC 的开头不动；p 是 path.resolve 过的
 */
export function plainNames(p: string, platform: string = process.platform): string {
  if (platform !== "win32") return p;
  const { root } = path.win32.parse(p);
  const segs = p.slice(root.length).split(/[\\/]/);
  return root + segs.map((s) => s.replace(/:.*$/, "").replace(/[. ]+$/, "") || s).join("\\");
}

/** 真实路径：解析符号链接；路径还不存在时解析最近的已存在的上级目录 */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(real(parent), path.basename(p));
  }
}

export function policy(opts: PolicyOptions): Policy {
  /**
   * 作为范围的目录（工作目录、登记的目录、规则里的目录）的真实路径，本会话内记住：复合命令的每个参数都要和它们比，
   * 每次都 realpathSync 是一串同步 IO。只记已经存在的；要判断的路径本身每次都重新解析，符号链接可能随时被换掉
   */
  const bases = new Map<string, string>();
  const realBase = (dir: string): string => {
    let r = bases.get(dir);
    if (r !== undefined) return r;
    try {
      r = realpathSync(dir);
    } catch {
      return real(dir);
    }
    bases.set(dir, r);
    return r;
  };
  /**
   * 网络路径不碰文件系统：解析它（realpathSync、statSync）本身就会连到那台主机，判断还没做完数据就出去了。
   * 字面上在工作目录、登记的目录里的照常解析（工作目录本身在网络共享上）
   */
  const lexicallyIn = (p: string) =>
    [opts.cwd, ...(opts.writeRoots ?? []), ...(opts.readRoots ?? [])].some((r) => {
      const rel = path.relative(path.resolve(r), p);
      return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    });
  /** p（已 resolve）是工作目录、登记的目录之外的网络路径 */
  const remote = (p: string) => networkPath(p) && !lexicallyIn(p);
  const realp = (p: string) => (remote(p) ? p : real(plainNames(p)));
  /** 真实路径 target 在真实路径 base 里 */
  const contains = (base: string, target: string) => {
    const rel = path.relative(base, target);
    // 只有 ".." 这一段才表示上级目录，名为 "..foo" 的目录仍在里面
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  /** p 在 base 目录里。按真实路径比较：目录里指向外面的符号链接也算外面 */
  const within = (base: string, p: string) => contains(realBase(base), realp(path.resolve(opts.cwd, p)));
  const inside = (p: string) => {
    const target = realp(path.resolve(opts.cwd, p));
    return contains(realBase(opts.cwd), target) || (opts.writeRoots ?? []).some((r) => contains(realBase(r), target));
  };
  const homeDir = opts.homeDir ?? os.homedir();
  /**
   * auto 模式下读工作目录之外仍要审查的路径：凭据、密钥、浏览器数据、$JADE_HOME，以及包含整个主目录的目录
   * （在它上面 grep -r 会扫到上面这些）。其余只读不问：读装好的依赖、别的项目的源码是排查问题的常事，
   * 每次都审查又慢又占模型的限流额度
   */
  const secret = (p: string) => {
    const target = realp(path.resolve(opts.cwd, p));
    const home = realBase(homeDir);
    if (contains(target, home)) return true;
    if (BROAD_HOME_DIRS.some((d) => path.relative(realBase(path.join(homeDir, d)), target) === "")) return true;
    if ((opts.secretRoots ?? []).some((r) => contains(realBase(r), target))) return true;
    const norm = `${target.replace(/\\/g, "/").toLowerCase()}/`;
    if (norm.split("/").some((seg) => SECRET_SEGMENTS.has(seg))) return true;
    if (SECRET_PARTS.some((part) => norm.includes(part)) || PROC_ENVIRON.test(norm)) return true;
    return SECRET_NAME.test(path.basename(target));
  };
  /** 命令参数里的路径（相对 base），~ 开头的按主目录展开；~user 这类说不清的返回 undefined */
  const argPath = (base: string, v: string): string | undefined => {
    if (v === "~" || v.startsWith("~/")) return path.join(homeDir, v.slice(1));
    if (v.startsWith("~")) return undefined;
    return path.resolve(base, nativePath(v));
  };
  /** auto 模式下只读命令可以不问就读的外部路径：不是通配、不敏感 */
  const readableOutside = (base: string, v: string, glob: boolean) => {
    if (glob) return false;
    const p = argPath(base, v);
    return p !== undefined && !remote(p) && !secret(p);
  };
  /** glob 的 pattern 是绝对路径或含 ".." 段时，匹配范围会超出 path */
  const globEscapes = (pattern: string) => path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..");
  /** 以 "." 或 "[" 开头的通配段可能匹配到 ".."（取决于 bash 版本和选项），按越界处理 */
  const mayMatchParent = (value: string) => value.split(/[\\/]/).some((seg) => /^[.[]/.test(seg) && /[*?[]/.test(seg));
  /** 相对 base 目录的路径 p 指向工作目录之外 */
  const pathOutside = (base: string, p: string, glob: boolean) =>
    p.startsWith("~") || !inside(path.resolve(base, nativePath(p))) || (glob && mayMatchParent(p));
  /**
   * 命令参数里有指向工作目录之外的路径。选项也要看：--opt=path 的值，以及粘在短选项后面的值（-f/etc/x）。
   * 短选项可以连写（-if/etc/x），哪个带值认不准，所以每个位置之后的都当成值看：只会多问
   */
  const argsOutside = (base: string, words: Word[], readable?: (base: string, v: string, glob: boolean) => boolean, from = 1) => {
    const skip = notPaths(words.map((w) => w.value));
    return words.slice(1).some((w, i) => {
      if (i + 1 < from || skip.has(i + 1)) return false;
      const v = w.value;
      const candidates = !v.startsWith("-")
        ? [v]
        : [v.includes("=") ? v.slice(v.indexOf("=") + 1) : "", ...(v.startsWith("--") ? [] : Array.from({ length: Math.max(0, v.length - 2) }, (_, k) => v.slice(k + 2)))];
      return candidates.some((c) => c !== "" && pathOutside(base, c, w.glob) && !readable?.(base, c, w.glob));
    });
  };
  /**
   * 前缀规则覆盖这条命令（相对 base 目录）：前缀本身是用户批准过的，不看路径（少问）；
   * 前缀之后加上的参数里有工作目录之外的路径时不算（"rm tmp.txt" 的规则不能顺带删掉 ~/Documents）
   */
  const prefixOk = (base: string, words: Word[], prefix: string) =>
    prefixCovers(words, prefix) && !argsOutside(base, words, undefined, prefix.split(" ").length);
  /** 写进 .git 里的东西（config、hooks、.git 文件本身）等于能让之后的任何 git 命令执行任意程序（core.fsmonitor、hooks） */
  const gitInternal = (p: string) => {
    const abs = plainNames(path.resolve(opts.cwd, p));
    return [abs, realp(abs)].some((x) => x.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git"));
  };
  /**
   * 没有 .git 这一段的 git 目录：有 HEAD 文件的目录 git 当它是（裸）仓库，在里面跑的 git 命令用它的 config
   * （git diff --no-index 跑 diff.external）。写一个叫 HEAD 的文件可能造出这样的目录，写进已有的这样的目录（测试用的仓库）等于改它的 config、hooks。
   * 往上找到工作目录（或登记的目录）为止；有没有 objects、refs 不看，只会多问
   */
  const bareGit = (p: string) => {
    const abs = plainNames(path.resolve(opts.cwd, p));
    if ([abs, realp(abs)].some((x) => path.basename(x).toLowerCase() === "head")) return true;
    for (let dir = path.dirname(abs); inside(dir); dir = path.dirname(dir)) {
      try {
        if (statSync(path.join(dir, "HEAD")).isFile()) return true;
      } catch {
        // 没有 HEAD
      }
      if (path.dirname(dir) === dir) break;
    }
    return false;
  };
  /** 写进去以后会被别的程序自己执行的文件（见 AUTORUN）：按在工作目录（或登记的目录）里的相对路径看，工作目录本身在 .vscode 下面不算 */
  const autorun = (p: string) => {
    const abs = plainNames(path.resolve(opts.cwd, p));
    return [abs, realp(abs)].some((x) => {
      const root = [opts.cwd, ...(opts.writeRoots ?? [])].map((r) => [r, realBase(r)]).flat().find((r) => contains(r, x));
      const rel = (root === undefined ? x : path.relative(root, x)).replace(/\\/g, "/").toLowerCase();
      return AUTORUN.some((re) => re.test(rel));
    });
  };
  const posix = (tool: string) => posixShell(opts.dialect?.(tool));
  /**
   * 判断一条 bash 命令能不能不问就执行。复合命令（&& || | ;）要求每条简单命令都满足：
   * 只读命令；edits 时还可以是建目录、碰文件的命令；ruled 时还可以是"总是允许"的规则覆盖的命令；
   * pages 时还可以是打开能跑脚本的网页（auto 模式下不行）。
   * reads 时只读命令读工作目录之外不敏感的路径（见 secret）也算在里面。
   * 输出重定向只能是 /dev/null。cd 到工作目录里的目录后，之后只在它成功时才跑的命令（&& 之后）的相对路径按新目录算；
   * 可能在原来的目录里跑的（||、; 之后：cd 可能失败），两个目录都要检查；管道里的 cd 在子 shell 里，不改变目录。
   * 返回 inside（可以放行）、outside（认识，但碰到了工作目录之外的路径，先问）、undefined（不认识）
   */
  const classifyBash = (
    command: string,
    { edits, reads, ruled, pages = true }: { edits: boolean; reads?: boolean; ruled?: (words: Word[], base: string) => boolean; pages?: boolean },
  ): "inside" | "outside" | undefined => {
    const cmds = shellCommands(command);
    if (!cmds) return undefined;
    const uniq = (xs: string[]) => [...new Set(xs)];
    /** 到目前为止的命令成功、失败时，下一条命令可能在哪些目录里跑 */
    let ok = [opts.cwd];
    let failed: string[] = [];
    /** 当前这条管道的命令在哪些目录里跑；pipeOk、pipeFailed：管道成功、失败后在哪些目录里 */
    let bases = [opts.cwd];
    let pipeOk = bases;
    let pipeFailed = bases;
    let lead: SimpleCommand["op"];
    let outside = false;
    for (let k = 0; k < cmds.length; k++) {
      const c = cmds[k]!;
      const piped = c.op === "|" || cmds[k + 1]?.op === "|";
      if (c.op !== "|") {
        lead = c.op;
        bases = c.op === "&&" ? ok : c.op === "||" ? failed : c.op === ";" ? uniq([...ok, ...failed]) : [opts.cwd];
        pipeOk = bases;
        pipeFailed = bases;
      }
      if (!quietOutputs(c) || c.words[0]!.glob) return undefined;
      for (const base of bases) {
        // 输入重定向只读
        if (c.inputs.some((w) => w.value !== "/dev/null" && pathOutside(base, w.value, w.glob) && !(reads && readableOutside(base, w.value, w.glob)))) outside = true;
      }
      if (c.words[0]!.value === "cd") {
        const target = c.words[1];
        // 不带参数的 cd 回到 home
        if (!target || c.words.length > 2 || target.glob || target.value.startsWith("-")) return undefined;
        // cd 到工作目录外面：只在 reads（auto 模式）时认，目标要是写明的、不敏感的路径（同 readableOutside，不带变量）。
        // 之后的命令按新目录检查：只读的读那里照样放行，改东西的碰到的路径都在外面，先问。
        // 查依赖包的源码时模型几乎每条都是 "cd /d/…/node_modules/pkg; grep …"，以前每条都交给审查（2026-12-17 的会话里审查比模型本身还花时间）
        const leaves = bases.some((b) => pathOutside(b, target.value, false));
        if (leaves && !(reads && !/[$`]/.test(target.value) && bases.every((b) => readableOutside(b, target.value, false)))) return undefined;
        // ~ 展开成主目录；加了引号的不展开，分词后看不出来，所以字面的那个目录也算上
        if (!piped) pipeOk = uniq(bases.flatMap((b) => [argPath(b, target.value) ?? [], path.resolve(b, nativePath(target.value))].flat()));
      } else if (!bases.every((b) => ruled?.(c.words, b))) {
        // 规则覆盖的命令：前缀之后的参数在 ruled 里看过路径
        const kind = commandKind(c.words.map((w) => w.value));
        if (!kind || (kind === "edit" && !edits) || (kind === "view" && !pages)) return undefined;
        // 打开文件把路径交给系统的默认程序，不只是读进来给模型看：工作目录之外的照常先问
        const readsOnly = reads && kind === "read" && !opener(c.words.map((w) => w.value));
        if (bases.some((b) => argsOutside(b, c.words, readsOnly ? readableOutside : undefined))) outside = true;
      }
      if (cmds[k + 1]?.op === "|") continue;
      // 一条管道结束：按它前面的控制符更新成功、失败后的目录
      if (lead === "&&") [ok, failed] = [pipeOk, uniq([...failed, ...pipeFailed])];
      else if (lead === "||") [ok, failed] = [uniq([...ok, ...pipeOk]), pipeFailed];
      else [ok, failed] = [pipeOk, pipeFailed];
    }
    return outside ? "outside" : "inside";
  };
  /** 把 classifyBash 的结果变成决定 */
  const bashGate = (r: "inside" | "outside" | undefined): GateResult | undefined =>
    r === undefined ? undefined : { decision: r === "outside" ? "ask" : "allow" };

  /** meta.reads 指的那个文件 */
  const readBy = (call: { name: string; input: unknown }): string | undefined => {
    const field = opts.reads?.(call.name);
    const value = field === undefined ? undefined : (call.input as Record<string, unknown> | null)?.[field];
    return typeof value === "string" ? value : undefined;
  };

  const self: Policy = {
    absolutePath(input) {
      if (!input || typeof input !== "object" || typeof (input as { path?: unknown }).path !== "string") return input;
      return { ...input, path: path.resolve(opts.cwd, (input as { path: string }).path) };
    },
    rulesFor(call) {
      const source = readBy(call);
      if (source !== undefined) {
        const own = self.rulesFor({ name: call.name, input: { ...(call.input as object), [opts.reads!(call.name)!]: undefined } });
        // 读那个文件的规则单独记，写的规则不能连带放行读
        return inside(source) || (opts.readRoots ?? []).some((r) => within(r, source)) ? own : [...own, ...self.rulesFor({ name: READ, input: { path: source } })];
      }
      const field = opts.shell(call.name);
      if (field !== undefined) {
        const command = String((call.input as Record<string, unknown> | null)?.[field] ?? "");
        // 不是 bash 一类的 shell：分词说不准，只记原文
        if (!posix(call.name)) return [{ tool: call.name, command: command.trim() }];
        return bashRules(command).map((r) => ({ ...r, tool: call.name }));
      }
      const input = call.input as { path?: unknown; url?: unknown } | null;
      if (typeof input?.url === "string") {
        const host = hostOf(input.url);
        if (host) return [{ tool: call.name, host }];
      }
      if (typeof input?.path === "string" && !inside(input.path)) {
        const full = path.resolve(opts.cwd, input.path);
        let isDir = false;
        try {
          if (!remote(full)) isDir = statSync(full).isDirectory();
        } catch {
          // 还不存在的文件
        }
        return [{ tool: call.name, dir: isDir ? full : path.dirname(full) }];
      }
      return [{ tool: call.name }];
    },
    decide(call, { mode, rules }) {
      const { tool } = call;
      const problem = validate(tool.inputSchema, call.input);
      if (problem) return { decision: "deny", reason: `Invalid input for ${call.name}: ${problem}. Fix the arguments and try again.` };
      const source = readBy(call);
      if (source !== undefined && tool.effect !== "read" && (mode === "ask" || mode === "auto")) {
        const read = self.decide(
          { toolUseId: call.toolUseId, name: READ, input: { path: source }, tool: { ...tool, name: READ, effect: "read", inputSchema: { type: "object" } } },
          { mode, rules },
        );
        if (read.decision !== "allow") return read;
      }

      const input = call.input as { path?: string; pattern?: string; url?: string };
      const field = opts.shell(call.name);
      /** 执行 shell 命令的工具（meta.shell）：按命令判断 */
      const isShell = field !== undefined;
      const command = isShell ? String((call.input as Record<string, unknown>)[field] ?? "") : "";
      const outside =
        (typeof input.path === "string" && !inside(input.path)) ||
        (call.name === "glob" && typeof input.pattern === "string" && globEscapes(input.pattern));
      /** 按 bash 分词判断这条命令；不是 bash 一类的 shell 时不认任何命令 */
      const parsable = isShell && posix(call.name);
      /**
       * 改动 .git 里的东西、没有 .git 这一段的 git 目录、别的程序会自己执行的文件（见 AUTORUN）：
       * auto 模式下也要审查，不带目录的"总是允许"规则不覆盖
       */
      const git =
        tool.effect !== "read" && typeof input.path === "string" && (gitInternal(input.path) || bareGit(input.path) || autorun(input.path));
      /** 会把参数发到网络上的只读工具：url 不是本机的，或者 path 是工作目录、登记的目录之外的网络路径（UNC） */
      const network =
        (typeof input.url === "string" && !isLoopback(hostOf(input.url))) ||
        (typeof input.path === "string" && remote(path.resolve(opts.cwd, input.path)));
      const covers = (r: AllowRule) => {
        if (r.tool !== call.name) return false;
        if (r.command !== undefined) return isShell && command.trim() === r.command;
        if (r.prefix !== undefined) {
          const words = parsable ? shellWords(command) : undefined;
          return !!words && prefixOk(opts.cwd, words, r.prefix);
        }
        // glob 的 pattern 越界时路径本身说明不了范围，目录规则不算
        if (r.dir !== undefined) return typeof input.path === "string" && within(r.dir, input.path) && !(call.name === "glob" && globEscapes(input.pattern ?? ""));
        if (r.host !== undefined) return network && hostOf(input.url!) === r.host;
        return !outside && !git;
      };
      const allRules = rules;
      const ruled = !opts.askEachTime?.(call.name) && allRules.some(covers);
      /** 复合命令里的一条简单命令被这个工具的命令规则覆盖 */
      const ruledWords = (words: Word[], base: string) =>
        allRules.some(
          (r) =>
            r.tool === call.name &&
            ((r.command !== undefined && joined(words) === r.command) || (r.prefix !== undefined && prefixOk(base, words, r.prefix))),
        );

      if (tool.effect === "read") {
        const readable =
          !outside ||
          (typeof input.path === "string" && call.name !== "glob" && (opts.readRoots ?? []).some((r) => within(r, input.path!)));
        if (mode === "yolo" || ruled || (readable && !network)) return { decision: "allow" };
        // auto：读工作目录之外也不问；网络请求、敏感路径、越界的 glob 仍交给审查
        if (
          mode === "auto" &&
          !network &&
          typeof input.path === "string" &&
          !(call.name === "glob" && globEscapes(input.pattern ?? "")) &&
          !secret(input.path)
        )
          return { decision: "allow" };
        return { decision: "ask" };
      }
      // plan：和 readonly 一样不改任何东西，只是拒绝的理由告诉模型先给出计划
      if (mode === "readonly" || mode === "plan") {
        // 只读命令也要和 read_file 一样：读工作目录之外的东西先问
        const gate = parsable ? bashGate(classifyBash(command, { edits: false })) : undefined;
        if (gate) return gate;
        return {
          decision: "deny",
          reason:
            mode === "plan"
              ? `The session is in plan mode, so ${call.name} is not allowed yet. Finish investigating, then present your plan for the user to approve as the plan mode instructions describe (with propose_plan when you have it).`
              : `The session is in read-only mode, so ${call.name} is not allowed. Describe the change instead of making it.`,
        };
      }
      if (mode === "yolo" || ruled) return { decision: "allow" };
      if (tool.effect === "write") return { decision: mode === "auto" && !outside && !git ? "allow" : "ask" };
      // external
      const gate = parsable
        ? bashGate(classifyBash(command, { edits: mode === "auto", reads: mode === "auto", pages: mode !== "auto", ruled: ruledWords }))
        : undefined;
      return gate ?? { decision: "ask" };
    },
  };
  return self;
}
