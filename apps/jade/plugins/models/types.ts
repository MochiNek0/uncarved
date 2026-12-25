// models@1（jade/models）的服务类型；只有类型，没有运行时值。

import type { Delta, ModelRequest, ModelResponse } from "uncarved";
import type { Price } from "../cost/types.ts";

/** models@1 的 catalog() 里的一个服务 */
export interface ModelGroup {
  /** 服务的显示名，没有时是它的 ID（/model 里分组的标题） */
  name: string;
  models: { name: string; current?: true; efforts?: string[]; effort?: string; defaultEffort?: string }[];
}

/** models@1.options() 返回的当前模型、保存过的模型名和按服务分组的列表 */
export interface ModelOptions {
  current?: string;
  /**
   * 给了会话、而它记着的模型已经不在保存的模型里时，那个模型的名字（这时没有 current）：
   * 它的请求会失败，前端提示换一个，不拿默认顶替
   */
  missing?: string;
  saved: string[];
  groups?: ModelGroup[];
}

/** models@1 的 services() 里一个保存过的服务（桌面版设置里的"模型"页）；密钥不给出，只说有没有 */
export interface ModelService {
  /** 新加时用户给的 ID（小写字母、数字和连字符），不重复，之后不变；密钥存成 <大写的 ID>_API_KEY */
  id: string;
  /** 显示名 */
  name?: string;
  /** 分组的标题：name，否则 id（同 ModelGroup.name） */
  label: string;
  kind: "openai-compat" | "openai" | "anthropic";
  baseURL?: string;
  hasKey: boolean;
  /** 正在用的模型在这个服务上 */
  current: boolean;
  models: ModelServiceModel[];
}

/** 服务下的一个模型和它在设置页里能改的几项；token 数是写在配置里的样子（"128K"），没设时没有 */
export interface ModelServiceModel {
  name: string;
  current?: true;
  contextWindow?: string;
  maxTokens?: string;
  /** 能不能看图片；没设时没有（按服务的默认） */
  vision?: boolean;
  /** 能不能直接看视频（JADE_VIDEO）；没设时没有（不能） */
  video?: boolean;
  /** 用户填的单价；没填时没有 */
  price?: ModelPrice;
}

/** 服务的模型列表里的一个模型；上下文窗口、输出上限只在服务的列表写了时有（不是每个服务都写） */
export interface FetchedModel {
  name: string;
  contextWindow?: number;
  maxTokens?: number;
}

/** saveService 的参数：id 是要改的服务，没有时新加一个 */
export interface ModelServiceEdit {
  id?: string;
  /** 新加的服务的 ID，必须给，之后不能改：改服务时不用给，给了别的会抛出 */
  newId?: string;
  name?: string;
  kind: ModelService["kind"];
  baseURL?: string;
  /** 不给时沿用保存过的密钥；空字符串删掉 */
  apiKey?: string;
  /** price 不给时沿用保存过的单价，null 删掉 */
  models: (Omit<ModelServiceModel, "current" | "price"> & { price?: ModelPrice | null })[];
}

/** 每百万 token 的单价的几项；规则里没写的项用基础价 */
export interface PriceRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** 一天里的一段 HH:MM：from 算在内、to 不算；from 比 to 晚时跨零点 */
export interface PriceTimeRange {
  from?: string;
  to?: string;
}

/** 按时间的单价（峰谷价、周末价、限时折扣）：从上往下第一条符合的算数 */
export interface PriceRule extends PriceRates {
  /** 星期几，0 是周日 */
  days?: number[];
  times?: PriceTimeRange[];
  /** 起止日期 YYYY-MM-DD，两头都算在内 */
  since?: string;
  until?: string;
  /** IANA 时区或 UTC+8 这种写法；没有时用本机时区 */
  tz?: string;
  /** 基础价的倍数（50% 是 0.5）；有它时不看逐项的价格 */
  scale?: number;
}

/** 模型的单价（存在 models.json 那个模型上）：每百万 token；cacheRead、cacheWrite 没有时按 input 算 */
export interface ModelPrice {
  currency: "USD" | "CNY";
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  rules?: PriceRule[];
}

/** models@1 */
export interface Models {
  /**
   * 当前配置的服务和模型；没有配置时 undefined。via 是给人看的服务说明，例如 "the Anthropic API"。
   * 每个会话用自己的模型（建会话时的默认，子会话沿用父会话的，在会话里换过的就是换的那个）：给了 session（会话 id）时是那个会话用的，
   * 它用的模型已经删掉时 undefined；不给时是新会话的默认。一轮进行中是这一轮在用的模型：一轮里换模型从下一轮起生效，
   * 这一轮结束时 subscribe 的回调会被调用
   */
  current(session?: string): {
    kind: string;
    model: string;
    via: string;
    /** 上下文窗口（token） */
    contextWindow: number;
    /** 模型能不能看图片（JADE_VISION；不设时按服务推断） */
    vision: boolean;
    /** 模型能不能直接读 PDF（JADE_PDF；不设时只有 Anthropic 官方地址算能读）。不能读时工具在本地把 PDF 转成文字 */
    pdf?: boolean;
    /** 模型能不能直接看视频（JADE_VIDEO，只对 OpenAI 兼容服务有效；不设时不能）。不能看时工具在本地抽帧 */
    video?: boolean;
    /** 每次回复的输出上限（JADE_MAX_TOKENS）；不设或写错时没有，用服务的默认值 */
    maxTokens?: number;
    /** 设了的思考力度（JADE_EFFORT）；没设时没有 */
    effort?: string;
  } | undefined;
  /**
   * 完成一次请求，带重试和限速。默认用当前配置的模型（限速和会话共用），给了 session 时用那个会话用的模型（一轮进行中是这一轮在用的，和 current(session) 一样）；
   * model 是 /model 保存过的模型名（$JADE_HOME/models.json），用它和它自己的设置；
   * 没保存过时当作当前服务上的模型名（list() 里的那些），用这个服务的默认设置
   */
  complete(
    request: ModelRequest,
    options: {
      signal: AbortSignal;
      onDelta?: (delta: Delta) => void;
      model?: string;
      /** 没给 model 时用这个会话（会话 id）用的模型 */
      session?: string;
      /** 请求开始等待时调用：在限速里排队、等前面的请求结束，或者失败后等着重试。可能马上就接着 onSend */
      onWait?: () => void;
      /** 请求真正发出时调用（每次重试都调一次）：调用方的超时可以从这里算起，不算排队和等重试的时间 */
      onSend?: () => void;
      /** 失败后最多重试几次，不设时用默认的（9 次）；0 表示失败了直接报错，不重试也不提示重试 */
      retries?: number;
    },
  ): Promise<ModelResponse>;
  /**
   * complete 的 model 用这个名字时实际是什么样的模型（和 current() 同样的信息）；找不到时 undefined。
   * 按 complete 选模型的规则：/model 保存过的优先，其次是当前服务上的这个名字
   */
  describe?(model: string): ReturnType<Models["current"]>;
  /**
   * 给这一个请求设思考力度，返回改好的请求（不改传进来的）：怎么写进各家的请求体由这里管，调用方不用知道。
   * effort 是 off（不思考）或 low、medium、high、xhigh、max；别的值、服务没有对应的写法时（现在只有 Anthropic 格式的有）不起作用。
   * unlessSet：用户给那个模型设过思考力度（JADE_EFFORT）、关了 thinking（JADE_THINKING=off）时照用户的，原样返回；
   * 看的是 model（同 complete 的 model），没给时是 session 这个会话用的模型
   */
  withEffort?(request: ModelRequest, effort: string, options?: { unlessSet?: boolean; model?: string; session?: string }): ModelRequest;
  /** 服务提供的模型列表；不支持或出错时为空 */
  list(): Promise<string[]>;
  /** 给这个名字的模型填过的单价在 at 这一刻是多少（当前服务上的优先）；没填时 undefined */
  price?(model: string, at: Date): Price | undefined;
  /** /model 保存过的模型名（complete 的 model 能用的那些），最近用过的在前 */
  saved?(): Promise<string[]>;
  /**
   * 一次返回当前模型名、保存过的模型名和按服务分组的列表（给前端模型选择器和模型页用）；
   * 只读本地文件，不联网
   */
  options?(session?: string): Promise<ModelOptions>;
  /**
   * 保存过的模型按服务分组（和 /model 的主菜单一样），正在用的那个 current（给了 session 时是那个会话用的，否则是新会话的默认）；
   * 当前的模型没保存过时也在它的服务里。efforts 是这个模型能设的思考力度（服务不支持时没有），effort 是设了的那个，没设时用 defaultEffort
   */
  catalog?(session?: string): Promise<ModelGroup[]>;
  /**
   * 换成 group 里叫 name 的保存过的模型，作为新会话的默认；给了 session 时那个会话也改用它（一轮进行中换的，从下一轮起），别的会话不变。
   * 没有这个模型或配置用不了时抛出
   */
  choose?(group: string, name: string, session?: string): Promise<void>;
  /** 设 group 里 name 这个模型的思考力度，undefined 回到默认；不支持或者值不对时抛出 */
  setEffort?(group: string, name: string, effort: string | undefined): Promise<void>;
  /** 保存过的服务，按名字排；正在用的模型还没保存时先记下它 */
  services?(): Promise<ModelService[]>;
  /**
   * 保存一个服务（新加或者改），返回它的 id。改的是正在用的服务时当前的模型跟着改（模型删掉了就换成它的第一个）；
   * 还没配置任何模型时换成它的第一个模型。内容不对时抛出，什么都不改
   */
  saveService?(edit: ModelServiceEdit): Promise<string>;
  /** 删掉一个保存过的服务和它的密钥；正在用的服务不能删 */
  deleteService?(id: string): Promise<void>;
  /** 问服务要它的模型列表（密钥不给时用 id 那个服务保存过的）；取不到时抛出原因 */
  fetchModelList?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<string[]>;
  /** 同 fetchModelList，每个模型带上服务在列表里写了的上下文窗口、输出上限 */
  listService?(service: Pick<ModelServiceEdit, "id" | "kind" | "baseURL" | "apiKey">): Promise<FetchedModel[]>;
  /** 配置换了（/model）、某个会话换了模型时调用，返回取消订阅。前端用它更新状态栏（按会话重新取 current） */
  subscribe?(fn: () => void): () => void;
}
