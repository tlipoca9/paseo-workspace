import { useMemo, useState } from "react";
import { Badge, Disclosure } from "@getpaseo/plugin/client/ui";
import { buildTrailFileChanges, type groupFileEdits } from "../model";
import { CodeBlock, FileLink } from "./code-block";

type Change = ReturnType<typeof buildTrailFileChanges>[number];

export function ChangeCounts({ added, removed }: { added?: number; removed?: number }) {
  return (
    <>
      {!!added && <Badge tone="success" size="xs" label={"+" + added} />}
      {!!removed && <Badge tone="danger" size="xs" label={"−" + removed} />}
    </>
  );
}

function FileChange({
  change,
  cwd,
  expanded,
}: {
  change: Change;
  cwd?: string;
  expanded: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  const { filePath, editCount, diff, diffLines, code, language } = change;
  const label = (
    <span style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      <Badge label={change.verb} size="xs" />
      <span title={filePath} style={{ overflowWrap: "anywhere" }}>
        {change.basename}
      </span>
      <small>{change.subpath}</small>
      {editCount > 1 && <small>×{editCount}</small>}
      {change.fileBadge && <Badge label={change.fileBadge} size="xs" />}
      <ChangeCounts added={change.diffAdded} removed={change.diffRemoved} />
    </span>
  );
  return (
    <div
      style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", alignItems: "start" }}
    >
      <Disclosure label={label} open={open} onOpenChange={setOpen}>
        {open &&
          (diff || code != null ? (
            <CodeBlock
              path={filePath}
              cwd={cwd}
              label={diff ? "diff" : (language ?? "file")}
              text={diff ?? code ?? ""}
              diffLines={diffLines}
              startLine={1}
            />
          ) : (
            <small>No diff available</small>
          ))}
      </Disclosure>
      <FileLink path={filePath} cwd={cwd} compact />
    </div>
  );
}

export function FileChangesView({
  files,
  cwd,
}: {
  files: ReturnType<typeof groupFileEdits>;
  cwd?: string;
}) {
  const changes = useMemo(() => buildTrailFileChanges(files), [files]);
  const added = changes.reduce((sum, change) => sum + (change.diffAdded ?? 0), 0);
  const removed = changes.reduce((sum, change) => sum + (change.diffRemoved ?? 0), 0);
  return (
    <div style={{ display: "grid", gap: 7, paddingBlock: 6 }}>
      {changes.length > 1 && (added > 0 || removed > 0) && (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          Changes across {changes.length} files
          <ChangeCounts added={added} removed={removed} />
        </div>
      )}
      {changes.map((change) => (
        <FileChange
          key={change.filePath}
          change={change}
          cwd={cwd}
          expanded={changes.length <= 2}
        />
      ))}
    </div>
  );
}
