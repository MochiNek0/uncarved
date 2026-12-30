// office@1（jade/office）的服务类型；只有类型，没有运行时值。

/** office@1：把 Word、Excel、PowerPoint 文件（docx、xlsx、pptx 和它们的模板、带宏的版本）读成文字。read_file 和 @ 引用用它 */
export interface Office {
  /** 能读的文件大小上限（字节） */
  readonly maxBytes: number;
  /** 按扩展名看是不是 Office 文件。旧格式（doc、xls、ppt）也算：读的时候说明要先另存 */
  handles(file: string): boolean;
  /**
   * 读成带行号的文字，格式和 read_file 读文本一样，从第 offset 行（从 1 开始）起最多 limit 行。
   * name 是给模型看的文件名或路径。文件坏了、有密码、offset 超出时 isError；signal 停了时抛出
   */
  read(data: Uint8Array, opts: { name: string; offset?: number; limit?: number; signal?: AbortSignal }): Promise<{ content: string; isError?: boolean }>;
}
