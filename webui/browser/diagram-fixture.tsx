import { useEffect, useState } from "react";

import { MessageBubble } from "@/components/MessageBubble";
import { DiagramScope } from "@/components/markdown-diagrams/context";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";

export const diagramExamples = {
  flowchart: 'flowchart LR\nA[开始：接收用户请求] --> B{检查权限}\nB -->|允许| C[执行任务 ✅]\nB -->|拒绝| D[返回说明]',
  sequence: 'sequenceDiagram\nparticipant 用户\nparticipant 助手\n用户->>助手: 分析这个问题\n助手-->>用户: 返回结果 ✅',
  state: 'stateDiagram-v2\n[*] --> 等待\n等待 --> 处理中: 收到请求\n处理中 --> 完成: 成功\n完成 --> [*]',
  invalid: 'flowchart LR\nA[Unclosed',
};

const reviewSequence = `sequenceDiagram
participant U as 用户
participant A as 助手
participant R as 审核服务
participant S as 任务队列
U->>A: 提交工作区请求
A->>R: 校验身份与权限
R-->>A: 返回有效凭据
A->>S: 创建审核任务
S-->>A: 返回任务编号
A-->>U: 显示审核进度
alt 需要人工复核
  R->>U: 请求补充说明
  U-->>R: 提交审核材料
  R->>A: 确认材料完整
else 自动审核通过
  R-->>A: 返回审核结论
end
A->>S: 提交执行计划
S-->>A: 分配执行资源
A-->>U: 通知任务开始
S->>R: 查询资源状态
R-->>S: 返回资源清单
S->>S: 汇总执行结果
S-->>A: 返回结果摘要
A->>R: 登记完成记录
R-->>A: 确认记录已保存
A-->>U: 交付最终结果`;

function ReadingFixture() {
  const { theme } = useTheme();
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.customBackground = "";
    root.style.setProperty("--custom-background-image", "linear-gradient(125deg, #75aeb3, #a1cbd4 32%, #e8c99c 64%, #988cb4)");
    root.style.setProperty("--custom-background-tint", "0.35");
    return () => {
      delete root.dataset.customBackground;
      root.style.removeProperty("--custom-background-image");
      root.style.removeProperty("--custom-background-tint");
    };
  }, []);
  return <ThemeProvider theme={theme}><main className="relative mx-auto p-4" style={{ maxWidth: "var(--content-column-width)" }}>
    <DiagramScope identity="review"><MessageBubble message={{
      id: "review-sequence", role: "assistant", createdAt: 1,
      content: `审核流程分为权限校验、任务执行和结果交付三个阶段。\n\n\`\`\`mermaid\n${reviewSequence}\n\`\`\``,
    }} /></DiagramScope>
  </main></ThemeProvider>;
}

export function DiagramFixture({ parameters }: { parameters: URLSearchParams }) {
  return parameters.has("reading") ? <ReadingFixture /> : <ExamplesFixture parameters={parameters} />;
}

function ExamplesFixture({ parameters }: { parameters: URLSearchParams }) {
  const { theme, toggle } = useTheme();
  const [streaming, setStreaming] = useState(parameters.has("stream"));
  const [closed, setClosed] = useState(!streaming);
  const [identity, setIdentity] = useState("first");
  const [source, setSource] = useState(diagramExamples[parameters.get("type") as keyof typeof diagramExamples] ?? diagramExamples.flowchart);
  const examples = parameters.has("many")
    ? Array.from({ length: 12 }, (_, index) => `flowchart LR\nA[输入 ${index}] --> B[处理 ${index}] --> C[输出 ${index}]`)
    : parameters.has("multiple") ? Object.values(diagramExamples).slice(0, 3) : [source];
  const replies = parameters.has("many")
    ? [examples.map((example) => `\`\`\`mermaid\n${example}\n\`\`\``).join("\n\n")]
    : examples.map((example, index) => `A ${index + 1} diagram.\n\n\`\`\`mermaid\n${example}${closed ? "\n```\n\nThe source stays available." : ""}`);
  return <ThemeProvider theme={theme}><main className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
    <div className="flex flex-wrap gap-3">
      <button onClick={toggle}>Toggle theme</button>
      <button onClick={() => setClosed(true)}>Close fence</button>
      <button onClick={() => setStreaming(false)}>Complete message</button>
      <button onClick={() => { setIdentity((value) => value === "first" ? "second" : "first"); setSource(diagramExamples.state); }}>Switch conversation</button>
    </div>
    {parameters.has("edit") && <textarea aria-label="Diagram source" className="h-32 w-full border" value={source} onChange={(event) => setSource(event.target.value)} />}
    <DiagramScope identity={identity}>{replies.map((content, index) => <MessageBubble key={index} message={{
      id: `diagram-${index}`, role: "assistant", createdAt: index + 1, isStreaming: streaming,
      content,
    }} />)}</DiagramScope>
  </main></ThemeProvider>;
}
