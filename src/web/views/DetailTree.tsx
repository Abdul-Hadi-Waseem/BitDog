import { Button, Collection, Tree, TreeItem, TreeItemContent } from 'react-aria-components';
import type { Node } from '../nodes.ts';

const TONE = { error: 'text-error', warn: 'text-warn' } as const;
/** Headers are long and rarely the first question. */
const CLOSED = /headers$/;

export function DetailTree({ nodes, onSelectLine }: { nodes: Node[]; onSelectLine: (line: number | null) => void }) {
  const lines = new Map(nodes.flatMap((n) => [n, ...(n.children ?? [])]).map((n) => [n.id, n.line]));
  return (
    <Tree
      aria-label="Decoded" items={nodes} defaultExpandedKeys={nodes.filter((n) => !CLOSED.test(n.id)).map((n) => n.id)} selectionMode="single" selectionBehavior="replace"
      onSelectionChange={(keys) => onSelectLine(keys === 'all' ? null : (lines.get(String([...keys][0])) ?? null))} className="h-full overflow-auto py-1"
    >
      {function renderNode(node: Node) {
        return (
          <TreeItem id={node.id} textValue={`${node.label} ${node.value ?? ''}`} className="selected:bg-select">
            <TreeItemContent>
              {({ hasChildItems, isExpanded, level }) => (
                <div className={`flex gap-1.5 py-px pr-2 ${node.tone ? TONE[node.tone] : ''}`} style={{ paddingLeft: level * 14 - 6 }}>
                  <span className="w-3 shrink-0 text-muted">{hasChildItems && <Button slot="chevron" className={`text-[9px] ${isExpanded ? 'rotate-90' : ''}`}>▶</Button>}</span>
                  <span className={level === 1 ? 'font-semibold' : 'shrink-0 text-muted'}>{node.label}</span>
                  {node.value !== undefined && <span className="min-w-0 break-all select-text">{node.value}</span>}
                </div>
              )}
            </TreeItemContent>
            <Collection items={node.children ?? []}>{renderNode}</Collection>
          </TreeItem>
        );
      }}
    </Tree>
  );
}
