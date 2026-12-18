import { useState } from "react";
import { FileActionsProvider } from "@/components/FileActions";
import { FileReferenceChip } from "@/components/FileReferenceChip";
import { FileEditTimelineRow, type FileEditSummary } from "@/components/thread/activity/FileEditRow";
import { TrajectoryFileEditRow } from "@/components/thread/activity/TrajectoryTimeline";

const longEditPath = "C:/Users/HR/.nanobot-ncode/workspace/artifacts/nan284-local-file-attachments/review-fixes-20261022-133833/serve_fixture.py";
const imageEditPath = longEditPath.replace("serve_fixture.py", "screenshot.png");
const paths = [longEditPath, "src/verify.py", `C:/项目/带空格的目录/${"very_long_file_name_".repeat(12)}verify.py`, imageEditPath];

function makeEdit(path: string, index: number): FileEditSummary {
  return {
    key: path, path, added: index === 1 ? 33 : 12345, deleted: index === 1 ? 0 : 6789,
    approximate: false, binary: false, status: "done", pending: false,
    diff: { format: "unified", text: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n" },
  };
}

export function FileEditPathFixture() {
  const [opened, setOpened] = useState("");
  return <FileActionsProvider value={{
    resolveMetadata: async (path) => ({ path, relative_path: null }),
    loadPreview: async (path) => ({
      path, display_path: path, project_path: path, size: 68, kind: "image", mime_type: "image/png",
      data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    }),
  }}><main className="space-y-4 p-4">
    <section aria-label="File edits" style={{ maxWidth: 640 }}>
      {paths.map((path, index) => <FileEditTimelineRow key={path} edit={makeEdit(path, index)} />)}
    </section>
    <section aria-label="Expandable file edits" style={{ maxWidth: 640 }}>
      <TrajectoryFileEditRow edit={makeEdit(longEditPath, 0)} displayMode="collapsed_diff" onOpenFilePreview={setOpened} />
    </section>
    <section aria-label="Interactive image path" style={{ maxWidth: 640 }}>
      <div className="flex min-w-0">
        <FileReferenceChip
          path={imageEditPath}
          tooltipPath={imageEditPath}
          previewPath={imageEditPath}
          onOpen={setOpened}
          display="path"
          showIcon={false}
          className="min-w-0"
          truncateFromStart
          textClassName="text-[12px]"
          testId="interactive-image-file-reference"
        />
      </div>
    </section>
    <output aria-label="Opened file">{opened}</output>
  </main></FileActionsProvider>;
}
