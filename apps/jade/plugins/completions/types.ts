// completions@1（jade/completions）的服务类型；只有类型，没有运行时值。

/**
 * 输入框里的补全：打了触发字符（例如 "@"）之后列出候选，选中的插进输入框。
 * 前端只管列、排序和插入；候选是什么、发送时拿它做什么归注册的插件（例如 jade/mentions 发送时附上文件内容）
 */
export interface Completion {
  /** 一个字符，在行首或空白之后打出来时开始补全 */
  trigger: string;
  /** 输入框的占位提示里怎么说，例如 "files"（显示成 "@ files"） */
  label: string;
  /** 候选菜单下面的说明，例如 "the file's content is sent with the message" */
  hint?: string;
  /**
   * 候选，像路径一样用 / 分层，目录以 / 结尾；每次开始输入一个新的触发字符时取一次。
   * 输入的是 ../、./、~/、/ 或盘符开头的路径时传入 dir（最后一个 / 之前的部分，含 /，用正斜杠），dir 变了再取一次：
   * 这时只要给出这个目录下一层的条目，以 dir 开头（例如 dir 是 "../" 时给 "../src/"、"../README.md"）
   */
  candidates(dir?: string): Promise<string[]>;
}

export interface Completions {
  /** 登记一种补全，返回撤销函数。触发字符不是一个字符时抛错；已经被别的插件用了时跳过并报告（同 Commands.register） */
  register(completion: Completion): () => void;
  list(): { completion: Completion; plugin: string }[];
}
